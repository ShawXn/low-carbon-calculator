import assert from "node:assert/strict";

const base = process.env.TEST_WORKER_URL || "http://127.0.0.1:8787";
const origin = "https://shawxn.github.io";
const invite = process.env.TEST_INVITE_CODE || "test-invite";
const admin = process.env.TEST_ADMIN_PASSWORD || "test-admin";

async function call(path, options = {}) {
  const headers = { Origin: origin, ...(options.headers || {}) };
  if (options.invite) headers["X-Invite-Code"] = invite;
  if (options.admin) headers["X-Admin-Password"] = options.admin === true ? admin : options.admin;
  if (options.json) headers["Content-Type"] = "application/json";
  const response = await fetch(base + path, {
    method: options.method || "GET",
    headers,
    body: options.json ? JSON.stringify(options.json) : undefined,
  });
  return { response, body: await response.json().catch(() => null) };
}

assert.equal((await call("/api/info")).body.service, "low-carbon-shared-workspace");
assert.equal((await call("/api/state")).response.status, 401);
const state = await call("/api/state", { invite: true, headers: { "X-Client-ID": "a" } });
assert.equal(state.response.status, 200);
assert.equal(state.response.headers.get("Access-Control-Allow-Origin"), origin);
assert.equal(state.body.initialized, false);
assert.equal((await call("/api/initialize", { method: "POST", invite: true, json: { state: { value: 1 } } })).body.revision, 1);
const patched = await call("/api/patch", { method: "POST", invite: true, json: { patches: [{ path: ["value"], value: 2 }] } });
assert.equal(patched.body.revision, 2);
assert.equal(patched.body.state.value, 2);
assert.equal((await call("/api/patch", { method: "POST", invite: true, json: { patches: "bad" } })).response.status, 400);
assert.equal((await call("/api/admin/reset", { method: "POST", admin: "wrong", json: { state: {} } })).response.status, 401);
assert.equal((await call("/api/admin/reset", { method: "POST", admin: true, json: { state: { value: 0 } } })).body.revision, 3);
assert.equal((await call("/api/platform/connect", { method: "POST", invite: true, json: { token: "" } })).response.status, 400);
assert.equal((await call("/api/platform/sync", { method: "POST", invite: true, json: {} })).body.error, "platform_not_connected");
console.log("Worker integration checks passed");
