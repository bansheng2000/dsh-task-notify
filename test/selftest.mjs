// dsh-task-notify 的自检：不进 DSH 宿主，用假 ctx / 假飞书通道验证判定、文案、去重、多目标扇出、未绑定分支。
// 跑法：node test/selftest.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const mod = await import("../lib/index.js");
const { apply, rulesOf, resolveConfig, resolveTargets, targetsOf, dedupeKey, reasonPhrase, workspaceName, sessionTitle, formatMessage, statusEnabled, storedRules, workspaceAllowed, answerBrief, firstSentence, FIELD_DEFAULTS, withTimeout, SEND_LIMITS, localIso, storedWorkspaces } = mod;

// 「全部工作区」来自宿主 storage 登记表：默认指到一个不存在的目录，免得读到本机
// 真实工作区把断言变成机器相关（最后一个用例再单独喂真文件）。
const NO_STORAGES = fileURLToPath(new URL("./_no_storages/", import.meta.url));
process.env.DSH_STORAGES_DIR = NO_STORAGES;


/** 造一个最小 ctx：只存 on / inject，飞书通道与 logger 可注入。 */
function makeCtx({ feishu, sessionTitle } = {}) {
  // 每个假 ctx 一个独立账本：否则上一条用例的计数会被下一条读到（账本是跨重启累计的）。
  process.env.TASK_NOTIFY_LEDGER = join(mkdtempSync(join(tmpdir(), "task-notify-ledger-")), "ledger.jsonl");
  process.env.TASK_NOTIFY_NO_NATIVE = "1"; // 自检不真弹系统气泡
  const listeners = new Map();
  const logs = [];
  const routes = new Map();
  const mutations = [];
  let config = {};
  const ctx = {
    logger: {
      info: (msg) => logs.push(["info", msg]),
      warn: (msg) => logs.push(["warn", msg]),
      error: (msg) => logs.push(["error", msg]),
    },
    feishuTransport: feishu,
    sessionTitle,
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    settings: {
      configure() {
        this.configured = true;
      },
      configured: false,
      async mutate(_ns, ops) {
        for (const op of ops) {
          const path = op.path;
          let node = config;
          for (let i = 0; i < path.length - 1; i += 1) {
            if (node[path[i]] === null || typeof node[path[i]] !== "object") node[path[i]] = {};
            node = node[path[i]];
          }
          node[path[path.length - 1]] = op.value;
          mutations.push({ op: op.op, path, value: op.value });
        }
      },
    },
    inject: (_deps, callback) => {
      callback({
        settings: ctx.settings,
        webServer: {
          register: (route) => {
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
        },
        effect: (fn) => fn(),
      });
    },
    _logs: logs,
    _routes: routes,
    _mutations: mutations,
    _setConfig(next) {
      config = next;
      return config;
    },
    _emit: (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
  };
  return ctx;
}

function session(id, cwd, extra = {}) {
  return { header: { id, cwd, type: "session", version: 7, createdAt: 0, isSeeded: false, delegationDepth: 0, ...extra } };
}

function turnEnd(turn, reason) {
  return { type: "turn/end", data: { turn, reason } };
}

/** 等 deliver() 里的 await 链跑完（deliver 是 fire-and-forget）。 */
async function settle() {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

const BS = String.fromCharCode(92);
const NL = String.fromCharCode(10);

const FS_BOT = "cli_0123456789abcdef";
const FS_BOT2 = "cli_fedcba9876543210";
const FS_TARGET = "oc_0123456789abcdef0123456789abcdef";
const FS_TARGET2 = "oc_fedcba9876543210fedcba9876543210";

/**
 * 记录每次 send 的假飞书通道。`bots` 只放一个账户 —— 飞书这边就一套凭据，
 * 传空数组表示「通道不可用」（对应 lark-cli 缺失/未授权），传别的 botId 表示账户对不上。
 */
function fakeFeishu({ bots, send, chats } = {}) {
  const calls = [];
  const accounts = bots ?? [{ botId: FS_BOT, channel: "feishu" }];
  return {
    calls,
    service: {
      status: async () => (accounts.length === 0
        ? { kind: "feishu", available: false, botId: "", message: "Bot identity: unavailable" }
        : { kind: "feishu", available: true, botId: accounts[0].botId, message: "Bot identity: ready" }),
      listChats: async () => chats ?? [],
      sendText: async (targetId, text, options) => {
        calls.push({ targetId, text, options });
        return send ? send(calls.length) : { sent: true };
      },
    },
  };
}

function binding(overrides = {}) {
  return { rules: { targets: [{ channel: "feishu", botId: FS_BOT, targetId: FS_TARGET }], ...overrides } };
}

// 1) 配置解析：默认值
{
  const rules = rulesOf({});
  assert.equal(rules.enabled, true);
  assert.equal(rules.format, "plain");
  assert.equal(rules.skipSubagents, true);
  assert.deepEqual(rules.targets, [], "默认没有目标 = 未绑定");
  assert.deepEqual(rules.workspaces, {});
}

// 2) resolveConfig 能解 volatile 包装
{
  const resolved = resolveConfig({ rules: { enabled: { get: () => false } } });
  assert.equal(resolved.rules.enabled, false);
}

// 3) format 只放行 markdown，其余归 plain
{
  assert.equal(rulesOf({ rules: { format: "markdown" } }).format, "markdown");
  assert.equal(rulesOf({ rules: { format: "html" } }).format, "plain");
}

// 4) targetsOf：单个目标当长度为 1 的列表；缺 botId/targetId 的项丢弃；channel 缺省 feishu；enabled 缺省 true
{
  assert.deepEqual(targetsOf({ botId: "b", targetId: "t" }), [{ channel: "feishu", botId: "b", targetId: "t", enabled: true }]);
  assert.deepEqual(targetsOf([{ botId: "b", targetId: "t", channel: "slack" }, { botId: "", targetId: "t" }]), [
    { channel: "slack", botId: "b", targetId: "t", enabled: true },
  ]);
  assert.deepEqual(targetsOf([{ botId: "b", targetId: "t", enabled: false }]), [
    { channel: "feishu", botId: "b", targetId: "t", enabled: false },
  ]);
  assert.deepEqual(targetsOf(undefined), []);
}

// 5) 文案：completed 不带原因短语
{
  assert.equal(reasonPhrase({ kind: "completed" }), "");
  assert.equal(reasonPhrase({ kind: "max-tokens" }), "");
  assert.equal(reasonPhrase(null), "");
}

// 6) 文案：error 带消息，aborted 带 cause，hook 带 hook 原因
{
  assert.equal(reasonPhrase({ kind: "error", error: { message: "429 rate limit" } }), "429 rate limit");
  assert.equal(reasonPhrase({ kind: "error" }), "未知错误");
  assert.equal(reasonPhrase({ kind: "aborted", reason: { kind: "user" } }), "用户主动终止");
  assert.equal(reasonPhrase({ kind: "aborted", reason: { kind: "hook", reason: "budget" } }), "插件中断：budget");
  assert.equal(reasonPhrase({ kind: "aborted", reason: {} }), "原因未知");
}

// 7) 工作区名取目录尾段
{
  assert.equal(workspaceName("E:/文档/deepseek-harness/ziyongchajian"), "ziyongchajian");
  assert.equal(workspaceName("E:" + BS + "a" + BS + "b" + BS), "b");
  assert.equal(workspaceName(""), "unknown");
}

// 8) 目标解析：完整 cwd → 目录名 → 默认，逐级回退
{
  const rules = rulesOf({
    rules: {
      targets: [{ channel: "feishu", botId: "wx_default", targetId: "tgt_default" }],
      workspaces: { ziyongchajian: [{ channel: "feishu", botId: "tg_zj", targetId: "tgt_zj" }] },
    },
  });
  assert.deepEqual(resolveTargets(rules, "E:/x/ziyongchajian").targets, [{ channel: "feishu", botId: "tg_zj", targetId: "tgt_zj", enabled: true }]);
  assert.deepEqual(resolveTargets(rules, "E:/x/other").targets, [{ channel: "feishu", botId: "wx_default", targetId: "tgt_default", enabled: true }]);
  assert.deepEqual(resolveTargets(rules, "E:/x/other").matchedBy, "default");
  assert.deepEqual(resolveTargets(rulesOf({}), "E:/x/other").matchedBy, null);
  // 关掉的目标不进投递列表；全关等于未绑定
  const off = rulesOf({ rules: { targets: [{ channel: "feishu", botId: "wx_default", targetId: "tgt_default", enabled: false }] } });
  assert.deepEqual(resolveTargets(off, "E:/x/other").targets, []);
  assert.equal(resolveTargets(off, "E:/x/other").matchedBy, null);
}

// 9) 去重键：同会话同轮同原因同键；**不同轮必须不同键**；aborted 的不同 cause 不同键
{
  assert.equal(dedupeKey("s1", { kind: "completed" }, 3), dedupeKey("s1", { kind: "completed" }, 3));
  assert.notEqual(dedupeKey("s1", { kind: "completed" }, 1), dedupeKey("s1", { kind: "completed" }, 2), "同一会话的不同轮必须各推一次");
  assert.notEqual(dedupeKey("s1", { kind: "aborted", reason: { kind: "user" } }, 1), dedupeKey("s1", { kind: "aborted", reason: { kind: "parent" } }, 1));
  assert.notEqual(dedupeKey("s1", { kind: "completed" }, 1), dedupeKey("s2", { kind: "completed" }, 1));
  // 宿主没给 turn 时退回同一键：宁可少推也不重复推
  assert.equal(dedupeKey("s1", { kind: "completed" }), dedupeKey("s1", { kind: "completed" }));
  assert.notEqual(
    dedupeKey("s1", { kind: "completed" }, undefined, 1000),
    dedupeKey("s1", { kind: "completed" }, undefined, 2000),
    "turn 缺失时按事件时间戳区分，不能退回常量把整个会话并成一个键",
  );
}

// 10) 成功路径：completed 推一条，文案含状态 / 工作区 / 会话
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding());
  ctx._emit("session/event", session("s1", "E:/x/ziyongchajian"), turnEnd(3, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1);
  assert.equal(im.calls[0].targetId, FS_TARGET);
  assert.equal(im.calls[0].targetId, FS_TARGET);
  assert.equal(im.calls[0].options.format, "plain");
  assert.equal(im.calls[0].text, "✅ 任务完成 | task-notify | ziyongchajian" + NL + "工作区: ziyongchajian", "没有标题就不出「会话:」行");
}

// 11) 失败路径：error 追加原因；每轮各推一次，只有同一轮重放才去重
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({ autoContinueGraceMs: 0 }));
  const reason = { kind: "error", error: { message: "502 bad gateway" } };
  ctx._emit("session/event", session("s1", "E:/x/ziyongchajian"), turnEnd(1, reason));
  ctx._emit("session/event", session("s1", "E:/x/ziyongchajian"), turnEnd(1, reason));
  ctx._emit("session/event", session("s1", "E:/x/ziyongchajian"), turnEnd(2, reason));
  await settle();
  assert.equal(im.calls.length, 2, "每轮各推一次；同一轮的事件重放只推一次");
  assert.equal(im.calls[0].text, "❌ 任务失败 | task-notify | ziyongchajian" + NL + "工作区: ziyongchajian" + NL + "原因: 502 bad gateway");
}

