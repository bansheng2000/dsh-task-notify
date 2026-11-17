/**
 * 浮岛 F2 的硬要求（2026-11-16，Chief 转述）：
 *   「点了没跳」不许再靠 `ok:true` 猜 —— 服务端必须知道**该投给哪一页**，
 *   并且能证明「真切了」。
 *
 * 这里钉住五件事：
 *   1) presence 上报 → `GET /_task-notify/mounted` 每页一条，永不合并；
 *   2) 定向投递：visible 优先（focused 更优），非目标页面轮询拿到 `forYou:false`、`sid:null`；
 *   3) 目标页 `jump-ack` 之后 `jumpsApplied` 才 +1（`deliveredTo` 不是「切了」）；
 *   4) 没有任何页面 → `error:"no-page"`，不许回假 ok；
 *   5) sid 的两种失败分开：`not-found`（DSH 真没有）/ `not-yet-seen`（问不到 DSH）；
 *      历史会话走 `ctx.sessions` 也能跳（`resolvedVia:"sessions"`）。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOG_FILE = path.join(os.tmpdir(), `floatisle-presence-${process.pid}.log`);
process.env.TASK_NOTIFY_FLOATISLE_LOG = LOG_FILE;
fs.rmSync(LOG_FILE, { force: true });

const { attachFloatisle } = await import("../lib/floatisle.js");

const EVENT_PORT = 47981;
const DECISION_PORT = 47982;
const HISTORY_SID = "session-history-only";
const BROKEN_SID = "session-store-throws";

const received = [];
/** 47821 的 /jump 回什么，由用例切换：真实浮岛 0.2 回 {ok,found,scrolled,reason,row,ms}。 */
let islandJumpReply = { status: 404, body: { ok: false, reason: "Only POST is accepted here." } };
const islandJumps = [];
const island = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let parsed = null;
    try {
      parsed = raw === "" ? null : JSON.parse(raw);
    } catch {
      /* 坏包忽略 */
    }
    if (req.url === "/jump") {
      islandJumps.push(parsed);
      res.writeHead(islandJumpReply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(islandJumpReply.body));
      return;
    }
    if (parsed !== null) received.push(parsed);
    res.writeHead(204);
    res.end();
  });
});
await new Promise((resolve) => island.listen(EVENT_PORT, "127.0.0.1", resolve));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 会话库替身：历史会话（插件没订阅到）在，其它一律「没有」。 */
function fakeStore() {
  return {
    get(id) {
      if (id === BROKEN_SID) throw new Error("store exploded");
      return id === HISTORY_SID ? { id } : undefined;
    },
    list() {
      return [{ id: HISTORY_SID }];
    },
  };
}

function fakeCtx() {
  const listeners = new Map();
  const store = fakeStore();
  return {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    listeners,
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    inject() {},
    get(name) {
      if (name === "sessions") return store;
      return undefined;
    },
  };
}

const ctx = fakeCtx();

function readJson(method, urlPath, body) {
  const text = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: DECISION_PORT,
        path: urlPath,
        method,
        timeout: 3000,
        ...(text === null ? {} : { headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) } }),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    if (text !== null) req.write(text);
    req.end();
  });
}

const presence = (body) => readJson("POST", "/_task-notify/presence", body);
const mounted = () => readJson("GET", "/_task-notify/mounted");
const jump = (body) => readJson("POST", "/jump", body);
const poll = (clientId) => readJson("GET", `/_task-notify/jump?clientId=${encodeURIComponent(clientId)}`);
const ack = (body) => readJson("POST", "/_task-notify/jump-ack", body);

/** 让 hub 认识 session-1（模拟一次真 turn/start，这样 knownSids 里才有它）。 */
function startTurn(sid) {
  const handlers = ctx.listeners.get("session/event") ?? [];
  for (const handler of handlers) handler({ header: { id: sid, cwd: "D:/文档/Bot" } }, { type: "turn/start", data: { turn: 1 } });
}

const bridge = attachFloatisle({
  ctx,
  config: {
    floatisle: {
      enabled: true,
      eventHost: "127.0.0.1",
      eventPort: EVENT_PORT,
      decisionHost: "127.0.0.1",
      decisionPort: DECISION_PORT,
      heartbeatMs: 60_000,
      clientStaleAfterMs: 600_000,
    },
  },
});
await sleep(120);
// 真宿主里 sid 总是先由一次 turn/start 进 knownSids；这里手动补上，后面才测得到 jump。
startTurn("session-1");

