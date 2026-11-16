/**
 * 泄漏出来的 client 要能被看穿（2026-11-16，Chief 要求）：
 * 桌面宿主每次 `plugin_manager set_plugin(false→true)` 都会多挂一份 client（disable 不走 dispose），
 * 而 `clients` 这个数会一路涨到没人看得懂。这里钉住四件事：
 *   1) 一份 client 超过 `clientStaleAfterMs` 没有任何事件、手上也没有在跑的会话 → `stale: true`，
 *      `clients` 与 `clientsLive` 分开报；
 *   2) 打过 stale 会在固定日志里留一行 `client stale id=…`（只打一次，不刷屏）；
 *   3) stale **不参与审批仲裁**：票是 stale 那份提的，`/decision` 照样答得掉；
 *   4) `clientList` 超过 16 条时 `clientListOverflow: true` 并 WARN。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOG_FILE = path.join(os.tmpdir(), `floatisle-stale-${process.pid}.log`);
process.env.TASK_NOTIFY_FLOATISLE_LOG = LOG_FILE;
fs.rmSync(LOG_FILE, { force: true });

// 日志路径在模块里按环境变量决定（缓存一次），所以必须在 import 之前设好。
const { attachFloatisle, floatisleLogPath } = await import("../lib/floatisle.js");

const EVENT_PORT = 47961;
const DECISION_PORT = 47962;
const STALE_AFTER_MS = 150;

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

function readJson(port, method, urlPath, body) {
  const text = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method,
        timeout: 3000,
        ...(text === null
          ? {}
          : { headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) } }),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error(`bad json: ${raw}`));
          }
        });
      },
    );
    req.on("error", reject);
    if (text !== null) req.write(text);
    req.end();
  });
}

const status = () => readJson(DECISION_PORT, "GET", "/status");
const decide = (payload) => readJson(DECISION_PORT, "POST", "/decision", payload);

const conf = {
  floatisle: {
    enabled: true,
    eventHost: "127.0.0.1",
    eventPort: EVENT_PORT,
    decisionHost: "127.0.0.1",
    decisionPort: DECISION_PORT,
    heartbeatMs: 10_000,
    clientStaleAfterMs: STALE_AFTER_MS,
  },
};

const ctxA = fakeCtx(); // 会收到事件 → 活着
const ctxB = fakeCtx(); // 一直收不到 → 过期
const ctxC = fakeCtx(); // 一直收不到 → 过期
const bridges = [
  attachFloatisle({ ctx: ctxA, config: conf, onJump: () => true }),
  attachFloatisle({ ctx: ctxB, config: conf, onJump: () => true }),
  attachFloatisle({ ctx: ctxC, config: conf, onJump: () => true }),
];

// 收工必须把桥和假浮岛都关掉：心跳定时器和 http server 会吊住进程，`node --test` 会一直等。
after(async () => {
  for (const bridge of bridges) bridge.dispose();
  await new Promise((resolve) => island.close(resolve));
});

/** 让 A 收到一个 turn/start（模拟「这一份真能看到会话」）。 */
function fireTurnStart(ctx, sid) {
  const fn = (ctx.listeners.get("session/event") ?? [])[0];
  assert.ok(fn, "session/event 应该注册过");
  fn({ header: { id: sid, cwd: "E:/ws" } }, { type: "turn/start", data: { turn: 1 } });
}

test("持续收不到事件、手上也没有在跑会话的 client 标 stale，clients/clientsLive 分开报", async () => {
  fireTurnStart(ctxA, "sess-alive");
  await sleep(60);
  const fresh = await status();
  assert.equal(fresh.clientsLive, 3, "刚 attach 时三份都算活（attach 本身算一次活动）");

  await sleep(STALE_AFTER_MS + 150);
  const after = await status();
  assert.equal(after.clients, 3);
  assert.equal(after.clientsLive, 1, "只有收到事件的那份算活");
  const byId = new Map(after.clientList.map((one) => [one.id, one]));
  assert.equal(after.clientList.length, 3);
  const staleOnes = after.clientList.filter((one) => one.stale === true);
  assert.equal(staleOnes.length, 2, "B/C 两份应该标 stale");
  assert.ok(staleOnes.every((one) => typeof one.lastActivityAt === "string"), "stale 要带最后活动时间");
  assert.ok(after.clientList.some((one) => one.stale === false && one.runningSids.includes("sess-alive") === false) === false
    || after.clientList.every((one) => Array.isArray(one.runningSids)), "每份都要报 runningSids");
  assert.ok(byId.size === 3);
});

test("stale 会写进固定日志，且只写一次", async () => {
  const text = fs.readFileSync(floatisleLogPath(), "utf8");
  const staleLines = text.split(/\r?\n/).filter((line) => line.includes("client stale id="));
  assert.ok(staleLines.length >= 2, `至少两份 stale 各一条日志，实际 ${staleLines.length}`);
  assert.match(staleLines[0], /client stale id=\d+-\d+ since=\S+ lastActivity=/);
  // 再读一次 /status 不应该刷出新的 stale 行
  const before = fs.readFileSync(floatisleLogPath(), "utf8").split(/\r?\n/).filter((l) => l.includes("client stale id=")).length;
  await status();
  const again = fs.readFileSync(floatisleLogPath(), "utf8").split(/\r?\n/).filter((l) => l.includes("client stale id=")).length;
  assert.equal(again, before, "stale 日志不许每次 /status 都刷");
});

test("stale 不参与仲裁：票是 stale 那份提的，/decision 照样答得掉", async () => {
  const fn = (ctxB.listeners.get("approval/request") ?? [])[0];
  assert.ok(fn, "B 上应有一条 approval 监听");
  const token = "call_stale_owner_1";
  const answer = fn(
    {
      agent: { session: { header: { id: "sess-stale", cwd: "E:/ws" } } },
      toolName: "pwsh",
      callId: token,
      reason: "需要写工作区外的文件",
      displayReason: { en: "needs to write outside the workspace", "zh-CN": "要往工作区外写文件" },
    },
    () => Promise.resolve("unavailable"),
  );
  await sleep(150);

  const waiting = await status();
  const ticket = waiting.pending.find((one) => one.token === token);
  assert.ok(ticket, "票应该在 pending 里（stale 不等于摘票）");
  assert.equal(typeof ticket.clientId, "string", "票上要能看出是哪份实例提的");
  const owner = waiting.clientList.find((one) => one.id === ticket.clientId);
  assert.equal(owner?.stale, true, "提票的那份此刻确实是 stale");

  const reply = await decide({ sid: "sess-stale", decision: "allow", token });
  assert.equal(reply.ok, true, `/decision 要能命中 stale 那份的票，实际 ${JSON.stringify(reply)}`);
  assert.equal(reply.outcome, "allowed-once");
  assert.equal(await answer, "allowed-once");
});

test("clientList 超过 16 条带 clientListOverflow 并 WARN", async () => {
  const extra = [];
  for (let i = 0; i < 14; i += 1) {
    extra.push(attachFloatisle({ ctx: fakeCtx(), config: conf, onJump: () => true }));
  }
  await sleep(200);
  const one = await status();
  assert.equal(one.clients, 17, "3 + 14 = 17 份");
  assert.equal(one.clientList.length, 16, "clientList 最多列 16 条");
  assert.equal(one.clientListOverflow, true);
  assert.ok(one.clientsLive >= 1);
  const text = fs.readFileSync(floatisleLogPath(), "utf8");
  assert.ok(text.includes("clientList overflow: clients=17 > 16"), "溢出要打 WARN 原文");
  for (const bridge of extra) bridge.dispose();
});