// 12) 换会话 / 换原因会再推
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding());
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  ctx._emit("session/event", session("s2", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(2, { kind: "aborted", reason: { kind: "user" } }));
  await settle();
  assert.equal(im.calls.length, 3);
  assert.equal(im.calls[2].text, "⚠️ 任务已取消 | task-notify | a" + NL + "工作区: a" + NL + "原因: 用户主动终止");
}

// 13) 未绑定目标：跳过、不发送
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, { rules: {} });
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 0);
  assert.ok(ctx._logs.some(([, msg]) => msg.includes("no enabled target bound")));
}

// 14) 账户对不上：当前应用 app_id 与配置里的 botId 不符 → 该目标跳过
{
  const im = fakeFeishu({ bots: [{ botId: FS_BOT2, channel: "feishu" }] });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding());
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 0);
  assert.ok(ctx._logs.some(([, msg]) => msg.includes("not connected")));
}

// 15) 飞书通道不可用（lark-cli 缺失/未授权）：跳过 + 警告
{
  const ctx = makeCtx({ feishu: fakeFeishu({ bots: [] }).service });
  apply(ctx, binding());
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.ok(ctx._logs.some(([level]) => level === "warn"));
}

// 16) send 返回 sent:false → 记失败，不当成功
{
  const im = fakeFeishu({ send: () => ({ sent: false, code: "bot-not-connected" }) });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding());
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  const body = await readStatus(ctx);
  assert.equal(body.failed, 1);
  assert.equal(body.notified, 0);
}

// 17) send 抛错也不打断监听
{
  const im = fakeFeishu({ send: (n) => { if (n === 1) throw Object.assign(new Error("delivery-failed"), { code: "delivery-failed" }); return { sent: true }; } });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding());
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  ctx._emit("session/event", session("s2", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  const body = await readStatus(ctx);
  assert.equal(body.failed, 1);
  assert.equal(body.notified, 1);
}

// 18) subagent 默认不推；关掉 skipSubagents 后推
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding());
  ctx._emit("session/event", session("sub", "E:/x/a", { delegationDepth: 1 }), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 0, "subagent 轮次默认跳过");

  const im2 = fakeFeishu();
  const ctx2 = makeCtx({ feishu: im2.service });
  apply(ctx2, binding({ skipSubagents: false }));
  ctx2._emit("session/event", session("sub", "E:/x/a", { delegationDepth: 1 }), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im2.calls.length, 1);
}

// 19) enabled:false 完全不动
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, { rules: { enabled: false, targets: [{ botId: FS_BOT, targetId: FS_TARGET }] } });
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 0);
}

// 20) 非 turn/end 事件被过滤
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding());
  ctx._emit("session/event", session("s1", "E:/x/a"), { type: "step/end", data: { turn: 1, step: 1 } });
  ctx._emit("session/event", session("s1", "E:/x/a"), { type: "user/message", data: {} });
  await settle();
  assert.equal(im.calls.length, 0);
}

// 21) 工作区覆盖优先于默认目标
{
  const im = fakeFeishu({ bots: [{ botId: FS_BOT, channel: "feishu" }, { botId: FS_BOT, channel: "feishu" }] });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, {
    rules: {
      targets: [{ channel: "feishu", botId: FS_BOT, targetId: FS_TARGET }],
      workspaces: { ziyongchajian: [{ channel: "feishu", botId: FS_BOT, targetId: FS_TARGET2 }] },
    },
  });
  ctx._emit("session/event", session("s1", "E:/x/ziyongchajian"), turnEnd(1, { kind: "completed" }));
  ctx._emit("session/event", session("s2", "E:/x/other"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 2);
  assert.equal(im.calls[0].targetId, FS_TARGET2);
  assert.equal(im.calls[1].targetId, FS_TARGET);
}

// 22) 多目标扇出：一条通知发到全部启用目标
{
  const im = fakeFeishu({ bots: [{ botId: FS_BOT, channel: "feishu" }] });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({
    targets: [
      { channel: "feishu", botId: FS_BOT, targetId: FS_TARGET },
      { channel: "feishu", botId: FS_BOT, targetId: FS_TARGET2 },
    ],
  }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 2, "两个目标各发一条");
  assert.deepEqual(im.calls.map((c) => c.targetId).sort(), [FS_TARGET2, FS_TARGET].sort());
  assert.equal(im.calls[0].text, im.calls[1].text, "两个目标同文案");
}

// 23) 第二个目标 botId 与当前应用不符：它被跳过，第一个照发
{
  const FS_BOT3 = "wx_9999999999999999abcdef01";
  const OTHER_TARGET = "tgt_1111222233334444";
  const im = fakeFeishu({ bots: [{ botId: FS_BOT, channel: "feishu" }] });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({
    targets: [
      { channel: "feishu", botId: FS_BOT, targetId: FS_TARGET },
      { channel: "feishu", botId: FS_BOT3, targetId: OTHER_TARGET },
    ],
  }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1, "botId 对不上的目标被跳过");
  assert.equal(im.calls[0].targetId, FS_TARGET);
}

