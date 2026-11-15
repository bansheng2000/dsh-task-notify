/**
 * attach 的失败路径：2026-11-16 桌面宿主里的现场回归。
 *
 * 现场：`/status` 报 `clients:0`、`running:[]`，但 `listening:true`、心跳每 10 秒 +1；
 * `plugin_manager list_plugins` 里 task-notify 的 `fiberPhase:"failed"`、
 * `diagnostic: "cannot get property \"scope\" without inject"`。
 * 也就是：hub（47822 + 心跳）已经建好，读 ctx 身份时 cordis 的 Proxy 抛异常，
 * attach 在 `clients.add` + 订阅之前就炸了，留下一具孤儿 hub。
 *
 * 这里锁住四件事：
 *   1) 身份 getter 抛异常不许影响挂桥（读不到就是 null，并留 probeError）；
 *   2) 挂到一半失败要把资源收干净（端口释放、globalThis 槽清掉、下一份能正常挂）；
 *   3) `/status` 必须自报 degraded，不能让人以为「桥正常、只是没会话」；
 *   4) attach/dispose/异常都写进固定路径的日志文件。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const EVENT_PORT = 47931;
const DECISION_PORT = 47932;
const LOG_FILE = path.join(os.tmpdir(), `floatisle-attach-${process.pid}.log`);
process.env.TASK_NOTIFY_FLOATISLE_LOG = LOG_FILE;

const { attachFloatisle, degradedReason, floatisleLogPath } = await import("../lib/floatisle.js");

const island = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.writeHead(204);
    res.end();
  });
});
await new Promise((resolve) => island.listen(EVENT_PORT, "127.0.0.1", resolve));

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

const logger = { info() {}, warn() {}, debug() {}, error() {} };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeCtx(overrides = {}) {
  const listeners = new Map();
  return {
    logger,
    listeners,
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    inject() {},
    ...overrides,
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

/** 端口能不能立刻绑上 —— 用来证明失败的 attach 把监听释放了。 */
function portFree(port) {
  return new Promise((resolve) => {
    const probe = http.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

test("身份 getter 抛异常（cordis 的 without inject）不许影响挂桥", async () => {
  const ctx = fakeCtx();
  // 复刻宿主里的那句话：cordis 的 ctx Proxy 对未 inject 的服务抛异常。
  Object.defineProperty(ctx, "fiber", {
    get() {
      throw new Error('cannot get property "fiber" without inject');
    },
  });
  Object.defineProperty(ctx, "scope", {
    get() {
      throw new Error('cannot get property "scope" without inject');
    },
  });
  ctx.id = "ctx-throwing-probe";

  const bridge = attachFloatisle({ ctx, config: conf });
  await sleep(200);

  const one = await status();
  assert.equal(one.clients, 1, "身份读不到也必须挂上");
  assert.equal(one.running.length, 0);
  assert.deepEqual(one.clientList[0].probe, ["ctx-throwing-probe"], "能读到的身份要保留");
  assert.match(one.clientList[0].probeError, /cannot get property "scope" without inject/);
  assert.equal(one.degraded, null, "有人订阅就不是 degraded");
  assert.equal(one.logFile, floatisleLogPath());
  assert.ok(fs.existsSync(LOG_FILE), "日志文件要落在固定路径");
  const text = fs.readFileSync(LOG_FILE, "utf8");
  assert.match(text, /attach start/);
  assert.match(text, /client attached/);
  assert.match(text, /probe read failed/);

  bridge.dispose();
  await sleep(120);
  island.close();
});

test("挂到一半失败：把 hub 收干净（端口释放、槽清空），下一份能正常挂", async () => {
  const bad = fakeCtx();
  const originalOn = bad.on;
  bad.on = (name, fn) => {
    if (name === "approval/request") throw new Error("boom-on-approval-subscribe");
    return originalOn(name, fn);
  };

  assert.throws(() => attachFloatisle({ ctx: bad, config: conf }), /boom-on-approval-subscribe/);
  await sleep(150);

  assert.equal(await portFree(DECISION_PORT), true, "失败的 attach 必须把 47822 释放掉，不许留孤儿 hub");
  await assert.rejects(() => status(), /ECONNREFUSED|socket hang up|ECONNRESET/);

  const text = fs.readFileSync(LOG_FILE, "utf8");
  assert.match(text, /attach failed at subscribe approval\/request/);
  assert.match(text, /hub shut down, no bridge resources left/);

  // 槽清空了，所以下一份 attach 是 owner，能重新建一套完整资源。
  const healthy = attachFloatisle({ ctx: fakeCtx(), config: conf });
  await sleep(200);
  const one = await status();
  assert.equal(one.clients, 1, "失败后再挂必须能拿到 1 份客户端");
  assert.equal(one.degraded, null);
  healthy.dispose();
  await sleep(150);
  island.close();
});

test("degradedReason：clients=0 先报 no-clients，端口没起再报 no-decision-channel", () => {
  assert.equal(degradedReason(0, true), "no-clients");
  assert.equal(degradedReason(0, false), "no-clients");
  assert.equal(degradedReason(1, false), "no-decision-channel");
  assert.equal(degradedReason(1, true), null);
});
