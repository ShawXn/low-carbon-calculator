import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(DIRECTORY, "..");
const CONNECTOR = path.resolve(ROOT, "platform_connector.mjs");
const CONFIG = path.resolve(ROOT, "shared_config.local.json");
const PROXY_URL = (
  process.env.PLATFORM_PROXY_URL || "https://low-carbon-calculator.pages.dev"
).replace(/\/+$/, "");
const PLATFORM_BASE = "http://59.110.233.128:8898/api";

function inviteCode() {
  const config = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
  if (!config.invite_code) throw new Error("缺少 invite_code");
  return String(config.invite_code);
}

async function post(endpoint, payload) {
  const response = await fetch(`${PROXY_URL}${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Invite-Code": inviteCode(),
    },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`后端返回异常（HTTP ${response.status}）`);
  }
  if (!response.ok || data?.ok !== true) {
    throw new Error(data?.error || `后端返回 HTTP ${response.status}`);
  }
  return data;
}

function runConnector(job) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CONNECTOR], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout = [];
    const stderr = [];
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, error: "平台同步超时" });
    }, 100_000);
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => finish({ ok: false, error: error.message }));
    child.on("close", () => {
      const output = Buffer.concat(stdout).toString("utf8").trim();
      try {
        finish(JSON.parse(output));
      } catch {
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        finish({ ok: false, error: detail || output || "平台连接器返回异常" });
      }
    });
    child.stdin.end(
      JSON.stringify({
        action: job.action,
        token: job.token,
        baseUrl: String(job.baseUrl || PLATFORM_BASE).replace(/\/+$/, ""),
        quarter: job.quarter,
        raceId: job.raceId,
      }),
    );
  });
}

async function loop() {
  console.log("平台同步代理已启动，等待网页任务…");
  while (true) {
    try {
      const claim = await post("/api/platform/job/claim", {});
      const job = claim.job;
      if (job) {
        if (
          !["test", "sync", "syncHistory"].includes(job.action) ||
          String(job.baseUrl || PLATFORM_BASE).replace(/\/+$/, "") !==
            PLATFORM_BASE
        ) {
          await post("/api/platform/job/complete", {
            id: job.id,
            ok: false,
            error: "不支持的平台任务",
          });
          continue;
        }
        console.log(`处理平台任务：${job.action}`);
        const result = await runConnector(job);
        await post("/api/platform/job/complete", {
          id: job.id,
          ok: result.ok === true,
          result: result.result,
          error: result.error,
        });
        console.log(
          result.ok ? `平台任务完成：${job.action}` : `平台任务失败：${result.error}`,
        );
      }
    } catch (error) {
      console.error(`代理轮询失败：${error?.message || error}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
}

loop();
