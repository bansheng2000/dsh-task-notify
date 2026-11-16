#!/usr/bin/env node
/**
 * 新代码加载验收（原名 postrestart-accept.mjs）：一次输出全要，不用拼命令。
 *
 * 什么时候跑：**任何**想让新代码生效之后 —— 重启宿主，或者 `plugin_manager set_plugin`
 * 关再开。它证明的是「这个进程里跑的桥是新代码」，不限于「重启后」。
 *
 *   node tools/plugin-accept.mjs
 *   node tools/plugin-accept.mjs --expect-running <sid>
 *   node tools/plugin-accept.mjs --status-url http://127.0.0.1:47822/status --log <path>
 *
 * 六项，逐项给结论：
 *   1) version  —— 逐字段打表（degraded / logFile / clientsLive / stale / pending[].clientId），
 *                  给「能力等级」：0.12.4 全齐 / 0.12.1~0.12.3 只有 degraded / pre-0.12.1 都没有。
 *                  缺字段不是「新代码在跑」，那份 hub 的 stale/clientsLive/clientId 验收本轮无效。
 *   2) clients  —— clients 实际数 + clientsLive（还活着的那几份）+ clientList 全量
 *                  （id/since/ws/probe/probeError/lastActivityAt/stale/events/runningSids）+ 按 ws / probe 分组
 *                  + clients 与 clientsLive 的差（几条 stale、它们的 lastActivityAt）
 *   3) running  —— 必须非空（**但刚 attach 的 30 秒内不算错**，见 PRECHECK_GRACE_MS）
 *   4) degraded —— 必须 null
 *   5) log      —— floatisle.log 存在，且**今天**有 `client attached` 行（原文）
 *   6) pending  —— 有待批审批时，`pending[].clientId` 必须存在，且能在 `clientList` 里找到同 id 那条
 *                  （找不到就是失败，不接受「旧字段名/格式不同」这类解释）；无待批则跳过。
 *                  该 hub 根本没有 clientId 字段时只打「本轮无效」，不算失败。
 *
 * 退出码：0 通过（含「兜底通过、但本轮验收无效」）/ 2 端口不通 / 5 running 空 /
 *         6 新代码完全没上（无 degraded/logFile）、degraded 非空、clients=0、clientsLive 少于 clients（有会话在跑）、
 *         或 clientId 对不上 / 7 日志缺失或今天没有 attach 行
 *
 * 为什么「部分字段」也给 0：老 hub 不阻塞桥的工作，退出码不该替人判断。但结论行必须写
 * 「兜底通过：… 本轮无效」，绝不写「新代码在跑」——这次要验的字段正是它没有的。
 *
 * ⚠️ 两个别误判的地方：
 *   1. 别拿心跳「送达」当验收条件。47821 没接收端时 `heartbeatsSent` 是 0；
 *      本地有假浮岛在听时它可能是少量成功（实测跑过 4 次的场次）。**判据只看「在尝试」**
 *      （`eventsAttempted` / `heartbeats` 递增），不看 `heartbeatsSent` 的大或小。
 *   2. 刚加载完 `running` 会是空的：`running` 靠 `turn/start` 填，而下一次 turn 还没开始。
 *      所以这里给 PRECHECK_GRACE_MS 宽限：最早那份 client 的 `since` 距今不到 30 秒时，
 *      running 空只提示、不算失败。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

/** attach 之后 30 秒内 running 空是正常的（要等下一次 turn/start）。 */
const PRECHECK_GRACE_MS = 30_000;

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
}

const STATUS_URL = arg("status-url", "http://127.0.0.1:47822/status");
const EXPECT_RUNNING = arg("expect-running", null);

function defaultLogPath() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== "" ? process.env.DSH_HOME : path.join(os.homedir(), ".dsh");
  return path.join(home, "task-notify", "floatisle.log");
}
const LOG_PATH = arg("log", null);

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 3000 }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(new Error(`不是 JSON：${String(error)}`));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return Array.from(groups.entries()).sort((a, b) => b[1] - a[1]);
}

