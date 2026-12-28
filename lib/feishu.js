/**
 * dsh-task-notify — 飞书投递通道（bot 身份发给跨应用勾选的已登录收件账号）
 *
 * 通道来源：DSH 自带的 `@deepseek-ai/dsh-feishu` 只提供「托管 lark-cli + 账号授权 +
 * SKILL」，**不注册** `__dshChannelNotify` 通知钩子（0.3.0-rc.1 实测）。所以本插件
 * 自己起 lark-cli 子进程投递，不依赖任何宿主服务面：
 *  - 应用列表：`profile list`（只读，本机已有的 profile）
 *  - 收件账号：`auth list --json`（只读，本机已登录的用户身份；user token 过期不影响
 *    bot 按 userOpenId 投递，所以列表照常显示并标 tokenStatus）
 *  - 状态：`whoami --as bot`（bot 身份 ready 才算通道可用）
 *  - 收件人：`deliveryRecipients` 里逐条带 appProfile + userOpenId；空勾选不发送，
 *    绝不回退到当前登录本人。
 *  - 发送：`im +messages-send --as bot --user-id <ou_...> --text -`，正文走 stdin：
 *    避免 Windows 命令行转义/编码把多行中文与 emoji 弄坏。
 *  - 每次调用都通过 lark-cli 顶层 `--profile <name>` 单次指定应用，不改全局默认 profile。
 *
 * 为什么用 bot 身份发：用户身份发进 p2p 会变成「用户自己发的消息」，起不到通知作用。
 */

import { spawn } from "node:child_process";
import { homedir } from "node:os";

const DEFAULT_TIMEOUT_MS = 20_000;
/** 通道状态缓存：卡片每次刷新都读它，别每回都起子进程。 */
const STATUS_TTL_MS = 30_000;
/** 应用/账号列表缓存：卡片点「刷新」时由调用方 reset() 清掉后实时重读。 */
const CATALOG_TTL_MS = 10_000;

/**
 * lark-cli 的候选位置，按序试：
 *  1) 显式覆盖（测试与排障用）
 *  2) PATH 上的 lark-cli（装了官方 CLI 的常规机器）
 *  3) DSH profile 里的官方 CLI（本机就是这一份）
 */
function candidates() {
  const list = [];
  const explicit = String(process.env.TASK_NOTIFY_LARK_CLI ?? "").trim();
  if (explicit !== "") list.push(explicit);
  list.push("lark-cli");
  // DSH 把插件依赖装在 profile 里，官方飞书包自带 lark-cli：没上 PATH 也要能找回来。
  const base = (homedir() + "/.dsh/profiles/desktop").replace(/\\/g, "/").replace(/[\\/]+$/, "");
  list.push(base + "/node_modules/@larksuite/cli/bin/lark-cli.exe");
  return [...new Set(list)];
}

/** 起一次子进程：stdout/stderr 全收，超时杀掉。 */
function spawnOnce(cli, args, { stdin, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cli, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      resolve({ spawned: false, code: null, stdout: "", stderr: String(error?.message ?? error) });
      return;
    }
    const out = [];
    const err = [];
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(Object.assign({ spawned: true }, result));
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已经退出 */ }
      finish({ code: null, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut: true });
    }, timeoutMs);
    if (typeof timer?.unref === "function") timer.unref();
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => {
      // ENOENT = 这个候选路径上没有 CLI：交给上层换下一个候选。
      finish({ spawned: false, code: null, stdout: Buffer.concat(out).toString("utf8"), stderr: String(error?.message ?? error), missing: error?.code === "ENOENT" });
    });
    child.on("close", (code) => {
      finish({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    try {
      if (typeof stdin === "string" && stdin !== "") child.stdin.end(stdin, "utf8");
      else child.stdin.end();
    } catch { /* 子进程已退出：下面按 close/error 收尾 */ }
  });
}

/** lark-cli 把成功打 stdout、失败打 stderr，两边都是 JSON。 */
function parseJson(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed === "") return null;
  try { return JSON.parse(trimmed); } catch { /* 不是 JSON：返回原文给上层拼错误 */ }
  // 有的命令会先打一行提示再打 JSON：取最后一个 { 起始的片段再试一次。
  const start = trimmed.indexOf("{");
  if (start > 0) {
    try { return JSON.parse(trimmed.slice(start)); } catch { /* 放弃 */ }
  }
  return null;
}