after(async () => {
  bridge.dispose();
  await new Promise((resolve) => island.close(resolve));
  fs.rmSync(LOG_FILE, { force: true });
});

test("没有任何页面时 → no-page，不许回假 ok", async () => {
  const result = await jump({ sid: "session-1" });
  assert.equal(result.body.ok, false, JSON.stringify(result.body));
  assert.equal(result.body.error, "no-page");
  assert.equal(result.body.deliveredTo, null);
});

test("presence 上报：每一页一条，不合并；挂载为 null 也算一条", async () => {
  const a = await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-1", reportedAt: "2026-11-16T15:00:00.000Z" });
  assert.equal(a.body.ok, true, JSON.stringify(a.body));
  const b = await presence({ clientId: "page-b", visible: false, focused: false, mountedSessionId: null });
  assert.equal(b.body.ok, true, JSON.stringify(b.body));

  const view = await mounted();
  assert.equal(view.body.ok, true);
  assert.equal(view.body.count, 2, JSON.stringify(view.body));
  assert.ok(Array.isArray(view.body.clients));
  const byId = new Map(view.body.clients.map((one) => [one.clientId, one]));
  assert.equal(byId.get("page-a").mountedSessionId, "session-1");
  assert.equal(byId.get("page-b").mountedSessionId, null);
  assert.equal(byId.get("page-b").visible, false);
  assert.equal(byId.get("page-a").stale, false);
  // 时间格式必须统一成 ISO：这条报文里 ts/receivedAt 一个 ISO 一个毫秒数会让浮岛只能猜。
  assert.match(byId.get("page-a").receivedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(typeof byId.get("page-a").ageMs, "number");
  assert.ok(byId.get("page-a").ageMs >= 0);
});

test("presence 只接受合法形状：脏 key 一律拒", async () => {
  assert.equal((await presence({ clientId: "", visible: true, focused: true, mountedSessionId: null })).body.ok, false);
  assert.equal((await presence({ clientId: "page-x", visible: "yes", focused: true, mountedSessionId: null })).body.ok, false);
  assert.equal((await presence({ clientId: "page-x", visible: true, focused: true, mountedSessionId: 42 })).body.ok, false);
});

test("presence 变化才进 /event（周期上报不刷屏）", async () => {
  const before = received.filter((one) => one.type === "presence").length;
  await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-1" });
  await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-1" });
  await sleep(80);
  const after1 = received.filter((one) => one.type === "presence").length;
  assert.equal(after1, before, "内容没变就不该再发 presence 事件");
  await presence({ clientId: "page-a", visible: false, focused: false, mountedSessionId: "session-1" });
  await sleep(80);
  const after2 = received.filter((one) => one.type === "presence").length;
  assert.equal(after2, before + 1, "变了要发一条");
});

test("定向投递：跳转只投给可见那页，非目标页面拿到 forYou:false", async () => {
  await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-other" });
  await presence({ clientId: "page-b", visible: true, focused: false, mountedSessionId: null });
  // 让 page-b 重新变最新，证明「选的是 visible+focused，不是最新」
  await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-other" });

  const result = await jump({ sid: "session-1" });
  assert.equal(result.body.ok, true, JSON.stringify(result.body));
  assert.equal(result.body.deliveredTo, "page-a", JSON.stringify(result.body));
  assert.equal(result.body.queued, false);
  assert.equal(result.body.resolvedVia, "events");

  const other = await poll("page-b");
  assert.equal(other.body.forYou, false);
  assert.equal(other.body.sid, null);

  const mine = await poll("page-a");
  assert.equal(mine.body.forYou, true);
  assert.equal(mine.body.sid, "session-1");
  assert.equal(mine.body.seq, result.body.seq);

  const applied = await ack({ clientId: "page-a", seq: mine.body.seq, sid: "session-1" });
  assert.equal(applied.body.ok, true, JSON.stringify(applied.body));
  assert.equal(applied.body.jumpsApplied, 1);

  // 重复回执不许再 +1
  const again = await ack({ clientId: "page-a", seq: mine.body.seq, sid: "session-1" });
  assert.equal(again.body.ok, false);
  assert.equal(again.body.error, "stale");

  const status = await readJson("GET", "/status");
  assert.equal(status.body.stats.jumpsApplied, 1);
  assert.equal(status.body.jump.sid, null, "确认过就清空，别让同一页重复消费");
});

test("回执必须来自目标页：冒充别人不算", async () => {
  await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-other" });
  const result = await jump({ sid: "session-1" });
  assert.equal(result.body.deliveredTo, "page-a");
  const forged = await ack({ clientId: "page-b", seq: result.body.seq, sid: "session-1" });
  assert.equal(forged.body.ok, false);
  assert.equal(forged.body.error, "not-target");
});

test("没有 visible 页面就退到 focused；一个都没有才报 no-page", async () => {
  // 全都不 visible / 不 focused
  await presence({ clientId: "page-a", visible: false, focused: false, mountedSessionId: "session-other" });
  await presence({ clientId: "page-b", visible: false, focused: false, mountedSessionId: null });
  const queued = await jump({ sid: "session-1" });
  assert.equal(queued.body.ok, true, JSON.stringify(queued.body));
  assert.equal(queued.body.deliveredTo, null);
  assert.equal(queued.body.queued, true, "有页面但都不合适 → 排队，不是切了");

  // 只剩 focused 的一页：投它
  await presence({ clientId: "page-a", visible: false, focused: true, mountedSessionId: "session-other" });
  const focused = await jump({ sid: "session-1" });
  assert.equal(focused.body.deliveredTo, "page-a", JSON.stringify(focused.body));
});

test("跳到页面已经挂着的会话：直接判 already-mounted 并写 lastAckAt，不许排队", async () => {
  // 真机踩过（2026-11-17 06:24，pid 30468）：页面 mounted 就是目标 sid 时，pickTarget 排除它
  // → queued，认领处又排除同 sid 的页面 → 30 秒 TTL 静默清掉，调用方永远等不到 ack。
  await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-1" });
  const before = (await readJson("GET", "/status")).body.stats.jumpsApplied;
  const same = await jump({ sid: "session-1" });
  assert.equal(same.body.ok, true, JSON.stringify(same.body));
  assert.equal(same.body.deliveredTo, "page-a", "已经挂着这条 sid 的页面就是落地目标");
  assert.equal(same.body.reason, "already-mounted");
  assert.equal(same.body.queued, false);
  assert.equal(typeof same.body.deliveredAt, "string");

  const status = await readJson("GET", "/status");
  assert.equal(status.body.stats.jumpsApplied, before + 1, "already-mounted 也算落地，applied 要涨");
  assert.notEqual(status.body.jump.lastAckAt, null, "lastAckAt 必须写，不能留 null");
  assert.equal(status.body.jump.lastReason, "already-mounted");
  assert.equal(status.body.jump.sid, null, "already-mounted 不进队列");
});

test("负向：把 already-mounted 分支关掉（变异），必须回到 queued:true / deliveredTo:null", async () => {
  await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-1" });
  process.env.TASK_NOTIFY_DISABLE_ALREADY_MOUNTED = "1";
  try {
    const mutated = await jump({ sid: "session-1" });
    assert.equal(mutated.body.deliveredTo, null, "关掉分支后不该再有 deliveredTo");
    assert.equal(mutated.body.queued, true, "关掉分支后退回排队 —— 这正是线上那个 bug 的形状");
  } finally {
    delete process.env.TASK_NOTIFY_DISABLE_ALREADY_MOUNTED;
  }
  // 恢复后立刻能投，证明前面的 queued 确实是那条分支造成的。
  const fixed = await jump({ sid: "session-1" });
  assert.equal(fixed.body.reason, "already-mounted");
});

test("负向：目标页面不存在 → 排队；TTL 到期记 expired（不是静默置空）", async () => {
  // 唯一的一页即使挂着别的会话，也不 visible/focused → 没有候选
  await presence({ clientId: "page-a", visible: false, focused: false, mountedSessionId: "session-1" });
  await startTurn("session-ttl");
  const queued = await jump({ sid: "session-ttl" });
  assert.equal(queued.body.queued, true, JSON.stringify(queued.body));
  assert.equal(queued.body.deliveredTo, null);

  // 负向：TTL 设 0，下一次轮询就必须立刻过期并留结构化痕迹
  process.env.TASK_NOTIFY_JUMP_TTL_MS = "0";
  try {
    await sleep(5);
    const polled = await readJson("GET", `/_task-notify/jump?clientId=page-x`);
    if (process.env.DEBUG_POLL) console.log("POLLBODY", JSON.stringify(polled));
    assert.equal(polled.body.sid, null);
    const status = await readJson("GET", "/status");
    assert.equal(status.body.jump.sid, null);
    assert.equal(status.body.jump.lastReason, "expired");
    assert.notEqual(status.body.jump.lastExpired, null, "expired 必须是结构化字段，不能只把 sid 置空");
    assert.equal(status.body.jump.lastExpired.sid, "session-ttl", "要能看出是哪条跳转过期了");
    assert.equal(status.body.jump.lastExpired.ttlMs, 0);
    assert.ok(status.body.stats.jumpsExpired >= 1);
  } finally {
    delete process.env.TASK_NOTIFY_JUMP_TTL_MS;
    // 还原成可见页面，后面的用例还要用
    await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-1" });
  }
});

test("有别的页面可用时，优先投给没挂着这条 sid 的", async () => {
  await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-1" });
  await presence({ clientId: "page-b", visible: true, focused: false, mountedSessionId: "session-other" });
  const result = await jump({ sid: "session-1" });
  assert.equal(result.body.deliveredTo, "page-b", "page-a 已经在看这条会话，先让它旁边的页面切");
  assert.equal(result.body.reason, "delivered");
});

test("sid 校验：历史会话走 ctx.sessions 也能跳；真没有 vs 问不到要分开", async () => {
  const history = await jump({ sid: HISTORY_SID });
  assert.equal(history.body.ok, true, JSON.stringify(history.body));
  assert.equal(history.body.resolvedVia, "sessions");

  const missing = await jump({ sid: "session-really-not-here" });
  assert.equal(missing.body.ok, false);
  assert.equal(missing.body.error, "not-found");

  const broken = await jump({ sid: BROKEN_SID });
  assert.equal(broken.body.ok, false);
  assert.equal(broken.body.error, "not-yet-seen");
});

test("指定一个从没上报过的 targetClientId → no-such-client", async () => {
  const forced = await jump({ sid: "session-1", targetClientId: "page-ghost" });
  assert.equal(forced.body.ok, false);
  assert.equal(forced.body.error, "no-such-client");
});

/** 等 hub 把 47821 的回包写进 /status.jump.island（转发是异步的，不能立刻断言）。 */
async function waitIsland(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const status = await readJson("GET", "/status");
    last = status.body.jump.island;
    if (last !== null && predicate(last)) return last;
    await sleep(40);
  }
  return last;
}

