const MAX_BODY_BYTES = 8 * 1024 * 1024;
const CLIENT_TTL_MS = 12_000;
const SERVICE_NAME = "low-carbon-shared-workspace";
const PLATFORM_DEFAULT_BASE = "http://59.110.233.128:8898/api";
const PLATFORM_KEY = new TextEncoder().encode("ThisIsASecretKey");
const PLATFORM_IV = new TextEncoder().encode("InitializationVe");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ROUTES = new Map([
  ["/api/state", { method: "GET", auth: "invite" }],
  ["/api/initialize", { method: "POST", auth: "invite" }],
  ["/api/patch", { method: "POST", auth: "invite" }],
  ["/api/platform/status", { method: "GET", auth: "invite" }],
  ["/api/platform/connect", { method: "POST", auth: "invite" }],
  ["/api/platform/sync", { method: "POST", auth: "invite" }],
  ["/api/platform/disconnect", { method: "POST", auth: "invite" }],
  ["/api/platform/job/claim", { method: "POST", auth: "invite" }],
  ["/api/platform/job/complete", { method: "POST", auth: "invite" }],
  ["/api/admin/reset", { method: "POST", auth: "admin" }],
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin, env);

    if (request.method === "OPTIONS") {
      if (origin && !cors["Access-Control-Allow-Origin"]) {
        return json({ ok: false, error: "origin_not_allowed" }, 403);
      }
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers":
            "Content-Type, X-Client-ID, X-Invite-Code, X-Admin-Password",
          "Access-Control-Max-Age": "86400",
        },
      });
    }
    if (origin && !cors["Access-Control-Allow-Origin"]) {
      return json({ ok: false, error: "origin_not_allowed" }, 403);
    }
    if (url.pathname === "/api/info") {
      if (request.method !== "GET") {
        return json({ ok: false, error: "method_not_allowed" }, 405, {}, cors);
      }
      return json(
        { ok: true, service: SERVICE_NAME, version: 2 },
        200,
        {},
        cors,
      );
    }

    const route = ROUTES.get(url.pathname);
    if (!route) {
      return json({ ok: false, error: "not_found" }, 404, {}, cors);
    }
    if (request.method !== route.method) {
      return json({ ok: false, error: "method_not_allowed" }, 405, {}, cors);
    }
    const auth = await authorize(request, env, route.auth);
    if (!auth.ok) {
      return json({ ok: false, error: auth.error }, auth.status, {}, cors);
    }
    try {
      const isPlatform = url.pathname.startsWith("/api/platform/");
      const namespace = isPlatform ? env.BROKER : env.WORKSPACE;
      const id = namespace.idFromName(isPlatform ? "platform" : "primary");
      return applyCors(await namespace.get(id).fetch(request), cors);
    } catch (error) {
      console.error("workspace_request_failed", error);
      return json({ ok: false, error: "internal_error" }, 500, {}, cors);
    }
  },
};

async function authorize(request, env, type) {
  const invite = type === "invite";
  const expected = invite ? env.INVITE_CODE : env.ADMIN_PASSWORD;
  if (!expected) {
    return { ok: false, status: 503, error: "service_not_configured" };
  }
  const actual = invite
    ? (request.headers.get("X-Invite-Code") || "").trim()
    : request.headers.get("X-Admin-Password") || "";
  if (!(await secureEqual(actual, expected))) {
    return {
      ok: false,
      status: 401,
      error: invite ? "invalid_invite" : "invalid_admin_password",
    };
  }
  return { ok: true };
}

async function secureEqual(actual, expected) {
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(actual))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(expected))),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a[index] ^ b[index];
  }
  return difference === 0;
}

function corsHeaders(origin, env) {
  const allowed = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!origin || !allowed.includes(origin)) return { Vary: "Origin" };
  return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
}

function applyCors(response, cors) {
  const headers = new Headers(response.headers);
  Object.entries(cors).forEach(([key, value]) => headers.set(key, value));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function json(payload, status = 200, extra = {}, cors = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      ...cors,
      ...extra,
    },
  });
}

