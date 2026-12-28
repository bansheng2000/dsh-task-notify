/**
 * dsh-task-notify — 任务完成 / 失败 / 取消通知（投递通道走飞书 lark-cli）
 *
 * 宿主契约（已从 app.asar 与本机插件包逐字核实）：
 *  - `ctx.on("session/event", (session, event) => ...)` 中 `event.type === "turn/end"`
 *    带 `data.reason`，是唯一能把轮次结束原因（completed / aborted / blocked /
 *    error / max-tokens / interrupted / forked 与 AgentCancelCause）递到插件面前的
 *    通道，且天然覆盖所有工作区的所有会话，零轮询。
 *  - session.header 的合法字段只有 type / version / id / createdAt / isSeeded /
 *    delegationDepth + cwd / parentSession / origin / agentPreset（asar HEADER_KEYS）。
 *    所以「任务标识」只能取 header.id + header.cwd；subagent 靠 delegationDepth 过滤。
 *  - 发送口是 lib/feishu.js：起 lark-cli 子进程（bot 身份）发消息。DSH 自带的
 *    @deepseek-ai/dsh-feishu 只托管 CLI 与账号授权，不注册通知钩子，所以通道自带。
 *    收件人跨所有 lark-cli 应用多选（每项带 appProfile + userOpenId），
 *    按各自所属应用以 bot 身份逐个投递；一个都不勾就不发，绝不回退当前登录本人。
 *
 * 用户已逐项确认的设计取舍：
 *  1) 判定来源 = 事件订阅 turn/end
 *  2) 文案 = 首行「状态 | task-notify | 会话标题」+ 正文「字段: 值」逐行，
 *     失败 / 取消追加「原因: ...」（用户按微信里那份自检报告的版式定的）
 *  3) 通道不可用（lark-cli 缺失 / 未授权）= 跳过 + 记日志 + 计数，不报错打断
 *  4) 会话级去重：同一 sessionId + 同一结束原因只推一次
 *  5) 投递路径：飞书 bot → 跨应用勾选的收件账号；未勾选则完全不投递
 *  7) 每种结束原因（completed / error / aborted / …）各有一个 statuses 开关
 *  8) 开关都在插件自己的设置卡片里改（plugins.row.config，
 *     走 /api/dsh-task-notify-settings 桥），落盘即生效，不用重启 DSH
 */

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import z from "@deepseek-ai/schemastery";
import { makeBridgeRoutes, isLoopbackRequest } from "./bridge.js";
import { attachFloatisle } from "./floatisle.js";
import { createFeishu } from "./feishu.js";

const NS = "task-notify";

/**
 * turn/end 的 reason.kind → 单行文案前缀。
 * TurnEndReasonMap 全量（asar 逐字）：completed | aborted | blocked |
 * error | max-tokens | interrupted | forked。
 */
const STATUS_LABELS = Object.freeze({
  completed: "✅ 任务完成",
  error: "❌ 任务失败",
  aborted: "⚠️ 任务已取消",
  blocked: "⛔ 任务被拦截",
  "max-tokens": "⚠️ 任务中断（超出最大长度）",
  interrupted: "⚠️ 任务中断",
  forked: "🔀 任务已分叉",
});

/** 会话抛出待答问题时用的文案前缀（不是 turn/end 的结束原因，不进 statuses）。 */
const QUESTION_LABEL = "❓ 需要你选择";

/** AgentCancelCause → 可读短语，只在 aborted 时用。 */
const CAUSE_LABELS = Object.freeze({
  user: "用户主动终止",
  parent: "上级会话取消",
  hook: "插件中断",
  disposed: "会话释放",
  legacy: "旧格式未知原因",
  unknown: "原因未知",
});

/**
 * 每种结束原因一个开关（全开）。设置里逐项勾选，不想收哪种就关掉哪种；
 * 未知 kind（STATUS_LABELS 之外的）跟着 completed 走，避免新 reason 悄悄漏推。
 */
const Statuses = z.object({
  completed: z.boolean().default(true),
  error: z.boolean().default(true),
  aborted: z.boolean().default(true),
  blocked: z.boolean().default(true),
  "max-tokens": z.boolean().default(true),
  interrupted: z.boolean().default(true),
  forked: z.boolean().default(true),
});

/**
 * 通知正文里带哪些字段（正文越长微信越吵，所以逐项可关）。
 * title 关掉时首行退回工作区名，正文默认必带「工作区:」。
 */
const Fields = z.object({
  title: z.boolean().default(true),
  workspace: z.boolean().default(true),
  reason: z.boolean().default(true),
  /** 本轮答复的首句（本地摘取，不调模型、0 token）。 */
  brief: z.boolean().default(true),
  sessionId: z.boolean().default(false),
  time: z.boolean().default(false),
});

const Rules = z.object({
  enabled: z.boolean().default(true),
  format: z.string().default("plain"),
  /** 旧配置：发送应用（lark-cli profile name）；只留读入迁移，设置卡不再编辑。 */
  deliveryApp: z.string().default(""),
  /** 旧配置：单收件账号；读到时映射到 deliveryRecipients，兼容旧配置。 */
  deliveryUserOpenId: z.string().default(""),
  /** 旧配置：多选收件账号（deliveryApp 下的 userOpenId 数组）。 */
  deliveryUserOpenIds: z.array(z.string()).default([]),
  /** 跨应用收件人列表：{appProfile, userOpenId}，空数组 = 不发送。 */
  deliveryRecipients: z.array(z.object({
    appProfile: z.string().default(""),
    userOpenId: z.string().default(""),
  })).default([]),
  /** 跳过 subagent 的轮次结束，只报顶层任务。 */
  skipSubagents: z.boolean().default(true),
  /** 会话抛出待答问题（ask_user_question）时也推一条；独立于 statuses。 */
  notifyQuestions: z.boolean().default(true),
  /**
   * 异常结束（error / interrupted / max-tokens）先等这么多毫秒再判定：
   * 期间会话被 dsh-auto-continue 续上了就不推。0 = 立即推。
   */
  autoContinueGraceMs: z.number().default(60000),
  /**
   * 你正在看这个会话（Web 页面停在它上面 + 最近有鼠标/键盘活动）就不推。
   * 没有客户端上报时照常推：CLI、headless、没开 Web GUI 都不会因此漏通知。
   */
  skipWhenWatching: z.boolean().default(true),
  /** 多久没有鼠标/键盘输入算「人不在」（超过就照常推），毫秒。 */
  afkAfterMs: z.number().default(60_000),
  /**
   * 桌面通知：任务结束时弹 Windows 系统通知（由 Web 客户端发原生 Notification），
   * 点一下跳到那条会话。只在打开着 DSH Web 页面时有效 —— 本机没有页面就没有弹窗。
   */
  desktopNotice: z.boolean().default(true),
  /**
   * 气泡常驻：置 requireInteraction —— Windows 上要人点一下/关掉才消失，
   * 不会几秒后自己滑走。系统级「通知显示时长」与专注助手仍可能截断，那不受插件控制。
   */
  noticeSticky: z.boolean().default(true),
  /** 标签页标题加未读标记（「(2) 会话标题」），切回页面就恢复。 */
  titleBadge: z.boolean().default(true),
  /**
   * Windows 原生气泡（宿主侧直发，不经页面）：便携版 Electron 没注册 AppUserModelID，
   * 页面里的 Notification 会被 Windows 静默丢掉 —— 这条走 PowerShell + WinRT，
   * 窗口最小化、藏在后台都弹得出来。开着时页面不再重复弹自己那个气泡。
   */
  nativeToast: z.boolean().default(true),
  /** 提示音：none / beep / chime / custom（custom 用 soundUrl）。 */
  sound: z.string().default("beep"),
  /** custom 提示音的地址（http(s) 链接，或站内可访问的音频路径）。 */
  soundUrl: z.string().default(""),
  /** 按结束原因开关：completed / error / aborted / blocked / max-tokens / interrupted / forked。 */
  statuses: Statuses.default({}),
  /** 只给这些工作区发通知：完整 cwd 或工作区目录名，空数组 = 全部工作区。 */
  onlyWorkspaces: z.array(z.string()).default([]),
  /** 通知正文包含哪些字段。 */
  fields: Fields.default({}),
});

