/**
 * DSH ↔ 浮岛（FloatIsle）桥。
 *
 * 正向：turn/start、turn/end、question、approval、approval/end、heartbeat 推到浮岛 47821。
 * 反向：47822 收 /jump（{:sid}）与 /decision（{:sid, decision, token}），把决定注回 DSH 审批流。
 *
 * 单例约束（2026-11-15 实测教训，别拆）：
 *   桌面宿主会在**同一个进程里**把插件实例化多次（实测 4 份，PID 39604 上 4 条心跳流）。
 *   每份各有一张 running 表、各起一个 10 秒心跳、各自去 bind 47822 —— 结果就是
 *   浮岛一秒钟收到 4 条 running 数组不同的心跳（行会闪），而 47822 被其中一份
 *   「恰好没有会话」的实例绑走，读 /status 永远 running: []，/decision 也打不中
 *   真正持有 pending 的那份实例。
 *   所以共享资源（发送器、running、pending、心跳、反向端口、jump 队列）都挂在
 *   globalThis 的进程级 hub 上：**第一份 attach 创建，其余只注册成 client**。
 *   同一进程里无论被实例化几次，浮岛只看到一条心跳流、一个 /status、一个决定通道。
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** 请求体上限：这些端点的 body 都是几十字节的小 JSON。 */
const BODY_CAP = 16 * 1024;
/** knownSids 记这么多就够了：只有用来区分 unknown-sid / stale。 */
const SID_CAP = 500;
/** 没有 turn/end、也没有任何事件的 sid 最多在 running 里留这么久（防宿主异常退出留下的僵尸）。 */
const RUNNING_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** DSH 承认的四种审批结局（@deepseek-ai/dsh-user-approval types.ts）。 */
const OUTCOMES = new Set(["allowed-once", "rejected", "cancelled", "unavailable"]);

export const DEFAULTS = {
  enabled: true,
  /** 浮岛的接收端（只收 POST /event）。 */
  eventHost: "127.0.0.1",
  eventPort: 47821,
  /** 本插件监听浮岛回调的地址；浮岛 POST 到 http://127.0.0.1:47822/jump 与 /decision。 */
  decisionHost: "127.0.0.1",
  decisionPort: 47822,
  heartbeatMs: 10_000,
  /**
   * 会话跳转是否走 SSE 事件推送（2026-11-17 诊断后的根治方案）。
   * 默认 true：浮岛点任务行后由 hub 主动推给目标页面，省掉页面端 3 秒轮询等待。
   * 回退：显式 `TASK_NOTIFY_JUMP_PUSH=0`（env 优先）或本键置 false → 页面退回 3 秒轮询。
   */
  jumpPush: true,
  /** 浮岛自己会把 turn/end 的行留 5 秒，这里只是记录，不影响推送。 */
  turnEndHoldMs: 5_000,
  /**
   * 审批最多挂多久（毫秒）。0 = 不设上限，与浮岛「没人答就一直挂在任务区」一致；
   * 设了以后到点按 unavailable 收摊，浮岛那边也会收到 approval/end 把行收掉。
   */
  approvalHoldMs: 0,
  /**
   * 一份 client 多久没产生过任何事件就标成 stale（毫秒），默认 10 分钟。
   * 桌面宿主每次 `plugin_manager set_plugin` 关再开会泄漏一份 client（disable 不走 dispose），
   * 这些死订阅永远不会再收到事件；标 stale 只是让 /status 的计数不失真，
   * **不参与审批仲裁**（stale 的 client 手里的 pending 票照样有效，见 /decision 的处理）。
   */
  clientStaleAfterMs: 600_000,
};

function iso(value = new Date()) {
  // 统一走这里：既接受 Date，也接受毫秒数（jump.at 这类时间戳是 number，
  // 直接 toISOString 会抛 "date.toISOString is not a function"，把 /jump 的轮询打成 500）。
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

/**
 * 固定路径的桥日志。宿主的 logger 只进内存/控制台，插件自己抛的异常根本落不了盘
 * （2026-11-16 实测：C:/Users/LY/.dsh/logs 里只有 ds-harness-remote/host.log，
 *  task-notify 的 fiber 变成 failed 时磁盘上没有任何记录），所以 attach 的每一步、
 * dispose、任何异常都写这里。
 *
 * 路径：$TASK_NOTIFY_FLOATISLE_LOG，否则 <$DSH_HOME 或 ~/.dsh>/task-notify/floatisle.log
 * 超过 2MB 轮转一份 .1。日志自己绝不许抛异常。
 */
const LOG_MAX_BYTES = 2 * 1024 * 1024;
let logFilePathCache = null;

export function floatisleLogPath() {
  if (logFilePathCache !== null) return logFilePathCache;
  const override = process.env.TASK_NOTIFY_FLOATISLE_LOG;
  if (typeof override === "string" && override !== "") logFilePathCache = override;
  else {
    const home = process.env.DSH_HOME && process.env.DSH_HOME !== "" ? process.env.DSH_HOME : path.join(os.homedir(), ".dsh");
    logFilePathCache = path.join(home, "task-notify", "floatisle.log");
  }
  return logFilePathCache;
}

function logLine(level, message) {
  const line = `${iso()} ${String(level).toUpperCase()} ${message}\n`;
  try {
    const file = floatisleLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      /* 还没这个文件 */
    }
    fs.appendFileSync(file, line, "utf8");
  } catch {
    /* 日志写不进去也不能影响桥本身 */
  }
  // 同时留一份到控制台（宿主 devtools 里还能看到），但同样不许抛。
  try {
    if (level === "error") console.error(line.trimEnd());
    else if (level === "warn") console.warn(line.trimEnd());
  } catch {
    /* console 不可用（宿主重定向过）就算了 */
  }
}

/**
 * 读 ctx 的身份，**每个属性单独 try/catch**。
 *
 * 2026-11-16 的教训：cordis 的 ctx 是个 Proxy，读一个没 inject 的服务属性会抛
 * `cannot get property "scope" without inject`（宿主的 plugin_manager 就报了这句）。
 * 原来这里把三次读取串在一个 IIFE 里且没有 try/catch，异常正好炸在
 * 「hub 已建、47822 已在听」之后、「clients.add + 订阅 session/event」之前，
 * 于是留下一具有端口、有心跳、零客户端的孤儿 hub（/status clients:0、running:[]）。
 * 身份只是给 /status 取证用的，读不到就 null，绝不允许影响 attach。
 */
function readProbe(ctx) {
  const values = [];
  const errors = [];
  const read = (label, fn) => {
    try {
      const value = fn();
      if (typeof value === "string" && value !== "") values.push(value);
    } catch (error) {
      errors.push(`${label}: ${error && error.message ? error.message : String(error)}`);
    }
  };
  read("fiber.id", () => (ctx && ctx.fiber ? ctx.fiber.id : null));
  read("scope.id", () => (ctx && ctx.scope ? ctx.scope.id : null));
  read("scope.name", () => (ctx && ctx.scope ? ctx.scope.name : null));
  read("ctx.id", () => (ctx && typeof ctx.id === "string" ? ctx.id : null));
  return { list: values.length > 0 ? values : null, errors };
}

/** clients=0 而端口还在听 = 桥挂了但没人订阅；调用方不能把它当成「桥正常、只是没会话」。 */
export function degradedReason(clientCount, listening) {
  if (clientCount === 0) return "no-clients";
  if (!listening) return "no-decision-channel";
  return null;
}

function pickConfig(config) {
  const source = config && typeof config === "object" ? config : null;
  let raw = source === null ? null : source.floatisle;
  // schemastery 节点要 .get() 才是普通对象（宿主也会传整份 resolved config 过来）。
  if (raw !== null && typeof raw === "object" && typeof raw.get === "function") raw = raw.get();
  const conf = Object.assign({}, DEFAULTS);
  if (raw && typeof raw === "object") {
    for (const key of Object.keys(DEFAULTS)) {
      const value = raw[key];
      if (key === "enabled" || key === "jumpPush") {
        if (typeof value === "boolean") conf[key] = value;
      } else if (key === "eventHost" || key === "decisionHost") {
        if (typeof value === "string" && value !== "") conf[key] = value;
      } else if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        conf[key] = value;
      }
    }
  }
  // env 优先于 config：`TASK_NOTIFY_JUMP_PUSH=0` 一次重启就能退回 3s 轮询，不必改盘上配置。
  if (process.env.TASK_NOTIFY_JUMP_PUSH === "0") conf.jumpPush = false;
  return conf;
}

/**
 * 把 DSH 的 displayReason 压成一行字符串。
 * 宿主给的是本地化对象（`{ en: "...", "zh-CN": "..." }`，见 ApprovalRequestEvent 类型），
 * 而浮岛协议要的是字符串 —— 直接甩对象过去，浮岛那边只会渲染成 [object Object]。
 * 取值顺序：中文 → 英文 → 对象里第一个非空字符串；没有就给 null（浮岛回退到 tool 名）。
 */
function displayText(value) {
  if (typeof value === "string") {
    const text = value.trim();
    return text === "" ? null : text;
  }
  if (value === null || typeof value !== "object") return null;
  for (const key of ["zh-CN", "zh", "zh-Hans", "en"]) {
    const text = value[key];
    if (typeof text === "string" && text.trim() !== "") return text.trim();
  }
  for (const text of Object.values(value)) {
    if (typeof text === "string" && text.trim() !== "") return text.trim();
  }
  return null;
}

/**
 * 浮岛与 DSH 下游应答者（浏览器审批卡等）之间的仲裁 —— 「先答先赢」的正确实现。
 *
 * 踩过的坑（2026-11-15 真机第一跑就撞上）：不能直接 `Promise.race([downstream, island])`。
 * ApprovalService.decide() 调的 waterfall 末尾那个缺省应答者是 `() => 'unavailable'`，
 * 它**立刻**兑现，于是 race 永远由下游瞬赢，浮岛连说话的机会都没有；DSH 侧看到的就是
 * 「requires approval, but no approval channel is available」。
 * 正确语义：下游给出真答案（allowed-once / rejected / cancelled）就立刻用它，
 * 那是浏览器卡先点了；下游只给出 fail-closed 占位的 unavailable，就继续等浮岛。
 */