// 24) 扇出中途失败不影响其它目标：失败计数 +1，成功的照发
{
  const im = fakeFeishu({
    bots: [{ botId: FS_BOT, channel: "feishu" }, { botId: FS_BOT, channel: "feishu" }],
    send: (n) => (n === 1 ? { sent: false, code: "target-rejected" } : { sent: true }),
  });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({ targets: [{ channel: "feishu", botId: FS_BOT, targetId: FS_TARGET }, { channel: "feishu", botId: FS_BOT, targetId: FS_TARGET2 }] }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  const body = await readStatus(ctx);
  assert.equal(body.failed, 1);
  assert.equal(body.notified, 1);
  assert.equal(im.calls.length, 2, "两个都尝试过");
}

// 25) botId 与当前应用不符的目标计入 skippedUnbound，不算失败
{
  const im = fakeFeishu({ bots: [{ botId: FS_BOT, channel: "feishu" }] });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({ targets: [{ channel: "feishu", botId: FS_BOT, targetId: FS_TARGET }, { channel: "feishu", botId: FS_BOT2, targetId: FS_TARGET2 }] }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  const body = await readStatus(ctx);
  assert.equal(body.skippedUnbound, 1);
  assert.equal(body.failed, 0);
  assert.equal(body.notified, 1);
}

// 26) 状态路由：GET 200 带配置 / 通道状态 / 计数，其它方法 405
{
  const im = fakeFeishu({ bots: [{ botId: FS_BOT, channel: "feishu" }] });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({ targets: [{ channel: "feishu", botId: FS_BOT, targetId: FS_TARGET }, { channel: "feishu", botId: FS_BOT, targetId: FS_TARGET2 }] }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(7, { kind: "blocked" }));
  await settle();

  const ok = await readStatus(ctx, "GET");
  assert.equal(ok.ok, true);
  assert.equal(ok.active, true);
  assert.equal(ok.transport.ok, true);
  assert.equal(ok.transport.kind, "feishu");
  assert.equal(ok.transport.botId, FS_BOT);
  assert.equal(ok.seen, 1);
  assert.equal(ok.notified, 2, "两个目标各计一次");
  assert.equal(ok.last.reason, "blocked");
  assert.equal(ok.last.turn, 7);
  assert.deepEqual(ok.targets.map((t) => t.channel), ["feishu", "feishu"]);
  assert.deepEqual(ok.bots, [{ botId: FS_BOT, channel: "feishu" }]);
  assert.deepEqual(ok.channels, [
    { channel: "feishu", accounts: 1, botIds: [FS_BOT] },
  ]);

  const bad = await readStatus(ctx, "POST");
  assert.equal(bad.status, 405);
}

// 27) 按通道 + 账户启停：enabled:false 的那条不投递，其它目标照发
{
  const im = fakeFeishu({ bots: [{ botId: FS_BOT, channel: "feishu" }, { botId: FS_BOT, channel: "feishu" }] });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({
    targets: [
      { channel: "feishu", botId: FS_BOT, targetId: FS_TARGET, enabled: false },
      { channel: "feishu", botId: FS_BOT, targetId: FS_TARGET2, enabled: true },
    ],
  }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();

  assert.equal(im.calls.length, 1, "只发开着的那条");
  assert.equal(im.calls[0].targetId, FS_TARGET2);
  const body = await readStatus(ctx, "GET");
  assert.equal(body.notified, 1);
  assert.equal(body.failed, 0);
}

// 28) 单通道单账户时 channels 只汇总一条
{
  const im = fakeFeishu({ bots: [{ botId: FS_BOT, channel: "feishu" }] });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({
    targets: [{ channel: "feishu", botId: FS_BOT, targetId: FS_TARGET }],
  }));
  const body = await readStatus(ctx, "GET");
  assert.deepEqual(body.channels, [{ channel: "feishu", accounts: 1, botIds: [FS_BOT] }]);
}

// 29) 首行短摘要（标题前 20 字），正文「会话:」放完整标题
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service, sessionTitle: { get: () => ({ title: "任务完成通知插件对接 dsh-im" }) } });
  apply(ctx, binding());
  ctx._emit("session/event", session("s1", "E:/x/ziyongchajian"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1);
  assert.equal(im.calls[0].text, "✅ 任务完成 | task-notify | 任务完成通知插件对接 dsh-im" + NL + "工作区: ziyongchajian", "标题完整出现在首行，不在正文重复");
}

// 30) sessionTitle 缺席 / 抛错 / 空白都退回工作区名，不影响投递
{
  assert.equal(sessionTitle({}, session("s1", "E:/x/a")), "", "服务缺席给空串");
  assert.equal(sessionTitle({ sessionTitle: { get: () => { throw new Error("boom"); } } }, session("s1", "E:/x/a")), "", "抛错也吞掉");
  assert.equal(sessionTitle({ sessionTitle: { get: () => ({ title: "   " }) } }, session("s1", "E:/x/a")), "", "空白标题归一为空");
  const long = sessionTitle({ sessionTitle: { get: () => ({ title: "x".repeat(300) }) } }, session("s1", "E:/x/a"));
  assert.equal([...long].length, 300, "标题不再截断，原样交给调用方");

  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service, sessionTitle: { get: () => ({ title: "" }) } });
  apply(ctx, binding());
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls[0].text, "✅ 任务完成 | task-notify | a" + NL + "工作区: a");
}

// 31) formatMessage：标题完整进首行；无原因不出「原因:」行；无标题退回工作区名
{
  assert.equal(
    formatMessage({ label: "✅ 任务完成", title: "标题全文", cwd: "E:/x/a", phrase: "" }),
    "✅ 任务完成 | task-notify | 标题全文" + NL + "工作区: a",
  );
  assert.equal(
    formatMessage({ label: "❌ 任务失败", title: "", cwd: "E:/x/a", phrase: "boom" }),
    "❌ 任务失败 | task-notify | a" + NL + "工作区: a" + NL + "原因: boom",
  );
  // 长标题不截断
  const longTitle = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十";
  const msg = formatMessage({ label: "✅ 任务完成", title: longTitle, cwd: "E:/x/a", phrase: "" });
  assert.equal(msg.split(NL)[0], "✅ 任务完成 | task-notify | " + longTitle);
}

// 32) 标题服务缺席时首行退回工作区名，正文里不会出现裸 session id
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding());
  ctx._emit("session/event", session("session-6f2292c8-6b95-4d3d-ae8c-f73da0d9ad9e", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls[0].text, "✅ 任务完成 | task-notify | a" + NL + "工作区: a");
  assert.ok(!im.calls[0].text.includes("6f2292c8"), "不把 session id 当标题塞进通知");
}

// 33) statusEnabled：缺项 / 非布尔按开，未知 kind 跟 completed
{
  assert.equal(statusEnabled({}, "completed"), true, "没配就是开");
  assert.equal(statusEnabled({ statuses: {} }, "error"), true);
  assert.equal(statusEnabled({ statuses: { error: false } }, "error"), false);
  assert.equal(statusEnabled({ statuses: { error: false } }, "completed"), true);
  assert.equal(statusEnabled({ statuses: { error: "no" } }, "error"), true, "非布尔不当开关");
  assert.equal(statusEnabled({ statuses: { completed: false } }, "brand-new-kind"), false, "未知 kind 跟 completed");
  assert.equal(statusEnabled({}, undefined), true);
}

// 34) statuses 开关真的拦投递：关掉 completed 只推 error；filtered 计数也涨
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({ statuses: { completed: false }, autoContinueGraceMs: 0 }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 0, "completed 关掉就不发");
  const body = await readStatus(ctx, "GET");
  assert.equal(body.filtered, 1, "被过滤的计入 filtered");
  assert.equal(body.statuses.completed, false);
  assert.equal(body.statuses.error, true, "其它类型仍开");

  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(2, { kind: "error", error: { message: "boom" } }));
  await settle();
  assert.equal(im.calls.length, 1, "error 照发");
  assert.ok(im.calls[0].text.startsWith("❌ 任务失败"), im.calls[0].text);
}


/** 调一次桥路由并解析应答；headers 覆盖默认的本机 Host（用伪造 Host/Origin 测守卫）。 */
async function callBridge(ctx, path, { method = "GET", body, rawBody, headers, bodyError } = {}) {
  const route = ctx._routes.get(path);
  assert.ok(route, "桥路由应已注册: " + path);
  const base = { host: "127.0.0.1:19387", ...(method === "POST" ? { "content-type": "application/json" } : {}) };
  const req = { method, headers: { ...base, ...headers } };
  if (bodyError) {
    req[Symbol.asyncIterator] = async function* () { throw new Error("client gone"); };
  } else if (rawBody !== undefined) {
    req[Symbol.asyncIterator] = async function* () {
      yield Buffer.from(rawBody, "utf8");
    };
  } else if (body !== undefined) {
    req[Symbol.asyncIterator] = async function* () {
      yield Buffer.from(JSON.stringify(body), "utf8");
    };
  }
  return new Promise((resolve) => {
    const res = {
      statusCode: 0,
      headers: {},
      writeHead(status, headers) {
        this.statusCode = status;
        this.headers = headers ?? {};
      },
      end(text) {
        resolve({ status: this.statusCode, headers: this.headers, body: JSON.parse(text) });
      },
    };
    // end() 里 resolve；handler 是 async，不能在 executor 里 await。
    void route.handler(req, res).catch((error) => {
      res.statusCode = 500;
      resolve({ status: 500, body: { ok: false, code: "bridge-threw", message: String(error) } });
    });
  });
}

const BRIDGE = "/api/dsh-task-notify-settings";