function emptyWorkspace() {
  return {
    revision: 0,
    initialized: false,
    state: {},
    updated_at: new Date().toISOString(),
  };
}

function normalizeWorkspace(saved) {
  if (!isRecord(saved)) return emptyWorkspace();
  return {
    revision: Number.isFinite(Number(saved.revision))
      ? Number(saved.revision)
      : 0,
    initialized: Boolean(saved.initialized),
    state: isRecord(saved.state) ? saved.state : {},
    updated_at:
      typeof saved.updated_at === "string"
        ? saved.updated_at
        : new Date().toISOString(),
  };
}

export class SharedWorkspace {
  constructor(context) {
    this.context = context;
    this.clients = new Map();
    this.data = emptyWorkspace();
    this.platformConnection = {};
    this.platformJobs = new Map();
    this.platformWaiters = new Map();
    this.writeQueue = Promise.resolve();
    this.ready = context.blockConcurrencyWhile(async () => {
      const [workspace, connection] = await Promise.all([
        context.storage.get("workspace"),
        context.storage.get("platform_connection"),
      ]);
      this.data = normalizeWorkspace(workspace);
      this.platformConnection = isRecord(connection) ? connection : {};
    });
  }

  async fetch(request) {
    await this.ready;
    const path = new URL(request.url).pathname;
    if (path === "/api/state" && request.method === "GET") {
      return json(this.snapshot(clientId(request)));
    }
    if (path === "/api/initialize" && request.method === "POST") {
      const body = await readJson(request);
      if (body.error) return json(body, 400);
      if (!isRecord(body.payload.state)) {
        return json({ ok: false, error: "invalid_state" }, 400);
      }
      return json({ ok: true, ...(await this.initialize(body.payload.state)) });
    }
    if (path === "/api/patch" && request.method === "POST") {
      const body = await readJson(request);
      if (body.error) return json(body, 400);
      if (!Array.isArray(body.payload.patches)) {
        return json({ ok: false, error: "invalid_patches" }, 400);
      }
      return json({
        ok: true,
        ...(await this.patch(body.payload.patches.slice(0, 2000))),
      });
    }
    if (path === "/api/admin/reset" && request.method === "POST") {
      const body = await readJson(request);
      if (body.error) return json(body, 400);
      if (!isRecord(body.payload.state)) {
        return json({ ok: false, error: "invalid_state" }, 400);
      }
      return json({ ok: true, ...(await this.reset(body.payload.state)) });
    }
    if (path === "/api/platform/status" && request.method === "GET") {
      return json({
        ok: true,
        connected: Boolean(this.platformConnection.token),
        baseUrl: this.platformConnection.baseUrl || PLATFORM_DEFAULT_BASE,
        company: this.platformConnection.company || null,
      });
    }
    if (path === "/api/platform/connect" && request.method === "POST") {
      return this.connectPlatform(request);
    }
    if (path === "/api/platform/sync" && request.method === "POST") {
      return this.syncPlatform(request);
    }
    if (path === "/api/platform/job/claim" && request.method === "POST") {
      return this.claimPlatformJob();
    }
    if (
      path === "/api/platform/job/complete" &&
      request.method === "POST"
    ) {
      return this.completePlatformJob(request);
    }
    if (path === "/api/platform/disconnect" && request.method === "POST") {
      await this.context.storage.delete("platform_connection");
      this.platformConnection = {};
      return json({ ok: true, connected: false });
    }
    return json({ ok: false, error: "not_found" }, 404);
  }

