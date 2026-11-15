/**
 * 10 秒心跳计数：在**真进程**里 attach 4 份实例（复刻桌面宿主一个进程 4 份 apply），
 * 用真 socket 打到 47821，数 10 秒里收到几条 heartbeat。
 *
 * 用途：验证「4 份 apply 但只有一个 hub」之后，心跳流是 1 条而不是 4 条。
 * 注意别拿 `heartbeatsSent` 当判据——47821 没人听时它本来就是 0。
 *
 * 用法：node tools/measure-heartbeat.mjs [--port 47821] [--seconds 10] [--clients 4]
 */
import http from "node:http";
import { attachFloatisle } from "../lib/floatisle.js";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
}
const EVENT_PORT = Number(arg("port", "47821"));
const SECONDS = Number(arg("seconds", "10"));
const CLIENTS = Number(arg("clients", "4"));

const beats = [];
const all = [];
const island = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      /* 坏包 */
    }
    if (body !== null) {
      all.push({ at: Date.now(), body });
      if (body.type === "heartbeat") beats.push({ at: Date.now(), body });
    }
    res.writeHead(204);
    res.end();
  });
});
await new Promise((resolve, reject) => {
  island.once("error", reject);
  island.listen(EVENT_PORT, "127.0.0.1", resolve);
});

function fakeCtx() {
  const listeners = new Map();
  return {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    listeners,
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    inject() {},
  };
}

const conf = {
  floatisle: {
    enabled: true,
    eventHost: "127.0.0.1",
    eventPort: EVENT_PORT,
    decisionHost: "127.0.0.1",
    decisionPort: EVENT_PORT + 1,
    heartbeatMs: 10_000,
  },
};
const ctxs = Array.from({ length: CLIENTS }, () => fakeCtx());
const bridges = ctxs.map((ctx) => attachFloatisle({ ctx, config: conf, onJump: () => false }));

const startedAt = Date.now();
await new Promise((resolve) => setTimeout(resolve, SECONDS * 1000 + 500));
const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);

console.log(`attach 份数: ${CLIENTS}（同一个进程，共用 globalThis 上的一个 hub）`);
console.log(`监听: 127.0.0.1:${EVENT_PORT}  统计窗口: ${elapsed}s  heartbeatMs=10000`);
console.log(`收到 heartbeat: ${beats.length} 条`);
for (const beat of beats) {
  console.log(`  +${((beat.at - startedAt) / 1000).toFixed(1)}s running=${JSON.stringify(beat.body.running)}`);
}
console.log(`收到全部事件: ${all.length} 条（${all.map((one) => one.body.type).join(",") || "无"}）`);

for (const bridge of bridges) bridge.dispose();
await new Promise((resolve) => setTimeout(resolve, 100));
island.close();
process.exit(beats.length <= 2 ? 0 : 1);