test("转发 47821：真浮岛回 ok → /status.jump.island 记 found/scrolled/row/ms", async () => {
  islandJumpReply = {
    status: 200,
    body: { ok: true, found: true, ms: 15, reason: "ok", row: "dsh:session-1", scrolled: true },
  };
  islandJumps.length = 0;
  // 前面用例留下过 page-b；这里先把它压成不可见，否则它会被挑走、就不是 already-mounted 了。
  await presence({ clientId: "page-b", visible: false, focused: false, mountedSessionId: "session-other" });
  await presence({ clientId: "page-a", visible: true, focused: true, mountedSessionId: "session-1" });
  const delivered = await jump({ sid: "session-1" });
  assert.equal(delivered.body.reason, "already-mounted");
  const islandView = await waitIsland((one) => one !== null && one.sid === "session-1");
  assert.equal(islandView.ok, true, JSON.stringify(islandView));
  assert.equal(islandView.status, 200);
  assert.equal(islandView.found, true);
  assert.equal(islandView.scrolled, true);
  assert.equal(islandView.reason, "ok");
  assert.equal(islandView.row, "dsh:session-1");
  assert.equal(islandView.ms, 15);
  assert.equal(islandView.source, "already-mounted");
  assert.deepEqual(islandJumps.at(-1), { sid: "session-1" }, "转发的 body 只能是 {sid}，别塞别的字段");
});