function localDateOf(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

const failures = [];
let status;
try {
  status = await getJson(STATUS_URL);
} catch (error) {
  console.log(`STATUS ${STATUS_URL}`);
  console.log(`  FAIL 取不到 /status：${String(error && error.message ? error.message : error)}`);
  console.log("  提示：宿主没起，或这一版还没监听 47822。");
  console.log("EXIT 2");
  process.exit(2);
}

const stats = status.stats ?? {};
const clients = Array.isArray(status.clientList) ? status.clientList : [];
const clientCount = typeof status.clients === "number" ? status.clients : -1;
const running = Array.isArray(status.running) ? status.running : [];
const pending = Array.isArray(status.pending) ? status.pending : [];

const hasDegraded = Object.prototype.hasOwnProperty.call(status, "degraded");
const hasLogFile = Object.prototype.hasOwnProperty.call(status, "logFile");
const hasLive = Object.prototype.hasOwnProperty.call(status, "clientsLive");
// `stale` / `pending[].clientId` 只能从条目上看：条目为空时「无从判断」（null），不等于「缺」。
const staleCapable = clients.length === 0 ? null : clients.every((one) => Object.prototype.hasOwnProperty.call(one, "stale"));
const clientIdCapable = pending.length === 0 ? null : pending.every((one) => Object.prototype.hasOwnProperty.call(one, "clientId"));
// 全字段齐 = 这次 stale/clientsLive/clientId 验收真的可用。
const fullCapability = hasDegraded && hasLogFile && hasLive && staleCapable !== false && clientIdCapable !== false;
const anyCapability = hasDegraded || hasLogFile || hasLive;
const capabilityLevel = fullCapability
  ? "0.12.4（degraded/logFile/clientsLive/stale/clientId 全齐）"
  : anyCapability
    ? "0.12.1~0.12.3（有 degraded，缺 clientsLive/stale/clientId）"
    : "pre-0.12.1（没有 degraded/logFile）";

// ── 1. version（按能力分层，不用一句「新代码」概括）──────────────────────────────
console.log("[1/6] version");
const mark = (value) => (value === null ? "未知（无条目，无从判断）" : value ? "有" : "无");
console.log(`  degraded:          ${mark(hasDegraded)}`);
console.log(`  logFile:           ${hasLogFile ? `有 → ${status.logFile}` : "无"}`);
console.log(`  clientsLive:       ${mark(hasLive)}`);
console.log(`  clientList[].stale: ${mark(staleCapable)}`);
console.log(`  pending[].clientId: ${mark(clientIdCapable)}`);
console.log(`  pid=${status.pid ?? "?"} epoch=${status.epoch ?? "?"} clients=${clientCount}`);
console.log(`  能力等级 = ${capabilityLevel}`);
if (fullCapability) {
  console.log("  → 这次要验的 stale / clientsLive / clientId 三项可用");
} else if (anyCapability) {
  console.log("  → stale / clientsLive / clientId 验收不可用（该 hub 没有这些字段，本轮验收无效）");
}
if (!anyCapability) failures.push("version：进程里还是旧代码（没有 degraded/logFile 字段）");

// ── 2. clients ────────────────────────────────────────────────────────────────
console.log("[2/6] clients");
const liveCount = hasLive ? Number(status.clientsLive) : clientCount;
console.log(`  clients: ${clientCount}${hasLive ? `（其中活着 clientsLive=${liveCount}）` : "（本 hub 没有 clientsLive：兼容兜底，按全部算活，**不代表这些 client 真的都活着**）"}`);
if (status.clientListOverflow === true) {
  console.log(`  clientListOverflow: true（超过 16 条，只列前 16 条；clients=${clientCount}）`);
}
if (clients.length === 0) {
  console.log("  clientList: （空）");
} else {
  console.log("  clientList:");
  for (const client of clients) {
    const flags = [];
    if (client.stale === true) flags.push("stale");
    if (Number.isFinite(client.events)) flags.push(`events=${client.events}`);
    if (Array.isArray(client.runningSids) && client.runningSids.length > 0) flags.push(`runningSids=${client.runningSids.length}`);
    console.log(
      `    - id=${client.id ?? "?"} since=${client.since ?? "?"} ws=${JSON.stringify(client.ws ?? "")}` +
        ` probe=${JSON.stringify(client.probe ?? null)} probeError=${JSON.stringify(client.probeError ?? null)}` +
        ` lastActivity=${client.lastActivityAt ?? "?"}${flags.length > 0 ? ` ${flags.join(" ")}` : ""}`,
    );
  }
  const byWs = groupBy(clients, (one) => JSON.stringify(one.ws ?? ""));
  console.log(`  按 ws 分组: ${byWs.map(([ws, n]) => `${ws} × ${n}`).join(" | ")}`);
  const byProbe = groupBy(clients, (one) => JSON.stringify(one.probe ?? null));
  console.log(`  按 probe 分组: ${byProbe.map(([probe, n]) => `${probe} × ${n}`).join(" | ")}`);
  const staleCount = clients.filter((one) => one.stale === true).length;
  if (staleCount > 0) console.log(`  其中 stale: ${staleCount} 条（死订阅，只标注、不参与仲裁）`);
  if (clientCount > 1) {
    console.log(`  注：clients=${clientCount}。实测（2026-11-16）每次 plugin_manager set_plugin 关再开都会 +1，`);
    console.log("      因为宿主 disable 时没调插件的 dispose（日志里没有 `client disposed`）。功能上事件已去重、");
    if (hasLive) {
      console.log("      审批共享同一张票，所以不致命；但这是泄漏，重启可回到 1。判定看 clientsLive 而不是 clients。");
    } else {
      console.log("      审批共享同一张票，所以不致命；但这是泄漏，重启可回到 1。");
      console.log("      注意：本 hub 没有 clientsLive，「看 clientsLive」这句在这里执行不了 —— clients 含泄漏，不能当都活着的证据。");
    }
  }
}
// 两个数必须相等才算干净：差异就是 stale（泄漏出来的死订阅）。
if (hasLive && clientCount !== liveCount) {
  const staleOnes = clients.filter((one) => one.stale === true);
  console.log(`  clients≠clientsLive：差 ${clientCount - liveCount} 条 stale（clients=${clientCount} clientsLive=${liveCount}）`);
  if (staleOnes.length === 0) {
    console.log("      注：clientList 里没有 stale=true 的条目（超过 16 条被截断时也可能这样），差值仍以两个数为准。");
  }
  for (const one of staleOnes) {
    console.log(`      stale id=${one.id ?? "?"} since=${one.since ?? "?"} lastActivityAt=${one.lastActivityAt ?? "?"} events=${one.events ?? "?"}`);
  }
  if (running.length > 0) {
    failures.push(`clients：clients=${clientCount} 但 clientsLive=${liveCount}（差 ${clientCount - liveCount} 条 stale），活动期不该有死订阅`);
  } else {
    console.log("      注：当前没有会话在跑，空闲超过 clientStaleAfterMs 后 stale 属预期，不算失败。");
  }
} else if (hasLive) {
  console.log(`  clients===clientsLive（${clientCount} 条全部算活）`);
}

// 判据用 clientsLive：泄漏出来的死订阅会让 clients 一直涨，但它证明不了桥还活着。
if (hasLive && liveCount === 0) {
  if (running.length > 0) {
    failures.push(`clients：clientsLive=0 但 running 里有 ${running.length} 个会话 —— 桥没人在收事件`);
  } else {
    console.log(`  注：clientsLive=0、clients=${clientCount}，但当前没有任何会话在跑。`);
    console.log("      空闲超过 clientStaleAfterMs（默认 10 分钟）后 stale 全真属预期；起一个回合再看。");
  }
} else if (!hasLive && clientCount === 0) {
  failures.push("clients：clients=0，这个进程里没有任何插件实例挂在这套桥上");
}

// ── 3. running ────────────────────────────────────────────────────────────────
console.log("[3/6] running");
const oldestSince = clients.reduce((min, one) => {
  const at = Date.parse(one.since ?? "");
  return Number.isNaN(at) ? min : min === null ? at : Math.min(min, at);
}, null);
const attachedMs = oldestSince === null ? null : Date.now() - oldestSince;
const fresh = attachedMs !== null && attachedMs < PRECHECK_GRACE_MS;
if (running.length === 0) {
  console.log("  running: （空）");
  if (fresh) {
    console.log(`  注：最早那份 client 是 ${(attachedMs / 1000).toFixed(0)} 秒前 attach 的（< ${PRECHECK_GRACE_MS / 1000}s），`);
    console.log("      刚加载完还没有 turn/start，running 空是正常的，不算失败。等下一次回合再看。");
  } else {
    failures.push("running：空 —— 会话正在跑的话这里必须有 sid");
  }
} else {
  console.log(`  running(${running.length}):`);
  for (const sid of running) console.log(`    ${sid}`);
}
if (EXPECT_RUNNING !== null && !running.includes(EXPECT_RUNNING)) {
  if (fresh) console.log(`  注：--expect-running ${EXPECT_RUNNING} 还没出现在 running 里（刚 attach，宽限期内）`);
  else failures.push(`running：--expect-running ${EXPECT_RUNNING} 不在 running 里`);
}

// ── 4. degraded ───────────────────────────────────────────────────────────────
console.log("[4/6] degraded");
if (!hasDegraded) {
  console.log("  degraded: （旧代码没有这个字段）");
} else if (status.degraded === null) {
  console.log("  degraded: null ✓");
} else {
  console.log(`  degraded: ${JSON.stringify(status.degraded)}`);
  failures.push(`degraded：${status.degraded}`);
}
if (status.listenError) failures.push(`degraded：listenError=${status.listenError}`);

// ── 5. log ────────────────────────────────────────────────────────────────────
console.log("[5/6] log");
const logPath = LOG_PATH ?? (typeof status.logFile === "string" && status.logFile !== "" ? status.logFile : defaultLogPath());
console.log(`  file: ${logPath}`);
let logOk = false;
if (!fs.existsSync(logPath)) {
  console.log("  FAIL 文件不存在（attach 一次都没写过日志）");
  failures.push("log：floatisle.log 不存在");
} else {
  const text = fs.readFileSync(logPath, "utf8");
  const stat = fs.statSync(logPath);
  const today = localDateOf(new Date().toISOString());
  const lines = text.split(/\r?\n/).filter((line) => line.includes("client attached"));
  const todayLines = lines.filter((line) => {
    const at = line.trim().split(/\s+/)[0];
    return localDateOf(at) === today;
  });
  console.log(`  size=${stat.size}B mtime=${stat.mtime.toISOString()}`);
  console.log(`  client attached 行: 全部 ${lines.length} 条，今天 ${todayLines.length} 条（今天=${today}）`);
  // 优先贴「本进程 pid」那一行：同一个日志文件里可能还有别的进程（测试实例）留下的行。
  const ownPid = Number(status.pid);
  const mineToday = Number.isFinite(ownPid)
    ? todayLines.filter((line) => line.includes(` pid=${ownPid}`) || line.includes(`pid=${ownPid} `))
    : [];
  if (todayLines.length === 0) {
    console.log("  FAIL 今天没有 client attached（宿主可能没重启，或 attach 没走到那一步）");
    failures.push("log：今天没有 client attached 行");
  } else {
    logOk = true;
    if (mineToday.length > 0) {
      console.log(`  原文（本进程 ${ownPid}）: ${mineToday[mineToday.length - 1].trim()}`);
    } else {
      console.log(`  原文（注意：没有 pid=${status.pid} 的行，下面是日志里最后一条，可能来自别的进程）:`);
      console.log(`    ${todayLines[todayLines.length - 1].trim()}`);
    }
  }
}

// ── 6. pending（审批票与提出它的那份 client 的关联）────────────────────────────
console.log("[6/6] pending");
const clientIds = new Set(clients.map((one) => one.id));
if (pending.length === 0) {
  console.log("  pending: （空）—— 没有待批审批，跳过 clientId 关联校验");
} else {
  for (const [index, one] of pending.entries()) {
    console.log(`  - #${index} sid=${one.sid ?? "?"} token=${one.token ?? "?"} tool=${one.tool ?? "?"} clientId=${JSON.stringify(one.clientId ?? null)}`);
  }
  if (!hasLive) {
    // 该 hub 的代码还没有 clientId 字段：这是版本问题，不是格式问题，也不算「本轮验收失败」——
    // 但必须写明这次没验到，别让 EXIT 0 被当成已验证。
    console.log("  → 本 hub 没有 clientsLive/clientId（0.12.1~0.12.3），clientId 关联校验本轮无效。");
  } else {
    // 每条票都必须记下是哪份 client 提的，且那份 client 得在 clientList 里 —— 否则 /decision 会打空。
    for (const [index, one] of pending.entries()) {
      const cid = one.clientId;
      if (cid === null || cid === undefined || cid === "") {
        failures.push(`pending：第 ${index} 条没有 clientId（该票没记提出者，/decision 打空时无法定位）`);
        continue;
      }
      if (!clientIds.has(cid)) {
        failures.push(`pending：第 ${index} 条 clientId=${cid} 在 clientList 里找不到同 id 那条`);
      }
    }
    const allLinked = pending.every((one) => one.clientId && clientIds.has(one.clientId));
    if (allLinked) console.log(`  ✓ 全部 ${pending.length} 条票的 clientId 都能在 clientList 里对上`);
  }
}

// ── 计数（只证明「在尝试」，不证明「送到了」）──────────────────────────────────
console.log("stats");
console.log(
  `  eventsAttempted=${stats.eventsAttempted ?? "?"} eventsSent=${stats.eventsSent ?? "?"}` +
    ` eventsFailed=${stats.eventsFailed ?? "?"} eventsDeduped=${stats.eventsDeduped ?? "?"}`,
);
console.log(`  heartbeats=${stats.heartbeats ?? "?"} heartbeatsSent=${stats.heartbeatsSent ?? "?"} heartbeatsFailed=${stats.heartbeatsFailed ?? "?"}`);
console.log(`  lastEventError=${JSON.stringify(stats.lastEventError ?? null)}`);
if (typeof stats.eventsAttempted === "number" && (stats.eventsSent ?? 0) + (stats.eventsFailed ?? 0) !== stats.eventsAttempted) {
  failures.push("stats：eventsSent + eventsFailed ≠ eventsAttempted（账对不上）");
}
console.log("  注：heartbeatsSent 可能是 0，也可能是少量成功（本地有假浮岛在听时实测会收到），");
console.log("      不要把 heartbeatsSent 当判据；只看 eventsAttempted / heartbeats 在不在涨。");

// ── 结论 ──────────────────────────────────────────────────────────────────────
console.log("");
if (failures.length === 0) {
  const runningNote = running.length > 0
    ? `running 有 ${running.length} 个会话`
    : fresh
      ? `running 空（刚 attach ${Math.round((attachedMs ?? 0) / 1000)}s，宽限期内）`
      : "running 空（当前没有回合在跑）";
  if (!fullCapability) {
    // 部分字段的 hub：老版本不阻塞，但这次要验的 stale/clientsLive/clientId 一项都没验到 —— 不许给「新代码在跑」的绿灯。
    console.log(`RESULT 兜底通过：hub 是 ${capabilityLevel}，clientsLive / stale / pending.clientId 相关验收本轮无效。`);
    console.log(`        （clients=${clientCount}、${runningNote}、degraded=${JSON.stringify(status.degraded ?? null)}、今天有 attach 日志）`);
    console.log("EXIT 0");
    process.exit(0);
  }
  console.log(
    `RESULT 通过：新代码在跑、clients=${clientCount}（clientsLive=${liveCount}）、` +
      `${runningNote}、degraded=null、今天有 attach 日志`,
  );
  console.log("EXIT 0");
  process.exit(0);
}
for (const one of failures) console.log(`FAIL ${one}`);
const code = failures.some(
  (one) =>
    one.startsWith("degraded") ||
    one.startsWith("clients") ||
    one.startsWith("pending") ||
    one.startsWith("version"),
)
  ? 6
  : logOk
    ? 5
    : 7;
console.log(`EXIT ${code}`);
process.exit(code);
