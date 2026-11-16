/**
 * 浮岛桥的自测：假 ctx + 假浮岛接收端，不启动 DSH。
 *
 * 跑法（本机没有 node 在 PATH，用 Electron 当 node）：
 *   ELECTRON_RUN_AS_NODE=1 "E:/Programs/DeepSeek Harness/DeepSeek Harness.exe" test/floatisle.test.mjs
 */
import http from "node:http";
import { attachFloatisle } from "../lib/floatisle.js";

const EVENT_PORT = 47831;
const DECISION_PORT = 47832;

const received = [];
const island = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = null; }
    received.push({ path: req.url, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});
await new Promise((resolve) => island.listen(EVENT_PORT, "127.0.0.1", resolve));

const listeners = new Map();
let jumpRoute = null;
const ctx = {
  logger: { info: () => {}, warn: (m) => console.log("  [warn]", m) },
  // 假 webServer：只收 /_task-notify/jump 这一个路径，直接拿 handler 调。
  inject(_names, cb) {
    cb({
      webServer: { register: ({ path, handler }) => { if (path === "/_task-notify/jump") jumpRoute = handler; return () => { jumpRoute = null; }; } },
      effect: (fn) => { fn(); },
    });
  },
  on(name, fn, options) {
    const list = listeners.get(name) ?? [];
    if (options && options.prepend) list.unshift(fn); else list.push(fn);
    listeners.set(name, list);
  },
  fire(name, ...args) {
    return (listeners.get(name) ?? []).map((fn) => fn(...args));
  },
};

attachFloatisle({
  ctx,
  config: { floatisle: { eventPort: EVENT_PORT, decisionPort: DECISION_PORT, heartbeatMs: 1000 } },
  logger: ctx.logger,
  workspaceName: (cwd) => (cwd ? cwd.replace(/^.*[\\/]/, "") : ""),
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (predicate, label, ms = 3000) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    const hit = await predicate();
    if (hit) return hit;
    await sleep(20);
  }
  throw new Error(`timeout waiting for ${label}`);
};

function call(kind, body) {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = http.request(
      { host: "127.0.0.1", port: DECISION_PORT, path: kind, method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); } });
      },
    );
    req.on("error", reject);
    req.end(text);
  });
}

function status() {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: DECISION_PORT, path: "/status", method: "GET" }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    });
    req.on("error", reject);
    req.end();
  });
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const session = (sid, cwd) => ({ header: { id: sid, cwd: cwd ?? "D:\\文档\\Bot\\通知" } });
const lastEvent = (type) => [...received].reverse().find((one) => one.body && one.body.type === type);

// ── 1. turn/start 进 running，并推出去 ────────────────────────────────────────
const SID = "sess-abc";
ctx.fire("session/event", session(SID), { type: "turn/start", data: { turn: 3 } });
await waitFor(() => lastEvent("turn/start"), "turn/start event");
check("turn/start 推送到浮岛", lastEvent("turn/start").body.sid === SID && lastEvent("turn/start").body.turn === 3,
  JSON.stringify(lastEvent("turn/start").body));

await sleep(80);
const st1 = await status();
check("/status running 只有真实在跑的 sid", st1.running.length === 1 && st1.running[0] === SID, JSON.stringify(st1.running));

// ── 2. heartbeat 的 running 就是真实运行态，且已结束的被摘掉 ──────────────────
await waitFor(() => lastEvent("heartbeat"), "heartbeat");
check("heartbeat 带 running", JSON.stringify(lastEvent("heartbeat").body.running) === JSON.stringify([SID]));
ctx.fire("session/event", session(SID), { type: "turn/end", data: { turn: 3, reason: { kind: "completed" } } });
await waitFor(() => lastEvent("turn/end"), "turn/end");
check("turn/end 带 reason kind", lastEvent("turn/end").body.reason === "completed");
await waitFor(async () => (await status()).running.length === 0, "running 清空");
check("turn/end 后 running 立刻摘掉", (await status()).running.length === 0);