  enqueue(task) {
    const result = this.writeQueue.then(task, task);
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  snapshot(client) {
    const now = Date.now();
    if (client) this.clients.set(client, now);
    for (const [key, seen] of this.clients) {
      if (now - seen > CLIENT_TTL_MS) this.clients.delete(key);
    }
    return {
      revision: this.data.revision,
      initialized: this.data.initialized,
      state: this.data.state,
      active_users: Math.max(1, this.clients.size),
      updated_at: this.data.updated_at,
    };
  }

  initialize(state) {
    return this.enqueue(async () => {
      if (this.data.initialized) return this.snapshot();
      this.data = {
        revision: this.data.revision + 1,
        initialized: true,
        state,
        updated_at: new Date().toISOString(),
      };
      await this.context.storage.put("workspace", this.data);
      return this.snapshot();
    });
  }

  patch(patches) {
    return this.enqueue(async () => {
      if (!isRecord(this.data.state)) this.data.state = {};
      for (const patch of patches) {
        if (isRecord(patch) && Array.isArray(patch.path) && patch.path.length) {
          applyPatch(this.data.state, patch.path, patch);
        }
      }
      this.data.revision += 1;
      this.data.initialized = true;
      this.data.updated_at = new Date().toISOString();
      await this.context.storage.put("workspace", this.data);
      return this.snapshot();
    });
  }

  reset(state) {
    return this.enqueue(async () => {
      this.data = {
        revision: this.data.revision + 1,
        initialized: true,
        state,
        updated_at: new Date().toISOString(),
      };
      await this.context.storage.put("workspace", this.data);
      return this.snapshot();
    });
  }

  connectPlatform(request) {
    return this.enqueue(async () => {
      const body = await readJson(request);
      if (body.error) return json(body, 400);
      const token = String(body.payload.token || "").trim();
      if (!token) return json({ ok: false, error: "missing_token" }, 400);
      try {
        const baseUrl = normalizePlatformBaseUrl(body.payload.baseUrl);
        const result = await this.runPlatformJob({
          action: "test",
          token,
          baseUrl,
        });
        this.platformConnection = {
          token,
          baseUrl,
          company: result.company,
          connectedAt: new Date().toISOString(),
        };
        await this.context.storage.put(
          "platform_connection",
          this.platformConnection,
        );
        return json({ ok: true, connected: true, result });
      } catch (error) {
        return json({ ok: false, error: errorMessage(error) }, 502);
      }
    });
  }

  syncPlatform(request) {
    return this.enqueue(async () => {
      const body = await readJson(request);
      if (body.error) return json(body, 400);
      const token = String(this.platformConnection.token || "").trim();
      if (!token) {
        return json({ ok: false, error: "platform_not_connected" }, 400);
      }
      try {
        const result = await this.runPlatformJob({
          action: "syncHistory",
          token,
          baseUrl:
            this.platformConnection.baseUrl || PLATFORM_DEFAULT_BASE,
          quarter: body.payload.quarter,
          raceId: body.payload.raceId,
        });
        this.platformConnection = {
          ...this.platformConnection,
          company: result.company,
          lastSyncAt: result.syncedAt,
        };
        await this.context.storage.put(
          "platform_connection",
          this.platformConnection,
        );
        return json({ ok: true, result });
      } catch (error) {
        return json({ ok: false, error: errorMessage(error) }, 502);
      }
    });
  }

  async runPlatformJob(payload) {
    const now = Date.now();
    for (const [id, job] of this.platformJobs) {
      if (now - job.createdAt > 120_000) this.platformJobs.delete(id);
    }
    const id = crypto.randomUUID();
    const completion = new Promise((resolve) => {
      this.platformWaiters.set(id, resolve);
    });
    this.platformJobs.set(id, { id, ...payload, createdAt: now });
    const timeout = new Promise((resolve) => {
      setTimeout(() => resolve({ timeout: true }), 110_000);
    });
    const result = await Promise.race([completion, timeout]);
    this.platformWaiters.delete(id);
    this.platformJobs.delete(id);
    if (result.timeout) {
      throw new Error("本机平台代理未响应，请确认代理程序正在运行");
    }
    if (!result.ok) throw new Error(result.error || "平台验证失败");
    return result.result;
  }

  claimPlatformJob() {
    const now = Date.now();
    for (const [id, job] of this.platformJobs) {
      if (now - job.createdAt > 120_000) {
        this.platformJobs.delete(id);
        this.platformWaiters.get(id)?.({ ok: false, error: "平台同步超时" });
        this.platformWaiters.delete(id);
      }
    }
    let job = null;
    for (const candidate of this.platformJobs.values()) {
      if (!candidate.claimed) {
        candidate.claimed = true;
        job = candidate;
        break;
      }
    }
    return json({ ok: true, job });
  }

  async completePlatformJob(request) {
    const body = await readJson(request);
    if (body.error) return json(body, 400);
    const id = String(body.payload.id || "");
    const waiter = this.platformWaiters.get(id);
    if (waiter) {
      waiter({
        ok: body.payload.ok === true,
        result: body.payload.result,
        error: body.payload.error,
      });
    }
    this.platformJobs.delete(id);
    return json({ ok: true });
  }
}

export class PlatformBroker {
  constructor(context) {
    this.context = context;
    this.connection = {};
    this.jobs = new Map();
    this.waiters = new Map();
    this.ready = context.blockConcurrencyWhile(async () => {
      const saved = await context.storage.get("platform_connection");
      this.connection = isRecord(saved) ? saved : {};
    });
  }