function errorOf(result) {
  const code = result.json?.error?.subtype ?? result.json?.error?.type ?? (result.timedOut === true ? "timeout" : "cli-failed");
  const message = result.json?.error?.message ?? (String(result.stderr ?? "").trim().split("\n")[0] || `lark-cli exit ${result.code ?? "?"}`);
  return { code: String(code), message: String(message).slice(0, 300) };
}

/**
 * @param {object} [options]
 * @param {{info: Function, warn: Function}} [options.logger] 宿主日志（可缺省）
 * @param {string} [options.cli] 固定 CLI 路径（不给就按候选表解析）
 * @param {number} [options.timeoutMs] 单次子进程上限
 */
export function createFeishu({ logger, cli, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const fixed = typeof cli === "string" && cli.trim() !== "" ? cli.trim() : "";
  let resolved = ""; // 已经确认能起来的那一个候选
  let statusCache = { at: 0, value: null };
  let catalogCache = { at: 0, value: null };
  let profilesCache = { at: 0, value: null };

  /** 单次调用的 profile 前缀：只作用于这条子进程，不动全局默认 profile。 */
  const profileArgs = (appProfile) =>
    typeof appProfile === "string" && appProfile.trim() !== "" ? ["--profile", appProfile.trim()] : [];

  async function run(args, options = {}) {
    const argv = [...profileArgs(options.appProfile), ...args];
    const limits = { stdin: options.stdin, timeoutMs: options.timeoutMs ?? timeoutMs };
    const order = resolved !== "" ? [resolved] : (fixed !== "" ? [fixed] : candidates());
    let last = { spawned: false, code: null, stdout: "", stderr: "no lark-cli candidate", json: null };
    for (const candidate of order) {
      const result = await spawnOnce(candidate, argv, limits);
      if (result.spawned || result.missing !== true) {
        // 起来过就记住这个候选：非零退出是命令本身的失败，不必每回重试一遍候选表。
        if (result.spawned === true) resolved = candidate;
        const json = parseJsonArray(result.stdout) ?? parseJsonArray(result.stderr)
          ?? parseJson(result.stdout) ?? parseJson(result.stderr);
        return Object.assign({}, result, { json });
      }
      last = Object.assign({}, result, { json: null });
    }
    return last;
  }

  /** 通道状态：bot 身份 ready 才算可用。带 30s 缓存；可指定单个应用 profile。 */
  async function status(appProfile = "") {
    const now = Date.now();
    const key = typeof appProfile === "string" ? appProfile.trim() : "";
    if (statusCache.value !== null && statusCache.profile === key && now - statusCache.at < STATUS_TTL_MS) return statusCache.value;
    const result = await run(["whoami", "--as", "bot"], { appProfile: key });
    const json = result.json;
    const available = json?.ok === true || (json?.available === true && json?.tokenStatus === "ready");
    const value = {
      kind: "feishu",
      available: available === true,
      profile: typeof json?.profile === "string" ? json.profile : key,
      appId: typeof json?.appId === "string" ? json.appId : "",
      brand: typeof json?.brand === "string" ? json.brand : "feishu",
      message: available === true
        ? String(json?.message ?? "Bot identity: ready")
        : errorOf(result).message,
    };
    statusCache = { at: now, profile: key, value };
    return value;
  }

  /** 本机已有的 lark-cli profile（应用）；只读 profile list，不改全局默认。 */
  async function profiles() {
    const now = Date.now();
    if (profilesCache.value !== null && now - profilesCache.at < CATALOG_TTL_MS) return profilesCache.value;
    const result = await run(["profile", "list"]);
    const rows = Array.isArray(result.json) ? result.json : [];
    const value = rows
      .filter((one) => one && typeof one.name === "string" && one.name !== "")
      .map((one) => ({
        name: one.name,
        appId: typeof one.appId === "string" ? one.appId : "",
        brand: typeof one.brand === "string" ? one.brand : "feishu",
        active: one.active === true,
        effective: one.effective === true,
        user: typeof one.user === "string" ? one.user : "",
        tokenStatus: typeof one.tokenStatus === "string" ? one.tokenStatus : "unknown",
      }));
    profilesCache = { at: now, value };
    return value;
  }

  /** 某个应用下本机已登录的用户身份（收件账号）；只读 auth list --json。 */
  async function accounts(appProfile) {
    const key = typeof appProfile === "string" ? appProfile.trim() : "";
    const now = Date.now();
    if (catalogCache.value !== null && catalogCache.profile === key && now - catalogCache.at < CATALOG_TTL_MS) return catalogCache.value;
    const result = await run(["auth", "list", "--json"], { appProfile: key });
    const rows = Array.isArray(result.json) ? result.json : [];
    const value = rows
      .filter((one) => one && typeof one.userOpenId === "string" && one.userOpenId.startsWith("ou_"))
      .map((one) => ({
        appId: typeof one.appId === "string" ? one.appId : key,
        appProfile: key,
        userName: typeof one.userName === "string" ? one.userName : "",
        userOpenId: one.userOpenId,
        tokenStatus: typeof one.tokenStatus === "string" ? one.tokenStatus : "unknown",
      }));
    catalogCache = { at: now, profile: key, value };
    return value;
  }

  /** 所有应用下已登录的收件账号（跨应用），逐 profile 只读列举；单应用失败不影响其它应用。 */
  const allAccounts = async () => {
    const list = await profiles();
    const result = [];
    const errors = [];
    // ponytail: 串行执行，避免相同 profile 的缓存竞态把有效列表冲成空
    for (const one of list) {
      try {
        const rows = await accounts(one.name);
        for (const row of rows) {
          result.push(Object.assign({ appProfile: one.name, appLabel: one.user || one.name }, row));
        }
      } catch (error) {
        errors.push({ appProfile: one.name, message: String(error?.message ?? error) });
      }
    }
    return { accounts: result, errors };
  };

  /** 发一条纯文本给显式指定的收件人。返回 {sent, messageId} 或 {sent:false, code, message}。 */
  async function sendText(text, options = {}) {
    if (typeof text !== "string" || text === "") {
      return { sent: false, code: "empty-text", message: "正文为空，不发送" };
    }
    const appProfile = typeof options.appProfile === "string" ? options.appProfile.trim() : "";
    const openId = typeof options.userOpenId === "string" && options.userOpenId.startsWith("ou_")
      ? options.userOpenId.trim() : "";
    if (openId === "") {
      return {
        sent: false,
        code: "recipient-required",
        message: "未勾选收件账号，不发送",
      };
    }
    const args = ["im", "+messages-send", "--as", "bot", "--user-id", openId, "--text", "-"];
    if (typeof options.idempotencyKey === "string" && options.idempotencyKey !== "") {
      args.push("--idempotency-key", options.idempotencyKey);
    }
    const result = await run(args, { stdin: text, appProfile });
    if (result.json?.ok === true) {
      return { sent: true, messageId: result.json?.data?.message_id ?? null };
    }
    const error = errorOf(result);
    logger?.warn?.(`task-notify: feishu send failed (${error.code}): ${error.message}`);
    return { sent: false, code: error.code, message: error.message };
  }

  return {
    kind: "feishu",
    status,
    profiles,
    accounts,
    allAccounts,
    sendText,
    /** 测试用：丢掉状态与 open_id 缓存。 */
    reset() {
      statusCache = { at: 0, value: null };
      catalogCache = { at: 0, profile: "", value: null };
      profilesCache = { at: 0, value: null };
    },
  };
}

/** lark-cli 的 profile list / auth list 回的是 JSON 数组；parseJson 只认对象。 */
function parseJsonArray(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed === "") return null;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}