/**
 * 浮岛（FloatIsle）桥的配置段：端点 + 心跳。缺省即生产默认值
 * （浮岛固定监听 127.0.0.1:47821 收事件、回调 127.0.0.1:47822）。
 * 必须在这份 Config 里显式声明：只在 lib/floatisle.js 里读 config.floatisle
 * 而 schema 不认这个键时，宿主会把它当成未知字段丢掉，桥就永远按缺省值跑。
 */
const Floatisle = z.object({
  enabled: z.boolean().default(true),
  eventHost: z.string().default("127.0.0.1"),
  eventPort: z.number().default(47821),
  decisionHost: z.string().default("127.0.0.1"),
  decisionPort: z.number().default(47822),
  /** 心跳间隔：浮岛 25 秒收不到心跳就隐藏任务区，10 秒留两拍余量。 */
  heartbeatMs: z.number().default(10_000),
  turnEndHoldMs: z.number().default(5_000),
  approvalHoldMs: z.number().default(0),
  /** 一份 client 多久没产生事件就标 stale（/status 里只标注，不参与审批仲裁）。 */
  clientStaleAfterMs: z.number().default(600_000),
});

const Config = z.object({ rules: Rules.volatile(), floatisle: Floatisle.volatile() });

/** 整套 rules 的缺省值：直接问 schema 要，别再手抄一份（抄一份必然和上面漂移）。 */
const DEFAULTS = Object.freeze(Rules({}));

/** statuses 的缺省值：七种结束原因全开 —— 取自 Statuses 自己。 */
const STATUS_DEFAULTS = Object.freeze(Statuses({}));

/** fields 的缺省值：标题/工作区/原因/首句带上，会话 id 与时间默认不带 —— 取自 Fields 自己。 */
const FIELD_DEFAULTS = Object.freeze(Fields({}));

/** 延迟判定的上限：等太久不如立刻推。 */
const GRACE_MAX_MS = 600_000;

/** 延迟判定的等待时长：缺省 60s；NaN / 负数回缺省，小数取整，上限 10 分钟。 */
function graceMsOf(value) {
  if (!Number.isFinite(value)) return DEFAULTS.autoContinueGraceMs;
  return Math.max(0, Math.min(GRACE_MAX_MS, Math.trunc(value)));
}

/** 「人不在」判定窗口的上限：再长就等于永远在看，通知永远不推。 */
const AFK_MAX_MS = 600_000;

/** 判定窗口：缺省 1 分钟；NaN / 负数回缺省，小数取整，上限 10 分钟。 */
function afkMsOf(value) {
  if (!Number.isFinite(value)) return DEFAULTS.afkAfterMs;
  return Math.max(0, Math.min(AFK_MAX_MS, Math.trunc(value)));
}

/** 这个结束原因要不要通知：配置缺项 / 非布尔都按开处理，新 reason 不会静默漏推。 */
function statusEnabled(rules, kind) {
  const key = typeof kind === "string" && kind in STATUS_LABELS ? kind : "completed";
  return rules.statuses?.[key] !== false;
}

/** 去重集合上限（sessionId|kind|cause）。插满后淘汰最旧的一条。 */
const DEDUPE_CAP = 500;

/** 事件账本写满这么多行就压到最近 LEDGER_KEEP 行（有上限，但足够回看几个月）。 */
const LEDGER_CAP = 2000;
const LEDGER_KEEP = 500;
/** status / 卡片回带的最近记录条数。 */
const RECENT_CAP = 200;

/**
 * 账本文件：默认 ~/.dsh/task-notify/ledger.jsonl；TASK_NOTIFY_LEDGER 可覆盖（自检指向临时目录）。
 * 只记判定与投递结果，不记通知正文。
 */
function ledgerPath() {
  const override = process.env.TASK_NOTIFY_LEDGER;
  if (typeof override === "string" && override !== "") return override;
  return join(homedir(), ".dsh", "task-notify", "ledger.jsonl");
}

function unwrap(value) {
  return value !== null && typeof value === "object" && typeof value.get === "function" ? value.get() : value;
}

/** loader 传进来的 config 含 schemastery proxy 节点，值要 .get() 才能解出。 */
function resolveConfig(config) {
  if (config === null || typeof config !== "object") return {};
  const plain = {};
  for (const [key, value] of Object.entries(config)) plain[key] = unwrap(value);
  const rules = plain.rules;
  if (rules !== null && typeof rules === "object" && !Array.isArray(rules)) {
    const out = {};
    for (const [key, value] of Object.entries(rules)) out[key] = unwrap(value);
    plain.rules = out;
  }
  // floatisle 段同理：schema 节点要 .get() 才拿到普通对象，桥那边只认普通对象。
  const floatisle = plain.floatisle;
  if (floatisle !== null && typeof floatisle === "object" && !Array.isArray(floatisle)) {
    const out = {};
    for (const [key, value] of Object.entries(floatisle)) out[key] = unwrap(value);
    plain.floatisle = out;
  } else {
    plain.floatisle = unwrap(floatisle);
  }
  return plain;
}

/**
 * 规则骨架的唯一一份：enabled / format / skipSubagents / notifyQuestions / statuses /
 * onlyWorkspaces / fields 只在这里归一化。rulesOf（投递路径）与 storedRules（展示路径）
 * 都从它出发，省得以后加了新规则只改一边。
 * strict=true：enabled 必须是显式 true（投递路径）；false：只排除显式 false。
 */
function ruleSkeleton(rules, strict) {
  const legacyApp = typeof rules.deliveryApp === "string" ? rules.deliveryApp.trim() : "";
  const legacyIds = (() => {
    const picked = stringList(rules.deliveryUserOpenIds);
    const legacy = typeof rules.deliveryUserOpenId === "string" ? rules.deliveryUserOpenId.trim() : "";
    return picked.length > 0 ? picked : (legacy !== "" ? [legacy] : []);
  })();
  const stored = Array.isArray(rules.deliveryRecipients) ? rules.deliveryRecipients : [];
  const parsed = stored.map((one) => ({
    appProfile: typeof one?.appProfile === "string" ? one.appProfile.trim() : "",
    userOpenId: typeof one?.userOpenId === "string" ? one.userOpenId.trim() : "",
  })).filter((one) => one.userOpenId !== "");
  // 旧配置读入时映射到新字段；取消勾选后旧字段会被一起清空，不会再冒回来。
  const recipients = parsed.length > 0 ? parsed : legacyIds.map((userOpenId) => ({ appProfile: legacyApp, userOpenId }));
  return {
    enabled: strict ? rules.enabled === true : rules.enabled !== false,
    format: rules.format === "markdown" ? "markdown" : "plain",
    deliveryApp: legacyApp,
    deliveryUserOpenId: typeof rules.deliveryUserOpenId === "string" ? rules.deliveryUserOpenId.trim() : "",
    deliveryUserOpenIds: stringList(rules.deliveryUserOpenIds),
    deliveryRecipients: recipients,
    skipSubagents: rules.skipSubagents !== false,
    notifyQuestions: rules.notifyQuestions !== false,
    autoContinueGraceMs: graceMsOf(rules.autoContinueGraceMs),
    skipWhenWatching: rules.skipWhenWatching !== false,
    afkAfterMs: afkMsOf(rules.afkAfterMs),
    statuses: { ...STATUS_DEFAULTS, ...(rules.statuses ?? {}) },
    onlyWorkspaces: stringList(rules.onlyWorkspaces),
    fields: { ...FIELD_DEFAULTS, ...(rules.fields ?? {}) },
  };
}