  async fetch(request) {
    await this.ready;
    const path = new URL(request.url).pathname;
    if (path === "/api/platform/status") {
      return json({
        ok: true,
        connected: Boolean(this.connection.token),
        baseUrl: this.connection.baseUrl || PLATFORM_DEFAULT_BASE,
        company: this.connection.company || null,
      });
    }
    if (path === "/api/platform/connect") {
      const body = await readJson(request);
      if (body.error) return json(body, 400);
      const token = String(body.payload.token || "").trim();
      if (!token) return json({ ok: false, error: "missing_token" }, 400);
      try {
        const baseUrl = normalizePlatformBaseUrl(body.payload.baseUrl);
        const result = await this.runJob({
          action: "test",
          token,
          baseUrl,
        });
        this.connection = {
          token,
          baseUrl,
          company: result.company,
          connectedAt: new Date().toISOString(),
        };
        await this.context.storage.put("platform_connection", this.connection);
        return json({ ok: true, connected: true, result });
      } catch (error) {
        return json({ ok: false, error: errorMessage(error) }, 502);
      }
    }
    if (path === "/api/platform/sync") {
      const body = await readJson(request);
      if (body.error) return json(body, 400);
      const token = String(this.connection.token || "").trim();
      if (!token) {
        return json({ ok: false, error: "platform_not_connected" }, 400);
      }
      try {
        const result = await this.runJob({
          action: "syncHistory",
          token,
          baseUrl: this.connection.baseUrl || PLATFORM_DEFAULT_BASE,
          quarter: body.payload.quarter,
          raceId: body.payload.raceId,
        });
        this.connection = {
          ...this.connection,
          company: result.company,
          lastSyncAt: result.syncedAt,
        };
        await this.context.storage.put("platform_connection", this.connection);
        return json({ ok: true, result });
      } catch (error) {
        return json({ ok: false, error: errorMessage(error) }, 502);
      }
    }
    if (path === "/api/platform/disconnect") {
      await this.context.storage.delete("platform_connection");
      this.connection = {};
      return json({ ok: true, connected: false });
    }
    if (path === "/api/platform/job/claim") {
      return this.claimJob();
    }
    if (path === "/api/platform/job/complete") {
      const body = await readJson(request);
      if (body.error) return json(body, 400);
      const id = String(body.payload.id || "");
      this.waiters.get(id)?.({
        ok: body.payload.ok === true,
        result: body.payload.result,
        error: body.payload.error,
      });
      this.jobs.delete(id);
      return json({ ok: true });
    }
    return json({ ok: false, error: "not_found" }, 404);
  }

  async runJob(payload) {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      if (now - job.createdAt > 120_000) this.jobs.delete(id);
    }
    const id = crypto.randomUUID();
    const completion = new Promise((resolve) => this.waiters.set(id, resolve));
    this.jobs.set(id, { id, ...payload, createdAt: now });
    const timeout = new Promise((resolve) => {
      setTimeout(() => resolve({ timeout: true }), 110_000);
    });
    const result = await Promise.race([completion, timeout]);
    this.waiters.delete(id);
    this.jobs.delete(id);
    if (result.timeout) {
      throw new Error("本机平台代理未响应，请确认代理程序正在运行");
    }
    if (!result.ok) throw new Error(result.error || "平台验证失败");
    return result.result;
  }

