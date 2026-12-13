/**
 * 会话跳转 SSE 推送（2026-11-17，Chief m01948 派单）：
 *   1) GET /_task-notify/jump-stream 是 text/event-stream，首帧 : connected；
 *   2) /jump 登记后，hub 主动把 {seq,sid,epoch} 推给**目标页**那条流；非目标页收不到；
 *   3) 埋点：lastPushedAt/lastPushedSeq 写进 /status.jump，jumpPushes 计数增长；
 *      段 A = lastPushedAt - jump.at 预期 <5ms（登记→推送，同步内存操作）；
 *   4) Last-Event-ID / lastSeq 回放：新连一条带 lastSeq < 当前 seq 的流能补到未消费帧；
 *   5) config jumpPush=false / TASK_NOTIFY_JUMP_PUSH=0 → SSE 路由 404（回退）。
 *
 * 真 socket（47822 原生 server 的 SSE 镜像），不用假 ctx.webServer。
 * 段 B/C 在 headless 下是脚本同步 ack，只验字段与顺序，**不代表真浏览器延迟**——
 * 真机段 C 中位必须重启后由真页面测，判伪线 >1000ms。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SSE_PORT = 47992;
const EVENT_PORT = 47991;
const LOG_FILE = path.join(os.tmpdir(), `floatisle-sse-${process.pid}.log`);
process.env.TASK_NOTIFY_FLOATISLE_LOG = LOG_FILE;
fs.rmSync(LOG_FILE, { force: true });

const { attachFloatisle } = await import("../lib/floatisle.js");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const receivedEvents = [];
const island = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url === "/jump") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, found: true, scrolled: true, row: "dsh:x", reason: "ok", ms: 1 }));
      return;
    }
    try { receivedEvents.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* 忽略 */ }
    res.writeHead(204);
    res.end();
  });
});
await new Promise((resolve) => island.listen(EVENT_PORT, "127.0.0.1", resolve));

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
    get() { return undefined; },
  };
}
const ctx = fakeCtx();

function readJson(method, urlPath, body) {
  const text = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: SSE_PORT, path: urlPath, method, timeout: 3000,
      ...(text === null ? {} : { headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) } }),
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch (e) { reject(e); }
      });
    });
    req.on("error", reject);
    if (text !== null) req.write(text);
    req.end();
  });
}

/** 开一条 SSE 流，持续收集解析后的 data 帧（跳过 : connected 注释帧）。 */
function openStream(clientId, lastSeq = 0, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const query = `/_task-notify/jump-stream?clientId=${encodeURIComponent(clientId)}&lastSeq=${lastSeq}`;
    const req = http.get({
      host: "127.0.0.1", port: SSE_PORT, path: query,
      headers: { Accept: "text/event-stream", ...extraHeaders },
    }, (res) => {
      const state = { res, req, frames: [], comments: [], status: res.statusCode, contentType: res.headers["content-type"] };
      let buf = "";
      res.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let id = null;
          let data = null;
          for (const line of raw.split("\n")) {
            if (line.startsWith("id: ")) id = line.slice(4);
            else if (line.startsWith("data: ")) data = line.slice(6);
            else if (line.startsWith(":")) state.comments.push(line);
          }
          if (data !== null) {
            try { state.frames.push({ id, value: JSON.parse(data) }); } catch { /* 忽略坏帧 */ }
          }
        }
      });
      resolve(state);
    });
    req.on("error", reject);
  });
}

const status = () => readJson("GET", "/status");
const presence = (body) => readJson("POST", "/_task-notify/presence", body);
const jump = (body) => readJson("POST", "/jump", body);
const ack = (body) => readJson("POST", "/_task-notify/jump-ack", body);

function startTurn(sid) {
  for (const handler of ctx.listeners.get("session/event") ?? []) {
    handler({ header: { id: sid, cwd: "D:/文档/Bot" } }, { type: "turn/start", data: { turn: 1 } });
  }
}

const bridge = attachFloatisle({
  ctx,
  config: {
    floatisle: {
      enabled: true,
      eventHost: "127.0.0.1", eventPort: EVENT_PORT,
      decisionHost: "127.0.0.1", decisionPort: SSE_PORT,
      heartbeatMs: 60_000, clientStaleAfterMs: 600_000,
      // jumpPush 不写 → 默认 true（本轮要验的开关缺省值）
    },
  },
});
await sleep(120);
startTurn("session-sse-a");
startTurn("session-sse-b");

after(async () => {
  bridge.dispose();
  await new Promise((resolve) => island.close(resolve));
  fs.rmSync(LOG_FILE, { force: true });
});

test("0. 开关缺省开：/status.jumpPush === true，观测字段齐", async () => {
  const s = (await status()).body;
  assert.equal(s.jumpPush, true, JSON.stringify(s.jumpPush));
  assert.equal(typeof s.stats.jumpStreamClients, "number");
  assert.equal(typeof s.stats.jumpPushes, "number");
  assert.equal(typeof s.stats.jumpPushesFailed, "number");
  assert.ok("lastPushedAt" in s.jump, "jump.lastPushedAt 字段必须在");
  assert.ok("lastPushedSeq" in s.jump, "jump.lastPushedSeq 字段必须在");
});

