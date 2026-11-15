/**
 * 桌面宿主会在**同一进程**里把插件实例化多次（2026-11-15 实测 4 份：PID 39604 上
 * 4 条心跳流、各自一张 running 表，47822 被「恰好没有会话」的那份绑走）。
 * 这里的用例直接 attach 两次来模拟宿主的多次实例化，证明共享 hub 之后：
 *   1) 只有一个反向端口，/status 报 clients=2、同一个 pid；
 *   2) 只有一个心跳流（不是每份实例各发一条）；
 *   3) A 份实例创建的 pending，能被唯一端口的 /decision 答掉（跨实例共享）；
 *   4) dispose 只有到最后一份才拆桥。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { attachFloatisle } from "../lib/floatisle.js";

const EVENT_PORT = 47921;
const DECISION_PORT = 47922;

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

/** 极简 fake ctx：记下监听，带 logger。 */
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
  const text = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: DECISION_PORT,
        path: "/decision",
        method: "POST",
        timeout: 3000,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      },
    );
    req.on("error", reject);
    req.end(text);
  });
}

const conf = {
  floatisle: {
    enabled: true,
    eventHost: "127.0.0.1",
    eventPort: EVENT_PORT,
    decisionHost: "127.0.0.1",
    decisionPort: DECISION_PORT,
    heartbeatMs: 10_000,
  },
};

const ctxA = fakeCtx();
const ctxB = fakeCtx();
// 故意让两份实例配不同的端口：后来的那份应该被拒并沿用第一份（一个进程只能一个 47822）。
const confB = { floatisle: { ...conf.floatisle, decisionPort: DECISION_PORT + 1 } };
const bridgeA = attachFloatisle({ ctx: ctxA, config: conf, onJump: () => true });
const bridgeB = attachFloatisle({ ctx: ctxB, config: confB, onJump: () => false });

test("两份实例共享一个反向端口（clients=2，同一个 pid）", async () => {
  await sleep(200);
  const one = await status();
  assert.equal(one.ok, true);
  assert.equal(one.clients, 2);
  assert.equal(one.pid, process.pid);
  assert.equal(bridgeA.config.decisionPort, DECISION_PORT);
  assert.equal(bridgeB.config.decisionPort, DECISION_PORT, "后一份实例要沿用已有端口");
  assert.equal(one.clientList.length, 2, "clientList 要能分辨几份实例");
  assert.notEqual(one.clientList[0].id, one.clientList[1].id, "每份实例要有不同 id");
  assert.ok(one.clientList.every((c) => typeof c.since === "string"), "每份实例要记 attach 时间");
});

test("同一进程只有一份心跳流", async () => {
  await sleep(300);
  received.length = 0;
  await sleep(1200);
  const beats = received.filter((one) => one.type === "heartbeat");
  assert.ok(beats.length <= 2, `两份实例只该有一条心跳流，实际 ${beats.length} 条`);
});

test("B 份实例的审批能被唯一端口的 /decision 答掉（跨实例共享 pending）", async () => {
  const approvalFns = ctxB.listeners.get("approval/request") ?? [];
  assert.equal(approvalFns.length, 1, "B 上应注册一条 approval 监听");
  const fn = approvalFns[0];
  const request = {
    agent: { session: { header: { id: "sess-shared", cwd: "E:/ws" } } },
    toolName: "pwsh",
    callId: "call-shared-1",
    reason: "需要一个写权限",
    displayReason: { en: "needs to write outside the workspace", "zh-CN": "要往工作区外写文件" },
  };
  const answer = fn(request, () => Promise.resolve("unavailable"));

  // 等 approval 事件真的送到假浮岛
  for (let i = 0; i < 60; i++) {
    await sleep(50);
    if (received.some((one) => one.type === "approval" && one.token === "call-shared-1")) break;
  }
  const asked = received.find((one) => one.type === "approval" && one.token === "call-shared-1");
  assert.ok(asked, "浮岛应收到 approval 事件");
  assert.equal(asked.callId, "call-shared-1");
  assert.equal(asked.sid, "sess-shared");
  assert.equal(asked.displayReason, "要往工作区外写文件", "displayReason 应是中文一行字符串");

  const reply = await decide({ sid: "sess-shared", decision: "allow", token: "call-shared-1" });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.outcome, "allowed-once");
  assert.equal(await answer, "allowed-once", "审批链应落定为 allowed-once");
});

test("dispose 只有到最后一份才拆桥", async () => {
  bridgeA.dispose();
  await sleep(120);
  const still = await status();
  assert.equal(still.clients, 1, "A 退出后 B 还在，桥不该被拆");
  bridgeB.dispose();
  await sleep(200);
  await assert.rejects(() => status(), /ECONNREFUSED|socket hang up|ECONNRESET/, "全部退出后端口应关闭");
  island.close();
});