// ── 3. question：只旁听，next() 必须照调 ─────────────────────────────────────
let questionNext = 0;
ctx.fire("user-questions/request", {
  agent: { session: session(SID) },
  questions: [{ question: "要把这个文件覆盖掉吗？", options: [{ label: "覆盖" }, { label: "取消" }] }],
}, () => { questionNext += 1; return Promise.resolve("answered"); });
await waitFor(() => lastEvent("question"), "question event");
check("question 推送带 brief", lastEvent("question").body.brief === "要把这个文件覆盖掉吗？", JSON.stringify(lastEvent("question").body));
check("question 不 claim，next() 被调用", questionNext === 1);

// ── 4. 审批：岛先答 → 立刻落定，不等浏览器 ───────────────────────────────────
const APPROVAL = "call-xyz";
let approvalReturned = null;
let downstreamCalls = 0;
const approvalPromise = ctx.fire("approval/request", {
  agent: { session: session(SID) },
  toolName: "bash",
  callId: APPROVAL,
  reason: "执行 shell 命令",
  displayReason: { en: "Run a shell command" },
}, () => {
  downstreamCalls += 1;
  // 模拟浏览器审批卡：3 秒后才有人点
  return new Promise((resolve) => setTimeout(() => resolve("rejected"), 3000));
})[0];
approvalPromise.then((outcome) => { approvalReturned = outcome; });

await waitFor(() => lastEvent("approval"), "approval event");
const approvalEvent = lastEvent("approval").body;
check("approval 带 token/callId/tool",
  approvalEvent.token === APPROVAL && approvalEvent.callId === APPROVAL && approvalEvent.tool === "bash",
  JSON.stringify({ token: approvalEvent.token, callId: approvalEvent.callId, tool: approvalEvent.tool }));
check("approval 不阻断下游（next() 已挂起）", downstreamCalls === 1 && approvalReturned === null);

const started = Date.now();
const decide = await call("/decision", { sid: SID, decision: "allow", token: APPROVAL });
const elapsed = Date.now() - started;
check("岛答 allow 返回 ok:true + outcome", decide.ok === true && decide.outcome === "allowed-once", JSON.stringify(decide));
check("注入落定远小于 1 秒", elapsed < 200, `${elapsed}ms`);
await waitFor(() => approvalReturned !== null, "waterfall 返回");
check("waterfall 返回 island 的选择", approvalReturned === "allowed-once", String(approvalReturned));
await waitFor(() => lastEvent("approval/end"), "approval/end");
check("approval/end outcome 正确且标了来源",
  lastEvent("approval/end").body.outcome === "allowed-once" && lastEvent("approval/end").body.from === "island",
  JSON.stringify(lastEvent("approval/end").body));

// ── 5. token 一次性：同一个 token 再点 → stale ───────────────────────────────
const again = await call("/decision", { sid: SID, decision: "deny", token: APPROVAL });
check("重复决定 → stale", again.ok === false && again.error === "stale", JSON.stringify(again));

// ── 6. 不认识 token + 认识的 sid → stale；不认识的 sid → unknown-sid ─────────
const staleToken = await call("/decision", { sid: SID, decision: "allow", token: "never-seen" });
check("认识的 sid + 野 token → stale", staleToken.ok === false && staleToken.error === "stale", JSON.stringify(staleToken));
const unknownSid = await call("/decision", { sid: "sess-nobody", decision: "allow", token: "whatever" });
check("不认识的 sid → unknown-sid", unknownSid.ok === false && unknownSid.error === "unknown-sid", JSON.stringify(unknownSid));
const noToken = await call("/decision", { sid: SID, decision: "allow" });
check("缺 token → not-pending", noToken.ok === false && noToken.error === "not-pending", JSON.stringify(noToken));
const badDecision = await call("/decision", { sid: SID, decision: "maybe", token: "x" });
check("非法 decision → internal", badDecision.ok === false && badDecision.error === "internal", JSON.stringify(badDecision));