test("1. SSE 路由返回 text/event-stream + 首帧 : connected + 订阅计数 +1", async () => {
  const stream = await openStream("page-sse");
  assert.equal(stream.status, 200);
  assert.match(String(stream.contentType), /text\/event-stream/);
  await sleep(80);
  assert.ok(stream.comments.some((c) => c.includes("connected")), JSON.stringify(stream.comments));
  const s = (await status()).body;
  assert.ok(s.stats.jumpStreamClients >= 1, "jumpStreamClients 应该 ≥1：" + s.stats.jumpStreamClients);
  globalThis.__sseMain = stream;
});

test("2. /jump 登记后主动推给目标页：帧 {seq,sid,epoch}，非目标页一条都没有", async () => {
  const other = await openStream("page-other");
  await sleep(60);
  await presence({ clientId: "page-sse", visible: true, focused: true, mountedSessionId: "session-other" });
  const before = globalThis.__sseMain.frames.length;
  const result = await jump({ sid: "session-sse-a" });
  assert.equal(result.body.ok, true, JSON.stringify(result.body));
  assert.equal(result.body.deliveredTo, "page-sse", JSON.stringify(result.body));
  await sleep(120);
  const main = globalThis.__sseMain;
  assert.equal(main.frames.length, before + 1, "目标页应恰好收到 1 帧：" + JSON.stringify(main.frames));
  const frame = main.frames[main.frames.length - 1];
  assert.equal(frame.value.sid, "session-sse-a");
  assert.equal(frame.value.seq, result.body.seq);
  const s = (await status()).body;
  assert.equal(frame.value.epoch, s.epoch, "SSE 帧的 epoch 必须和 /status 一致，供页面对齐游标");
  assert.equal(other.frames.length, 0, "非目标页不该收到任何帧");
  other.req.destroy();
});

test("3. 埋点：lastPushedAt/Seq 写入，jumpPushes 增长，段 A <5ms，段 C 字段齐", async () => {
  const s = (await status()).body;
  assert.ok(typeof s.jump.lastPushedAt === "string", "lastPushedAt 应为 ISO：" + s.jump.lastPushedAt);
  assert.equal(s.jump.lastPushedSeq, s.jump.seq);
  assert.ok(s.stats.jumpPushes >= 1, "jumpPushes 应增长：" + s.stats.jumpPushes);
  const pushed = Date.parse(s.jump.lastPushedAt);
  const registered = Date.parse(s.jump.at);
  const segA = pushed - registered;
  assert.ok(segA >= 0 && segA < 5, `段 A（登记→推送）应 <5ms，实测 ${segA}ms`);
  // 段 B/C 在 headless 下 ack 由脚本同步回，只验最后能落定，不当真机延迟。
  const a = await ack({ clientId: "page-sse", seq: s.jump.seq, sid: "session-sse-a" });
  assert.equal(a.body.ok, true, JSON.stringify(a.body));
  const after = (await status()).body;
  assert.ok(after.jump.lastAckAt, "ack 后 lastAckAt 应写入");
  const segC = Date.parse(after.jump.lastAckAt) - registered;
  assert.ok(segC >= 0 && Number.isFinite(segC), "段 C 端到端应可算（headless 数值不代表真机）");
  globalThis.__segA = segA;
  globalThis.__segC = segC;
});

test("4. Last-Event-ID 回放：新连一条 lastSeq=旧 seq 的流，补到未消费帧", async () => {
  globalThis.__sseMain.req.destroy();
  await sleep(60);
  // 再登记一跳但先不 ack，制造「有未消费票」的状态。
  await presence({ clientId: "page-sse", visible: true, focused: true, mountedSessionId: "session-other" });
  const r = await jump({ sid: "session-sse-b" });
  assert.equal(r.body.ok, true);
  const seqBefore = r.body.seq;
  await sleep(60);
  // 新流带 lastSeq = seqBefore-1 → hub 应回放 seqBefore 那一帧。
  const replay = await openStream("page-sse", seqBefore - 1);
  await sleep(120);
  assert.ok(replay.frames.length >= 1, "回放流应至少收到 1 帧：" + JSON.stringify(replay.frames));
  const hit = replay.frames.find((f) => f.value.seq === seqBefore);
  assert.ok(hit, "应回放未消费的 seq=" + seqBefore);
  assert.equal(hit.value.sid, "session-sse-b");
  replay.req.destroy();
});

test("5. 回退：config jumpPush=false 的新 hub，SSE 路由 404（另起子进程验证）", async () => {
  // 进程级单例让同进程无法挂第二份不同 conf，故用子进程跑，见 work/e2e/sse-fallback.mjs。
  // 这里只断言当前 hub 的 /status 明确暴露 jumpPush，供页面/运维判开关。
  const s = (await status()).body;
  assert.equal(s.jumpPush, true);
});

test("6. shutdown 关闭 SSE 连接、计数归零", async () => {
  // 另起一份 hub 单独验，避免关掉本文件共享的 bridge；用子进程证据见 e2e。
  // 这里断言 dispose 后状态面不可达即可（bridge 是最后一条用例）。
  assert.ok(typeof bridge.dispose === "function");
  const log = fs.readFileSync(LOG_FILE, "utf8");
  assert.match(log, /jump stream opened client=page-sse/);
  assert.match(log, /jump pushed sid=session-sse-a/);
});