  claimJob() {
    let job = null;
    for (const candidate of this.jobs.values()) {
      if (!candidate.claimed) {
        candidate.claimed = true;
        job = candidate;
        break;
      }
    }
    return json({ ok: true, job });
  }
}

async function readJson(request) {
  if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY_BYTES) {
    return { ok: false, error: "invalid_body" };
  }
  let text;
  try {
    text = await request.text();
  } catch {
    return { ok: false, error: "invalid_body" };
  }
  if (!text || encoder.encode(text).byteLength > MAX_BODY_BYTES) {
    return { ok: false, error: "invalid_body" };
  }
  try {
    const payload = JSON.parse(text);
    if (!isRecord(payload)) return { ok: false, error: "invalid_payload" };
    return { ok: true, payload };
  } catch {
    return { ok: false, error: "invalid_json" };
  }
}

function clientId(request) {
  return (request.headers.get("X-Client-ID") || "").trim().slice(0, 100) || null;
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isUnsafeKey(value) {
  return (
    value === "__proto__" || value === "prototype" || value === "constructor"
  );
}

function applyPatch(state, path, patch) {
  if (path.some(isUnsafeKey)) return;
  let current = state;
  for (let index = 0; index < path.length - 1; index += 1) {
    const part = path[index];
    const nextPart = path[index + 1];
    if (isUnsafeKey(part)) return;
    if (Array.isArray(current)) {
      const position = Number.parseInt(part, 10);
      if (!Number.isInteger(position) || position < 0) return;
      while (current.length <= position) {
        current.push(typeof nextPart === "string" ? {} : []);
      }
      if (!current[position] || typeof current[position] !== "object") {
        current[position] = typeof nextPart === "string" ? {} : [];
      }
      current = current[position];
    } else {
      const key = String(part);
      if (!isRecord(current[key]) && !Array.isArray(current[key])) {
        current[key] = typeof nextPart === "string" ? {} : [];
      }
      current = current[key];
    }
  }
  const finalPart = path[path.length - 1];
  if (isUnsafeKey(finalPart)) return;
  if (Array.isArray(current)) {
    const position = Number.parseInt(finalPart, 10);
    if (!Number.isInteger(position) || position < 0) return;
    if (patch.delete) {
      if (position < current.length) current.splice(position, 1);
      return;
    }
    while (current.length <= position) current.push(null);
    current[position] = patch.value;
  } else if (patch.delete) {
    delete current[String(finalPart)];
  } else {
    current[String(finalPart)] = patch.value;
  }
}

let cryptoKey;
function platformKey() {
  if (!cryptoKey) {
    cryptoKey = crypto.subtle.importKey(
      "raw",
      PLATFORM_KEY,
      { name: "AES-CBC" },
      false,
      ["encrypt", "decrypt"],
    );
  }
  return cryptoKey;
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function encrypt(value) {
  const result = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: PLATFORM_IV },
    await platformKey(),
    encoder.encode(String(value)),
  );
  return toBase64(new Uint8Array(result));
}

async function decrypt(value) {
  const result = await crypto.subtle.decrypt(
    { name: "AES-CBC", iv: PLATFORM_IV },
    await platformKey(),
    fromBase64(value),
  );
  return decoder.decode(result);
}

async function encryptedPayload(value) {
  return {
    data: await encrypt(typeof value === "string" ? value : JSON.stringify(value)),
    timestamp: await encrypt(String(Date.now())),
  };
}

function normalizePlatformBaseUrl(value) {
  const raw = String(value || PLATFORM_DEFAULT_BASE).trim().replace(/\/+$/, "");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("运营平台地址格式无效");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("运营平台地址只支持 HTTP 或 HTTPS");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host === "::1" ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    host.startsWith("fe80:") ||
    isPrivateIpv4(host)
  ) {
    throw new Error("不支持访问内网或本机地址");
  }
  return raw;
}

