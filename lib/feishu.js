/**
 * dsh-task-notify — 飞书投递通道（只有一条路：bot 发给用户本人）
 *
 * 通道来源：DSH 自带的 `@deepseek-ai/dsh-feishu` 只提供「托管 lark-cli + 账号授权 +
 * SKILL」，**不注册** `__dshChannelNotify` 通知钩子（0.3.0-rc.1 实测）。所以本插件
 * 自己起 lark-cli 子进程投递，不依赖任何宿主服务面：
 *  - 状态：`whoami --as bot`（bot 身份 ready 才算通道可用）
 *  - 收件人：`whoami --as user` 的 `onBehalfOf.openId` = 授权本人；查一次缓存住。
 *  - 发送：`im +messages-send --as bot --user-id <ou_...> --text -`，正文走 stdin：
 *    避免 Windows 命令行转义/编码把多行中文与 emoji 弄坏。
 *
 * 为什么用 bot 身份发：用户身份发进 p2p 会变成「用户自己发的消息」，起不到通知作用。
 */

import { spawn } from "node:child_process";
import { homedir } from "node:os";

const DEFAULT_TIMEOUT_MS = 20_000;
/** 通道状态缓存：卡片每次刷新都读它，别每回都起子进程。 */
const STATUS_TTL_MS = 30_000;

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
  let selfCache = { at: 0, value: "" };

  async function run(args, options = {}) {
    const limits = { stdin: options.stdin, timeoutMs: options.timeoutMs ?? timeoutMs };
    const order = resolved !== "" ? [resolved] : (fixed !== "" ? [fixed] : candidates());
    let last = { spawned: false, code: null, stdout: "", stderr: "no lark-cli candidate", json: null };
    for (const candidate of order) {
      const result = await spawnOnce(candidate, args, limits);
      if (result.spawned || result.missing !== true) {
        // 起来过就记住这个候选：非零退出是命令本身的失败，不必每回重试一遍候选表。
        if (result.spawned === true) resolved = candidate;
        const json = parseJson(result.stdout) ?? parseJson(result.stderr);
        return Object.assign({}, result, { json });
      }
      last = Object.assign({}, result, { json: null });
    }
    return last;
  }

  /** 通道状态：bot 身份 ready 才算可用。带 30s 缓存。 */
  async function status() {
    const now = Date.now();
    if (statusCache.value !== null && now - statusCache.at < STATUS_TTL_MS) return statusCache.value;
    const result = await run(["whoami", "--as", "bot"]);
    const json = result.json;
    const available = json?.ok === true || (json?.available === true && json?.tokenStatus === "ready");
    const value = {
      kind: "feishu",
      available: available === true,
      appId: typeof json?.appId === "string" ? json.appId : "",
      brand: typeof json?.brand === "string" ? json.brand : "feishu",
      message: available === true
        ? String(json?.message ?? "Bot identity: ready")
        : errorOf(result).message,
    };
    statusCache = { at: now, value };
    return value;
  }

  /**
   * 授权本人（用户身份）的 open_id。bot 想发给「你」只能是这个 id：
   * 飞书没有「bot 的 owner」概念，唯一可靠来源是用户身份 whoami 的 onBehalfOf。
   * 缓存 10 分钟：换账号/重授权后最多滞后这么久，失败时下一次调用自会重查。
   */
  async function selfOpenId() {
    const now = Date.now();
    if (selfCache.value !== "" && now - selfCache.at < STATUS_TTL_MS * 20) return selfCache.value;
    const result = await run(["whoami", "--as", "user"]);
    const id = result.json?.onBehalfOf?.openId;
    if (typeof id === "string" && id.startsWith("ou_")) {
      selfCache = { at: now, value: id };
      return id;
    }
    return "";
  }

  /** 发一条纯文本给授权本人。返回 {sent, messageId} 或 {sent:false, code, message}。 */
  async function sendText(text, options = {}) {
    if (typeof text !== "string" || text === "") {
      return { sent: false, code: "empty-text", message: "正文为空，不发送" };
    }
    const openId = await selfOpenId();
    if (openId === "") {
      return {
        sent: false,
        code: "self-unavailable",
        message: "取不到你本人的 open_id：lark-cli 的用户身份未授权（先跑 lark-cli auth 授权用户身份）",
      };
    }
    const args = ["im", "+messages-send", "--as", "bot", "--user-id", openId, "--text", "-"];
    if (typeof options.idempotencyKey === "string" && options.idempotencyKey !== "") {
      args.push("--idempotency-key", options.idempotencyKey);
    }
    const result = await run(args, { stdin: text });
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
    sendText,
    /** 测试用：丢掉状态与 open_id 缓存。 */
    reset() {
      statusCache = { at: 0, value: null };
      selfCache = { at: 0, value: "" };
    },
  };
}