// 35) 设置接线：configure({auto:false}) + 桥的四个路由都注册了
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  assert.equal(ctx.settings.configured, true, "声明自带卡片，宿主别再生成 schema 表单");
  for (const path of [BRIDGE + "/describe", BRIDGE + "/mutate", BRIDGE + "/targets", BRIDGE + "/test"]) {
    assert.ok(ctx._routes.has(path), path + " 未注册");
  }
}

// 36) describe：回当前配置 + 通道状态 + 计数，前端一张卡全渲染得出来
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding({ statuses: { forked: false } })));
  const { status, body } = await callBridge(ctx, BRIDGE + "/describe");
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.value.ns, "task-notify");
  assert.equal(body.value.config.enabled, true);
  assert.equal(body.value.config.statuses.forked, false, "卡片读得到 statuses 开关");
  assert.deepEqual(body.value.accounts, [{ botId: FS_BOT, channel: "feishu" }]);
  assert.deepEqual(body.value.channels, [{ channel: "feishu", accounts: 1, botIds: [FS_BOT] }]);
  assert.equal(body.value.transport.ok, true);
  assert.equal(body.value.transport.botId, FS_BOT);
  assert.equal(body.value.notified, 0);
}

// 37) mutate：写完立刻生效，不用重启 —— 关掉 completed 后同一轮次不再推
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  const { body } = await callBridge(ctx, BRIDGE + "/mutate", {
    method: "POST",
    body: { ns: "task-notify", ops: [{ op: "set", path: ["rules", "statuses", "completed"], value: false }] },
  });
  assert.equal(body.ok, true);
  assert.equal(body.value.config.statuses.completed, false, "mutate 后 describe 立刻看到新值");
  assert.deepEqual(ctx._mutations[0].path, ["rules", "statuses", "completed"]);

  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 0, "新开关立刻拦住了投递");

  const back = await callBridge(ctx, BRIDGE + "/mutate", {
    method: "POST",
    body: { ns: "task-notify", ops: [{ op: "set", path: ["rules", "statuses", "completed"], value: true }] },
  });
  assert.equal(back.body.value.config.statuses.completed, true);
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(2, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1, "开回来之后同一个会话也能补推（去重键在过滤之后）");
}

// 38) 桥的信任边界：非回环 403、方法不对 405、别的命名空间拒绝
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  assert.equal((await callBridge(ctx, BRIDGE + "/describe", { headers: { host: "10.0.0.9:19387" } })).status, 403);
  assert.equal((await callBridge(ctx, BRIDGE + "/describe", { method: "POST" })).status, 405);
  const foreign = await callBridge(ctx, BRIDGE + "/mutate", {
    method: "POST",
    body: { ns: "model-proxy", ops: [{ op: "set", path: ["rules", "enabled"], value: false }] },
  });
  assert.equal(foreign.status, 200);
  assert.equal(foreign.body.ok, false);
  assert.equal(foreign.body.code, "settings-not-exposed", "桥只能改自己的命名空间");
  assert.equal(ctx._mutations.length, 0, "被拒的写操作没落盘");
}

// 39) targets：拿飞书里本 bot 能发进去的会话，供卡片下拉选 targetId
{
  const listed = [{ targetId: FS_TARGET, name: "我自己", kind: "user" }];
  const ctx = makeCtx({
    feishu: { status: async () => ({ kind: "feishu", available: true, botId: FS_BOT, message: "Bot identity: ready" }), listChats: async () => listed, sendText: async () => ({ sent: true }) },
  });
  apply(ctx, ctx._setConfig(binding()));
  const { body } = await callBridge(ctx, BRIDGE + "/targets", { method: "POST", body: { botId: FS_BOT } });
  assert.equal(body.ok, true);
  assert.deepEqual(body.value.targets, [{ targetId: FS_TARGET, name: "我自己", kind: "user" }]);
  assert.equal((await callBridge(ctx, BRIDGE + "/targets", { method: "POST", body: {} })).body.code, "bot-id-required");
}

// 40) test：实发一条测试通知到全部启用目标；没目标就说清楚
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  const { body } = await callBridge(ctx, BRIDGE + "/test", { method: "POST", body: {} });
  assert.equal(body.ok, true);
  assert.equal(body.value.sent, true);
  assert.equal(im.calls.length, 1);
  assert.equal(im.calls[0].targetId, FS_TARGET);
  assert.ok(im.calls[0].text.includes("测试通知"), im.calls[0].text);

  const bare = makeCtx({ feishu: fakeFeishu().service });
  apply(bare, bare._setConfig({ rules: {} }));
  const none = await callBridge(bare, BRIDGE + "/test", { method: "POST", body: {} });
  assert.equal(none.body.value.sent, false);
  assert.equal(none.body.value.code, "no-target");
}
/** 调一次状态路由并解析应答。 */
async function readStatus(ctx, method = "GET") {
  const route = ctx._routes.get("/_task-notify/status");
  assert.ok(route, "状态路由应已注册");
  return new Promise((resolve) => {
    const res = {
      statusCode: 0,
      writeHead(status) {
        this.statusCode = status;
      },
      end(text) {
        const body = JSON.parse(text);
        resolve(method === "GET" && this.statusCode === 200 ? body : { status: this.statusCode, body });
      },
    };
    route.handler({ method, headers: { host: "127.0.0.1:19387" } }, res);
  });
}

/** 发一次 user-questions/request，返回 next() 的值（验证没抢答）。 */
function ask(ctx, request) {
  let handed = "not-called";
  ctx._emit("user-questions/request", request, () => {
    handed = "next-returned";
    return "answered-by-host";
  });
  return () => handed;
}

const QUESTIONS = [
  {
    id: "q1",
    header: "选一个",
    question: "要\n 要哪个分支？",
    options: [
      { label: "A 方案", description: "最省事" },
      { label: "B 方案", description: "更稳" },
    ],
  },
];

// 41) 待答问题：推一条 ❓ 通知（题干压空白 + 选项），并把回答权原样交回宿主
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service, sessionTitle: { get: () => ({ title: "任务完成通知" }) } });
  apply(ctx, ctx._setConfig(binding()));
  const handed = ask(ctx, { agent: { session: session("s1", "E:/x/ziyongchajian") }, questions: QUESTIONS, turn: 4 });
  assert.equal(handed(), "next-returned", "必须继续 next()，不能自己回答");
  await settle();
  assert.equal(im.calls.length, 1);
  const text = im.calls[0].text;
  assert.ok(text.startsWith("❓ 需要你选择 | task-notify | 任务完成通知"), text);
  assert.ok(text.includes("待选: 要 要哪个分支？"), text);
  assert.ok(text.includes("  - A 方案"), text);
  assert.ok(text.includes("  - B 方案"), text);
  assert.ok(!text.includes("原因:"), "问题通知不该编原因行: " + text);
  const status = await readStatus(ctx);
  assert.equal(status.questions, 1);
  assert.equal(status.notifyQuestions, true);
}

// 42) notifyQuestions 关掉：不推，但 next() 照走（宿主照样能弹问题）
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding({ notifyQuestions: false })));
  const handed = ask(ctx, { agent: { session: session("s1", "E:/x/a") }, questions: QUESTIONS, turn: 1 });
  assert.equal(handed(), "next-returned");
  await settle();
  assert.equal(im.calls.length, 0);
  assert.equal((await readStatus(ctx)).questions, 0);
}

// 43) 同会话同轮只推一次；换了轮号会再推；next() 每次都走
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  const req = { agent: { session: session("s1", "E:/x/a") }, questions: QUESTIONS };
  assert.equal(ask(ctx, { ...req, turn: 2 })(), "next-returned");
  assert.equal(ask(ctx, { ...req, turn: 2 })(), "next-returned");
  assert.equal(ask(ctx, { ...req, turn: 3 })(), "next-returned");
  await settle();
  assert.equal(im.calls.length, 2);
}

// 44) subagent 默认不推；关掉 skipSubagents 后推
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  const sub = { agent: { session: session("sub", "E:/x/a", { delegationDepth: 1 }) }, questions: QUESTIONS, turn: 1 };
  assert.equal(ask(ctx, sub)(), "next-returned");
  await settle();
  assert.equal(im.calls.length, 0);

  const im2 = fakeFeishu();
  const ctx2 = makeCtx({ feishu: im2.service });
  apply(ctx2, ctx2._setConfig(binding({ skipSubagents: false })));
  assert.equal(ask(ctx2, sub)(), "next-returned");
  await settle();
  assert.equal(im2.calls.length, 1);
}