function rulesOf(resolved) {
  const rules = { ...DEFAULTS, ...(resolved?.rules ?? {}) };
  return ruleSkeleton(rules, true);
}

/** 字符串列表归一化：非字符串项与空串丢掉。 */
function stringList(value) {
  return (Array.isArray(value) ? value : [])
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item !== "");
}

/** 配置里「实际存着什么」的 rules —— 只补默认值。 */
function storedRules(config) {
  const rules = { ...DEFAULTS, ...(resolveConfig(config)?.rules ?? {}) };
  return ruleSkeleton(rules, false);
}

/**
 * 工作区白名单：空 = 全部放行。目录名与完整 cwd 任一命中即算选中
 * （配置里两个写法都能写，用户从卡片勾的是目录名）。
 */
function workspaceAllowed(rules, cwd) {
  const list = stringList(rules?.onlyWorkspaces);
  if (list.length === 0) return true;
  const key = typeof cwd === "string" ? cwd.trim() : "";
  return list.includes(workspaceName(key)) || (key !== "" && list.includes(key));
}

/** 工作区取目录名；没 cwd 时给个可读的兜底。 */
function workspaceName(cwd) {
  if (typeof cwd !== "string" || cwd.trim() === "") return "unknown";
  const parts = cwd.trim().replace(/[\\/]+$/u, "").split(/[\\/]/u);
  return parts[parts.length - 1] || cwd.trim();
}

/** 登记表缓存：按文件路径 + mtimeMs 命中，status/describe 不再每次同步读盘。 */
const WORKSPACE_CACHE = { file: "", mtimeMs: -1, items: [] };

/**
 * 宿主登记的全部工作区：直接读 storage 单元 ~/.dsh/storages/workspace.json
 * （unit.workspace → tables.workspaces: {uuid: {path, title, sessionIds}}）。
 * 不走宿主服务：本机没有可 inject 的工作区注册面，硬写进模块级 inject 只会让
 * 整条 fiber 永不激活（通知直接哑掉）。DSH_STORAGES_DIR 只给自检指路。
 */
function storedWorkspaces() {
  const env = typeof process.env.DSH_STORAGES_DIR === "string" ? process.env.DSH_STORAGES_DIR.trim() : "";
  const dir = env !== "" ? env : join(homedir(), ".dsh", "storages");
  try {
    const file = join(dir, "workspace.json");
    const mtimeMs = statSync(file).mtimeMs;
    if (WORKSPACE_CACHE.file === file && WORKSPACE_CACHE.mtimeMs === mtimeMs) return WORKSPACE_CACHE.items;
    const json = JSON.parse(readFileSync(file, "utf8"));
    const table = json?.tables?.workspaces;
    if (table === null || typeof table !== "object") return [];
    const out = [];
    for (const item of Object.values(table)) {
      const path = typeof item?.path === "string" ? item.path.trim() : "";
      if (path === "") continue;
      const name = workspaceName(path);
      out.push({
        name,
        cwd: path,
        title: typeof item.title === "string" && item.title !== "" ? item.title : name,
        count: Array.isArray(item.sessionIds) ? item.sessionIds.length : 0,
        last: null,
      });
    }
    WORKSPACE_CACHE.file = file;
    WORKSPACE_CACHE.mtimeMs = mtimeMs;
    WORKSPACE_CACHE.items = out;
    return out;
  } catch {
    // 读不到就当没有：卡片退回「只列跑过的」，投递路径不受影响。
    return [];
  }
}

/** 失败 / 取消的原因短语；completed 等返回空串（不追加噪音）。 */
function reasonPhrase(reason) {
  if (reason === null || typeof reason !== "object") return "";
  if (reason.kind === "error") {
    const error = reason.error;
    const text = error !== null && typeof error === "object" ? error.message ?? error.code : undefined;
    return typeof text === "string" && text.trim() !== "" ? text.trim().slice(0, 120) : "未知错误";
  }
  if (reason.kind === "aborted") {
    const cause = reason.reason;
    const kind = cause !== null && typeof cause === "object" && typeof cause.kind === "string" ? cause.kind : "unknown";
    const detail = kind === "hook" && cause !== null && typeof cause === "object" && typeof cause.reason === "string"
      ? "：" + cause.reason.slice(0, 60)
      : "";
    return (CAUSE_LABELS[kind] ?? CAUSE_LABELS.unknown) + detail;
  }
  return "";
}

/** 会话事件流；不同宿主版本给 events 或 snapshotEvents，认不出来就是空表。 */
function sessionEvents(session) {
  const events = typeof session?.snapshotEvents === "function" ? session.snapshotEvents() : session?.events;
  return Array.isArray(events) ? events : [];
}

/**
 * 这一轮之后会话是否已经被接上了（dsh-auto-continue 续跑 / 有人插话）：
 * 事件流里出现更大的 turn 就算续上。只读、不调模型。
 */
function continuedAfter(session, turn) {
  if (!Number.isSafeInteger(turn)) return false;
  try {
    for (const event of sessionEvents(session)) {
      const later = event?.data?.turn;
      if (Number.isSafeInteger(later) && later > turn) return true;
    }
  } catch {
    // 读不到就当没续上：宁可多推一条，也别把真中断吞了。
  }
  return false;
}

/** 「内容」行最长多少字符：微信上一行别铺满整屏。 */
const BRIEF_MAX_CHARS = 80;

/**
 * 取一句人话：剥掉代码块与 markdown 记号、压平空白、切到第一个句末标点，超长截断。
 * 纯字符串处理 —— 这一行永远不花 token。
 */
