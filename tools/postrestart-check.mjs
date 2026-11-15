#!/usr/bin/env node
/*
 * 重启后验活：判断内存里跑的是不是新代码，并贴 recent[0] 的原始报文。
 *
 * 用法：node tools/postrestart-check.mjs [--expect-port 47822]
 *   exit 0 = 新代码生效（/status 里有 recent 字段）
 *   exit 2 = 端口不通（宿主没起来 / 插件没激活）
 *   exit 3 = 端口通、但是旧版（没有 recent 字段）→ 宿主没重载
 * 脚本最后会自己打一行 `EXIT n`：别用 `| tail` 之类去包它，管道会吃掉 $?。
 *
 * 判据（2026-11-15 实测得出，别改成语义猜法）：
 *   旧版 /status = { ok, running, pending, stats }
 *   新版 /status = { ok, running, pending, recent, stats }
 *
 * 计数口径（新版）：
 *   eventsAttempted = 发起数；eventsSent = 送达（200/204）数；eventsFailed = 失败数
 *   lastEventAt = 最近一次**送达**时间；lastEventAttemptAt = 最近一次发起时间
 *   heartbeats = 心跳拍数；heartbeatsSent/Failed = 其中的送达/失败
 */
import http from "node:http";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--expect-port");
const port = portArg >= 0 ? Number(argv[portArg + 1]) : 47822;
// 想验「running 以真实运行态为准」：在本会话正在跑的时候带上本会话 sid，
// 看它到底在不在 running 里（不在 = 心跳里的运行态是假的）。
const runningArg = argv.indexOf("--expect-running");
const expectRunning = runningArg >= 0 ? String(argv[runningArg + 1] ?? "") : "";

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

function finish(code) {
  console.log(`EXIT ${code}`);
  process.exit(code);
}

const res = await get("/status");
if (res.status === 0) {
  console.log(`FAIL 127.0.0.1:${port}/status 不通：${res.error}`);
  finish(2);
}

let data;
try {
  data = JSON.parse(res.body);
} catch {
  console.log(`FAIL /status 不是 JSON：${res.body.slice(0, 200)}`);
  finish(2);
}

const s = data.stats ?? {};
const hasRecent = Object.hasOwn(data, "recent");
console.log(`version-probe: recent=${hasRecent} (旧版 false / 新版 true)`);
console.log(
  `stats: attempted=${s.eventsAttempted} sent=${s.eventsSent} failed=${s.eventsFailed} heartbeats=${s.heartbeats} hbSent=${s.heartbeatsSent} hbFailed=${s.heartbeatsFailed} approvals=${s.approvals} decisions=${s.decisions} listenError=${JSON.stringify(s.listenError)}`,
);
console.log(`lastEventAt(delivered)=${s.lastEventAt} lastEventAttemptAt=${s.lastEventAttemptAt}`);
console.log(`running: ${JSON.stringify(data.running ?? [])}`);
console.log(`pending: ${JSON.stringify(data.pending ?? [])}`);
console.log(`clients: ${data.clients ?? "(旧版没有)"} pid: ${data.pid ?? "-"} epoch: ${data.epoch ?? "-"}`);
if (Array.isArray(data.clientList)) {
  for (const one of data.clientList) console.log(`  client ${one.id} since=${one.since} ws=${JSON.stringify(one.ws)} probe=${JSON.stringify(one.probe)}`);
  if (data.clients > 1) console.log("NOTE 这个进程里有 >1 份实例：单例会把它们收成一条心跳流，但根因未定论，看上面 ws/probe 判定");
}

if (typeof s.eventsAttempted === "number") {
  const sum = (s.eventsSent ?? 0) + (s.eventsFailed ?? 0);
  console.log(
    sum === s.eventsAttempted
      ? `账对得上：sent ${s.eventsSent} + failed ${s.eventsFailed} = attempted ${s.eventsAttempted}`
      : `账对不上：sent ${s.eventsSent} + failed ${s.eventsFailed} = ${sum} ≠ attempted ${s.eventsAttempted}`,
  );
} else {
  console.log("无 eventsAttempted 字段（旧版只给 sent/failed，sent 在那版里含失败，不能对账）");
}

// 送达冻住但还在发起 = 浮岛没在听，不是插件停了。
const deliveredAge = s.lastEventAt ? Date.now() - Date.parse(s.lastEventAt) : null;
const attemptAge = s.lastEventAttemptAt ? Date.now() - Date.parse(s.lastEventAttemptAt) : null;
if (attemptAge !== null && attemptAge < 30_000 && deliveredAge !== null && deliveredAge > 30_000) {
  console.log(
    `诊断：最近一次发起在 ${(attemptAge / 1000).toFixed(0)}s 前、最近一次送达在 ${(deliveredAge / 1000).toFixed(0)}s 前 —— 心跳在重试但送不出去，浮岛多半没在听 47821（lastEventError=${JSON.stringify(s.lastEventError)}）`,
  );
}

if (!hasRecent) {
  console.log("RESULT 旧版在跑 —— 宿主没重载，需要真正重启 DSH 本体");
  finish(3);
}

const recent = Array.isArray(data.recent) ? data.recent : [];
if (expectRunning !== "") {
  const list = Array.isArray(data.running) ? data.running : [];
  if (!list.includes(expectRunning)) {
    console.log(`FAIL --expect-running ${expectRunning} 不在 running 里：running=${JSON.stringify(list)}`);
    console.log("RESULT 新代码在跑，但这条正在执行的会话没进 running —— 运行态失真，得查");
    finish(4);
  }
  console.log(`OK --expect-running ${expectRunning} 在 running 里`);
}
if (recent.length === 0) {
  console.log("RESULT 新代码生效，但 recent 为空（重启后还没有非心跳事件）");
  finish(0);
}
const first = recent[0];
console.log(`recent[0].at = ${first.at}`);
console.log(`recent[0].event = ${JSON.stringify(first.event)}`);
const approval = recent.find((one) => one.event?.type === "approval");
if (approval) console.log(`recent 里有 approval：${JSON.stringify(approval.event)}`);
console.log("RESULT 新代码生效");
finish(0);