function isPrivateIpv4(host) {
  const parts = host.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((item) => !Number.isInteger(item) || item < 0 || item > 255)
  ) {
    return false;
  }
  return (
    [0, 10, 127].includes(parts[0]) ||
    (parts[0] === 169 && parts[1] === 254) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168)
  );
}

async function platformRequest(token, baseUrl, path, options = {}) {
  const method = options.method || "GET";
  const url = new URL(baseUrl.replace(/\/+$/, "") + path);
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json;charset=UTF-8",
    "Accept-Encoding": "identity",
  };
  let requestBody;
  if (method === "GET" && options.params) {
    for (const [key, value] of Object.entries(
      await encryptedPayload(options.params),
    )) {
      url.searchParams.set(key, value);
    }
  }
  if (method !== "GET" && options.data !== undefined) {
    requestBody = JSON.stringify(await encryptedPayload(options.data));
  }
  const isIpv4 = /^(\d{1,3}\.){3}\d{1,3}$/.test(url.hostname);
  let status;
  let raw;
  if (isIpv4) {
    // Workers fetch blocks bare-IP URLs with Cloudflare error 1003. Use a raw
    // TCP socket for the fixed-IP platform while keeping its original Host.
    ({ status, body: raw } = await rawHttpRequest(
      url,
      method,
      headers,
      requestBody,
    ));
  } else {
    const response = await fetch(url, {
      method,
      headers,
      body: requestBody,
      signal: AbortSignal.timeout(20_000),
    });
    status = response.status;
    raw = await response.text();
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    body = { raw: raw.slice(0, 4000) };
  }
  if (
    (body?.encrypted === "true" || body?.encrypted === true) &&
    typeof body.data === "string"
  ) {
    try {
      body = JSON.parse(await decrypt(body.data));
    } catch (error) {
      body = { encrypted: true, decryptError: errorMessage(error) };
    }
  }
  return {
    ok: status >= 200 && status < 300 &&
      (body?.code === undefined || body.code === 200),
    status,
    body,
  };
}

async function rawHttpRequest(url, method, headers, body) {
  const port = Number(url.port || 80);
  const socket = connect({ hostname: url.hostname, port });
  const writer = socket.writable.getWriter();
  const payload = body || "";
  const bodyBytes = encoder.encode(payload);
  const lines = [
    `${method} ${url.pathname}${url.search} HTTP/1.1`,
    `Host: ${url.host}`,
    "Connection: close",
    ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
  ];
  if (body !== undefined) lines.push(`Content-Length: ${bodyBytes.byteLength}`);
  await writer.write(encoder.encode(`${lines.join("\r\n")}\r\n\r\n`));
  if (bodyBytes.byteLength) await writer.write(bodyBytes);
  await writer.close();

  const reader = socket.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) throw new Error("运营平台响应过大");
  }
  reader.releaseLock();
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const response = decoder.decode(merged);
  const divider = response.indexOf("\r\n\r\n");
  if (divider < 0) throw new Error("运营平台返回了无效响应");
  const head = response.slice(0, divider).split("\r\n");
  const status = Number(head[0].split(" ")[1]);
  const responseHeaders = {};
  for (const line of head.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      responseHeaders[line.slice(0, colon).trim().toLowerCase()] =
        line.slice(colon + 1).trim();
    }
  }
  let responseBody = response.slice(divider + 4);
  if (responseHeaders["transfer-encoding"]?.includes("chunked")) {
    responseBody = decodeChunked(responseBody);
  }
  return { status, body: responseBody };
}

function decodeChunked(value) {
  let output = "";
  let position = 0;
  while (position < value.length) {
    const lineEnd = value.indexOf("\r\n", position);
    if (lineEnd < 0) break;
    const size = Number.parseInt(value.slice(position, lineEnd).split(";")[0], 16);
    position = lineEnd + 2;
    if (!Number.isFinite(size) || size === 0) break;
    output += value.slice(position, position + size);
    position += size + 2;
  }
  return output;
}

function accountNumber(...values) {
  for (const value of values) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed !== 0) return parsed;
  }
  return 0;
}