test("转发 47821：浮岛回 found:false（not-listed）→ 投递仍成功，found 照实记", async () => {
  islandJumpReply = {
    status: 200,
    body: { ok: true, found: false, ms: 940, reason: "not-listed", row: null, scrolled: false },
  };
  // 前面用例留下过 page-b；这里先把它压成不可见，否则它会被挑走、就不是 already-mounted 了。
  await presence({ clientId: "page-b", visible: false, focused: false, mountedSessionId: "session-other" });
  const delivered = await jump({ sid: "session-1" });
  assert.equal(delivered.body.ok, true);
  assert.equal(delivered.body.deliveredTo, "page-a");
  const islandView = await waitIsland((one) => one !== null && one.reason === "not-listed");
  assert.equal(islandView.ok, true, "浮岛自己回了 ok:true，就不算失败");
  assert.equal(islandView.found, false);
  assert.equal(islandView.scrolled, false);
  assert.equal(islandView.row, null);
});

test("转发 47821：岛回 already-open（没 found/scrolled/row）→ 照实记 null，不崩、不混进 jumpsApplied", async () => {
  islandJumpReply = { status: 200, body: { ok: true, reason: "already-open" } };
  await presence({ clientId: "page-b", visible: false, focused: false, mountedSessionId: "session-other" });
  const before = (await readJson("GET", "/status")).body.stats.jumpsApplied;
  const delivered = await jump({ sid: "session-1" });
  assert.equal(delivered.body.reason, "already-mounted");
  const islandView = await waitIsland((one) => one !== null && one.reason === "already-open");
  assert.equal(islandView.ok, true, "岛短路也算正常回答");
  assert.equal(islandView.status, 200);
  assert.equal(islandView.found, null, "岛没给 found 就记 null，不要编 false");
  assert.equal(islandView.scrolled, null);
  assert.equal(islandView.row, null);
  const after = (await readJson("GET", "/status")).body.stats;
  assert.equal(after.jumpsApplied, before + 1, "already-mounted 自己 +1，岛的回包不该再加");
  assert.equal(after.islandJumpsAttempted >= 1, true);
});