function arbitrate(downstream, island) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome, from) => {
      if (settled) return;
      settled = true;
      resolve({ outcome, from });
    };
    Promise.resolve(downstream).then(
      (outcome) => { if (outcome !== "unavailable") finish(outcome, "downstream"); },
      () => { /* 下游抛错 = 没人答，和占位等价，继续等浮岛 */ },
    );
    Promise.resolve(island).then((outcome) => finish(outcome, "island"));
  });
}

/** 只接受本机来源：浮岛与 DSH 同机，别的机器没有理由能往这里注审批决定。 */
function isLoopback(address) {
  if (typeof address !== "string") return false;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1" || address === "localhost";
}

function jsonResponse(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_CAP) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseJson(text) {
  if (typeof text !== "string" || text.trim() === "") return {};
  const value = JSON.parse(text);
  return value && typeof value === "object" ? value : {};
}

/** 进程级共享槽：同一个进程里 N 份插件实例共用一套桥。 */
const HUB_KEY = Symbol.for("dsh-task-notify.floatisle.hub.v1");

function sharedSlot() {
  let slot = globalThis[HUB_KEY];
  if (slot === undefined) {
    slot = { hub: null };
    Object.defineProperty(globalThis, HUB_KEY, { value: slot, configurable: true, enumerable: false, writable: true });
  }
  return slot;
}

/**
 * webServer 上挂的三个同源路由的处理器（页面直接用相对路径打，不用 CORS）。
 * 逻辑一律转给 hub，这里只管 HTTP 外壳与错误码。
 */
function presenceRoute(hub) {
  return (req, res) => {
    if (req.method !== "POST") {
      jsonResponse(res, 405, { ok: false, error: "internal", message: "POST only" });
      return;
    }
    readBody(req)
      .then((text) => jsonResponse(res, 200, hub.presenceHandler(parseJson(text))))
      .catch((error) =>
        jsonResponse(res, 400, { ok: false, error: "internal", message: `bad body: ${String(error && error.message ? error.message : error)}` }),
      );
  };
}

function mountedRoute(hub) {
  return (req, res) => {
    if (req.method !== "GET") {
      jsonResponse(res, 405, { ok: false, error: "internal", message: "GET only" });
      return;
    }
    const views = hub.presenceViews();
    jsonResponse(res, 200, { ok: true, ts: iso(), count: views.length, clients: views });
  };
}

/**
 * SSE 路由外壳：GET /_task-notify/jump-stream?clientId=…&lastSeq=N。
 * 走 DSH webServer 的 exact 路由（不是 47822 原生 server），与页面同源。
 * 只认 loopback；首帧回放由 hub.jumpStreamSubscribe 处理；断线由 EventSource 原生重连。
 */