// 45) 空问题 / 未知形态：一条都不推，也不占计数，但 next() 照样走
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  const base = { agent: { session: session("s1", "E:/x/a") }, turn: 1 };
  assert.equal(ask(ctx, { ...base, questions: [] })(), "next-returned");
  assert.equal(ask(ctx, { ...base, questions: undefined })(), "next-returned");
  assert.equal(ask(ctx, { ...base, questions: "not-an-array" })(), "next-returned");
  assert.equal(ask(ctx, { ...base, questions: [{ options: [{ label: "A" }] }] })(), "next-returned");
  await settle();
  assert.equal(im.calls.length, 0);
  assert.equal((await readStatus(ctx)).questions, 0);
}

// 46) 没绑目标的问题：跳过不发送；enabled:false 也一样
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig({ rules: {} }));
  assert.equal(ask(ctx, { agent: { session: session("s1", "E:/x/a") }, questions: QUESTIONS, turn: 1 })(), "next-returned");
  await settle();
  assert.equal(im.calls.length, 0);

  const off = fakeFeishu();
  const ctx2 = makeCtx({ feishu: off.service });
  apply(ctx2, ctx2._setConfig(binding({ enabled: false })));
  assert.equal(ask(ctx2, { agent: { session: session("s1", "E:/x/a") }, questions: QUESTIONS, turn: 1 })(), "next-returned");
  await settle();
  assert.equal(off.calls.length, 0);
}

// 47) 问题文本超长：整块截断加省略号，别把聊天刷屏
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  const long = [
    { question: "请确认接下来的操作范围，".repeat(30), options: [{ label: "继续" }] },
  ];
  assert.equal(ask(ctx, { agent: { session: session("s1", "E:/x/a") }, questions: long, turn: 1 })(), "next-returned");
  await settle();
  assert.equal(im.calls.length, 1);
  const body = im.calls[0].text.split(NL).slice(2).join(NL);
  assert.ok(body.length <= 300, "正文 " + body.length + " 字，超了上限");
  assert.ok(body.endsWith("…"), body.slice(-20));
}
// 48) storedRules：卡片靠它读回「配置里存着什么」，半填的行不能丢
{
  const half = { rules: { targets: [{ channel: "feishu", botId: "wx_1", targetId: "" }] } };
  assert.equal(storedRules(half).targets.length, 1, "targetId 还空着的行也要读得回来（丢了就是「点 + 账户没反应」）");
  assert.deepEqual(storedRules(half).targets[0], { channel: "feishu", botId: "wx_1", targetId: "", enabled: true });
  assert.equal(targetsOf(half.rules.targets).length, 0, "投递路径照旧丢弃半填的行");
  assert.equal(storedRules({}).enabled, true, "缺省开");
  assert.deepEqual(storedRules({}).onlyWorkspaces, []);
  assert.deepEqual(storedRules({}).fields, FIELD_DEFAULTS);
  const ws = storedRules({ rules: { workspaces: { a: [{ channel: "feishu", botId: "wx_1", targetId: "" }] } } });
  assert.equal(ws.workspaces.a.length, 1, "工作区覆盖里的半填行也一样");
}

// 49) onlyWorkspaces：空=全部；命中目录名或完整 cwd 才放行
{
  assert.equal(workspaceAllowed({ onlyWorkspaces: [] }, "E:/x/alpha"), true, "不勾=全部工作区都发");
  assert.equal(workspaceAllowed({ onlyWorkspaces: ["alpha"] }, "E:/x/alpha"), true);
  assert.equal(workspaceAllowed({ onlyWorkspaces: ["E:/x/alpha"] }, "E:/x/alpha"), true, "完整 cwd 也认");
  assert.equal(workspaceAllowed({ onlyWorkspaces: ["beta"] }, "E:/x/alpha"), false);
  assert.deepEqual(rulesOf({ rules: { onlyWorkspaces: [" alpha ", "", 7] } }).onlyWorkspaces, ["alpha"], "非串与空串丢掉");
}

// 50) fields：正文按勾选增减
{
  const full = formatMessage({
    label: "✅ 任务完成", title: "标题", cwd: "E:/x/alpha", phrase: "报错",
    sessionId: "session-1", at: "2026-10-14T00:00:00.000Z", fields: { sessionId: true, time: true },
    brief: "改完了，① 会话标题已修好。",
  });
  assert.equal(full.split(NL)[0], "✅ 任务完成 | task-notify | 标题");
  assert.ok(full.includes("工作区: alpha"), full);
  assert.ok(full.includes("原因: 报错"), full);
  assert.ok(full.includes("会话: 标题"), "「会话」行给人话标题而不是裸 id: " + full);
  assert.ok(
    formatMessage({ label: "✅", title: "", cwd: "E:/x/alpha", phrase: "", sessionId: "session-9", fields: { sessionId: true } }).includes("会话: session-9"),
    "没有标题时才退回裸 session id",
  );
  assert.ok(full.includes("时间: 2026-10-14T00:00:00.000Z"), full);
  assert.ok(full.includes("内容: 改完了，① 会话标题已修好。"), full);
  assert.ok(
    !formatMessage({ label: "✅", title: "t", cwd: "E:/x/alpha", phrase: "", fields: { brief: false }, brief: "不该出现。" }).includes("内容:"),
    "brief 关掉就不带内容行",
  );
  assert.equal(
    formatMessage({ label: "✅", title: "", cwd: "E:/x/alpha", phrase: "", fields: { title: false, workspace: false, reason: false } }),
    "✅ | task-notify | alpha",
    "全关只剩首行",
  );
  assert.equal(formatMessage({ label: "✅", cwd: "", phrase: "" }), ["✅ | task-notify | unknown", "工作区: unknown"].join(NL), "缺省仍带工作区行");
}

// 50b) answerBrief / firstSentence：从事件流本地摘本轮答复首句（不调模型、0 token）
{
  const events = [
    { type: "assistant/message", data: { turn: 1, message: { content: [{ type: "text", text: "先说明一下。后面还有话。" }] } } },
    { type: "assistant/message", surfaceOp: "append", data: { turn: 2, interrupted: true, message: { content: [{ type: "text", text: "半截话" }] } } },
    { type: "assistant/message", surfaceOp: "append", data: { turn: 3, message: { content: [{ type: "text", text: "```js\nconst a = 1;\n```\n改完了，① 会话标题已修好。" }, { type: "tool_use", name: "x" }] } } },
  ];
  assert.equal(answerBrief({ events }, 3), "改完了，① 会话标题已修好。", "丢代码块、只取 text 块、切到第一个句末");
  assert.equal(answerBrief({ events }, 1), "先说明一下。", "只看本轮；surfaceOp 缺失也认");
  assert.equal(answerBrief({ events }, 2), "", "最后一条被打断就不给摘要，不拿中途解说冒充结论");
  assert.equal(answerBrief({ snapshotEvents: () => events }, 3), "改完了，① 会话标题已修好。", "snapshotEvents 形态同样认");
  assert.equal(answerBrief({ events: [] }, 3), "", "本轮没有回复就是空");
  assert.equal(answerBrief(null, 1), "", "没有会话也不炸");
  const long = firstSentence("甲".repeat(200));
  assert.equal(long.length, 80, "超长首句截到 80 字符");
  assert.ok(long.endsWith("…"), "截断要带省略号");
  assert.equal(firstSentence(""), "", "空文本给空串");
}

// 51) onlyWorkspaces 真的拦投递（计入 filteredWorkspace，不是静默丢），并把见过的工作区报给卡片
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding({ onlyWorkspaces: ["alpha"] })));
  ctx._emit("session/event", session("s1", "E:/x/beta"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 0, "不在白名单的工作区不发");
  const body = await readStatus(ctx, "GET");
  assert.equal(body.filteredWorkspace, 1);
  assert.equal(body.observed.length, 1, "见过的工作区要记下来，卡片才有东西可勾");
  assert.equal(body.observed[0].name, "beta");
  assert.equal(body.observed[0].count, 1);

  ctx._emit("session/event", session("s2", "E:/x/alpha"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1, "白名单里的照发");
  assert.ok(im.calls[0].text.includes("工作区: alpha"), im.calls[0].text);

  const describe = await callBridge(ctx, BRIDGE + "/describe");
  assert.equal(describe.body.value.observed.length, 2, "桥的 describe 也要给见过的工作区");
  assert.deepEqual(describe.body.value.observed.map((item) => item.name).sort(), ["alpha", "beta"], "两个工作区都在（次数相同按见识先后）");
}

// 52) 会话标题：事件流里最后一条 session/title（用户重命名）就是通知里的名字
{
  const events = [
    { type: "session/title", data: { title: "自动生成的旧标题", source: { kind: "system" } } },
    { type: "session/title", data: { title: "DSH桌面版本地代理模型选择插件", source: { kind: "user" } } },
    { type: "assistant/message", surfaceOp: "append", data: { turn: 1, message: { content: [{ type: "text", text: "改完了，通知里的会话改成标题了。" }] } } },
  ];
  const header = { id: "s1", cwd: "E:/x/a", type: "session", version: 7, createdAt: 0, isSeeded: false, delegationDepth: 0 };
  assert.equal(sessionTitle({}, { header, events }), "DSH桌面版本地代理模型选择插件", "取最后一条 session/title");
  assert.equal(sessionTitle({}, { header, snapshotEvents: () => events }), "DSH桌面版本地代理模型选择插件", "snapshotEvents 形态一样认");
  assert.equal(sessionTitle({ sessionTitle: { get: () => ({ title: "服务给的标题" }) } }, { header }), "服务给的标题", "没有事件才回退服务");

  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding({ fields: { sessionId: true } })));
  ctx._emit("session/event", { header, events }, turnEnd(1, { kind: "completed" }));
  await settle();
  const text = im.calls[0].text;
  assert.ok(text.startsWith("✅ 任务完成 | task-notify | DSH桌面版本地代理模型选择插件"), text);
  assert.ok(text.includes("会话: DSH桌面版本地代理模型选择插件"), "「会话」行也是重命名后的标题: " + text);
  assert.ok(!text.includes("会话: s1"), "不把裸 session id 塞进通知: " + text);
  assert.ok(text.includes("内容: 改完了，通知里的会话改成标题了。"), "turn/end → answerBrief → deliver 接线：正文带本轮答复首句（本地摘取，0 token）: " + text);
}