test("转发 47821：浮岛回 500 → 投递仍成功，island.ok=false + reason", async () => {
  islandJumpReply = { status: 500, body: { ok: false, reason: "boom" } };
  // 前面用例留下过 page-b；这里先把它压成不可见，否则它会被挑走、就不是 already-mounted 了。
  await presence({ clientId: "page-b", visible: false, focused: false, mountedSessionId: "session-other" });
  const delivered = await jump({ sid: "session-1" });
  assert.equal(delivered.body.ok, true, "岛上加分项失败，不许把投递判失败");
  assert.equal(delivered.body.deliveredTo, "page-a");
  const islandView = await waitIsland((one) => one !== null && one.ok === false);
  assert.equal(islandView.ok, false);
  assert.equal(islandView.reason, "boom");
});

test("转发 47821：浮岛不可达 → 投递仍成功，island.ok=false reason=unreachable", async () => {
  // 前面用例留下过 page-b；这里先把它压成不可见，否则它会被挑走、就不是 already-mounted 了。
  await presence({ clientId: "page-b", visible: false, focused: false, mountedSessionId: "session-other" });
  await new Promise((resolve) => island.close(resolve));
  const delivered = await jump({ sid: "session-1" });
  assert.equal(delivered.body.ok, true, "浮岛没开是常态，不能连带投递失败");
  const islandView = await waitIsland((one) => one !== null && one.ok === false && one.reason === "unreachable");
  assert.equal(islandView.ok, false);
  assert.equal(islandView.reason, "unreachable");
  assert.equal(islandView.status, null, "连不上就没有 HTTP 状态，记 null 不是 0 也不是 200");
  assert.equal(islandView.found, null);
  assert.equal(islandView.scrolled, null);
  assert.equal(islandView.row, null);
  assert.equal(typeof islandView.error, "string", "要带上原始错误文本，方便判 ECONNREFUSED 还是 timeout");
  assert.equal(islandView.source, "already-mounted", "source 照记，说明是哪条路径触发的转发");
});
