/**
 * 一个进程里 N 份 apply（2026-11-15 实测桌面宿主 4 份）→ 每份都订阅一次 `session/event`
 * 和 `approval/request`。共享 hub 只让它们共用一个端口，但**不会**自动合并重复的转发：
 *   - 同一个 turn/start 会被 emit 4 次 → 浮岛上出现 4 行一样的任务；
 *   - 同一个审批会建 4 张票 → 后建的覆盖 hub.pending，先建的永远等不到 /decision（会话挂死）。
 *
 * 这里 attach 四份实例把两个坑都钉住：
 *   1) 同一 turn/start 只送出 1 条，其余 3 条记进 stats.eventsDeduped；
 *   2) 同一审批只送出 1 条 approval + 1 条 approval/end，四份实例拿到同一个结局；
 *   3) 心跳只有一条流（四份实例不会各发一条）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { attachFloatisle } from "../lib/floatisle.js";

const EVENT_PORT = 47941;
const DECISION_PORT = 47942;

const received = [];
const island = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    try {
      received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      /* 坏包忽略 */
    }
    res.writeHead(204);
    res.end();
  });
});
await new Promise((resolve) => island.listen(EVENT_PORT, "127.0.0.1", resolve));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function status() {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: DECISION_PORT, path: "/status", method: "GET", timeout: 2000 },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function decide(body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: DECISION_PORT,
        path: "/decision",
        method: "POST",
        timeout: 3000,
        headers: { "content-type": "application/json" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

const conf = {
  floatisle: {
    enabled: true,
    eventHost: "127.0.0.1",
    eventPort: EVENT_PORT,
    decisionHost: "127.0.0.1",
    decisionPort: DECISION_PORT,
    heartbeatMs: 300,
  },
};

const FOUR = [0, 1, 2, 3].map(() => fakeCtx());
const bridges = FOUR.map((ctx) => attachFloatisle({ ctx, config: conf, onJump: () => false }));

test("四份实例：同一个 turn/start 只送出 1 条，其余计入 eventsDeduped", async () => {
  await sleep(250);
  received.length = 0;
  const session = { header: { id: "sess-fanout", cwd: "E:/ws" } };
  const event = { type: "turn/start", data: { turn: 1 } };
  for (const ctx of FOUR) {
    for (const fn of ctx.listeners.get("session/event") ?? []) fn(session, event);
  }
  await sleep(400);
  const starts = received.filter((one) => one.type === "turn/start" && one.sid === "sess-fanout");
  assert.equal(starts.length, 1, `同一 turn/start 只该送 1 条，实际 ${starts.length} 条`);
  const one = await status();
  assert.equal(one.clients, 4, "四份实例共用同一个 hub");
  assert.equal(one.stats.eventsDeduped, 3, "另外 3 条应记进 eventsDeduped");
});

test("四份实例：同一个审批只建一张票，四份拿到同一结局", async () => {
  received.length = 0;
  const request = {
    agent: { session: { header: { id: "sess-fanout", cwd: "E:/ws" } } },
    toolName: "pwsh",
    callId: "{{SECRET_3kd9mq2p}}",
    reason: "需要写工作区外的文件",
    displayReason: { en: "writes outside the workspace", "zh-CN": "要往工作区外写文件" },
  };
  const answers = FOUR.map((ctx) => {
    const fn = (ctx.listeners.get("approval/request") ?? [])[0];
    assert.ok(fn, "每份实例都应注册 approval 监听");
    return fn(request, () => Promise.resolve("unavailable"));
  });

  // 等 approval 真的送到假浮岛
  for (let i = 0; i < 60; i++) {
    await sleep(50);
    if (received.some((one) => one.type === "approval" && one.token === "{{SECRET_3kd9mq2p}}")) break;
  }
  const asks = received.filter((one) => one.type === "approval" && one.token === "{{SECRET_3kd9mq2p}}");
  assert.equal(asks.length, 1, `同一审批只该送 1 条 approval，实际 ${asks.length} 条`);

  const reply = await decide({ sid: "sess-fanout", decision: "allow", token: "{{SECRET_3kd9mq2p}}" });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.outcome, "allowed-once");

  const outcomes = await Promise.all(answers);
  assert.deepEqual(outcomes, ["allowed-once", "allowed-once", "allowed-once", "allowed-once"], "四份实例不能有一份被挂住");
  await sleep(300); // approval/end 在决定落地后才发，给假浮岛一点时间收
  const ends = received.filter((one) => one.type === "approval/end" && one.token === "{{SECRET_3kd9mq2p}}");
  assert.equal(ends.length, 1, `approval/end 也只该 1 条，实际 ${ends.length} 条`);
});

test("四份实例：心跳仍只有一条流", async () => {
  received.length = 0;
  await sleep(1000); // heartbeatMs=300，一条流约 3~4 拍；四条流会是 12~16 拍
  const beats = received.filter((one) => one.type === "heartbeat");
  assert.ok(beats.length >= 1, "应至少收到一拍心跳");
  assert.ok(beats.length <= 6, `四份实例也只该一条心跳流，实际 ${beats.length} 条`);
});

test("清理：最后一份 dispose 才拆桥", async () => {
  for (const bridge of bridges.slice(0, 3)) bridge.dispose();
  await sleep(120);
  const still = await status();
  assert.equal(still.clients, 1);
  bridges[3].dispose();
  await sleep(200);
  await assert.rejects(() => status(), /ECONNREFUSED|socket hang up|ECONNRESET/);
  island.close();
});