// 53) 「通知哪些工作区」列宿主的全部工作区（storage 登记表），不只是跑过的
{
  const dir = mkdtempSync(join(tmpdir(), "task-notify-ws-"));
  try {
    writeFileSync(join(dir, "workspace.json"), JSON.stringify({
      unit: { name: "workspace", version: 2 },
      tables: {
        workspaces: {
          w1: { path: "E:/p/alpha", title: "自制插件", sessionIds: ["s1", "s2"] },
          w2: { path: "E:/p/beta", title: "", sessionIds: [] },
          w3: { path: "   ", title: "空路径不该出现", sessionIds: [] },
        },
      },
    }));
    process.env.DSH_STORAGES_DIR = dir;
    const im = fakeFeishu();
    const ctx = makeCtx({ feishu: im.service });
    apply(ctx, ctx._setConfig(binding()));
    let body = await readStatus(ctx, "GET");
    assert.deepEqual(body.observed.map((item) => item.name), ["alpha", "beta"], "登记在册的两个都列出来（按会话数从多到少），空路径丢掉");
    assert.equal(body.observed[0].title, "自制插件", "带上工作区标题");
    assert.equal(body.observed[0].count, 2, "括号里的数字是会话数");
    const described = await callBridge(ctx, BRIDGE + "/describe");
    assert.equal(described.body.value.observed.length, 2, "桥的 describe 用同一份清单");

    ctx._emit("session/event", session("s9", "E:/p/gamma"), turnEnd(1, { kind: "completed" }));
    await settle();
    body = await readStatus(ctx, "GET");
    assert.deepEqual(body.observed.map((item) => item.name), ["alpha", "gamma", "beta"], "跑过但没登记的工作区也补进来");
  } finally {
    process.env.DSH_STORAGES_DIR = NO_STORAGES;
  }
}

// 54) H1：桥只认本机来源 —— 隧道域名 Host 与跨站 Origin 一律 403
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));

  const tunneled = await callBridge(ctx, BRIDGE + "/describe", { headers: { host: "8c0bba4adb190f63.dsh-market.com" } });
  assert.equal(tunneled.status, 403, "隧道域名转发进来时 Host 不是回环，必须拒");
  assert.equal(tunneled.body.code, "forbidden");

  const crossSite = await callBridge(ctx, BRIDGE + "/mutate", {
    method: "POST",
    body: { ns: "task-notify", ops: [] },
    headers: { origin: "https://evil.example" },
  });
  assert.equal(crossSite.status, 403, "任意网页发起的跨站写必须拒");

  const noHost = await callBridge(ctx, BRIDGE + "/test", { method: "POST", body: {}, headers: { host: undefined } });
  assert.equal(noHost.status, 403, "没有 Host 头也拒");

  const localhost = await callBridge(ctx, BRIDGE + "/describe", { headers: { host: "localhost:19387", origin: "http://localhost:19387" } });
  assert.equal(localhost.status, 200, "localhost 前端照常能读");
  const noOrigin = await callBridge(ctx, BRIDGE + "/describe");
  assert.equal(noOrigin.status, 200, "无 Origin（同源/桌面壳）照常能读");
}

// 55) H2：POST 只吃 application/json —— text/plain 这种免预检的跨站写要被 415 挡掉
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));

  const plain = await callBridge(ctx, BRIDGE + "/mutate", {
    method: "POST",
    body: { ns: "task-notify", ops: [] },
    headers: { "content-type": "text/plain" },
  });
  assert.equal(plain.status, 415, "text/plain 是 CORS 安全列类型，必须按类型拒");
  assert.equal(plain.body.code, "unsupported-media-type");

  const absent = await callBridge(ctx, BRIDGE + "/test", { method: "POST", body: {}, headers: { "content-type": undefined } });
  assert.equal(absent.status, 415, "没有 content-type 也拒");

  const json = await callBridge(ctx, BRIDGE + "/mutate", { method: "POST", body: { ns: "task-notify", ops: [] } });
  assert.equal(json.status, 200, "application/json 照常");
}

// 56) H3：状态面同样只认本机来源，且不再回吐磁盘路径与会话 id
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  ctx._emit("session/event", session("s1", "E:/x/beta"), turnEnd(1, { kind: "completed" }));
  await settle();

  const tunneled = await callBridge(ctx, "/_task-notify/status", { headers: { host: "8c0bba4adb190f63.dsh-market.com" } });
  assert.equal(tunneled.status, 403, "状态面也要挡隧道域名");

  const local = await callBridge(ctx, "/_task-notify/status");
  assert.equal(local.status, 200);
  assert.equal(local.body.observed[0].name, "beta", "计数与目录名照给");
  assert.equal(local.body.observed[0].count, 1);
  assert.ok(!("cwd" in local.body.observed[0]), "不回吐完整磁盘路径");
  assert.ok(!JSON.stringify(local.body).includes("E:/x/beta"), "路径不得出现在响应任何角落");
  assert.ok(!JSON.stringify(local.body).includes("s1"), "session id 不得出现在响应里");
  assert.equal(local.body.last.sessionId, undefined, "last 里也不带 sessionId");
  assert.equal(typeof local.body.last.at, "string", "时间戳留着，排障要看");
}

// 57) M1：发送没被接受就不记账 —— 同一轮重放（会话重载）时还能补推
{
  const im = fakeFeishu({ send: (n) => (n === 1 ? { sent: false } : { sent: true }) });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1, "第一次照发");
  assert.equal((await readStatus(ctx)).failed, 1, "被平台拒了记 failed");

  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 2, "上一轮没发成，重放这次要重试（旧代码这里会静默去重）");
  assert.equal((await readStatus(ctx)).notified, 1, "第二次收下了才记账");

  // 发成了就不再重推
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 2, "收下之后同一轮不重复推");
  assert.equal((await readStatus(ctx)).deduped, 1, "这次才算去重命中");
}

// 58) M2：body 传到一半客户端断开 → 照常回包，不许把异常漏成未处理拒绝
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  const aborted = await callBridge(ctx, BRIDGE + "/mutate", { method: "POST", bodyError: true });
  assert.equal(aborted.status, 400, "断开按畸形 body 处理，回包而不是抛穿");
  assert.equal(aborted.body.code, "settings-rejected");
  assert.notEqual(aborted.body.code, "bridge-threw", "不许变成 500");
}

// 59) M3：上游不给 turn 时也不许退化成「一个会话只推一条」
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  const noTurn = (time) => ({ type: "turn/end", time, data: { reason: { kind: "completed" } } });

  ctx._emit("session/event", session("s1", "E:/x/a"), noTurn(1000));
  await settle();
  ctx._emit("session/event", session("s1", "E:/x/a"), noTurn(2000));
  await settle();
  assert.equal(im.calls.length, 2, "两轮（时间戳不同）各推一次");

  ctx._emit("session/event", session("s1", "E:/x/a"), noTurn(1000));
  await settle();
  assert.equal(im.calls.length, 2, "同一条事件重放（时间戳相同）照样去重");
  assert.equal((await readStatus(ctx)).deduped, 1);
}

