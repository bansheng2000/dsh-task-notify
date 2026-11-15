#!/usr/bin/env node
/*
 * 重启后验活：判断内存里跑的是不是新代码，并贴 recent[0] 的原始报文。
 *
 * 用法：node tools/postrestart-check.mjs [--expect-port 47822]
 *   exit 0 = 新代码生效（/status 里有 recent 字段）
 *   exit 2 = 端口不通（宿主没起来 / 插件没激活）
 *   exit 3 = 端口通、但是旧版（没有 recent 字段）→ 宿主没重载
 *
 * 判据（2026-11-15 实测得出，别改成语义猜法）：
 *   旧版 /status = { ok, running, pending, stats }
 *   新版 /status = { ok, running, pending, recent, stats }
 * 用字段存在与否判断，比「applied」「已生效」这类自述硬。
 */
import http from "node:http";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--expect-port");
const port = portArg >= 0 ? Number(argv[portArg + 1]) : 47822;

function get(path) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "GET", timeout: 3000 },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => resolve({ status: 0, error: String(error.message ?? error) }));
    req.end();
  });
}

const res = await get("/status");
if (res.status === 0) {
  console.log(`FAIL 127.0.0.1:${port}/status 不通：${res.error}`);
  process.exit(2);
}

let data;
try {
  data = JSON.parse(res.body);
} catch {
  console.log(`FAIL /status 不是 JSON：${res.body.slice(0, 200)}`);
  process.exit(2);
}

const hasRecent = Object.hasOwn(data, "recent");
console.log(`version-probe: recent=${hasRecent} (旧版 false / 新版 true)`);
console.log(
  `stats: eventsSent=${data.stats?.eventsSent} eventsFailed=${data.stats?.eventsFailed} heartbeats=${data.stats?.heartbeats} approvals=${data.stats?.approvals} decisions=${data.stats?.decisions} listenError=${JSON.stringify(data.stats?.listenError)}`,
);
console.log(`running: ${JSON.stringify(data.running ?? [])}`);
console.log(`pending: ${JSON.stringify(data.pending ?? [])}`);

if (!hasRecent) {
  console.log("RESULT 旧版在跑 —— 宿主没重载，需要真正重启 DSH 本体");
  process.exit(3);
}

const recent = Array.isArray(data.recent) ? data.recent : [];
if (recent.length === 0) {
  console.log("RESULT 新代码生效，但 recent 为空（重启后还没有非心跳事件）");
  process.exit(0);
}
const first = recent[0];
console.log(`recent[0].at = ${first.at}`);
console.log(`recent[0].event = ${JSON.stringify(first.event)}`);
const approval = recent.find((one) => one.event?.type === "approval");
if (approval) console.log(`recent 里有 approval：${JSON.stringify(approval.event)}`);
console.log("RESULT 新代码生效");