function firstSentence(text) {
  const flat = String(text)
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/^#{1,6}\s*/gmu, "")
    .replace(/[*_`~]+/gu, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
  if (flat === "") return "";
  const cut = flat.search(/[。！？!?；;]/u);
  const head = cut === -1 ? flat : flat.slice(0, cut + 1);
  return head.length <= BRIEF_MAX_CHARS ? head : head.slice(0, BRIEF_MAX_CHARS - 1) + "…";
}

/**
 * 本轮答复的首句 —— 免费的「这次到底做了什么」摘要。
 * 数据源是事件流里的 assistant/message（surfaceOp=append），与 dsh-im 读的是同一批
 * （src/channels/shared/history-command.mjs、session-reply-recovery.mjs）：
 * 只认本轮的、最后一条；最后一条被打断就什么都不给，绝不拿中途某步的解说冒充结论。
 */
function answerBrief(session, turn) {
  try {
    // findLast 从尾部扫到就停；filter(...).pop() 每轮都要把整份事件数组走一遍。
    const final = sessionEvents(session).findLast((event) => event?.type === "assistant/message"
      && (event.surfaceOp === undefined || event.surfaceOp === "append")
      && Number.isSafeInteger(event.data?.turn)
      && (turn === undefined || event.data.turn === turn));
    if (final === undefined || final.data?.interrupted === true) return "";
    const content = final.data?.message?.content;
    if (!Array.isArray(content)) return "";
    const text = content
      .flatMap((block) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : []))
      .join(" ");
    return firstSentence(text);
  } catch {
    return "";
  }
}

/**
 * 会话标题：通知首行与「会话」行都用它，就是「这次到底在干什么」的人话标识。
 * 真实落点是事件流里最后一条 session/title（用户手动重命名就是
 * data.source.kind === "user" 那种），与 dsh-session-title 服务读的是同一份数据；
 * 本插件不 inject 那个服务：硬依赖一个可能缺席的服务会让整条 fiber 永不激活。
 * 两者都没有时给空串，调用方退回工作区名。
 */
function sessionTitle(ctx, session) {
  try {
    const events = sessionEvents(session);
    const latest = events.findLast((event) => event?.type === "session/title");
    const fromEvents = latest?.data?.title;
    // 真 Cordis ctx 直接读未 inject 的 ctx.sessionTitle 会抛（被 catch 吞掉 → 服务回退永远失灵），
    // 走 ctx.get 反射读（不要求 inject，读不到返回 undefined）；自检假 ctx 没有 get 才读自有属性。
    const titleService = ctx && typeof ctx.get === "function" ? ctx.get("sessionTitle", false) : ctx?.sessionTitle;
    const raw = typeof fromEvents === "string" && fromEvents.trim() !== "" ? fromEvents : titleService?.get?.(session)?.title;
    if (typeof raw !== "string") return "";
    // 宿主已经按 maxTitleBytes 规范化过标题，这里只压掉换行，不截断。
    return raw.replace(/\s+/gu, " ").trim();
  } catch {
    return "";
  }
}

/**
 * 本地时间（带时区偏移，如 2026-10-17T13:38:59+08:00）。
 * 原来直接 toISOString() 是 UTC：微信里显示 05:38:59Z，跟本地 13:38 对不上。
 */
function localIso(date) {
  const pad = (value) => String(value).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate())
    + "T" + pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds())
    + sign + pad(Math.floor(abs / 60)) + ":" + pad(abs % 60);
}

/**
 * 通知版式：首行「状态 | 插件名 | 完整会话标题」，正文逐行「字段: 值」。
 * 标题在首行已完整出现，正文不再重复一遍；没有标题时首行退回工作区名。
 * fields 逐项控制正文（与首行）带哪些字段，缺项按 FIELD_DEFAULTS。
 */
function formatMessage({ label, title, cwd, phrase, question, sessionId, at, brief, fields }) {
  const show = { ...FIELD_DEFAULTS, ...(fields ?? {}) };
  const where = workspaceName(cwd);
  const head = `${label} | ${NS} | ${show.title && typeof title === "string" && title !== "" ? title : where}`;
  const body = [];
  if (show.workspace) body.push(`工作区: ${where}`);
  if (show.reason && phrase !== "") body.push(`原因: ${phrase}`);
  // 「会话」优先给人话标题（用户重命名后就是那个名字），没标题才退回裸 id。
  let who = typeof sessionId === "string" ? sessionId : "";
  if (typeof title === "string" && title !== "") who = title;
  if (show.sessionId && who !== "") body.push(`会话: ${who}`);
  if (show.time) body.push(`时间: ${typeof at === "string" && at !== "" ? at : localIso(new Date())}`);
  // 答复首句：本地摘取，不调模型。
  if (show.brief && typeof brief === "string" && brief !== "") body.push(`内容: ${brief}`);
  for (const line of questionLines(question)) body.push(line);
  return [head, ...body].join("\n");
}

/** 逐行折叠待答问题：题干 + 选项；截断到 QUESTION_MAX_CHARS，别把微信刷屏。 */
const QUESTION_MAX_QUESTIONS = 3;
const QUESTION_MAX_CHARS = 300;

/** question/questions 的题干 + 选项行；未知形态返回空数组（不加噪音）。 */
function questionLines(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const question of value.slice(0, QUESTION_MAX_QUESTIONS)) {
    if (question === null || typeof question !== "object") continue;
    const text = typeof question.question === "string" ? question.question.replace(/\s+/gu, " ").trim() : "";
    if (text === "") continue;
    out.push(`待选: ${text}`);
    const options = Array.isArray(question.options) ? question.options : [];
    for (const option of options.slice(0, 6)) {
      const label = typeof option?.label === "string" ? option.label.replace(/\s+/gu, " ").trim() : "";
      if (label !== "") out.push(`  - ${label}`);
    }
  }
  if (out.length === 0) return [];
  const joined = out.join("\n");
  return joined.length <= QUESTION_MAX_CHARS ? out : [joined.slice(0, QUESTION_MAX_CHARS - 1) + "…"];
}

/**
 * 去重键：同一个会话的**同一轮**只推一次（同一 turn/end 可能被重放），不同轮必须各推一次。
 * turn 必须进键：少了它，一个会话就只会在第一次 completed 时推一条，
 * 之后每一轮都静默进 deduped —— 新工作区里连推几轮，用户只看得到第一条。
 */
/**
 * 发送超时：飞书通道挂起时不能把这一轮永远挂住（/test 不返回、卡片 busy 永远转）。
 * 超时按「发送失败」处理 —— 这一轮不记账，会话重放时还能补推。
 */
const SEND_LIMITS = { sendMs: 20_000 };

/**
 * dsh-auto-continue 会接手的结束原因：这些轮次先等一会再判定要不要推。
 * 「中断 / 失败」常常几秒后就被它续跑接上了，那条通知纯属噪音。
 */
const AUTO_CONTINUE_KINDS = new Set(["error", "interrupted", "max-tokens"]);

/** 给一个 promise 加超时；超时就抛错，让调用方现有的失败分支统一处理。 */
function withTimeout(run, ms, label) {
  if (!(ms > 0)) return run;
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out after " + ms + "ms")), ms);
  });
  return Promise.race([run, guard]).finally(() => clearTimeout(timer));
}

function dedupeKey(sessionId, reason, turn, stamp) {
  const kind = reason === null || typeof reason !== "object" ? "unknown" : String(reason.kind);
  const cause =
    reason !== null && typeof reason === "object" && reason.kind === "aborted" &&
    reason.reason !== null && typeof reason.reason === "object"
      ? String(reason.reason.kind ?? "unknown")
      : "";
  // turn 缺失时不要退回常量：上游一旦换字段名，常量会让整个会话只推第一条（v0.8.1 那个故障类型）。
  // 退到事件时间戳，退化方向是「可能重复推」而不是「永远不推」。
  const round = Number.isSafeInteger(turn) ? String(turn) : "t" + String(stamp ?? "?");
  return `${sessionId}|${round}|${kind}|${cause}`;
}

/** raw node http 应答（与 dsh-auto-continue 同一形态，不是 fastify reply）。 */
function writeJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "referrer-policy": "no-referrer", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const name = NS;
const inject = [];

function apply(ctx, config) {
  const logger = ctx.logger;
  const currentRules = () => rulesOf(resolveConfig(config));
  // 飞书通道：lark-cli 子进程。测试与排障可以用 ctx.feishuTransport 顶掉真实通道
  // （dsh-feishu 不提供这个服务，产品路径永远走 createFeishu）。
  // 不能直接读 ctx.feishuTransport：Cordis ctx 是 Proxy，读未 inject 的服务属性会抛
  // `cannot get property "feishuTransport" without inject`。真实 ctx 走 ctx.get（反射读，
  // 不要求 inject，读不到返回 undefined）；自检的普通假 ctx 没有 get，才读自有属性。
  const override = typeof ctx.get === "function"
    ? ctx.get("feishuTransport", false)
    : ctx.feishuTransport;
  const feishu = override ?? createFeishu({ logger });

  // 浮岛（FloatIsle）桥：与下面的通知链路各走各的，桥挂了不影响 IM 推送与系统通知。
  // 端点、心跳、审批应答位全在 lib/floatisle.js；这里只递 ctx / config / 日志 / 取名函数。
  attachFloatisle({ ctx, config: resolveConfig(config), logger, workspaceName });

  const state = {
    seen: 0,
    notified: 0,
    failed: 0,
    skippedUnbound: 0,
    deduped: 0,
    /** 因 statuses 开关被过滤掉的轮次。 */
    filtered: 0,
    /** 因 onlyWorkspaces 白名单被过滤掉的轮次。 */
    filteredWorkspace: 0,
    /** 异常结束后被 dsh-auto-continue 续跑接上、因此没推的轮次。 */
    suppressed: 0,
    /** 结束时会话正显示在用户屏幕上（且人还在动）、因此没推的轮次。 */
    skippedWatching: 0,
    /** 捕获到的待答问题数。 */
    questions: 0,
    last: null,
    /** 见过的工作区：目录名 → {name, cwd, count, last}；卡片用它渲染「通知哪些工作区」勾选列表。 */
    observed: new Map(),
  };
  /** 去重键集合，插满后按插入序淘汰最旧的一条。 */
  const sent = new Set();
  /** 还在等 auto-continue 的延迟判定定时器；插件卸载时一并清掉。 */
  const pending = new Set();

  /**
   * 桌面通知的信箱：Web 客户端每几秒来取一次「自上次以来有哪些通知」，
   * 拿去做系统气泡 / 提示音 / 标签页未读标记。只在内存里，最多留 ALERT_CAP 条
   * （浏览器关着的时候攒下的也够回头补看一眼，再久就没意义了）。
   */
  const alerts = [];
  let alertSeq = 0;
  /**
   * 这一份信箱的「纪元」。宿主重启（或插件热重载）后 alertSeq 从 0 重来，
   * 而浏览器的已消费游标还停在上一轮的大数字上 —— 不认纪元就会把新提醒全当旧的跳过。
   */
  const alertEpoch = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  /** 客户端来取过几次（排障用：区分「宿主没产出」和「页面没在轮询」）。 */
  let alertPolls = 0;
  const ALERT_CAP = 50;

  /**
   * Windows 原生气泡：Electron 便携版没有 AppUserModelID，页面里 new Notification 会被
   * 系统静默丢掉（声音与页内提示照旧）。这里用 PowerShell 的 WinRT 接口直发，
   * 借用 PowerShell 已注册的 AUMID —— 窗口最小化、藏在后台也能弹出来。
   * 失败一律吞掉：通知发不出去不该影响任务本身。
   */
  const PS_AUMID = "Windows.SystemToast.Suggested";

  function xmlEscape(text) {
    return String(text ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function nativeToast(entry) {
    if (process.platform !== "win32") return;
    // 测试与排障用：设了就不真弹（自检里不弹复数个窗口）。
    if (process.env.TASK_NOTIFY_NO_NATIVE === "1") return;
    const head = String(entry?.label ?? "任务通知");
    const sub = [entry?.title, entry?.brief || entry?.ws].filter((one) => typeof one === "string" && one !== "").join(" · ");
    const xml = "<toast><visual><binding template=\"ToastGeneric\"><text>" + xmlEscape(head) + "</text><text>" + xmlEscape(sub) + "</text></binding></visual><audio silent=\"true\"/></toast>";
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null",
      "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType=WindowsRuntime] | Out-Null",
      "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
      "$xml.LoadXml(@'",
      xml,
      "'@)",
      "$toast = New-Object Windows.UI.Notifications.ToastNotification $xml",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('" + PS_AUMID + "').Show($toast)",
    ].join("\n");
    try {
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.on("error", () => { /* 没有 PowerShell 就静默放弃 */ });
      child.unref();
    } catch { /* 忽略：通知失败不影响任务 */ }
  }

  /** 记一条客户端可消费的通知；sessionId 客户端要用它跳会话，所以这里是完整 id。 */
  function pushAlert(entry) {
    alertSeq += 1;
    const alert = Object.assign({ seq: alertSeq, at: localIso(new Date()) }, entry);
    alerts.push(alert);
    while (alerts.length > ALERT_CAP) alerts.shift();
    // 预览稿（kind=test）由页面自己弹三条，宿主这边不重复打扰。
    if (alert.kind !== "test" && currentRules().nativeToast !== false) nativeToast(alert);
  }

  /** 客户端轮询用：返回 since 之后的新通知 + 与桌面表现相关的规则。 */
  function alertsSince(since) {
    alertPolls += 1;
    const from = Number.isFinite(since) ? Math.trunc(since) : 0;
    const rules = currentRules();
    return {
      since: alertSeq,
      epoch: alertEpoch,
      alerts: alerts.filter((alert) => alert.seq > from),
      desktop: {
        notice: rules.desktopNotice !== false,
        badge: rules.titleBadge !== false,
        sticky: rules.noticeSticky !== false,
        sound: typeof rules.sound === "string" ? rules.sound : "beep",
        soundUrl: typeof rules.soundUrl === "string" ? rules.soundUrl : "",
        // 宿主已经在 Windows 上直发了原生气泡，页面就别再弹自己那个（会重复）。
        native: process.platform === "win32" && rules.nativeToast !== false,
      },
    };
  }

  /**
   * 设置卡片上的「试一下桌面提醒」：直接塞一条假提醒进信箱，不依赖「哪条会话结束」，
   * 也不受 skipWhenWatching 影响（sessionId 为空，客户端不会当成是正在看的那条）。
   */
  /** 三种真实结束原因的预览稿：卡片上的按钮可以分别演示「完成 / 失败 / 要你选」。 */
  const ALERT_PREVIEWS = {
    completed: { label: "✅ 任务完成", title: "重构通知链路", brief: "三个状态的气泡都试一遍，看完就成" },
    error: { label: "❌ 任务失败", title: "重构通知链路", brief: "TypeError: 端口 19387 上没有任何监听" },
    question: { label: "❓ 需要你选择", title: "重构通知链路", brief: "用飞书还是微信发这条通知？" },
  };

  function alertTest(kind) {
    const preset = typeof kind === "string" ? ALERT_PREVIEWS[kind] : undefined;
    pushAlert(Object.assign(
      { sessionId: "", title: "桌面提醒测试", kind: "test", turn: 0, ws: "", label: "🔔 桌面提醒测试", brief: "看到这条气泡就说明通了" },
      preset,
      // 预演稿带上它模拟的事件类型，账本与气泡上一眼能分清是哪一类。
      preset === undefined ? {} : { kind, ws: "预览" },
    ));
    return alertsSince(0);
  }

  /**
   * 客户端上报的「我正看着哪个会话」：sessionId → {visible, lastInputAt, at}。
   * 只在内存里、不落盘（浏览器一关就自然过期），最多记 50 个会话。
   */
  const presence = new Map();
  const PRESENCE_CAP = 50;

  /**
   * 事件账本：「有时候不发通知」只能靠它查。每轮结束的判定（过滤 / 去重 / 在看 / 被续跑吞掉）
   * 和每次投递结果（成功 / 失败 / 未绑定）都追加一行到 ~/.dsh/task-notify/ledger.jsonl；
   * 启动时读回来，所以 status 里的计数是「有账以来」累计，不是本次启动以来。
   * 只记结构化字段（id 前 8 位 / 渠道 / 目标 / 错误码），不记通知正文。
   * 写盘失败只降级成内存计数，绝不影响通知本身。
   */
  const LEDGER_FIELD = {
    turn: "seen",
    sent: "notified",
    failed: "failed",
    unbound: "skippedUnbound",
    deduped: "deduped",
    filtered: "filtered",
    workspace: "filteredWorkspace",
    watching: "skippedWatching",
    suppressed: "suppressed",
    question: "questions",
  };
  // 只留够区分的前缀：真实会话 id/target id 都很长；自检里的 "s1" 这种短串一律记 "?"，
  // 免得 status 载荷里出现完整 id（有专门用例守这条）。
  const shortId = (value) => (typeof value === "string" && value.length > 12 ? value.slice(0, 12) : "?");
  const ledgerFile = ledgerPath();
  const recent = [];
  let ledgerLines = 0;
  let ledgerReady = false;

  /** 压账本：只留最近 LEDGER_KEEP 行。 */
  function compactLedger() {
    try {
      const lines = readFileSync(ledgerFile, "utf8").split("\n").filter(Boolean).slice(-LEDGER_KEEP);
      writeFileSync(ledgerFile, lines.join("\n") + "\n");
      ledgerLines = lines.length;
    } catch { /* 压不动下次再压 */ }
  }

  /** 记一条账：先加计数（内存永远准），再尽力落盘。 */
  function record(outcome, extra) {
    const field = LEDGER_FIELD[outcome];
    if (field !== undefined) state[field] += 1;
    const entry = Object.assign({ at: localIso(new Date()), o: outcome }, extra);
    recent.push(entry);
    while (recent.length > RECENT_CAP) recent.shift();
    try {
      if (!ledgerReady) {
        mkdirSync(dirname(ledgerFile), { recursive: true });
        ledgerReady = true;
      }
      appendFileSync(ledgerFile, JSON.stringify(entry) + "\n");
      ledgerLines += 1;
      if (ledgerLines > LEDGER_CAP) compactLedger();
    } catch { /* 只读盘/无权限：退化成内存计数 */ }
  }

  // 启动时把历史账本读回来：计数与最近记录都接着上次。
  try {
    const lines = readFileSync(ledgerFile, "utf8").split("\n").filter(Boolean);
    ledgerLines = lines.length;
    for (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; } // 断电残留的半截行
      const field = LEDGER_FIELD[entry?.o];
      if (field !== undefined) state[field] += 1;
      recent.push(entry);
    }
    while (recent.length > RECENT_CAP) recent.shift();
    if (ledgerLines > LEDGER_CAP) compactLedger();
  } catch { /* 没有账本 = 第一次跑 */ }

  /** 记一次上报；字段不合规就忽略，永远不抛。 */
  function reportPresence(body) {
    const sessionId = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
    if (sessionId === "") return { ok: false, code: "session-required", message: "sessionId is required" };
    const lastInputAt = Number.isFinite(body?.lastInputAt) ? Math.trunc(body.lastInputAt) : Date.now();
    presence.delete(sessionId); // 重新插入，让插入序当 LRU 用
    presence.set(sessionId, { visible: body?.visible !== false, lastInputAt, at: Date.now() });
    if (presence.size > PRESENCE_CAP) presence.delete(presence.keys().next().value);
    return { ok: true, value: { watching: watchingNow(sessionId) } };
  }

  /**
   * 会话现在算不算「被看着」：页面可见 + 上报还新鲜 + 最近 afkAfterMs 内有输入。
   * 三条都满足才抑制通知 —— 拿不准一律推。
   */
  function watchingNow(sessionId) {
    const entry = presence.get(sessionId);
    if (entry === undefined || !entry.visible) return false;
    const afk = currentRules().afkAfterMs;
    if (afk <= 0) return false; // 窗口设成 0 = 永远算离开
    const now = Date.now();
    return now - entry.at <= afk && now - entry.lastInputAt <= afk;
  }

  /**
   * 某个收件人所属应用的通道能不能发：飞书 CLI 在、且 bot 身份已授权。
   * status 自带 30s 缓存，同应用多个收件人只查一次。
   */
  async function channelReady(appProfile = "") {
    try {
      const status = await feishu.status(appProfile);
      return status?.available === true;
    } catch (error) {
      logger.warn(`task-notify: feishu status failed: ${String(error)}`);
      return false;
    }
  }

  /** 通道状态：设置卡片与 /status 共用，只此一份。 */
  async function transportStatus() {
    const rules = currentRules();
    let status = null;
    try {
      status = await feishu.status();
    } catch (error) {
      logger.warn(`task-notify: feishu status failed: ${String(error)}`);
    }
    const effectiveApp = typeof status?.profile === "string" ? status.profile : "";
    let profiles = [];
    let accounts = [];
    let accountErrors = [];
    try {
      profiles = await feishu.profiles();
    } catch (error) {
      logger.warn(`task-notify: feishu profiles failed: ${String(error)}`);
    }
    try {
      const catalog = await feishu.allAccounts();
      accounts = catalog.accounts;
      accountErrors = catalog.errors;
    } catch (error) {
      logger.warn(`task-notify: feishu allAccounts failed: ${String(error)}`);
    }
    const profileNames = new Set(profiles.map((one) => one.name));
    const unmatched = rules.deliveryRecipients.filter((one) => {
      if (one.appProfile !== "" && !profileNames.has(one.appProfile)) return true;
      const app = one.appProfile || effectiveApp;
      return !accounts.some((row) => (row.appProfile || effectiveApp) === app && row.userOpenId === one.userOpenId);
    }).map((one) => ({ appProfile: one.appProfile, userOpenId: one.userOpenId }));
    return {
      transport: {
        kind: "feishu",
        ok: status?.available === true,
        appId: typeof status?.appId === "string" ? status.appId : "",
        message: typeof status?.message === "string" ? status.message : "",
        appProfile: "",
        effectiveApp,
      },
      delivery: {
        appProfile: rules.deliveryApp,
        userOpenId: rules.deliveryUserOpenId,
        userOpenIds: rules.deliveryUserOpenIds,
        selectedOpenId: rules.deliveryRecipients[0]?.userOpenId ?? "",
        recipients: rules.deliveryRecipients,
        profiles,
        accounts,
        accountErrors,
        unmatched,
      },
    };
  }

  /** 记下见过的工作区（累计次数），卡片勾选列表与服务端 status 都用它。 */
  function recordWorkspace(cwd, sessionId) {
    if (typeof cwd !== "string" || cwd.trim() === "") return;
    // 键用完整 cwd：两个同名但不同路径的工作区（E:/a/alpha 与 E:/b/alpha）不能互相串味。
    const key = cwd.trim();
    const name = workspaceName(cwd);
    const prev = state.observed.get(key);
    if (prev === undefined) state.observed.set(key, { name, cwd, count: 1, last: sessionId });
    else {
      prev.count += 1;
      prev.cwd = cwd;
      prev.last = sessionId;
    }
  }

  /** 见过的工作区列表（按次数从多到少）。 */
  function observedWorkspaces() {
    return [...state.observed.values()].sort((a, b) => b.count - a.count);
  }

  /**
   * 「通知哪些工作区」要列的那份清单 = 宿主登记表里的全部工作区
   * + 真跑过任务的（跑过的补上通知次数）。只列跑过的，用户就只勾得到一个。
   */
  function workspaceCatalog() {
    const merged = new Map();
    for (const item of storedWorkspaces()) merged.set(item.name, item);
    for (const item of observedWorkspaces()) {
      const known = merged.get(item.name);
      merged.set(item.name, known === undefined ? item : Object.assign({}, known, { count: Math.max(known.count, item.count) }));
    }
    return [...merged.values()].sort((a, b) => b.count - a.count);
  }

  /**
   * 把一条文案发给勾选的收件人：按各自所属应用以飞书 bot 身份逐个投递。
   * 返回真发成了没有 —— 没发成却记了账，这一轮就再也补不推了（去重集合按轮次）。
   */
  async function sendToSelf(text, meta = {}) {
    const rules = currentRules();
    const targets = deliveryTargets(rules);
    const tag = { ch: "feishu", to: targets.map((one) => one.appProfile + ":" + one.userOpenId).join(",") };
    if (targets.length === 0) {
      record("unbound", Object.assign({}, meta, { ch: "feishu", to: "" }, { err: "no-recipients" }));
      logger.info("task-notify: no recipients selected, not sending");
      return false;
    }
    const failures = [];
    try {
      for (const target of targets) {
        const options = { appProfile: target.appProfile, userOpenId: target.userOpenId };
        const targetTag = Object.assign({}, meta, tag, { ch: "feishu", to: options.appProfile + ":" + options.userOpenId });
        try {
          if (!await channelReady(target.appProfile)) {
            failures.push({ to: target.userOpenId, appProfile: target.appProfile, err: "feishu-unavailable" });
            record("unbound", Object.assign({}, targetTag, { err: "feishu-unavailable" }));
            continue;
          }
          const result = await withTimeout(feishu.sendText(text, options), SEND_LIMITS.sendMs, "feishu.send");
          if (result?.sent !== true) {
            const err = String(result?.code ?? "not-accepted");
            failures.push({ to: target.userOpenId, appProfile: target.appProfile, err });
            record("failed", Object.assign({}, targetTag, { err }));
            logger.warn(`task-notify: send not accepted (${options.appProfile}:${target.userOpenId}): ${JSON.stringify(result ?? null)}`);
          } else {
            record("sent", targetTag);
          }
        } catch (error) {
          const err = String(error?.code ?? error?.message ?? error).slice(0, 120);
          failures.push({ to: target.userOpenId, appProfile: target.appProfile, err });
          record("failed", Object.assign({}, targetTag, { err }));
          logger.warn(`task-notify: send failed (${options.appProfile}:${target.userOpenId}): ${String(error)}`);
        }
      }
      if (failures.length > 0) {
        logger.warn(`task-notify: fan-out ${failures.length}/${targets.length} failed: ${JSON.stringify(failures)}`);
        return false;
      }
      logger.info("task-notify: notified feishu " + targets.map((one) => one.appProfile + ":" + one.userOpenId).join(","));
      return true;
    } catch (error) {
      const err = String(error?.code ?? error?.message ?? error).slice(0, 120);
      record("failed", Object.assign({}, meta, tag, { err }));
      logger.warn(`task-notify: send failed: ${String(error)}`);
      return false;
    }
  }

  /** 勾选集合展开为投递目标（同一 openId 只投一次，避免默认应用与具名应用重复推同一人）；空集合不投递，绝不回退本人。 */
  function deliveryTargets(rules) {
    const seen = new Set();
    return rules.deliveryRecipients.filter((one) => {
      if (!one.userOpenId || seen.has(one.userOpenId)) return false;
      seen.add(one.userOpenId);
      return true;
    });
  }

  // ── session/event：只有 turn/end 带完整 reason，是唯一判定入口 ────────────────
  ctx.on("session/event", (session, event) => {
    if (event?.type !== "turn/end") return;
    const header = session?.header ?? {};
    const sessionId = typeof header.id === "string" ? header.id : "unknown";
    const rules = currentRules();
    const reason = event.data?.reason ?? null;
    const meta = { sid: shortId(sessionId), turn: event.data?.turn ?? null, kind: reason?.kind ?? null };
    record("turn", Object.assign({}, meta, { ws: workspaceName(typeof header.cwd === "string" ? header.cwd : "") }));
    state.last = {
      sessionId,
      turn: event.data?.turn ?? null,
      reason: reason?.kind ?? null,
      at: localIso(new Date()),
    };
    if (!rules.enabled) return;
    if (rules.skipSubagents && Number(header.delegationDepth ?? 0) > 0) {
      record("subagent", meta);
      return;
    }
    // 按结束原因的开关；放在去重之前，关掉的重开一次就能补推。
    if (!statusEnabled(rules, reason?.kind)) {
      record("filtered", meta);
      return;
    }

    // 你正在看这个会话就不推：屏幕和手机同时响是纯噪音。
    // 放在去重之前且不留去重键 —— 之后这轮被重放时还能照常补推。
    if (rules.skipWhenWatching && watchingNow(sessionId)) {
      record("watching", meta);
      logger.info("task-notify: session " + sessionId + " is on screen, notification skipped");
      return;
    }

    const key = dedupeKey(sessionId, reason, event.data?.turn, event.time);
    if (sent.has(key)) {
      record("deduped", meta);
      return;
    }

    const cwd = typeof header.cwd === "string" ? header.cwd : "";
    recordWorkspace(cwd, sessionId);
    // 白名单：不勾=全部工作区都通知。放在去重之前，改完勾选重开一轮就能补推。
    if (!workspaceAllowed(rules, cwd)) {
      record("workspace", Object.assign({}, meta, { ws: workspaceName(cwd) }));
      return;
    }
    const label = STATUS_LABELS[reason?.kind] ?? "⚠️ 任务结束";
    const title = sessionTitle(ctx, session);
    const brief = answerBrief(session, event.data?.turn);
    // 桌面通知与飞书投递是两条独立的路：这条桌面通知不需要飞书通道在线，
    // 所以放在「通道能不能发」之前 —— 通道没连上也能在电脑上被叫一声。
    pushAlert({
      sessionId,
      title,
      kind: reason?.kind ?? null,
      turn: event.data?.turn ?? null,
      ws: workspaceName(cwd),
      label,
      brief,
    });

    const text = formatMessage({
      label,
      title,
      cwd,
      phrase: reasonPhrase(reason),
      sessionId,
      at: state.last.at,
      fields: rules.fields,
      brief,
    });

    sent.add(key);
    if (sent.size > DEDUPE_CAP) sent.delete(sent.values().next().value);

    /** 真投递：立即推送 / 等 auto-continue 判定后，共用这一段。 */
    const fire = () => {
      void (async () => {
      try {
        if (!await sendToSelf(text, meta)) sent.delete(key);
      } catch (error) {
        // 投递里任何漏网抛出都不许变成 unhandledRejection（Node ≥15 默认致命）。
        sent.delete(key);
        logger.warn(`task-notify: deliver failed: ${String(error)}`);
      }
      })();
    };

    const grace = rules.autoContinueGraceMs;
    if (AUTO_CONTINUE_KINDS.has(reason?.kind) && grace > 0) {
      // 先别急着喊「中断 / 失败」：dsh-auto-continue 通常立刻续跑，
      // 等一会再看——续上了这条通知就是噪音，没续上才推。
      const turn = event.data?.turn;
      const timer = setTimeout(() => {
        pending.delete(timer);
        if (continuedAfter(session, turn)) {
          record("suppressed", meta);
          logger.info("task-notify: session " + sessionId + " turn " + (turn ?? "?") + " continued, notification suppressed");
          return;
        }
        fire();
      }, grace);
      if (typeof timer?.unref === "function") timer.unref();
      pending.add(timer);
      return;
    }
    fire();
  });

  // ── user-questions/request：会话要人做选择时也推一条 ────────────────────────────
  // 这是 cordis waterfall（(request, next) => …），只旁听不 claim：
  // 直接 return next() 把回答权原样交给 Web / 其他回答器，本插件一个字都不插嘴。
  // 事件名与请求形态沿用宿主现成的那套（与 dsh-im 适配器同形：
  // ctx.on("user-questions/request", (request, next) => …)），只是同形状监听，不依赖该包。
  ctx.on("user-questions/request", (request, next) => {
    void (async () => {
      try {
        const agent = request?.agent;
        const header = agent?.session?.header ?? {};
        const rules = currentRules();
        if (!rules.enabled || !rules.notifyQuestions) return;
        if (rules.skipSubagents && Number(header.delegationDepth ?? 0) > 0) return;
        const questions = Array.isArray(request?.questions) ? request.questions : [];
        if (questionLines(questions).length === 0) return;
        const cwd = typeof header.cwd === "string" ? header.cwd : "";
        const sessionId = typeof header.id === "string" ? header.id : "unknown";
        const meta = { sid: shortId(sessionId), turn: request?.turn ?? null, kind: "question" };
        record("question", meta);
        recordWorkspace(cwd, sessionId);
        if (!workspaceAllowed(rules, cwd)) {
          record("workspace", Object.assign({}, meta, { ws: workspaceName(cwd) }));
          return;
        }
        const title = sessionTitle(ctx, agent?.session);
        // 要你选的时候也该在电脑上响一声，与有没有 IM 目标无关。
        pushAlert({
          sessionId,
          title,
          kind: "question",
          turn: request?.turn ?? null,
          ws: workspaceName(cwd),
          label: QUESTION_LABEL,
          brief: questionLines(questions)[0] ?? "",
        });
        // 去重键挂 turn 上：同一轮里同一个问题被重问不再重复推。
        // 同一个问题被重问只在同一轮里去重；turn 缺失时按时刻退化成「不去重」，宁可多推一条。
        const key = dedupeKey(sessionId, { kind: "question" }, request?.turn, Date.now());
        if (sent.has(key)) {
          record("deduped", meta);
          return;
        }
        const text = formatMessage({
          label: QUESTION_LABEL,
          title,
          cwd,
          phrase: "",
          question: questions,
        });
        sent.add(key);
        if (sent.size > DEDUPE_CAP) sent.delete(sent.values().next().value);
        if (!await sendToSelf(text, meta)) sent.delete(key);
      } catch (error) {
        logger.warn(`task-notify: question hook failed: ${String(error)}`);
      }
    })();
    return next();
  });

  // ── settings：声明自带设置卡片（auto:false = 宿主别再生成一份 schema 表单）───
  // settings 只能出现在 ctx.inject 里，不能写进模块级 inject：它是可选 seam，
  // 硬性依赖会让缺 settings 的组合整个 fiber 永不激活，通知也跟着失效。
  ctx.inject(["settings"], (sctx) => {
    sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber));
  });

  // ── 设置桥：给前端卡片读写配置、取飞书通道状态、实发测试消息 ─────────────────
  ctx.inject(["webServer", "settings"], (sctx) => {
    sctx.effect(() => {
      const routes = makeBridgeRoutes({
        ns: NS,
        getConfig: () => storedRules(config),
        mutate: (namespace, ops) => sctx.settings.mutate(namespace, ops),
        transport: async () => {
          feishu.reset();
          return transportStatus();
        },
        sendTest: async () => {
          const rules = currentRules();
          const targets = deliveryTargets(rules);
          if (targets.length === 0) {
            return { sent: false, code: "no-recipients", message: "未勾选收件账号，未发送" };
          }
          // 测试文案不走 formatMessage：那要真实 session 的标题与 cwd，
          // 造假 session 只会得到「工作区: unknown」这种看不懂的一行。
          const text = [
            `🧪 测试通知 | ${NS} | 来自 DSH 设置页`,
            "来源: dsh-task-notify 设置卡片",
            "原因: 收到这条说明飞书通道已生效",
          ].join("\n");
          const failures = [];
          try {
            for (const target of targets) {
              const options = { appProfile: target.appProfile, userOpenId: target.userOpenId };
              try {
                if (!await channelReady(target.appProfile)) {
                  failures.push({ to: target.userOpenId, appProfile: target.appProfile, code: "feishu-unavailable", message: "飞书通道不可用：lark-cli 缺失或未授权" });
                  continue;
                }
                const result = await withTimeout(feishu.sendText(text, options), SEND_LIMITS.sendMs, "feishu.send");
                if (result?.sent !== true) {
                  failures.push({ to: target.userOpenId, appProfile: target.appProfile, code: result?.code ?? "not-accepted", message: result?.message ?? "" });
                }
              } catch (error) {
                failures.push({ to: target.userOpenId, appProfile: target.appProfile, code: "send-failed", message: String(error?.message ?? error) });
              }
            }
            if (failures.length > 0) {
              const allUnavailable = failures.every((one) => one.code === "feishu-unavailable");
              return {
                sent: false,
                code: allUnavailable ? "feishu-unavailable" : "partial-send-failed",
                failed: failures,
                message: `${failures.length}/${targets.length} 个收件人发送失败：` + failures.map((one) => `${one.to}(${one.code}: ${one.message})`).join("；"),
              };
            }
            return { sent: true, targets: targets.map((one) => ({ appProfile: one.appProfile, userOpenId: one.userOpenId })) };
          } catch (error) {
            return { sent: false, code: "send-failed", message: String(error?.message ?? error) };
          }
        },
        reportPresence,
        alertsFeed: alertsSince,
        alertTest,
        stats: () => ({
          seen: state.seen,
          notified: state.notified,
          failed: state.failed,
          skippedUnbound: state.skippedUnbound,
          deduped: state.deduped,
          filtered: state.filtered,
          filteredWorkspace: state.filteredWorkspace,
          suppressed: state.suppressed,
          skippedWatching: state.skippedWatching,
          questions: state.questions,
          /** 桌面通知信箱：已产出的通知条数（客户端从 0 开始追）与最近一次。 */
          alerts: { since: alertSeq, polls: alertPolls, last: alerts.length === 0 ? null : alerts[alerts.length - 1] },
          /** 计数是「有账以来」累计（账本重启后读回）；recent 是最近 10 条判定/投递结果。 */
          ledger: { file: ledgerFile, lines: ledgerLines, recent: recent.slice(-10) },
          last: state.last,
          observed: workspaceCatalog(),
        }),
      }).map((route) => sctx.webServer.register(route));
      return () => {
        for (const dispose of routes) dispose();
      };
    }, "task-notify: settings bridge");
  });

  // ── 状态面：/_task-notify/status，404 即说明 apply() 没跑 ──────────────────────
  ctx.inject(["webServer"], (sctx) => {
    sctx.effect(() => {
      const listener = sctx.webServer.register({
        kind: "exact",
        path: "/_task-notify/status",
        handler: async (req, res) => {
          if (!isLoopbackRequest(req)) {
            writeJson(res, 403, { ok: false, code: "forbidden", message: "loopback requests only" });
            return;
          }
          if (req.method !== "GET") {
            writeJson(res, 405, { ok: false, code: "method-not-allowed", message: "GET only" });
            return;
          }
          const rules = storedRules(config);
          const offline = await transportStatus();
          writeJson(res, 200, {
            ok: true,
            active: rules.enabled,
            format: rules.format,
            skipSubagents: rules.skipSubagents,
            notifyQuestions: rules.notifyQuestions,
            /** 当前每种结束原因的开关，设置页逐项勾选用它。 */
            statuses: rules.statuses,
            // 不再 ...online 之后又写一份 bots：两者是同一个数组，载荷白白翻倍。
            transport: offline.transport,
            seen: state.seen,
            notified: state.notified,
            failed: state.failed,
            skippedUnbound: state.skippedUnbound,
            deduped: state.deduped,
            filtered: state.filtered,
            filteredWorkspace: state.filteredWorkspace,
            suppressed: state.suppressed,
            skippedWatching: state.skippedWatching,
            /** 当前被判定为「正在看」的会话数（没有客户端上报时是 0）。 */
            presence: presence.size,
            questions: state.questions,
            /** 桌面通知信箱的游标（客户端拿 since 追新）；这里不回带正文，免得 status 泄标题。 */
            alerts: { since: alertSeq, polls: alertPolls },
            /** 账本：计数为「有账以来」累计，recent 是最近 10 条判定/投递结果（id 只留前 8 位）。 */
            ledger: { file: ledgerFile, lines: ledgerLines, recent: recent.slice(-10) },
            /** 排障够用就行：不带 sessionId，别把内部会话 id 泄到响应里。 */
            last: state.last === null || state.last === undefined
              ? null
              : { at: state.last.at, turn: state.last.turn, reason: state.last.reason },
            /** 只给目录名/标题/次数；完整 cwd 由桥的 describe 给卡片（那边同样只认本机来源）。 */
            observed: workspaceCatalog().map((item) => ({ name: item.name, title: item.title, count: item.count })),
          });
        },
      });
      return () => listener();
    }, "task-notify: status route");
  });

  ctx.on("dispose", () => {
    sent.clear();
    presence.clear();
    for (const timer of pending) clearTimeout(timer);
    pending.clear();
  });
}

export {
  Config,
  Floatisle,
  Rules,
  apply,
  inject,
  name,
  rulesOf,
  resolveConfig,
  dedupeKey,
  withTimeout,
  SEND_LIMITS,
  localIso,
  storedWorkspaces,
  reasonPhrase,
  workspaceName,
  sessionTitle,
  formatMessage,
  answerBrief,
  firstSentence,
  statusEnabled,
  continuedAfter,
  AUTO_CONTINUE_KINDS,
  storedRules,
  workspaceAllowed,
  Fields,
  FIELD_DEFAULTS,
  Statuses,
  STATUS_LABELS,
  CAUSE_LABELS,
};
export default { apply, inject, name, Config };