// ── 7. 下游先答（浏览器先点）：岛那边要收到 approval/end ─────────────────────
const quick = ctx.fire("approval/request", {
  agent: { session: session(SID) },
  toolName: "write",
  callId: "call-quick",
}, () => Promise.resolve("rejected"))[0];
const quickOutcome = await quick;
check("下游先答时 waterfall 用下游的值", quickOutcome === "rejected", String(quickOutcome));
await waitFor(() => (lastEvent("approval/end").body.token === "call-quick"), "approval/end for quick");
check("下游先答也发 approval/end",
  lastEvent("approval/end").body.outcome === "rejected" && lastEvent("approval/end").body.from === "downstream",
  JSON.stringify(lastEvent("approval/end").body));

// ── 8. /jump：定向投递（页面 presence 决定投给谁，ack 才算切了）──────────────
const jumpUnknown = await call("/jump", { sid: "sess-nobody" });
check("/jump 不认识的 sid → not-yet-seen（问不到 ctx.sessions，不许说 not-found）",
  jumpUnknown.ok === false && jumpUnknown.error === "not-yet-seen", JSON.stringify(jumpUnknown));
const jumpNoPage = await call("/jump", { sid: SID });
check("/jump 没有页面 presence → no-page（不假装成功）",
  jumpNoPage.ok === false && jumpNoPage.error === "no-page" && jumpNoPage.deliveredTo === null, JSON.stringify(jumpNoPage));

const getJump = (clientId = "") => new Promise((resolve, reject) => {
  if (jumpRoute === null) {
    reject(new Error("jump route not registered"));
    return;
  }
  const res = { writeHead() {}, end(text) { resolve(JSON.parse(text)); } };
  jumpRoute(
    {
      socket: { remoteAddress: "127.0.0.1" },
      method: "GET",
      url: `/_task-notify/jump?clientId=${encodeURIComponent(clientId)}`,
    },
    res,
  );
});
const reported = await call("/_task-notify/presence", {
  clientId: "page-test",
  visible: true,
  focused: true,
  mountedSessionId: null,
});
check("presence 上报成功", reported.ok === true && reported.clientId === "page-test", JSON.stringify(reported));
const jumpQueued = await call("/jump", { sid: SID });
check("/jump 有可见页面 → 定向投递到那一页",
  jumpQueued.ok === true && jumpQueued.deliveredTo === "page-test" && jumpQueued.queued === false, JSON.stringify(jumpQueued));
const consumed = await getJump("page-test");
check("目标页能取到待跳 sid", consumed.sid === SID && consumed.forYou === true, JSON.stringify(consumed));
const otherPage = await getJump("page-other");
check("非目标页拿到 sid:null / forYou:false", otherPage.sid === null && otherPage.forYou === false, JSON.stringify(otherPage));
const acked = await call("/_task-notify/jump-ack", { clientId: "page-test", seq: consumed.seq, sid: SID });
check("ack 之后 jumpsApplied=1", acked.ok === true && acked.jumpsApplied === 1, JSON.stringify(acked));

// ── 9. abort：用户取消 → 岛那行也要收 ───────────────────────────────────────
const controller = new AbortController();
const aborted = ctx.fire("approval/request", {
  agent: { session: session(SID) },
  toolName: "edit",
  callId: "call-abort",
  signal: controller.signal,
}, () => new Promise((resolve) => setTimeout(() => resolve("cancelled"), 3000)))[0];
await waitFor(() => lastEvent("approval").body.token === "call-abort", "abort approval event");
const abortStarted = Date.now();
controller.abort();
const abortOutcome = await aborted;
check("abort 后 waterfall 返回 cancelled", abortOutcome === "cancelled", `${String(abortOutcome)} in ${Date.now() - abortStarted}ms`);
await waitFor(() => lastEvent("approval/end").body.token === "call-abort", "approval/end for abort");
check("abort 也发 approval/end",
  lastEvent("approval/end").body.outcome === "cancelled" && lastEvent("approval/end").body.from === "island",
  JSON.stringify(lastEvent("approval/end").body));

// ── 10. 收尾 ────────────────────────────────────────────────────────────────
const failed = results.filter((one) => !one.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
island.close();
process.exit(failed.length === 0 ? 0 : 1);