function jumpStreamRoute(hub) {
  return (req, res) => {
    if (!isLoopback(req.socket ? req.socket.remoteAddress : "")) {
      jsonResponse(res, 403, { ok: false, error: "forbidden", message: "loopback only" });
      return;
    }
    if (req.method !== "GET") {
      jsonResponse(res, 405, { ok: false, error: "internal", message: "GET only" });
      return;
    }
    let clientId = "";
    let lastSeq = 0;
    try {
      const params = new URL(String(req.url ?? "/"), "http://127.0.0.1").searchParams;
      clientId = params.get("clientId") ?? "";
      const raw = params.get("lastSeq") ?? params.get("lastEventId") ?? "";
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) lastSeq = n;
    } catch {
      clientId = "";
    }
    // Last-Event-ID 是 EventSource 重连时自动带的标准请求头，优先于 query。
    const headerId = Number(req.headers ? req.headers["last-event-id"] : 0);
    if (Number.isFinite(headerId) && headerId > 0) lastSeq = Math.max(lastSeq, headerId);
    if (clientId === "") {
      jsonResponse(res, 400, { ok: false, error: "bad-client", message: "clientId required" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    const off = hub.jumpStreamSubscribe(clientId, lastSeq, res);
    req.on("close", off);
    res.on("close", off);
  };
}

function jumpAckRoute(hub) {
  return (req, res) => {
    if (req.method !== "POST") {
      jsonResponse(res, 405, { ok: false, error: "internal", message: "POST only" });
      return;
    }
    readBody(req)
      .then((text) => jsonResponse(res, 200, hub.jumpAckHandler(parseJson(text))))
      .catch((error) =>
        jsonResponse(res, 400, { ok: false, error: "internal", message: `bad body: ${String(error && error.message ? error.message : error)}` }),
      );
  };
}

/**
 * 建一套进程级的桥资源。conf/logger 取第一个 attach 的（后面来的实例只当 client 注册，
 * 它们的端口配置会被忽略并打一条 warn —— 一个进程只能有一个 47822）。
 */
function createHub(conf, owner) {
  const logger = owner.logger;
  /** 宿主 ctx：只用来问 DSH「这条会话到底存不存在」（knownSids 之外的第二个真源）。 */
  const ctx = owner.ctx ?? null;
  const stats = {
    enabled: conf.enabled,
    listening: false,
    listenError: null,
    pid: process.pid,
    // 口径（别混用，浮岛那边按 eventsSent 对账）：
    //   eventsAttempted = 发起的 POST 总数
    //   eventsSent      = 拿到 200/204 的次数（只有这个能跟浮岛收到的条数对账）
    //   eventsFailed    = 连不上/超时/非 2xx 的次数
    //   lastEventAt     = 最近一次**送达**的时间（浮岛没在听时它会冻住，这是它的用途）
    //   lastEventAttemptAt = 最近一次发起的时间（心跳还活着就能看出在重试）
    eventsAttempted: 0,
    eventsSent: 0,
    eventsFailed: 0,
    // 同一进程里多份实例各订阅一次事件源 → 同一事件会被 emit 多次；
    // 窗口内同键只放一条出去，其余记在这里（eventsAttempted 不含它们）。
    eventsDeduped: 0,
    lastEventAt: null,
    lastEventAttemptAt: null,
    lastEventError: null,
    heartbeats: 0,
    heartbeatsSent: 0,
    heartbeatsFailed: 0,
    decisions: 0,
    decisionErrors: {},
    jumps: 0,
    /** 真的被目标页面确认切过去的次数（页面 POST /_task-notify/jump-ack 才 +1）。 */
    jumpsApplied: 0,
    /** 排队但当场没有可投递页面（deliveredTo=null）的次数。 */
    jumpsQueued: 0,
    /** 排了队但 30 秒内没有任何页面认领、被 TTL 作废的跳转次数。 */
    jumpsExpired: 0,
    /** 向 47821 转发 /jump 的账：浮岛那边只是「滚到行并高亮」的加分项，失败不许影响投递。 */
    islandJumpsAttempted: 0,
    islandJumpsOk: 0,
    islandJumpsFailed: 0,
    /** SSE 会话跳转推送的账：只记事件推送，和 47821 的 islandJumps* 是两回事。 */
    jumpStreamClients: 0,
    jumpPushes: 0,
    jumpPushesFailed: 0,
    presenceReports: 0,
    approvals: 0,
    approvalEnds: 0,
  };

  /** 真实的在跑集合：只有见过 turn/start 且还没 turn/end 的 sid 才在里面（全进程合并）。 */
  const running = new Map();
  /** 待批：token → entry。一个 token 只对应一条审批（同 sid 多待批靠 token 区分）。 */
  const pending = new Map();
  /** 见过的 sid（含已结束的），用于把 unknown-sid 和 stale 分开。 */
  const knownSids = new Set();
  /** 刚结束的会话，只在内存里记一下（浮岛那边自己留 5 秒）。 */
  const ended = new Set();
  /** 最近的非心跳事件（原始报文），给 /status 取证用。 */
  const recent = [];
  const RECENT_CAP = 20;
  const timers = new Set();
  /** 注册到这套桥上的插件实例（正常是 1；桌面宿主会 >1，共享同一套资源）。 */
  const clients = new Set();
  /** /status 最多列这么多条 client；超过就带 clientListOverflow 并打 WARN（泄漏不许无声涨）。 */
  const CLIENT_LIST_MAX = 16;
  let clientOverflowWarned = false;

  // ── 页面 presence：哪一页开着、看着哪个会话 ────────────────────────────────
  // 2026-11-16 F2：浮岛点任务行只回 `ok:true` 但窗口不切 —— 「谁该切」这件事从来没被记录过，
  // 几个页面/实例抢同一个队列，谁先轮询谁消费。这里改成按**页面**定向：页面自己上报身份，
  // /jump 只投给 visible（其次 focused、再次最近上报）的那一页，响应带 `deliveredTo`。
  const presences = new Map(); // clientId -> {clientId, visible, focused, mountedSessionId, reportedAt, receivedAt, reports}
  /** 超过这个时间没上报 = 页面关了/睡了，标 stale，不再当投递目标。 */
  const PRESENCE_TTL_MS = 60_000;
  /** 更老的记录直接丢（LRU 上限），别让 Map 无界涨。 */
  const PRESENCE_KEEP_MS = 10 * 60_000;
  const PRESENCE_MAX = 32;

  /** 页面上报的合法性：脏 key 不许进投递表。 */
  function readPresence(body) {
    const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
    if (clientId === "" || clientId.length > 64) return { error: "clientId required (string, ≤64 chars)" };
    if (typeof body.visible !== "boolean") return { error: "visible must be boolean" };
    if (typeof body.focused !== "boolean") return { error: "focused must be boolean" };
    const mounted = body.mountedSessionId;
    if (mounted !== null && mounted !== undefined && typeof mounted !== "string") {
      return { error: "mountedSessionId must be string or null" };
    }
    return {
      value: {
        clientId,
        visible: body.visible,
        focused: body.focused,
        // 没挂会话就是 null（不省略这个键）；空字符串当没挂。
        mountedSessionId: typeof mounted === "string" && mounted !== "" ? mounted : null,
        reportedAt: typeof body.reportedAt === "string" ? body.reportedAt : null,
        receivedAt: Date.now(),
      },
    };
  }

  /** POST /_task-notify/presence：记下这一页，变化时同步给浮岛（心跳不刷屏）。 */
  function handlePresence(body) {
    const parsed = readPresence(body);
    if (parsed.error !== undefined) return { ok: false, error: "bad-presence", message: parsed.error };
    const next = parsed.value;
    const before = presences.get(next.clientId) ?? null;
    const record = { ...next, reports: (before?.reports ?? 0) + 1 };
    // 重新插入：Map 的插入序当 LRU 用。
    presences.delete(next.clientId);
    presences.set(next.clientId, record);
    const now = Date.now();
    for (const [key, one] of presences) {
      if (now - one.receivedAt > PRESENCE_KEEP_MS) presences.delete(key);
    }
    while (presences.size > PRESENCE_MAX) presences.delete(presences.keys().next().value);
    stats.presenceReports += 1;
    const changed =
      before === null ||
      before.visible !== record.visible ||
      before.focused !== record.focused ||
      before.mountedSessionId !== record.mountedSessionId;
    if (changed) {
      // 只在变化时发：15 秒一次的周期上报不进 /event，别把浮岛的接收端刷爆。
      void emit({
        type: "presence",
        clientId: record.clientId,
        visible: record.visible,
        focused: record.focused,
        mountedSessionId: record.mountedSessionId,
        ts: iso(),
      });
      logLine(
        "info",
        `presence ${record.clientId} visible=${record.visible} focused=${record.focused} mounted=${record.mountedSessionId ?? "null"} pid ${process.pid}`,
      );
    }
    return { ok: true, clientId: record.clientId, receivedAt: new Date(record.receivedAt).toISOString() };
  }

  /** GET /_task-notify/mounted：每页一条，永不合并（浮岛拿它断言「点完读回 == 点的 id」）。 */
  function presenceViews() {
    const now = Date.now();
    return Array.from(presences.values())
      .sort((a, b) => b.receivedAt - a.receivedAt)
      .map((one) => ({
        clientId: one.clientId,
        mountedSessionId: one.mountedSessionId,
        visible: one.visible,
        focused: one.focused,
        // 时间一律 ISO 字符串：这条报文里的 ts / receivedAt 不能一个 ISO 一个毫秒数，
        // 否则浮岛要拿它算新鲜度时得先猜两种格式（2026-11-16 Chief 提的）。
        reportedAt: one.reportedAt === null ? null : one.reportedAt,
        receivedAt: new Date(one.receivedAt).toISOString(),
        /** 距最近一次上报多少毫秒 —— 算新鲜度直接用这个，别自己减两个时间字符串。 */
        ageMs: now - one.receivedAt,
        stale: now - one.receivedAt > PRESENCE_TTL_MS,
        reports: one.reports,
      }));
  }

  /**
   * 选投递目标：visible 优先（其中 focused 优先），没有 visible 就退到 focused，
   * 再没有就返回 null（调用方排队，别广播成「谁抢到算谁的」）。
   *
   * 返回 `{ clientId, mounted }`：`mounted === true` 表示这页已经挂着目标 sid。
   * 早先这里把「已挂着目标 sid」的页面整个排除，结果「跳到当前正在看的会话」永远没有
   * 候选 → 进队列 → 队列认领处同样排除它 → 30 秒 TTL 到期静默作废，调用方拿不到 ack。
   * 现在：先挑能真切的页面；一个都没有时，退到「已挂着」的那页并标记 mounted，
   * 由调用方直接判成 already-mounted（不再排队）。
   */
  function pickTarget(sid, forcedClientId) {
    const now = Date.now();
    const fresh = Array.from(presences.values()).filter((one) => now - one.receivedAt <= PRESENCE_TTL_MS);
    const tiers = [
      (one) => one.visible && one.focused,
      (one) => one.visible,
      (one) => one.focused,
    ];
    /** 按 visible+focused → visible → focused 三档挑最新的一份。 */
    const bestOf = (list) => {
      for (const test of tiers) {
        const hit = list.filter(test).sort((a, b) => b.receivedAt - a.receivedAt)[0];
        if (hit !== undefined) return hit;
      }
      return null;
    };
    if (typeof forcedClientId === "string" && forcedClientId !== "") {
      const one = presences.get(forcedClientId);
      return { clientId: forcedClientId, mounted: one !== undefined && one.mountedSessionId === sid };
    }
    const preferred = bestOf(fresh.filter((one) => one.mountedSessionId !== sid));
    if (preferred !== null) return { clientId: preferred.clientId, mounted: false };
    // TASK_NOTIFY_DISABLE_ALREADY_MOUNTED=1 是测试用的变异开关：模拟「没修这个分支」的旧行为，
    // 此时已挂着目标 sid 的页面既不是候选、也不判 already-mounted，于是排成永远没人认领的队列。
    if (process.env.TASK_NOTIFY_DISABLE_ALREADY_MOUNTED === "1") return null;
    const already = bestOf(fresh.filter((one) => one.mountedSessionId === sid));
    if (already !== null) return { clientId: already.clientId, mounted: true };
    return null;
  }

  // ── DSH 会话真值：knownSids 只装「订阅到过的」，历史会话永远不在里面 ──────────
  let sessionStore = null;
  let sessionStoreChecked = false;
  function getSessionStore() {
    if (sessionStoreChecked) return sessionStore;
    sessionStoreChecked = true;
    try {
      const store = ctx !== null && typeof ctx.get === "function" ? ctx.get("sessions") : null;
      if (store !== null && store !== undefined && typeof store.get === "function") {
        sessionStore = store;
      } else {
        logLine("warn", `ctx.sessions unavailable (ctx=${ctx === null ? "null" : "present"}) — sid lookup falls back to event history only`);
      }
    } catch (error) {
      logLine("warn", `ctx.sessions lookup failed: ${String(error)} — sid lookup falls back to event history only`);
      sessionStore = null;
    }
    return sessionStore;
  }

  /** true = DSH 里确实有；false = DSH 里确实没有；null = 问不到（没有会话库）。 */
  function sessionExists(sid) {
    const store = getSessionStore();
    if (store === null) return null;
    try {
      const found = store.get(sid);
      if (found !== undefined && found !== null) return true;
      // get 没命中可能只是没进内存，再用列表兜一层，别把历史会话误判成不存在。
      if (typeof store.list === "function") {
        const all = store.list();
        if (Array.isArray(all)) return all.some((one) => one && (one.id === sid || one.sessionId === sid));
      }
      return false;
    } catch (error) {
      logLine("warn", `session lookup failed for ${sid}: ${String(error)}`);
      return null;
    }
  }

  /**
   * 这条 sid 能不能跳。两种失败必须分开报（Chief 2026-11-16）：
   *   not-found   = DSH 会话库里确实没有这条
   *   not-yet-seen = 插件没订阅到，而且连 DSH 会话库都问不到，无法确认
   * 历史会话走 sessions 这条也能跳（resolvedVia 告诉调用方是靠哪个真源过的）。
   */
  function resolveSid(sid) {
    if (knownSids.has(sid)) return { ok: true, resolvedVia: "events" };
    const exists = sessionExists(sid);
    if (exists === true) {
      knownSids.add(sid);
      if (knownSids.size > SID_CAP) knownSids.delete(knownSids.values().next().value);
      return { ok: true, resolvedVia: "sessions" };
    }
    if (exists === false) return { ok: false, error: "not-found", message: "no such session in DSH" };
    return { ok: false, error: "not-yet-seen", message: "sid unknown to this plugin and ctx.sessions unavailable" };
  }

  /**
   * 记一次「这份 client 真收到事件了」。
   * stale 的判据是「最近一次活动」而不是 attach 时间：attach 本身算一次活动，
   * 这样刚挂上的实例不会被误判；之后一直收不到事件才会过期。
   */
  function touchClient(client, sid) {
    if (client === null || client === undefined) return;
    client.lastActivityAt = Date.now();
    client.events = (client.events ?? 0) + 1;
    if (typeof sid === "string" && sid !== "") client.sids.add(sid);
  }

  /**
   * 给 /status 用的 client 视图（只读、纯计算）。
   * stale = 超过 conf.clientStaleAfterMs 没有任何事件，且它手上没有任何正在跑的会话。
   * 注意：这里**只标注**，绝不从 pending 里摘票——仲裁路径只认 token，不认 client 死活。
   */
  function clientViews() {
    const now = Date.now();
    const threshold = conf.clientStaleAfterMs;
    return Array.from(clients).map((one) => {
      const sids = Array.from(one.sids ?? []);
      const runningSids = sids.filter((sid) => running.has(sid));
      const lastAt = Number.isFinite(one.lastActivityAt) ? one.lastActivityAt : Date.parse(one.since ?? "") || now;
      const stale = now - lastAt > threshold && runningSids.length === 0;
      if (stale && one.staleLogged !== true) {
        one.staleLogged = true;
        logLine(
          "warn",
          `client stale id=${one.id} since=${one.since} lastActivity=${iso(new Date(lastAt))} events=${one.events ?? 0} clients=${clients.size}`,
        );
      } else if (!stale && one.staleLogged === true) {
        one.staleLogged = false;
      }
      return {
        id: one.id ?? null,
        since: one.since ?? null,
        ws: one.ws ?? null,
        probe: one.probe ?? null,
        // 身份 getter 抛过异常的话记在这里（例如 cannot get property "scope" without inject）
        probeError: one.probeError ?? null,
        lastActivityAt: iso(new Date(lastAt)),
        events: one.events ?? 0,
        sids,
        runningSids,
        stale,
      };
    });
  }

  /** client 数超过上限时告警一次（再涨不刷屏，回落到上限内再重置）。 */
  function noteClientCount() {
    if (clients.size > CLIENT_LIST_MAX) {
      if (!clientOverflowWarned) {
        clientOverflowWarned = true;
        logLine("warn", `clientList overflow: clients=${clients.size} > ${CLIENT_LIST_MAX} pid=${process.pid}`);
      }
    } else {
      clientOverflowWarned = false;
    }
  }
  /** 反向端口没起来（被占/绑不上）时置 true：浮岛收得到卡片却回不了决定，不能把会话挂死。 */
  let decisionChannelDown = false;
  /** 本进程的纪元：宿主重启后客户端手里的 seq 就没意义了，靠它对一下。 */
  const epoch = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  function rememberSid(sid) {
    if (typeof sid !== "string" || sid === "") return;
    knownSids.add(sid);
    if (knownSids.size > SID_CAP) knownSids.delete(knownSids.values().next().value);
  }

  function later(fn, ms) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
    timers.add(timer);
    return timer;
  }

  // ── 正向：POST /event 到浮岛 ────────────────────────────────────────────────
  const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });

  function sendEvent(payload) {
    const body = JSON.stringify(payload);
    stats.eventsAttempted += 1;
    stats.lastEventAttemptAt = iso();
    return new Promise((resolve) => {
      const req = http.request(
        { host: conf.eventHost, port: conf.eventPort, path: "/event", method: "POST", agent,
          headers: { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) } },
        (res) => {
          res.resume();
          res.on("end", () => {
            if (res.statusCode !== 200 && res.statusCode !== 204) {
              stats.eventsFailed += 1;
              stats.lastEventError = `http ${res.statusCode}`;
              resolve({ ok: false, error: `http ${res.statusCode}` });
            } else {
              stats.eventsSent += 1;
              stats.lastEventAt = iso();
              resolve({ ok: true });
            }
          });
        },
      );
      req.setTimeout(2000, () => req.destroy(new Error("timeout")));
      req.on("error", (error) => {
        stats.eventsFailed += 1;
        const text = String(error && error.message ? error.message : error).slice(0, 120);
        stats.lastEventError = text;
        resolve({ ok: false, error: text });
      });
      req.end(body);
    });
  }

  // 去重窗口：一个进程里 4 份实例订阅同一事件源，同一事件各 emit 一次，间隔通常在
  // 同一毫秒级；1.5 秒足够盖住，又短到不会误吞「同一秒里的第二次真事件」
  //（turn/start 一个 turn 只有一次，approval 靠 token 区分，approval/end 同样）。
  const DEDUPE_WINDOW_MS = 1500;
  const dedupeSeen = new Map();
  function dedupeKeyFor(payload) {
    if (payload === null || typeof payload !== "object") return null;
    if (payload.type === "heartbeat") return null; // 心跳一个 hub 一条，不该去重
    // presence 也不去重：它本身就只在 visible/focused/mounted 变化时才发（见 handlePresence），
    // 而去重是给「多份实例各拦同一事件」用的；presence 由单例 hub 处理，不存在重复。
    // 之前放进同一个 key 会让 page-a / page-b 的同期上报互相吞掉（实测）。
    if (payload.type === "presence") return null;
    return [
      payload.type,
      payload.sid ?? "",
      payload.token ?? "",
      payload.turn ?? "",
      payload.tool ?? "",
      payload.outcome ?? "",
      payload.brief ?? "",
      // presence 事件的 sid 为空，只靠上面几项会让两个页面的上报撞成同一个 key
      //（实测：page-a / page-b 在 1.5 秒内各报一次，第二条被当成重复吞掉）。
      payload.clientId ?? "",
      payload.mountedSessionId ?? "",
    ].join("\u0001");
  }

  function emit(payload) {
    // 排障用：把非心跳事件留最近 20 条，供 /status 里直接看原始报文（浮岛没开着时也能取证）。
    if (payload.type !== "heartbeat") {
      recent.push({ at: iso(), event: payload });
      if (recent.length > RECENT_CAP) recent.shift();
    }
    // 进程级单例只保证「一个 hub」，不保证「一份订阅」：一个进程里 4 份 apply 就订阅了
    // 4 次 session/event，同一个 turn/start 会被 emit 4 遍。这里按内容去重，窗口内只放
    // 第一条出去（浮岛不该看到 4 行一样的任务）。心跳不走这条路（每个 hub 本来就一条）。
    const key = dedupeKeyFor(payload);
    if (key !== null) {
      const now = Date.now();
      const last = dedupeSeen.get(key);
      if (last !== undefined && now - last < DEDUPE_WINDOW_MS) {
        stats.eventsDeduped += 1;
        return Promise.resolve({ ok: true, deduped: true });
      }
      dedupeSeen.set(key, now);
      if (dedupeSeen.size > 256) {
        for (const [seenKey, at] of dedupeSeen) {
          if (now - at >= DEDUPE_WINDOW_MS) dedupeSeen.delete(seenKey);
        }
      }
    }
    // 浮岛没开着是常态（不是错误），失败只记数，不刷屏。
    // 返回 promise：审批那条线要拿「这一条到底送没送到」来决定要不要挂住下游。
    return sendEvent(payload);
  }

  // ── 反方向再走一步：把「跳到哪条会话」也告诉浮岛（47821 POST /jump） ─────────
  // 浮岛 0.2 起在 47821 上开了 POST /jump：滚到对应任务行并高亮，回
  // {ok,found,scrolled,reason,row,ms}。它只是「让用户看见」的加分项——
  // 浏览器侧已经 ack 过，这里失败**绝不**能把这次投递判成失败。
  const ISLAND_JUMP_TIMEOUT_MS = 1500;
  function postIslandJump(sid, source) {
    const body = JSON.stringify({ sid });
    const started = Date.now();
    return new Promise((resolve) => {
      const settle = (result) => resolve({ sid, source, at: iso(), ...result });
      const req = http.request(
        {
          host: conf.eventHost,
          port: conf.eventPort,
          path: "/jump",
          method: "POST",
          agent,
          headers: { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            if (text.length < 4096) text += chunk;
          });
          res.on("end", () => {
            let parsed = null;
            try {
              parsed = text === "" ? null : JSON.parse(text);
            } catch {
              parsed = null;
            }
            const httpOk = res.statusCode >= 200 && res.statusCode < 300;
            const ok = httpOk && parsed !== null && parsed.ok === true;
            settle({
              ok,
              status: res.statusCode,
              found: parsed !== null && typeof parsed.found === "boolean" ? parsed.found : null,
              scrolled: parsed !== null && typeof parsed.scrolled === "boolean" ? parsed.scrolled : null,
              row: parsed !== null && typeof parsed.row === "string" ? parsed.row : null,
              reason: parsed !== null && typeof parsed.reason === "string" ? parsed.reason : `http ${res.statusCode}`,
              ms: parsed !== null && typeof parsed.ms === "number" ? parsed.ms : Date.now() - started,
            });
          });
        },
      );
      req.setTimeout(ISLAND_JUMP_TIMEOUT_MS, () => req.destroy(new Error("timeout")));
      req.on("error", (error) => {
        settle({
          ok: false,
          status: null,
          found: null,
          scrolled: null,
          row: null,
          reason: "unreachable",
          error: String(error && error.message ? error.message : error).slice(0, 120),
          ms: Date.now() - started,
        });
      });
      req.end(body);
    });
  }

  /** 只有「目标会话真有落点」时才发（delivered / already-mounted / 队列被页面认领）。 */
  function forwardIslandJump(sid, source) {
    if (typeof sid !== "string" || sid === "") return;
    stats.islandJumpsAttempted += 1;
    void postIslandJump(sid, source).then((result) => {
      jump.island = result;
      if (result.ok === true) stats.islandJumpsOk += 1;
      else stats.islandJumpsFailed += 1;
      logLine(
        result.ok === true ? "info" : "warn",
        `island jump sid=${sid} source=${source} ok=${result.ok} found=${result.found} scrolled=${result.scrolled} reason=${result.reason} ms=${result.ms} pid ${process.pid}`,
      );
    });
  }

  // ── 心跳：running 就是 running，不做美颜；全进程只发一条 ────────────────────
  function heartbeat() {
    const now = Date.now();
    for (const [sid, info] of running) {
      if (now - info.at > RUNNING_MAX_AGE_MS) running.delete(sid);
    }
    stats.heartbeats += 1;
    // 心跳分「试了」和「送到了」两笔账：浮岛没在听时 eventsSent/lastEventAt 会冻住，
    // 光看 heartbeats 涨会误判成桥在正常送。
    void emit({ type: "heartbeat", running: Array.from(running.keys()), ts: iso() }).then((result) => {
      if (result && result.ok === true) stats.heartbeatsSent += 1;
      else stats.heartbeatsFailed += 1;
    });
  }
  const beat = setInterval(heartbeat, conf.heartbeatMs);
  if (typeof beat.unref === "function") beat.unref();
  // 起来就先发一次，浮岛不必等满 10 秒才知道我们在线。
  later(heartbeat, 50);

  // ── 反向服务：47822 /jump /decision /_task-notify/* ────────────────────────
  // 待跳队列：浮岛点了任务行就让浏览器把界面切到那条会话。
  // 2026-11-16 起改成**定向投递**：服务端按 presence 选目标页面，响应带 deliveredTo；
  // 页边轮询 /_task-notify/jump?clientId=… 只在自己是目标时才动。
  const jump = {
    seq: 0,
    sid: null,
    at: 0,
    /** 这条跳转投给哪一页；null = 广播（还没选中目标）。 */
    targetClientId: null,
    /** 选中目标时那一刻是排队的还是当场投递的。 */
    queued: false,
    polls: 0,
    lastPollAt: 0,
    lastAckAt: 0,
    /** 最近一次跳转的判定：delivered | already-mounted | queued | expired。 */
    lastReason: null,
    /** 最近一次被 TTL 作废的排队跳转（结构化留痕，不再只是把 sid 置空）。 */
    lastExpired: null,
    /** 最近一次投给了谁。already-mounted 分支也会清 targetClientId，留这个字段便于从 /status 直接读到。 */
    lastDeliveredTo: null,
    /** 最近一次向 47821 转发 /jump 的结果：{ok,found,scrolled,reason,row,ms,status,at,sid,source}。 */
    island: null,
    /** SSE 推送埋点：登记 → 推送的时间戳与序号（段 A/B/C 计时用，观测字段不改行为）。 */
    lastPushedAt: 0,
    lastPushedSeq: 0,
  };
  /** 当前连着 /_task-notify/jump-stream 的页面：每个 {clientId,res,lastSeq}。 */
  const jumpStreams = new Set();
  /** 排队超过这个时间还没人消费就作废：避免下次开页面时莫名其妙跳走。
   *  每次现读 TASK_NOTIFY_JUMP_TTL_MS（测试用：置 0 可验「立刻 expired」），非法值回默认 30s。 */
  function jumpTtlMs() {
    const raw = process.env.TASK_NOTIFY_JUMP_TTL_MS;
    if (raw === undefined || raw === "") return 30_000;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 30_000;
  }
  /** 浏览器最近一次来取跳转的时间窗；超过就认为页面没开着，跳不过去。 */
  const CLIENT_ALIVE_MS = 30_000;

  /** 依次问每个 client 的宿主跳转实现，第一个成功的算数。 */
  function tryHostJump(sid) {
    for (const client of clients) {
      try {
        if (typeof client.onJump === "function" && client.onJump(sid) === true) return true;
      } catch (error) {
        logger.warn(`floatisle: jump handler failed: ${String(error)}`);
      }
    }
    return false;
  }

  /**
   * SSE 主动推送：只给 clientId === 目标的那条长连接写一条 {seq,sid} 事件。
   * 纯观测副作用 —— 不改 jump 队列、不改 /jump 回包字节；写失败只记数并从集合移除。
   * 段 A（登记→推送）= lastPushedAt - jump.at，段 B（推送→ack）= lastAckAt - lastPushedAt。
   */
  function broadcastJump(sid, seq, targetClientId) {
    if (!conf.jumpPush) return;
    const frame = `id: ${seq}\ndata: ${JSON.stringify({ seq, sid, epoch })}\n\n`;
    let sent = 0;
    for (const stream of Array.from(jumpStreams)) {
      if (targetClientId !== null && stream.clientId !== targetClientId) continue;
      try {
        stream.res.write(frame);
        sent += 1;
      } catch (error) {
        jumpStreams.delete(stream);
        stats.jumpStreamClients = jumpStreams.size;
        stats.jumpPushesFailed += 1;
        logLine("warn", `jump push write failed client=${stream.clientId} err=${String(error)} pid ${process.pid}`);
      }
    }
    if (sent > 0) {
      stats.jumpPushes += 1;
      jump.lastPushedAt = Date.now();
      jump.lastPushedSeq = seq;
      logLine("info", `jump pushed sid=${sid} seq=${seq} to=${targetClientId ?? "*"} streams=${sent} pid ${process.pid}`);
    }
  }

  /**
   * 注册一条 SSE 订阅。先按 Last-Event-ID（或页面带的 lastSeq）回放当前未消费的 jump，
   * 再把连接放进集合等后续 broadcastJump。返回一个幂等的 off() 供 req.on("close") 注销。
   */
  function jumpStreamSubscribe(clientId, lastSeq, res) {
    const stream = { clientId, res, lastSeq };
    // 回放：只在有未消费 jump 且 seq 比页面游标新时补一帧，避免「打开前那次跳转丢失」。
    if (jump.sid !== null && jump.seq > lastSeq && (jump.targetClientId === null || jump.targetClientId === clientId)) {
      try {
        res.write(`id: ${jump.seq}\ndata: ${JSON.stringify({ seq: jump.seq, sid: jump.sid, epoch })}\n\n`);
      } catch {
        /* 连接刚断，下面仍注册；写失败由后续广播或 close 处理 */
      }
    }
    jumpStreams.add(stream);
    stats.jumpStreamClients = jumpStreams.size;
    logLine("info", `jump stream opened client=${clientId} lastSeq=${lastSeq} streams=${jumpStreams.size} pid ${process.pid}`);
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      jumpStreams.delete(stream);
      stats.jumpStreamClients = jumpStreams.size;
      logLine("info", `jump stream closed client=${clientId} streams=${jumpStreams.size} pid ${process.pid}`);
    };
  }

  function handleJump(body) {
    const sid = typeof body.sid === "string" ? body.sid : "";
    if (sid === "") return { ok: false, error: "bad-sid", message: "sid required" };
    const resolved = resolveSid(sid);
    if (!resolved.ok) return resolved;

    // 宿主直连能切就不用绕页面队列；这条也回 deliveredTo，别让调用方以为走的是页面。
    if (tryHostJump(sid)) {
      stats.jumps += 1;
      return { ok: true, seq: jump.seq, deliveredTo: "host", deliveredAt: iso(), resolvedVia: resolved.resolvedVia, queued: false };
    }

    const forced = typeof body.targetClientId === "string" ? body.targetClientId.trim() : "";
    if (forced !== "" && !presences.has(forced)) {
      return { ok: false, error: "no-such-client", message: `targetClientId ${forced} has never reported presence` };
    }

    const target = pickTarget(sid, forced);
    jump.seq += 1;
    stats.jumps += 1;

    // 目标已经在某个前台页面里（mounted === sid）：这就是「已在目标会话」，直接算落地。
    // 不塞队列——队列里没人会认领它（认领方也要 openSession 一次，反而绕远）。
    // TASK_NOTIFY_DISABLE_ALREADY_MOUNTED 只给测试做变异用：置 1 时必须回到 queued。
    if (target !== null && target.mounted && process.env.TASK_NOTIFY_DISABLE_ALREADY_MOUNTED !== "1") {
      jump.sid = null;
      jump.at = Date.now();
      jump.targetClientId = null;
      jump.queued = false;
      jump.lastAckAt = Date.now();
      jump.lastReason = "already-mounted";
      jump.lastDeliveredTo = target.clientId;
      stats.jumpsApplied += 1;
      logLine("info", `jump sid=${sid} already mounted on ${target.clientId} seq=${jump.seq} reason=already-mounted applied=${stats.jumpsApplied} pid ${process.pid}`);
      broadcastJump(sid, jump.seq, target.clientId);
      forwardIslandJump(sid, "already-mounted");
      return { ok: true, seq: jump.seq, deliveredTo: target.clientId, deliveredAt: iso(), resolvedVia: resolved.resolvedVia, queued: false, reason: "already-mounted" };
    }

    jump.sid = sid;
    jump.at = Date.now();
    jump.targetClientId = target === null ? null : target.clientId;
    jump.queued = target === null;
    jump.lastReason = target === null ? "queued" : "delivered";
    jump.lastDeliveredTo = target === null ? null : target.clientId;

    if (target === null) {
      // 没有任何合适的页面：排队等下一个页面轮询时再定向，但**不许**回一个「切了」的假 ok。
      stats.jumpsQueued += 1;
      if (presences.size === 0) {
        logLine("info", `jump sid=${sid} queued seq=${jump.seq} (no page has reported presence) pid ${process.pid}`);
        return { ok: false, error: "no-page", message: "no page has reported presence; cannot focus any window", seq: jump.seq, deliveredTo: null, queued: true, reason: "queued" };
      }
      logLine("info", `jump sid=${sid} queued seq=${jump.seq} (pages=${presences.size}, none eligible) pid ${process.pid}`);
      return { ok: true, seq: jump.seq, deliveredTo: null, deliveredAt: null, resolvedVia: resolved.resolvedVia, queued: true, reason: "queued" };
    }
    logLine("info", `jump sid=${sid} deliveredTo=${target.clientId} seq=${jump.seq} via=${resolved.resolvedVia} pid ${process.pid}`);
    broadcastJump(sid, jump.seq, target.clientId);
    forwardIslandJump(sid, "delivered");
    return { ok: true, seq: jump.seq, deliveredTo: target.clientId, deliveredAt: iso(), resolvedVia: resolved.resolvedVia, queued: false, reason: "delivered" };
  }

  /** 广播排队的那一条：第一个带着 fresh presence 来取的可见页面接管它。 */
  function takeQueuedJump(clientId) {
    if (jump.sid === null || jump.targetClientId !== null) return;
    const one = presences.get(clientId);
    if (one === undefined) return;
    if (Date.now() - one.receivedAt > PRESENCE_TTL_MS) return;
    if (one.visible !== true && one.focused !== true) return;
    // 已经挂着这条 sid 的页面也允许认领（openSession 是空操作，回执照样能来）；
    // 之前这里 return，正是「跳到当前会话」永远等不到 ack 的第二半原因。
    jump.targetClientId = clientId;
    jump.queued = true;
    logLine("info", `jump sid=${jump.sid} picked up by ${clientId} seq=${jump.seq} pid ${process.pid}`);
    broadcastJump(jump.sid, jump.seq, clientId);
    forwardIslandJump(jump.sid, "queued-claim");
  }

  /** GET /_task-notify/jump?since=N&clientId=…：客户端轮询消费待跳队列（只在自己是目标时给 sid）。 */
  function jumpHandler(req, res) {
    if (!isLoopback(req.socket ? req.socket.remoteAddress : "")) {
      jsonResponse(res, 403, { ok: false, error: "forbidden", message: "loopback only" });
      return;
    }
    if (req.method !== "GET") {
      jsonResponse(res, 405, { ok: false, error: "internal", message: "GET only" });
      return;
    }
    let clientId = "";
    try {
      clientId = new URL(String(req.url ?? "/"), "http://127.0.0.1").searchParams.get("clientId") ?? "";
    } catch {
      clientId = "";
    }
    jump.polls += 1;
    jump.lastPollAt = Date.now();
    const ttl = jumpTtlMs();
    if (jump.sid !== null && Date.now() - jump.at > ttl) {
      // 过期必须留结构化痕迹：静默清掉会让「/jump 回了 queued、之后永远没有 ack」变成无从追查的哑失败。
      jump.lastExpired = { seq: jump.seq, sid: jump.sid, targetClientId: jump.targetClientId, at: jump.at === 0 ? null : iso(jump.at), expiredAt: iso(), ttlMs: ttl };
      jump.lastReason = "expired";
      stats.jumpsExpired += 1;
      logLine("info", `jump sid=${jump.sid} seq=${jump.seq} expired reason=no-claim ttlMs=${ttl} expired=${stats.jumpsExpired} pid ${process.pid}`);
      jump.sid = null;
      jump.targetClientId = null;
      jump.queued = false;
    }
    if (jump.sid !== null && clientId !== "") takeQueuedJump(clientId);
    const forYou = jump.sid !== null && jump.targetClientId !== null && jump.targetClientId === clientId;
    jsonResponse(res, 200, {
      ok: true,
      epoch,
      seq: jump.seq,
      sid: forYou ? jump.sid : null,
      forYou,
      targetClientId: jump.targetClientId,
    });
  }

  /** POST /_task-notify/jump-ack：目标页面切完必须确认，hub 才把 jumpsApplied +1。 */
  function handleJumpAck(body) {
    const clientId = typeof body.clientId === "string" ? body.clientId : "";
    const seq = typeof body.seq === "number" ? body.seq : -1;
    if (clientId === "" || seq < 0) return { ok: false, error: "bad-ack", message: "clientId + seq required" };
    if (jump.sid === null || jump.seq !== seq) return { ok: false, error: "stale", message: `no pending jump at seq ${seq}` };
    if (jump.targetClientId !== clientId) {
      return { ok: false, error: "not-target", message: `seq ${seq} was delivered to ${jump.targetClientId ?? "nobody"}` };
    }
    jump.lastAckAt = Date.now();
    stats.jumpsApplied += 1;
    logLine("info", `jump applied sid=${jump.sid} by ${clientId} seq=${seq} applied=${stats.jumpsApplied} pid ${process.pid}`);
    // 确认过就清空，避免同一页重复消费同一条。
    jump.sid = null;
    jump.targetClientId = null;
    jump.queued = false;
    return { ok: true, seq, appliedAt: iso(), jumpsApplied: stats.jumpsApplied };
  }

  async function handleDecision(body) {
    const sid = typeof body.sid === "string" ? body.sid : "";
    const token = typeof body.token === "string" ? body.token : "";
    const decision = body.decision;
    const fail = (error, message) => {
      stats.decisionErrors[error] = (stats.decisionErrors[error] ?? 0) + 1;
      // 浮岛点按钮被拒也要留痕：只涨计数的话，现场没人知道浮岛到底发没发、发来了什么。
      logLine("warn", `decision rejected sid=${sid || "-"} token=${token || "-"} error=${error} from=island pid ${process.pid}`);
      return { ok: false, error, message };
    };
    if (decision !== "allow" && decision !== "deny") return fail("internal", "decision must be allow or deny");
    if (token === "") return fail("not-pending", "token required");
    const entry = pending.get(token);
    if (entry === undefined) {
      // token 不认识：这条审批要么已经答完（approval/end 已发，token 失效），要么我们根本没见过这个会话。
      return knownSids.has(sid)
        ? fail("stale", "no pending approval for this token")
        : fail("unknown-sid", "sid not seen by this plugin yet");
    }
    if (entry.sid !== sid) return fail("stale", "token belongs to another session");
    if (entry.decided !== null) return fail("stale", "already decided");
    entry.decided = decision;
    pending.delete(token);
    entry.resolve(decision === "allow" ? "allowed-once" : "rejected");
    // 等到瀑布真的把结果返回去（通常不到 1ms），才算「已落定」，不让浮岛看到 ok 却还没注入。
    const outcome = await Promise.race([
      entry.settled.promise,
      new Promise((resolve) => setTimeout(() => resolve(null), 900)),
    ]);
    if (outcome === null) {
      return fail("internal", "decision accepted but the approval waterfall did not settle within 900ms");
    }
    stats.decisions += 1;
    logLine("info", `decision sid=${sid} token=${token} decision=${decision} outcome=${outcome} from=island pid ${process.pid}`);
    return { ok: true, outcome };
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const path = String(req.url ?? "").split("?")[0];
      try {
        if (!isLoopback(req.socket.remoteAddress)) {
          jsonResponse(res, 403, { ok: false, error: "forbidden", message: "loopback only" });
          return;
        }
        if (path === "/status" && req.method === "GET") {
          const views = clientViews();
          const live = views.filter((one) => !one.stale).length;
          noteClientCount();
          jsonResponse(res, 200, {
            ok: true,
            running: Array.from(running.keys()),
            pending: Array.from(pending.values()).map((one) => ({ sid: one.sid, token: one.token, tool: one.tool, clientId: one.clientId ?? null })),
            recent,
            // clients = 这个进程里挂了几份插件（正常 1；桌面宿主实测会 >1，共享同一套资源）
            clients: views.length,
            // clientsLive = 其中最近还有活动、且没有变成死订阅的那几份（和 clients 的差就是泄漏出来的）
            clientsLive: live,
            clientList: views.slice(0, CLIENT_LIST_MAX),
            clientListOverflow: views.length > CLIENT_LIST_MAX,
            // 页面侧（不是插件实例）：谁开着、看着哪个会话、最后一条跳转投给了谁
            presence: presenceViews(),
            jump: {
              seq: jump.seq,
              sid: jump.sid,
              targetClientId: jump.targetClientId,
              queued: jump.queued,
              at: jump.at === 0 ? null : new Date(jump.at).toISOString(),
              polls: jump.polls,
              lastPollAt: jump.lastPollAt === 0 ? null : new Date(jump.lastPollAt).toISOString(),
              lastAckAt: jump.lastAckAt === 0 ? null : new Date(jump.lastAckAt).toISOString(),
              lastReason: jump.lastReason,
              lastDeliveredTo: jump.lastDeliveredTo,
              lastExpired: jump.lastExpired,
              /** SSE 推送埋点：登记→推送(lastPushedAt-at)、推送→ack(lastAckAt-lastPushedAt)。 */
              lastPushedAt: jump.lastPushedAt === 0 ? null : new Date(jump.lastPushedAt).toISOString(),
              lastPushedSeq: jump.lastPushedSeq,
              /** 47821 的 POST /jump 回包（滚行+高亮）；浮岛不可达时 ok:false，不影响投递。 */
              island: jump.island,
            },
            /** 会话跳转是否走 SSE 推送（页面据此决定订阅还是退回 3s 轮询）。 */
            jumpPush: conf.jumpPush,
            pid: process.pid,
            epoch: epoch,
            // clients=0 而端口在听 = 桥的资源在、订阅没挂上（2026-11-16 的孤儿 hub），
            // 调用方不能把它当成「桥正常、只是没会话」，所以显式自报异常。
            degraded: degradedReason(clients.size, stats.listening),
            logFile: floatisleLogPath(),
            stats,
          });
          return;
        }
        if ((path === "/_task-notify/mounted" || path === "/mounted") && req.method === "GET") {
          const views = presenceViews();
          jsonResponse(res, 200, { ok: true, ts: iso(), count: views.length, clients: views });
          return;
        }
        if (path === "/_task-notify/jump" && req.method === "GET") {
          // 页面正常走 webServer 那条路由；这里再挂一份，方便 headless / curl 直接验
          // 「该投给谁」（47822 本来就只绑 loopback，jumpHandler 自己也有 loopback 校验）。
          jumpHandler(req, res);
          return;
        }
        if (path === "/_task-notify/jump-stream" && req.method === "GET") {
          // SSE 正常走 webServer exact 路由；47822 上再挂一份同样的 handler，方便 headless 测试
          // 用真 socket 验「订阅→广播→回放」，不必依赖宿主注入 webServer。
          if (!conf.jumpPush) {
            jsonResponse(res, 404, { ok: false, error: "disabled", message: "jump push disabled" });
            return;
          }
          // hub 是 attachFloatisle 的局部变量，本回调在 createHub 作用域里取不到；
          // jumpStreamRoute 只调用 hub.jumpStreamSubscribe 一个方法，用本作用域的局部函数组适配器即可。
          jumpStreamRoute({ jumpStreamSubscribe })(req, res);
          return;
        }
        if (req.method !== "POST") {
          jsonResponse(res, 405, { ok: false, error: "internal", message: "POST only" });
          return;
        }
        const known =
          path === "/jump" ||
          path === "/decision" ||
          path === "/_task-notify/presence" ||
          path === "/presence" ||
          path === "/_task-notify/jump-ack" ||
          path === "/jump-ack";
        if (!known) {
          jsonResponse(res, 404, { ok: false, error: "internal", message: "unknown path" });
          return;
        }
        let body;
        try {
          body = parseJson(await readBody(req));
        } catch (error) {
          jsonResponse(res, 400, { ok: false, error: "internal", message: `bad body: ${String(error && error.message ? error.message : error)}` });
          return;
        }
        let reply;
        if (path === "/decision") reply = await handleDecision(body);
        else if (path === "/jump") reply = handleJump(body);
        else if (path === "/_task-notify/jump-ack" || path === "/jump-ack") reply = handleJumpAck(body);
        else reply = handlePresence(body);
        jsonResponse(res, 200, reply);
      } catch (error) {
        logger.warn(`floatisle: ${path} failed: ${String(error)}`);
        try {
          jsonResponse(res, 200, { ok: false, error: "internal", message: String(error && error.message ? error.message : error).slice(0, 160) });
        } catch {
          /* 响应已经发出去了 */
        }
      }
    })();
  });
  server.on("error", (error) => {
    stats.listening = false;
    stats.listenError = String(error && error.code ? error.code : error);
    // 端口被占（桌面 host 在上一个版本里也占着 47822 时就会这样）：事件照样推，决定收不到。
    // 这时必须记住「决定通道挂了」，否则审批会永远挂着，会话被一个永远不会来的答案卡死。
    decisionChannelDown = true;
    logLine("warn", `cannot listen on ${conf.decisionHost}:${conf.decisionPort}: ${stats.listenError} — approvals will fall back to downstream`);
    logger.warn(`floatisle: cannot listen on ${conf.decisionHost}:${conf.decisionPort}: ${stats.listenError} — approvals will fall back to downstream`);
  });
  server.listen(conf.decisionPort, conf.decisionHost, () => {
    stats.listening = true;
    logLine("info", `listening on http://${conf.decisionHost}:${conf.decisionPort} (pid ${process.pid})`);
    logger.info(`floatisle: listening on http://${conf.decisionHost}:${conf.decisionPort} (/jump /decision), pushing events to ${conf.eventHost}:${conf.eventPort} (pid ${process.pid})`);
  });
  if (typeof server.unref === "function") server.unref();

  function shutdown() {
    clearInterval(beat);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    // 还在等岛点头的审批：宿主正在卸载，直接交回瀑布（下一次 next() 会兜底），不留悬挂行。
    for (const entry of pending.values()) {
      if (entry.decided === null) entry.decided = "unavailable";
      entry.resolve("unavailable");
    }
    pending.clear();
    running.clear();
    ended.clear();
    knownSids.clear();
    clients.clear();
    // SSE 长连接：关闭所有流并从集合清空，别让页面挂着一条到已销毁 hub 的死连接。
    for (const stream of jumpStreams) {
      try { stream.res.end(); } catch { /* 已经关了 */ }
    }
    jumpStreams.clear();
    stats.jumpStreamClients = 0;
    try { server.close(); } catch { /* 已经关了 */ }
    try { agent.destroy(); } catch { /* 已经销毁 */ }
    stats.listening = false;
  }

  return {
    conf,
    stats,
    running,
    pending,
    clients,
    emit,
    later,
    rememberSid,
    isDecisionChannelDown: () => decisionChannelDown,
    jumpHandler,
    /** POST /_task-notify/presence、GET /_task-notify/mounted、POST /_task-notify/jump-ack 的处理器。 */
    presenceHandler: handlePresence,
    presenceViews,
    jumpAckHandler: handleJumpAck,
    /** SSE：页面订阅跳转事件；返回幂等 off()。 */
    jumpStreamSubscribe,
    shutdown,
    /** 记一次「这份 client 真收到事件了」（stale 判据 + 会话归属）。 */
    touchClient,
    /** /status 的 client 视图（含 stale 标注与 lastActivityAt）。 */
    clientViews,
    /** client 数超上限时告警一次。 */
    noteClientCount,
  };
}