async function testPlatformConnection({ token, baseUrl }) {
  const info = await platformRequest(
    token,
    baseUrl,
    "/eovs/student/company/info",
  );
  if (!info.ok) {
    const detail =
      info.body?.msg ||
      info.body?.raw?.replace(/\s+/g, " ").slice(0, 180) ||
      `HTTP ${info.status}`;
    throw new Error(`平台验证失败（${info.status}）：${detail}`);
  }
  const data = info.body.data || {};
  const company = data.company || data;
  return {
    ok: true,
    company: {
      companyName: company.companyName || "",
      quarter: Number(company.jidu || company.quarter || 0),
      raceId: data.raceId || company.raceId || company.raceid || null,
      raceName: data.raceName || "",
      account: {
        cash: accountNumber(data.basicAccount, data.jibenAccount, company.cash),
        tradingAccount: accountNumber(data.tradingAccount, company.tradingAccount),
        equity: accountNumber(company.suyouzhequanyi, data.suyouzhequanyi),
        rawMaterials: accountNumber(company.yuancailiao, data.yuancailiao),
        lines: accountNumber(company.chanxian, data.chanxian),
        cea: accountNumber(data.ceaTotalVolume, company.ceaTotalVolume),
        ccer: accountNumber(data.ccerTotalVolume, company.ccerTotalVolume),
      },
    },
    raw: info.body,
  };
}

const GLOBAL_ENDPOINTS = [
  ["humanResources", "/EOVS/student/getHrDept", null],
  ["carbonAsset", "/EOVS/student/carbonAsset", null],
  ["productionSystem", "/EOVS/student/shengchanyanfaData", null],
  ["purchaseSystem", "/EOVS/student/caigoubuData", null],
  ["humanResourcesSystem", "/EOVS/student/renliziyuanData", null],
  ["carbonSystem", "/EOVS/student/carbonData", null],
  ["preparation", "/eovs/student/preparation/get", null],
];

const QUARTER_ENDPOINTS = [
  ["production", "/EOVS/student/getjcshengchanjuece", "seasonnumber"],
  ["purchase", "/EOVS/student/getjccaigoujuece", "seasonnumber"],
  ["market", "/EOVS/student/getMarketDecision", "seasonNumber"],
  ["loans", "/EOVS/student/getLoanInfo", "seasonnumber"],
  ["carbonReport", "/EOVS/student/carbonEmissionReport", "seasonNumber"],
];

async function callEndpoint(token, baseUrl, name, path, params) {
  try {
    return [
      name,
      await platformRequest(token, baseUrl, path, params ? { params } : {}),
    ];
  } catch (error) {
    return [name, { ok: false, status: 0, body: null, error: errorMessage(error) }];
  }
}

async function syncPlatformHistory(request) {
  const token = String(request.token || "").trim();
  if (!token) throw new Error("尚未连接运营平台");
  const baseUrl = normalizePlatformBaseUrl(
    request.baseUrl || PLATFORM_DEFAULT_BASE,
  );
  const connection = await testPlatformConnection({ token, baseUrl });
  const currentQuarter = Math.max(
    1,
    Number(request.quarter || connection.company.quarter || 1),
  );
  const raceId = request.raceId || connection.company.raceId || "";
  const globalEndpoints = Object.fromEntries(
    await Promise.all(
      GLOBAL_ENDPOINTS.map(([name, path]) =>
        callEndpoint(token, baseUrl, name, path, null),
      ),
    ),
  );
  const quarters = {};
  for (let quarter = 1; quarter <= currentQuarter; quarter += 1) {
    const entries = await Promise.all(
      QUARTER_ENDPOINTS.map(([name, path, seasonKey]) =>
        callEndpoint(token, baseUrl, name, path, {
          [seasonKey]: quarter,
          raceId,
        }),
      ),
    );
    quarters[quarter] = { ...globalEndpoints, ...Object.fromEntries(entries) };
  }
  return {
    ok: true,
    syncedAt: new Date().toISOString(),
    company: connection.company,
    quarter: currentQuarter,
    raceId,
    quarters,
    endpoints: quarters[currentQuarter] || globalEndpoints,
  };
}

function errorMessage(error) {
  return error?.message || String(error || "未知错误");
}