// 60) M5：通道挂起要有超时，别把这一轮永远挂住
await assert.rejects(withTimeout(new Promise(() => {}), 20, "send"), /timed out/, "withTimeout 超时抛错");
assert.equal(await withTimeout(Promise.resolve("done"), 50, "send"), "done", "没超时照常返回");
{
  const im = fakeFeishu({ send: () => new Promise(() => {}) });
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, ctx._setConfig(binding()));
  const before = SEND_LIMITS.sendMs;
  SEND_LIMITS.sendMs = 30;
  try {
    ctx._emit("session/event", session("s1", "E:/x/a"), { type: "turn/end", time: 1000, data: { turn: 1, reason: { kind: "completed" } } });
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const status = await readStatus(ctx);
    assert.equal(status.failed, 1, "发送超时按失败算");
    assert.equal(status.notified, 0);
    assert.equal(status.deduped, 0, "没被平台收下就不记账，会话重放还能补推");
  } finally {
    SEND_LIMITS.sendMs = before;
  }
}

// 61) M6：展示路径(storedRules)与投递路径(rulesOf)的骨架必须同源，只有 targets/workspaces 的策略不同
{
  const rules = {
    enabled: true,
    format: "markdown",
    skipSubagents: false,
    notifyQuestions: false,
    statuses: { aborted: false },
    onlyWorkspaces: ["a", "", 3],
    fields: { time: true },
  };
  const shown = storedRules({ rules });
  const sent = rulesOf({ rules });
  for (const key of ["enabled", "format", "skipSubagents", "notifyQuestions", "statuses", "onlyWorkspaces", "fields"]) {
    assert.deepEqual(shown[key], sent[key], "骨架键 " + key + " 两条路径必须一致（改了骨架只改一边就会红）");
  }
  assert.equal(shown.format, "markdown");
  assert.equal(shown.statuses.aborted, false);
  assert.equal(sent.statuses.aborted, false);
  assert.equal(shown.fields.time, true);
  assert.equal(shown.fields.sessionId, false, "fields 缺省值仍在（来自 schema）");
  assert.equal(sent.statuses.completed, true, "statuses 缺省值仍在（来自 schema）");
}

// 62) 时间戳用本地钟点 + 时区偏移，不再是 UTC 的 Z（L2）。
{
  const date = new Date(2026, 9, 17, 13, 38, 59); // 本地钟点
  const stamp = localIso(date);
  assert.match(stamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/, "时间戳要带时区偏移");
  assert.equal(stamp.slice(11, 19), "13:38:59", "时间戳要用本地钟点");
  assert.equal(Date.parse(stamp), date.getTime(), "带偏移的时间戳要能解析回同一时刻");
  const text = formatMessage({ label: "✅ 任务完成", title: "T", cwd: "E:/x/alpha", phrase: "", question: null, sessionId: "s1", at: undefined, brief: "", fields: { ...FIELD_DEFAULTS, time: true } });
  const line = text.split(String.fromCharCode(10)).find((row) => row.startsWith("时间: "));
  assert.ok(line !== undefined && /[+-]\d{2}:\d{2}$/.test(line), "通知里的时间要带本地偏移");
  assert.ok(!/Z$/.test(line), "通知里的时间不能是 UTC 的 Z 结尾");
}

// 63) 工作区登记表按 mtime 缓存：没变不重读、变了立刻反映（L4）。
{
  const dir = mkdtempSync(join(tmpdir(), "tn-ws-"));
  const file = join(dir, "workspace.json");
  let stamp = 1_700_000_000_000;
  const write = (paths) => {
    const workspaces = {};
    paths.forEach((path, index) => { workspaces["u" + index] = { path, title: "T", sessionIds: ["s" + index] }; });
    writeFileSync(file, JSON.stringify({ tables: { workspaces } }), "utf8");
    // mtime 必须每次不同且可预期：真实写入很容易挤在同一毫秒，靠 Date.now() 会偶发假绿。
    utimesSync(file, new Date(stamp), new Date(stamp));
    stamp += 60_000;
  };
  write(["E:/x/alpha"]);
  process.env.DSH_STORAGES_DIR = dir;
  assert.deepEqual(storedWorkspaces().map((item) => item.name), ["alpha"], "第一次读到 1 个工作区");
  assert.deepEqual(storedWorkspaces().map((item) => item.name), ["alpha"], "文件没变时复用缓存、结果一致");
  write(["E:/x/beta"]);
  assert.deepEqual(storedWorkspaces().map((item) => item.name), ["beta"], "文件变了要立刻反映，不能吃旧缓存");
  process.env.DSH_STORAGES_DIR = NO_STORAGES;
}

// 64) 桥的排查体验：body 超限回 413、畸形 JSON 回 400，配置类响应带 no-store（L5）。
{
  const ctx = makeCtx({ feishu: fakeFeishu().service });
  apply(ctx, ctx._setConfig(binding()));
  const big = await callBridge(ctx, BRIDGE + "/test", { method: "POST", body: { pad: "x".repeat(300 * 1024) } });
  assert.equal(big.status, 413, "超过 256KB 要回 413");
  assert.equal(big.body.code, "body-too-large", "超限的 code 要跟畸形 JSON 分开");
  const broken = await callBridge(ctx, BRIDGE + "/mutate", { method: "POST", rawBody: "{oops" });
  assert.equal(broken.status, 400);
  assert.equal(broken.body.code, "settings-rejected");
  const ok = await callBridge(ctx, BRIDGE + "/describe");
  assert.equal(ok.headers["cache-control"], "no-store", "配置类响应不许被缓存");
  const status = await readStatus(ctx);
  assert.ok(!Object.prototype.hasOwnProperty.call(status, "accounts"), "status 不再重复吐一份 accounts（文档字段只有 bots）");
  assert.ok(Array.isArray(status.bots), "bots 仍在");
}

// 65) L6(iii)：同名不同路径的工作区各记各的，不能并成一个键
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding());
  ctx._emit("session/event", session("sA", "E:/a/dupwork"), turnEnd(1, { kind: "completed" }));
  ctx._emit("session/event", session("sB", "E:/b/dupwork"), turnEnd(1, { kind: "completed" }));
  await settle();
  const res = await readStatus(ctx);
  const status = res && res.body ? res.body : res;
  const rows = (status.observed ?? []).filter((item) => item.name === "dupwork");
  assert.equal(rows.length, 1, "同名工作区在卡片里仍显示一行");
  assert.equal(rows[0].count, 1, "两个同名不同路径的工作区各算 1 次（按目录名做键会累加成 2）");
}

// 66) 异常结束先等一会：没人续跑，到点照常推
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({ autoContinueGraceMs: 30 }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "interrupted" }));
  await settle();
  assert.equal(im.calls.length, 0, "延迟判定期间先不发");
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(im.calls.length, 1, "没人续跑 → 到点照常推");
  assert.ok(im.calls[0].text.startsWith("⚠️ 任务中断"), im.calls[0].text);
}

// 67) 异常结束先等一会：期间被 auto-continue 续上（事件流出现更大 turn）→ 不推
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({ autoContinueGraceMs: 30 }));
  const s = session("s1", "E:/x/a");
  s.events = [
    { type: "turn/end", data: { turn: 1, reason: { kind: "interrupted" } } },
    { type: "user/message", data: { turn: 2 } },
  ];
  ctx._emit("session/event", s, turnEnd(1, { kind: "interrupted" }));
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(im.calls.length, 0, "已续跑 → 这条中断通知不推");
  const status = await readStatus(ctx);
  assert.equal(status.suppressed, 1, "被吞掉的计入 suppressed");
}

// 68) 完成类不受延迟影响（延迟判定只作用于异常结束）
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({ autoContinueGraceMs: 60000 }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1, "completed 立即推，不等");
}

// 69) 会话正显示在屏幕上且人在动 → 不推
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({}));
  const res = await callBridge(ctx, BRIDGE + "/presence", { method: "POST", body: { sessionId: "s1", visible: true, lastInputAt: Date.now() } });
  assert.equal(res.body.ok, true, "presence 上报成功");
  assert.equal(res.body.value.watching, true, "刚报完即算在看");
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 0, "正在看 → 不推");
  const status = await readStatus(ctx);
  assert.equal(status.skippedWatching, 1, "计入 skippedWatching");
  assert.equal(status.seen, 1, "仍然计入 seen");
}

// 70) 上报还在、但很久没输入（人走了）→ 照常推
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({ afkAfterMs: 60000 }));
  await callBridge(ctx, BRIDGE + "/presence", { method: "POST", body: { sessionId: "s1", visible: true, lastInputAt: Date.now() - 10 * 60 * 1000 } });
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1, "人不在 → 照常推");
}

// 71) 在看的是别的会话 → 这个会话照常推
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({}));
  await callBridge(ctx, BRIDGE + "/presence", { method: "POST", body: { sessionId: "other", visible: true, lastInputAt: Date.now() } });
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1, "看的是别人 → 照常推");
}