/**
 * 挂上浮岛桥。谁调谁负责生命周期：本函数内部自己 order ctx.on("dispose") 清理。
 *
 * 注意：同一个进程里被 attach 多次时，只有第一份创建资源，其余注册成 client 复用 ——
 * 这是桌面宿主「一个进程多份插件实例」的解法，别退回到每份各起一套。
 *
 * @param {object} options
 * @param {object} options.ctx        cordis 上下文（已处于 apply() 里）
 * @param {object} [options.config]   插件配置；只读 `config.floatisle` 这一段，缺省即 DEFAULTS
 * @param {object} [options.logger]   ctx.logger
 * @param {(cwd: string) => string} [options.workspaceName]  工作区显示名（复用 index.js 的那个）
 * @param {(sid: string) => boolean} [options.onJump]  真正去聚焦会话；没有实现就返回 false
 */
export function attachFloatisle(options) {
  const { ctx } = options;
  const logger = options.logger ?? (ctx && ctx.logger) ?? console;
  const workspaceName = typeof options.workspaceName === "function" ? options.workspaceName : () => "";
  const onJump = typeof options.onJump === "function" ? options.onJump : () => false;
  const conf = pickConfig(options.config);

  if (!conf.enabled) {
    logger.info("floatisle: disabled by config");
    logLine("info", "disabled by config");
    return { stats: { enabled: false }, dispose() {} };
  }

  const slot = sharedSlot();
  // 自愈：上一次 attach 要是在 clients.add 之前就炸了（宿主里那条 fiber 变 failed），
  // 会留下一具「47822 在听、心跳在跑、clients=0」的孤儿 hub——/status 看起来像活着的桥，
  // 实际上 running 永远是空、审批卡永远没人订阅。谁碰到谁拆掉重建，别捡这具尸体。
  if (slot.hub !== null && slot.hub.clients.size === 0) {
    logLine(
      "warn",
      `orphan hub found before attach (clients=0, listening=${slot.hub.stats.listening}, pid ${process.pid}) — shutting it down and starting a fresh one`,
    );
    try {
      slot.hub.shutdown();
    } catch (error) {
      logLine("warn", `orphan hub shutdown failed: ${String(error)}`);
    }
    slot.hub = null;
  }

  const owner = slot.hub === null;
  let hub = null;
  let client = null;
  logLine(
    "info",
    `attach start pid=${process.pid} owner=${owner} events=${conf.eventHost}:${conf.eventPort} decisions=${conf.decisionHost}:${conf.decisionPort} log=${floatisleLogPath()}`,
  );
  try {
    hub = owner ? createHub(conf, { logger, ctx }) : slot.hub;
  } catch (error) {
    logLine("error", `createHub failed: ${error && error.stack ? error.stack : String(error)}`);
    throw error;
  }
  if (owner) slot.hub = hub;
  else if (conf.eventPort !== hub.conf.eventPort || conf.decisionPort !== hub.conf.decisionPort) {
    logger.warn(
      `floatisle: this instance wants ${conf.eventHost}:${conf.eventPort} -> ${conf.decisionHost}:${conf.decisionPort}, ` +
        `but this process already bridges to ${hub.conf.eventHost}:${hub.conf.eventPort} -> ${hub.conf.decisionHost}:${hub.conf.decisionPort}; sharing the existing one`,
    );
  }

  /**
   * 要么完整挂上，要么一点资源都不留。hub 建好之后任何一步抛异常，
   * 都要把自己从 clients 摘掉、最后一份时 shutdown（关端口、停心跳、清 pending），
   * 再把原异常抛给宿主 —— 宁可这条 fiber 明确失败，也不许留孤儿 hub。
   */
  const failAttach = (error, atStep) => {
    logLine("error", `attach failed at ${atStep}: ${error && error.stack ? error.stack : String(error)}`);
    if (hub !== null) {
      try {
        if (client !== null) hub.clients.delete(client);
      } catch {
        /* 摘不掉也要继续拆 */
      }
      if (hub.clients.size === 0) {
        try {
          hub.shutdown();
        } catch (shutdownError) {
          logLine("error", `shutdown after failed attach also failed: ${String(shutdownError)}`);
        }
        if (slot.hub === hub) slot.hub = null;
        logLine("error", `attach aborted at ${atStep}: hub shut down, no bridge resources left (pid ${process.pid})`);
      }
    }
    throw error;
  };

  const probe = readProbe(ctx);
  client = {
    logger,
    workspaceName,
    onJump,
    // 只用来分辨「这个进程里到底挂了几份、每份是谁」——桌面宿主实测 4 份，根因（按 workspace / 按会话 / 重复加载）在重启前无法定论，
    // 所以把每份的可见身份记下来，重启后看 clientList 就能一眼判。
    id: `${process.pid}-${hub.clients.size + 1}`,
    since: iso(),
    probe: probe.list,
    // 哪些 getter 读不了（例如 `cannot get property "scope" without inject`）：
    // 身份取不到不影响桥，但必须留痕，否则下次还是只能猜。
    probeError: probe.errors.length > 0 ? probe.errors.join(" | ") : null,
    ws: (() => {
      try {
        return workspaceName("") || "";
      } catch {
        return "";
      }
    })(),
    /** 最近一次真收到事件的时刻；attach 本身算第一次活动（stale 判据的起点）。 */
    lastActivityAt: Date.now(),
    /** 这份实例累计收到过多少条事件（只用于 /status 取证）。 */
    events: 0,
    /** 它见过哪些会话（turn/start 加、turn/end 减），用来判「手上还有没有在跑的会话」。 */
    sids: new Set(),
    /** 已经为它打过一条 stale 日志就不刷屏。 */
    staleLogged: false,
  };
  hub.clients.add(client);
  hub.noteClientCount?.();
  logger.info(
    `floatisle: client attached ${client.id} ws=${JSON.stringify(client.ws)} probe=${JSON.stringify(client.probe)} ` +
      `(clients=${hub.clients.size}, pid ${process.pid})`,
  );
  logLine(
    "info",
    `client attached ${client.id} ws=${JSON.stringify(client.ws)} probe=${JSON.stringify(client.probe)} ` +
      `probeError=${JSON.stringify(client.probeError)} clients=${hub.clients.size} pid=${process.pid}`,
  );
  if (client.probeError !== null) {
    logLine("warn", `probe read failed (identity only, bridge continues): ${client.probeError}`);
  }
  if (!owner) logger.info(`floatisle: joined the process-wide bridge (clients=${hub.clients.size}, pid ${process.pid})`);
  const stats = hub.stats;
  let disposed = false;

  /**
   * 注册监听：任何一条注册失败都整份 attach 回滚。
   * 2026-11-16 的现场就是挂在「资源建好了、监听还没挂上」这一段，所以这里不许静默吞异常。
   */
  const subscribe = (name, handler, options) => {
    try {
      return options === undefined ? ctx.on(name, handler) : ctx.on(name, handler, options);
    } catch (error) {
      return failAttach(error, `subscribe ${name}`);
    }
  };

  // ── 正向事件源：session/event ───────────────────────────────────────────────
  subscribe("session/event", (session, event) => {
    try {
      const header = session && session.header ? session.header : {};
      const sid = typeof header.id === "string" ? header.id : "";
      if (sid === "") return;
      const type = event ? event.type : "";
      if (type !== "turn/start" && type !== "turn/end") return;
      // 活动与「它见过哪个会话」：turn/start 记上，turn/end 摘掉（stale 判定要它手上没有在跑的会话）。
      hub.touchClient(client, type === "turn/start" ? sid : "");
      if (type === "turn/end") client.sids.delete(sid);
      hub.rememberSid(sid);
      const ws = workspaceName(typeof header.cwd === "string" ? header.cwd : "");
      const turn = event.data && typeof event.data.turn === "number" ? event.data.turn : null;
      if (type === "turn/start") {
        hub.running.set(sid, { ws, turn, at: Date.now() });
        hub.emit({ type: "turn/start", sid, ws, turn, ts: iso() });
        return;
      }
      // turn/end：先从 running 里摘掉，再发事件 —— 顺序反了会有一瞬「已结束但还在跑」。
      hub.running.delete(sid);
      const reason = event.data ? event.data.reason : null;
      const kind = reason && typeof reason.kind === "string" ? reason.kind : "";
      hub.emit({ type: "turn/end", sid, ws, turn, reason: kind, ts: iso() });
    } catch (error) {
      logger.warn(`floatisle: turn event failed: ${String(error)}`);
    }
  });

  // ── 正向事件源：会话要人做选择 ──────────────────────────────────────────────
  // 只旁听，不 claim：return next() 把回答权原样交回去（与 index.js 里那条 IM 推送并行、互不干扰）。
  subscribe("user-questions/request", (request, next) => {
    try {
      const agentRef = request ? request.agent : null;
      const header = agentRef && agentRef.session ? agentRef.session.header ?? {} : {};
      const sid = typeof header.id === "string" ? header.id : "";
      if (sid !== "") {
        hub.touchClient(client, sid);
        hub.rememberSid(sid);
        const questions = Array.isArray(request.questions) ? request.questions : [];
        const first = questions.find((one) => one && typeof one.question === "string" && one.question !== "")
          ?? questions.find((one) => Array.isArray(one && one.options) && one.options.length > 0);
        const brief = String(
          (first && (first.question ?? (first.options[0] && (first.options[0].label ?? first.options[0].value)))) ?? "",
        ).replace(/\s+/g, " ").trim().slice(0, 200);
        hub.emit({ type: "question", sid, ws: workspaceName(typeof header.cwd === "string" ? header.cwd : ""), brief, ts: iso() });
      }
    } catch (error) {
      logger.warn(`floatisle: question event failed: ${String(error)}`);
    }
    return next();
  });

  // ── 反向：审批应答位（prepend，和 next() 赛跑，先答先赢）─────────────────────
  subscribe("approval/request", (request, next) => {
    // 先无条件把下游挂起来：浏览器审批卡、ACP 等都在这条链上，不能被我压住。
    let downstream;
    try {
      downstream = Promise.resolve(next());
    } catch (error) {
      downstream = Promise.reject(error);
    }

    let sid = "";
    let token = "";
    let entry = null;
    try {
      const agentRef = request ? request.agent : null;
      const header = agentRef && agentRef.session ? agentRef.session.header ?? {} : {};
      sid = typeof header.id === "string" ? header.id : "";
      if (sid === "") return downstream;
      hub.touchClient(client, sid);
      hub.rememberSid(sid);
      // token：优先用 DSH 给的 callId（浏览器卡与这条审批天然同一标识），没有才自己发一个 UUID。
      const callId = request && typeof request.callId === "string" ? request.callId : "";
      token = callId !== "" ? callId : `floatisle-${randomUUID()}`;
      // 同一个审批被多份实例各拦一次（一个进程里多份 apply）：只让先到的那份建票并发
      // 事件，后面的直接等同一张票的结论。否则后建的 entry 会覆盖 hub.pending，
      // 先建的那份永远等不到 /decision —— 会话就被自己挂死了。
      const inflight = hub.pending.get(token);
      if (inflight !== undefined) {
        logger.info(`floatisle: approval ${token} already tracked by another client; sharing its verdict`);
        return inflight.settled.promise;
      }
      let resolveIsland;
      const island = new Promise((resolve) => { resolveIsland = resolve; });
      const settled = {};
      settled.promise = new Promise((resolve) => { settled.resolve = resolve; });
      // clientId 只用来排查「这张票是哪份实例提的」；仲裁只认 token，不看 client 死活。
      entry = { sid, token, tool: typeof request.toolName === "string" ? request.toolName : "", clientId: client.id, resolve: resolveIsland, decided: null, settled };
      hub.pending.set(token, entry);
      stats.approvals += 1;
      const delivered = hub.emit({
        type: "approval",
        sid,
        ws: workspaceName(typeof header.cwd === "string" ? header.cwd : ""),
        tool: entry.tool,
        token,
        callId: token,
        reason: typeof request.reason === "string" ? request.reason : null,
        displayReason: displayText(request.displayReason),
        ts: iso(),
      });
      logger.info(`floatisle: approval asked sid=${sid} tool=${entry.tool || "?"} token=${token}`);
      // 送不到浮岛（端口没人听）就别挂住下游：立刻按「没人答」结算，保持 DSH 原来的 fail-closed。
      void delivered.then((result) => {
        if (result !== null && typeof result === "object" && result.ok === false) {
          logger.warn(`floatisle: approval ${token} undeliverable (${result.error}); falling back to downstream`);
          if (entry.decided === null) entry.decided = "undeliverable";
          entry.resolve("unavailable");
          return;
        }
        // 送到浮岛了，但反向端口没开：这张卡会变成静默的哑卡，立刻按「没人答」收摊。
        if (hub.isDecisionChannelDown() && result !== null && result.ok === true) {
          logger.warn(`floatisle: approval ${token} cannot be answered back (decision port down); row will be closed as unavailable`);
          if (entry.decided === null) entry.decided = "decision-channel-down";
          entry.resolve("unavailable");
        }
      });
      // 兜底上限（默认 0 = 不设上限，与浮岛「没人答就一直是待办」一致）：设了就按时收摊。
      if (hub.conf.approvalHoldMs > 0) {
        const timer = setTimeout(() => {
          if (entry.decided === null) {
            entry.decided = "hold-timeout";
            entry.resolve("unavailable");
          }
        }, hub.conf.approvalHoldMs);
        if (typeof timer.unref === "function") timer.unref();
      }
      // 用户彻底不要了（abort）：把岛那一侧也断掉，别把浮岛的行挂着。
      const signal = request ? request.signal : null;
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", () => {
          if (entry.decided === null) {
            entry.decided = "aborted";
            if (hub.pending.get(token) === entry) hub.pending.delete(token);
            entry.resolve("cancelled");
          }
        }, { once: true });
      }
      return arbitrate(downstream, island).then(({ outcome, from }) => {
        const real = OUTCOMES.has(outcome) ? outcome : "unavailable";
        if (hub.pending.get(token) === entry) hub.pending.delete(token);
        if (entry.decided === null) entry.decided = real;
        // 不管谁先答，都要发 approval/end：浮岛据此把那行收掉，不许留「等你批准」僵尸。
        stats.approvalEnds += 1;
        hub.emit({ type: "approval/end", sid, token, outcome: real, from, ts: iso() });
        entry.settled.resolve(real);
        return real;
      });
    } catch (error) {
      logger.warn(`floatisle: approval bridge failed, handing back to next(): ${String(error)}`);
      if (entry !== null) {
        if (hub.pending.get(entry.token) === entry) hub.pending.delete(entry.token);
        entry.settled.resolve("unavailable");
      }
      return downstream;
    }
  }, { prepend: true });

  if (typeof ctx.inject === "function") {
    try {
      ctx.inject(["webServer"], (sctx) => {
        const install = () => {
          const offs = [
            sctx.webServer.register({ kind: "exact", path: "/_task-notify/jump", handler: hub.jumpHandler }),
            sctx.webServer.register({ kind: "exact", path: "/_task-notify/presence", handler: presenceRoute(hub) }),
            sctx.webServer.register({ kind: "exact", path: "/_task-notify/mounted", handler: mountedRoute(hub) }),
            sctx.webServer.register({ kind: "exact", path: "/_task-notify/jump-ack", handler: jumpAckRoute(hub) }),
          ];
          // 回退（jumpPush=false）时根本不注册 SSE 路由，页面读 /status.jumpPush=false 也不订阅。
          if (conf.jumpPush) {
            offs.push(sctx.webServer.register({ kind: "exact", path: "/_task-notify/jump-stream", handler: jumpStreamRoute(hub) }));
          }
          return () => {
            for (const off of offs) {
              try {
                if (typeof off === "function") off();
              } catch {
                /* 已经摘掉了 */
              }
            }
          };
        };
        if (typeof sctx.effect === "function") sctx.effect(install, "task-notify floatisle: page routes");
        else install();
      });
    } catch (error) {
      failAttach(error, "inject webServer");
    }
  }

  function dispose() {
    const remaining = (() => {
      if (disposed) return null;
      disposed = true;
      hub.clients.delete(client);
      return hub.clients.size;
    })();
    if (remaining === null) return;
    logLine("info", `client disposed ${client.id} remaining=${remaining} pid=${process.pid}`);
    // 最后一份实例退出才拆桥：桌面宿主按会话/按 agent 卸载实例时，别把整条桥带走。
    if (remaining === 0) {
      hub.shutdown();
      if (slot.hub === hub) slot.hub = null;
      logLine("info", `hub shut down (last client left) pid=${process.pid}`);
    }
  }
  subscribe("dispose", dispose);

  return { stats, dispose, config: hub.conf };
}
