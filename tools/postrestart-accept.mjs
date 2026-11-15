#!/usr/bin/env node
/**
 * 重启宿主后的一键验收：一次输出全要，不用拼命令。
 *
 *   node tools/postrestart-accept.mjs
 *   node tools/postrestart-accept.mjs --expect-running <sid>
 *   node tools/postrestart-accept.mjs --status-url http://127.0.0.1:47822/status --log <path>
 *
 * 五项，逐项给结论：
 *   1) version  —— /status 有没有 `degraded` / `logFile`（没有 = 进程里还是旧代码）
 *   2) clients  —— clients 实际数 + clientList 全量（id/since/ws/probe/probeError）+ 按 ws / probe 分组
 *   3) running  —— 必须非空，sid 全文打印
 *   4) degraded —— 必须 null
 *   5) log      —— floatisle.log 存在，且**今天**有 `client attached` 行（原文）
 *
 * 退出码：0 通过 / 2 端口不通 / 5 running 空 / 6 degraded 非空或 clients=0 / 7 日志缺失或今天没有 attach 行
 *
 * ⚠️ 别拿心跳「送达」当验收条件：浮岛的 47821 接收端还没做，所以
 *    heartbeatsSent 一定是 0、eventsFailed 会一直涨。验收只看「尝试在跑、计数在动」
 *    （eventsAttempted / heartbeats 递增），以及下面五项。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
}

const STATUS_URL = arg("status-url", "http://127.0.0.1:47822/status");
const EXPECT_RUNNING = arg("expect-running", null);

function defaultLogPath() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== "" ? process.env.DSH_HOME : path.join(os.homedir(), ".dsh");
  return path.join(home, "task-notify", "floatisle.log");
}
const LOG_PATH = arg("log", null);

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 3000 }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(new Error(`不是 JSON：${String(error)}`));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return Array.from(groups.entries()).sort((a, b) => b[1] - a[1]);
}

function localDateOf(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

const failures = [];
let status;
try {
  status = await getJson(STATUS_URL);
} catch (error) {
  console.log(`STATUS ${STATUS_URL}`);
  console.log(`  FAIL 取不到 /status：${String(error && error.message ? error.message : error)}`);
  console.log("  提示：宿主没起，或这一版还没监听 47822。");
  console.log("EXIT 2");
  process.exit(2);
}

const stats = status.stats ?? {};
const clients = Array.isArray(status.clientList) ? status.clientList : [];
const clientCount = typeof status.clients === "number" ? status.clients : -1;
const running = Array.isArray(status.running) ? status.running : [];

// ── 1. version ────────────────────────────────────────────────────────────────
console.log("[1/5] version");
const hasDegraded = Object.prototype.hasOwnProperty.call(status, "degraded");
const hasLogFile = Object.prototype.hasOwnProperty.call(status, "logFile");
console.log(`  degraded 字段: ${hasDegraded ? "有（新代码）" : "无（旧代码，需重启）"}`);
console.log(`  logFile 字段:  ${hasLogFile ? `有 → ${status.logFile}` : "无（旧代码，需重启）"}`);
console.log(`  pid=${status.pid ?? "?"} epoch=${status.epoch ?? "?"} clients=${clientCount}`);
if (!hasDegraded || !hasLogFile) failures.push("version：进程里还是旧代码（没有 degraded/logFile 字段）");

// ── 2. clients ────────────────────────────────────────────────────────────────
console.log("[2/5] clients");
console.log(`  clients: ${clientCount}`);
if (clients.length === 0) {
  console.log("  clientList: （空）");
} else {
  console.log("  clientList:");
  for (const client of clients) {
    console.log(
      `    - id=${client.id ?? "?"} since=${client.since ?? "?"} ws=${JSON.stringify(client.ws ?? "")}` +
        ` probe=${JSON.stringify(client.probe ?? null)} probeError=${JSON.stringify(client.probeError ?? null)}`,
    );
  }
  const byWs = groupBy(clients, (one) => JSON.stringify(one.ws ?? ""));
  console.log(`  按 ws 分组: ${byWs.map(([ws, n]) => `${ws} × ${n}`).join(" | ")}`);
  const byProbe = groupBy(clients, (one) => JSON.stringify(one.probe ?? null));
  console.log(`  按 probe 分组: ${byProbe.map(([probe, n]) => `${probe} × ${n}`).join(" | ")}`);
}
if (clientCount === 0) failures.push("clients：clients=0，这个进程里没有任何插件实例挂在这套桥上");

// ── 3. running ────────────────────────────────────────────────────────────────
console.log("[3/5] running");
if (running.length === 0) {
  console.log("  running: （空）");
  failures.push("running：空 —— 会话正在跑的话这里必须有 sid");
} else {
  console.log(`  running(${running.length}):`);
  for (const sid of running) console.log(`    ${sid}`);
}
if (EXPECT_RUNNING !== null && !running.includes(EXPECT_RUNNING)) {
  failures.push(`running：--expect-running ${EXPECT_RUNNING} 不在 running 里`);
}

// ── 4. degraded ───────────────────────────────────────────────────────────────
console.log("[4/5] degraded");
if (!hasDegraded) {
  console.log("  degraded: （旧代码没有这个字段）");
} else if (status.degraded === null) {
  console.log("  degraded: null ✓");
} else {
  console.log(`  degraded: ${JSON.stringify(status.degraded)}`);
  failures.push(`degraded：${status.degraded}`);
}
if (status.listenError) failures.push(`degraded：listenError=${status.listenError}`);

// ── 5. log ────────────────────────────────────────────────────────────────────
console.log("[5/5] log");
const logPath = LOG_PATH ?? (typeof status.logFile === "string" && status.logFile !== "" ? status.logFile : defaultLogPath());
console.log(`  file: ${logPath}`);
let logOk = false;
if (!fs.existsSync(logPath)) {
  console.log("  FAIL 文件不存在（attach 一次都没写过日志）");
  failures.push("log：floatisle.log 不存在");
} else {
  const text = fs.readFileSync(logPath, "utf8");
  const stat = fs.statSync(logPath);
  const today = localDateOf(new Date().toISOString());
  const lines = text.split(/\r?\n/).filter((line) => line.includes("client attached"));
  const todayLines = lines.filter((line) => {
    const at = line.trim().split(/\s+/)[0];
    return localDateOf(at) === today;
  });
  console.log(`  size=${stat.size}B mtime=${stat.mtime.toISOString()}`);
  console.log(`  client attached 行: 全部 ${lines.length} 条，今天 ${todayLines.length} 条（今天=${today}）`);
  if (todayLines.length === 0) {
    console.log("  FAIL 今天没有 client attached（宿主可能没重启，或 attach 没走到那一步）");
    failures.push("log：今天没有 client attached 行");
  } else {
    logOk = true;
    console.log(`  原文: ${todayLines[todayLines.length - 1].trim()}`);
  }
}

// ── 计数（只证明「在尝试」，不证明「送到了」）──────────────────────────────────
console.log("stats");
console.log(
  `  eventsAttempted=${stats.eventsAttempted ?? "?"} eventsSent=${stats.eventsSent ?? "?"}` +
    ` eventsFailed=${stats.eventsFailed ?? "?"} eventsDeduped=${stats.eventsDeduped ?? "?"}`,
);
console.log(`  heartbeats=${stats.heartbeats ?? "?"} heartbeatsSent=${stats.heartbeatsSent ?? "?"} heartbeatsFailed=${stats.heartbeatsFailed ?? "?"}`);
console.log(`  lastEventError=${JSON.stringify(stats.lastEventError ?? null)}`);
if (typeof stats.eventsAttempted === "number" && (stats.eventsSent ?? 0) + (stats.eventsFailed ?? 0) !== stats.eventsAttempted) {
  failures.push("stats：eventsSent + eventsFailed ≠ eventsAttempted（账对不上）");
}
console.log("  注：浮岛 47821 接收端未就绪，heartbeatsSent=0 / eventsFailed 上涨是预期的，不算失败。");

// ── 结论 ──────────────────────────────────────────────────────────────────────
console.log("");
if (failures.length === 0) {
  console.log("RESULT 通过：新代码在跑、clients≥1、running 非空、degraded=null、今天有 attach 日志");
  console.log("EXIT 0");
  process.exit(0);
}
for (const one of failures) console.log(`FAIL ${one}`);
const code = failures.some((one) => one.startsWith("degraded") || one.startsWith("clients")) ? 6 : logOk ? 5 : 7;
console.log(`EXIT ${code}`);
process.exit(code);