// 72) 标签页切走（visible:false）→ 立刻恢复推送
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({}));
  await callBridge(ctx, BRIDGE + "/presence", { method: "POST", body: { sessionId: "s1", visible: true, lastInputAt: Date.now() } });
  await callBridge(ctx, BRIDGE + "/presence", { method: "POST", body: { sessionId: "s1", visible: false, lastInputAt: Date.now() } });
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1, "页面不可见 → 照常推");
}

// 73) 关掉 skipWhenWatching → 在看也推；上报缺 sessionId 被拒
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding({ skipWhenWatching: false }));
  const rejected = await callBridge(ctx, BRIDGE + "/presence", { method: "POST", body: { visible: true } });
  assert.equal(rejected.body.ok, false, "缺 sessionId 被拒");
  assert.equal(rejected.status, 200, "拒绝也走 200 + ok:false");
  await callBridge(ctx, BRIDGE + "/presence", { method: "POST", body: { sessionId: "s1", visible: true, lastInputAt: Date.now() } });
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  assert.equal(im.calls.length, 1, "开关关掉 → 在看也推");
}

// 74) 事件账本：判定与投递结果落盘；重启后计数与最近记录从账本恢复（不重发）
{
  const im = fakeFeishu();
  const ctx = makeCtx({ feishu: im.service });
  apply(ctx, binding());
  const ledgerFile = process.env.TASK_NOTIFY_LEDGER;
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  // 同一轮重放：第二轮去重，账本要能看出「被去重」而不是凭空少一条
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  const entries = readFileSync(ledgerFile, "utf8").split(NL).filter(Boolean).map((line) => JSON.parse(line));
  // 投递是 fire-and-forget，落地顺序可能晚于下一轮，所以只断言集合。
  assert.deepEqual(entries.map((item) => item.o).sort(), ["deduped", "sent", "turn", "turn"], "账本逐条记下判定与投递结果");
  assert.equal(entries.find((item) => item.o === "sent").ch, "feishu", "投递那一条带渠道");
  assert.equal(entries[0].kind, "completed", "轮次那一条带结束原因");

  // 换个宿主进程（新 ctx、同一个账本文件）：计数接着上次，且不会把历史轮次重推一遍。
  const im2 = fakeFeishu();
  const ctx2 = makeCtx({ feishu: im2.service });
  process.env.TASK_NOTIFY_LEDGER = ledgerFile;
  apply(ctx2, binding());
  const status = await readStatus(ctx2);
  assert.equal(status.seen, 2, "seen 从账本恢复");
  assert.equal(status.notified, 1, "notified 从账本恢复");
  assert.equal(status.deduped, 1, "deduped 从账本恢复");
  assert.equal(im2.calls.length, 0, "恢复计数不该重发历史通知");
  assert.equal(status.ledger.lines, 4, "账本行数回带");
  assert.ok(status.ledger.recent.some((item) => item.o === "deduped"), "最近记录带上判定结果");
}

// 75) 桌面提醒信箱：没有绑定任何收件目标也要产出一条（电脑上先叫一声），客户端按 since 增量取
{
  const ctx = makeCtx({ feishu: fakeFeishu().service });
  apply(ctx, binding({ targets: [] }));
  ctx._emit("session/event", session("s1", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  const first = await callBridge(ctx, BRIDGE + "/alerts", { method: "POST", body: { since: 0 } });
  assert.equal(first.body.ok, true, "信箱可读");
  assert.equal(first.body.value.alerts.length, 1, "没配 IM 目标也产出桌面提醒");
  assert.equal(first.body.value.alerts[0].kind, "completed", "带上结束原因");
  assert.equal(first.body.value.alerts[0].sessionId, "s1", "带上会话 id，点气泡才能跳过去");
  assert.equal(first.body.value.desktop.notice, true, "同时回带桌面开关");
  assert.equal(first.body.value.desktop.sound, "beep", "回带提示音设置");
  assert.equal(first.body.value.desktop.native, process.platform === "win32", "Windows 上回带「宿主直发原生气泡」，页面就不重复弹");
  const cursor = first.body.value.since;
  assert.ok(cursor > 0, "返回游标");

  ctx._emit("session/event", session("s2", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  const next = await callBridge(ctx, BRIDGE + "/alerts", { method: "POST", body: { since: cursor } });
  assert.equal(next.body.value.alerts.length, 1, "增量只回新的那条");
  assert.equal(next.body.value.alerts[0].sessionId, "s2");
  const again = await callBridge(ctx, BRIDGE + "/alerts", { method: "POST", body: { since: next.body.value.since } });
  assert.equal(again.body.value.alerts.length, 0, "没有新提醒时返回空数组");

  const bad = await callBridge(ctx, BRIDGE + "/alerts", { method: "POST", body: { since: "x" } });
  assert.equal(bad.body.ok, true, "垃圾游标按 0 处理，不报错");
  assert.ok(bad.body.value.alerts.length >= 2, "从头回放");
}

// 76) 「试一下桌面提醒」：宿主直接塞一条，不依赖会话结束，也不受「看着就不推」影响
{
  const ctx = makeCtx({ feishu: fakeFeishu().service });
  apply(ctx, binding({ targets: [], skipWhenWatching: true }));
  const before = await callBridge(ctx, BRIDGE + "/alerts", { method: "POST", body: { since: 0 } });
  assert.equal(before.body.value.alerts.length, 0, "一开始信箱是空的");

  // 模拟「用户正看着 s9」：紧接着的 turn/end 会被吞掉，但测试提醒必须照发。
  await callBridge(ctx, BRIDGE + "/presence", { method: "POST", body: { sessionId: "s9", visible: true, lastInputAt: Date.now() } });
  ctx._emit("session/event", session("s9", "E:/x/a"), turnEnd(1, { kind: "completed" }));
  await settle();
  const swallowed = await callBridge(ctx, BRIDGE + "/alerts", { method: "POST", body: { since: 0 } });
  assert.equal(swallowed.body.value.alerts.length, 0, "看着的会话照旧不吵");

  const made = await callBridge(ctx, BRIDGE + "/alerts/test", { method: "POST", body: {} });
  assert.equal(made.body.ok, true, "测试提醒可发");
  const alert = made.body.value.alerts[made.body.value.alerts.length - 1];
  assert.equal(alert.kind, "test", "打上 test 标记，不会被当成真任务");
  assert.equal(alert.sessionId, "", "sessionId 为空，客户端不会以为用户在看着它");
  assert.equal(made.body.value.desktop.notice, true, "回带桌面开关");
  assert.equal(made.body.value.desktop.sticky, true, "回带「气泡常驻」(noticeSticky) 开关");
  assert.equal(typeof made.body.value.epoch, "string", "回带信箱纪元：宿主重启后编号归零，客户端要知道换了一轮");
  assert.ok(made.body.value.epoch.length > 0, "纪元非空");

  const polled = await callBridge(ctx, BRIDGE + "/alerts", { method: "POST", body: { since: 0 } });
  assert.equal(polled.body.value.alerts.length, 1, "测试提醒进了增量信箱");

  // 预览稿：能分别演示「完成 / 失败 / 要你选」，气泡上的文案跟着 kind 走。
  const errPreview = await callBridge(ctx, BRIDGE + "/alerts/test", { method: "POST", body: { kind: "error" } });
  const errAlert = errPreview.body.value.alerts[errPreview.body.value.alerts.length - 1];
  assert.equal(errAlert.kind, "error", "预览稿带上它模拟的事件类型");
  assert.equal(errAlert.label, "❌ 任务失败", "失败预览用失败文案");
  assert.ok(String(errAlert.brief).length > 0, "失败预览带一句原因");
  const askPreview = await callBridge(ctx, BRIDGE + "/alerts/test", { method: "POST", body: { kind: "question" } });
  const askAlert = askPreview.body.value.alerts[askPreview.body.value.alerts.length - 1];
  assert.equal(askAlert.kind, "question", "问句预览的 kind");
  assert.equal(askAlert.label, "❓ 需要你选择", "问句预览用提问文案");
  const donePreview = await callBridge(ctx, BRIDGE + "/alerts/test", { method: "POST", body: { kind: "completed" } });
  const doneAlert = donePreview.body.value.alerts[donePreview.body.value.alerts.length - 1];
  assert.equal(doneAlert.label, "✅ 任务完成", "完成预览用完成文案");

  const status = await callBridge(ctx, "/_task-notify/status", { method: "GET" });
  assert.ok(status.body.alerts.polls >= 3, "轮询次数记在 status 里（区分「没产出」和「页面没在轮询」）");
}

console.log("dsh-task-notify selftest: ok");
