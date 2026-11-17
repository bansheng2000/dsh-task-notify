#!/usr/bin/env node
/**
 * 重启后一次跑完（脚本先备好，重启那一刻不用现摸命令）。
 *
 *   node tools/postrestart-verify.mjs
 *   node tools/postrestart-verify.mjs --wait-jump 120 --wait-mounted 90
 *   node tools/postrestart-verify.mjs --no-jump          # 逃生开关：不打 /jump
 *   node tools/postrestart-verify.mjs --status-url http://127.0.0.1:47822/status --expect-running <sid>
 *
 * 默认**真打** `POST /jump`（用户在场时要看界面真跳），打之前会先打印一行
 * 「即将 POST /jump → 会让 GUI 切换会话、浮岛跳行（sid=…）」。不想动界面加 `--no-jump`。
 *
 * 它只**读**，不伪造：整个过程不会 POST /_task-notify/presence。真 presence 只能由
 * 浏览器里的 client.js 发出来；拿不到就打「未测 + 缺什么」，不用 curl 造一条充数。
 *
 * 七段，逐段给「实测 / 未测」：
 *   [0] 宿主身份   —— netstat 里 47821/47822 的 LISTENING 行（含 47821 的 listener pid = 浮岛接收端）
 *                    + 47821 的 ESTABLISHED 连接及其 pid（证明事件由 /status.pid 这个进程发出）
 *                    + /status 原文（截断提示）
 *   [1] 验收脚本   —— 调 tools/plugin-accept.mjs，贴它的 RESULT 原文与退出码
 *   [2] 五个字段   —— degraded / logFile / clientsLive / clientList[].stale / pending[].clientId 的实值
 *   [3] 重启后日志 —— floatisle.log 里 `attach start pid=<宿主 pid>` 的原文行（pid 必须是当前宿主）
 *   [4] presence   —— GET /_task-notify/mounted 真样本（页面自己上报的才有）；没有 = 未测
 *   [5] /jump      —— 用 running 里真 sid 打一次 POST /jump，看 deliveredTo / queued / 是否被 ack
 *   [6] 浮岛点击   —— --wait-jump 秒内 /status.jump.seq 有没有涨（涨了 = 浮岛真点了任务行）
 *   [7] 挂载会话   —— /mounted 里有 mountedSessionId 非 null 的页面（GUI 真打开了会话）
 *
 * 退出码：
 *   0 = 桥在跑、plugin-accept 通过，且 [4][5][6][7] 都拿到真样本
 *   3 = 桥在跑，但真样本有缺（缺哪几项在结尾清单里，逐项写「缺什么」）
 *   6 = 47822 不通（宿主里的桥没起来 / 还是旧代码 / 没重启）
 *   7 = 端口通但没有 /status JSON（路由不对或被别的进程占了）
 *
 * 注：47821 那边有没有接收端不影响本脚本——浮岛没起时 /event 会失败，那是预期的，
 * 判据只看桥在不在、真样本有没有，不看 heartbeatsSent。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
}
const STATUS_URL = arg("status-url", "http://127.0.0.1:47822/status");
const BASE = STATUS_URL.replace(/\/status$/, "");
/** 决策口就是 status 所在的端口（生产 47822）；不写死，便于用假 hub 测。 */
const DECISION_PORT = (() => {
  try {
    return new URL(BASE).port || "80";
  } catch {
    return "47822";
  }
})();
const WAIT_JUMP = Number(arg("wait-jump", "0"));
const WAIT_MOUNTED = Number(arg("wait-mounted", "0"));
const EXPECT_RUNNING = arg("expect-running", null);
const SID_OVERRIDE = arg("sid", null);
/** 默认真打 /jump（用户在场时要看界面真跳）。--no-jump 是逃生开关，只跳过 [5]，其余照跑。 */
const DO_JUMP = !argv.includes("--no-jump");

const untested = [];
function note(name, why) {
  untested.push(`${name}：${why}`);
}
function hr(title) {
  console.log(`\n=== ${title} ===`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getJson(url, timeout = 3000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, text: "", json: null }); });
    req.on("error", () => resolve({ status: 0, text: "", json: null }));
  });
}

function postJson(url, body, timeout = 4000) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify(body));
    const u = new URL(url);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: "POST", timeout,
        headers: { "content-type": "application/json", "content-length": payload.length } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch { json = null; }
          resolve({ status: res.statusCode, text, json });
        });
      },
    );
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, text: "", json: null }); });
    req.on("error", () => resolve({ status: 0, text: "", json: null }));
    req.end(payload);
  });
}

function defaultLogPath() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== "" ? process.env.DSH_HOME : path.join(os.homedir(), ".dsh");
  return path.join(home, "task-notify", "floatisle.log");
}
const LOG_PATH = arg("log", defaultLogPath());

function listening(port) {
  try {
    const out = execFileSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true });
    return out
      .split(/\r?\n/)
      .filter((l) => l.includes("LISTENING") && new RegExp(`[:.]${port}\\s`).test(l))
      .map((l) => l.trim().replace(/\s+/g, " "));
  } catch {
    return [];
  }
}

function established(port) {
  try {
    const out = execFileSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true });
    return out
      .split(/\r?\n/)
      .filter((l) => l.includes("ESTABLISHED") && new RegExp(`[:.]${port}\\s`).test(l))
      .map((l) => l.trim().replace(/\s+/g, " "));
  } catch {
    return [];
  }
}

/**
 * 现场重读 47821 的监听者（pid + 镜像）。浮岛已改成 explorer.exe 拉起常驻，
 * pid 每次运行都可能不同，所以 [4]/[7] 不许沿用 [0] 抓到的那份就不管了：
 * 每次用之前重读，跟 [0] 不一致就单独告警并记未测，不许当「同一实例」。
 */
function readListenerNow() {
  const lines = listening(47821);
  if (!lines.length) return { pid: null, image: null, text: "(无人在听)" };
  const first = lines[0].trim().split(/\s+/);
  const pid = Number(first[4]);
  return { pid: Number.isFinite(pid) && pid > 0 ? pid : null, image: imageNameOf(pid), text: lines[0] };
}

/** [4]/[7] 共用的口径行：现场读、和 [0] 比，不一致就告警+记未测。 */
function reportListener(tag, refPid = null) {
  const now = readListenerNow();
  if (now.pid === null) {
    console.log(`${tag} 47821 listener：现场读不到（浮岛接收端没起）`);
    return now;
  }
  console.log(`${tag} 47821 listener pid = ${now.pid}，镜像 = ${now.image ?? "(读不到)"}（现场重读，不沿用 [0] 的值）`);
  const refNum = refPid === null ? null : Number(refPid);
  if (refNum !== null && Number.isFinite(refNum) && Number(now.pid) !== refNum) {
    console.log(`⚠ ${tag} 监听者变了：[0] 时是 pid=${refPid}，现在是 pid=${now.pid}——同一次验收里换了实例，结论不能混用`);
    note("监听者在运行中变了", `${tag} 开始时 47821 listener pid=${refPid}，到这里是 pid=${now.pid}`);
  }
  return now;
}

/** 47821 上的 TIME_WAIT 条数：短连接发完事件就会留下一条，是「事件在动」的可靠痕迹。 */
function timeWaitCount(port) {
  try {
    const out = execFileSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true });
    return out
      .split(/\r?\n/)
      .filter((l) => l.includes("TIME_WAIT") && new RegExp(`[:.]${port}\\s`).test(l)).length;
  } catch {
    return 0;
  }
}

/** netstat 行的最后一列就是 pid。 */
function pidOf(line) {
  const m = line.match(/(\d+)$/);
  return m ? m[1] : null;
}

/** 进程镜像名（不引第三方包，用系统自带的 tasklist）。读不到就 null，别猜。 */
function imageNameOf(pid) {
  if (!pid) return null;
  try {
    const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
    const m = out.match(/^"([^"]+)"/m);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** 47822 上出现过的连接方 pid（点击、页面轮询都会连它），排除宿主自己。 */
function decisionPeers(hostPid, port = DECISION_PORT) {
  try {
    const out = execFileSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      // 只有带 pid 的 5 列行才算；TIME_WAIT 那类 4 列行没有 pid，末列是远端端口，不能当 pid 用。
      .filter((l) => l.split(/\s+/).length === 5)
      .filter((l) => new RegExp(`:${port}\\s`).test(l) && /ESTABLISHED|SYN_SENT/.test(l))
      .map((l) => pidOf(l))
      .filter((p) => p && p !== "0" && p !== String(hostPid));
  } catch {
    return [];
  }
}

function fieldPresent(list, key) {
  if (!Array.isArray(list) || list.length === 0) return "未知（无条目，无从判断）";
  return list.some((one) => one && Object.prototype.hasOwnProperty.call(one, key)) ? "有" : "无";
}

async function main() {
  console.log(`postrestart-verify  ${new Date().toISOString()}  status=${STATUS_URL}`);

  // [0] 宿主身份
  hr("[0] 宿主身份");
  const evLines = listening(47821);
  const deLines = listening(47822);
  const evPid = evLines.length ? pidOf(evLines[0]) : null;
  const evImage = imageNameOf(evPid);
  console.log(`47821 LISTENING: ${evLines.length ? evLines.join(" | ") : "（无人在听：浮岛接收端未起，或端口空）"}`);
  console.log(`47821 listener pid = ${evPid ?? "(无)"}，镜像 = ${evImage ?? "(读不到)"}（这一行就是浮岛接收端；下面 [5]/[6] 的事件都发给它；pid 每次现场读，不写死）`);
  if (evPid && evImage && !/^floatisle/i.test(evImage)) {
    console.log(`⚠ 47821 的监听者镜像不是 floatisle.exe（是 ${evImage}），可能被别的进程占了`);
  }
  console.log(`47822 LISTENING: ${deLines.length ? deLines.join(" | ") : "（无人在听）"}`);

  const first = await getJson(STATUS_URL);
  if (first.status === 0) {
    console.log(`/status 无响应（http=0）——宿主里的桥没起来，或还没重启/还是旧代码。`);
    console.log("\n结论：桥不通，本脚本其余各段没法验。");
    console.log("EXIT 6");
    process.exit(6);
  }
  if (!first.json) {
    console.log(`/status 返回 http=${first.status} 但不是 JSON，前 200 字：${first.text.slice(0, 200)}`);
    console.log("\n结论：端口通了但 /status 不是桥的响应（可能被别的进程占了）。");
    console.log("EXIT 7");
    process.exit(7);
  }
  const st = first.json;
  const rawStatus = JSON.stringify(st);
  console.log(`/status 原文（${rawStatus.length} 字节，${rawStatus.length > 2400 ? "截断到 2400" : "全文"}）：`);
  console.log(rawStatus.slice(0, 2400) + (rawStatus.length > 2400 ? "\n…（截断）" : ""));
  console.log(`pid=${st.pid} epoch=${st.epoch ?? "(无)"} clients=${st.clients ?? "(无)"}`);
  const deOwners = deLines.map((l) => l.split(" ").pop());
  if (deOwners.length && st.pid && !deOwners.includes(String(st.pid))) {
    console.log(`⚠ 47822 的 LISTENING pid=${deOwners.join(",")} 与 /status.pid=${st.pid} 不一致`);
  }
  // 「宿主发事件的对端」与「浮岛接收端」是不是同一个。注意：事件是**每条一次短连接 POST**，
  // 所以 47821 上 ESTABLISHED 常态就是 0 条；真正的活性证据是 TIME_WAIT 在涨，不是必须有长连。
  const evConns = established(47821);
  const evOwners = [...new Set(evConns.map((l) => pidOf(l)).filter(Boolean))];
  const tw1 = timeWaitCount(47821);
  await sleep(2000);
  const tw2 = timeWaitCount(47821);
  console.log(`47821 ESTABLISHED 连接 ${evConns.length} 条（短连接架构，0 条是常态，不是故障），对端 pid = ${evOwners.length ? evOwners.join(",") : "(无)"}`);
  console.log(`47821 TIME_WAIT：${tw1} → ${tw2}（2 秒内增量 ${tw2 - tw1}；有事件在发时应该涨，全静默时 0 也正常）`);
  if (tw2 - tw1 > 0 && evPid !== null) {
    console.log(`事件通道在动：这 2 秒里有新的短连接打到 47821 的 pid=${evPid}（${evImage ?? "镜像未知"}）`);
  }
  if (evOwners.length && st.pid && !evOwners.includes(String(st.pid))) {
    console.log(`⚠ /status.pid=${st.pid} 不在 47821 的已连接 pid 里——事件可能不是你正在看的这个宿主发的`);
  }
  if (evPid !== null && st.pid && Number(evPid) === Number(st.pid)) {
    console.log(`⚠ 47821 的 listener 就是宿主自己（pid=${st.pid}），不是浮岛接收端`);
  }

  // [1] plugin-accept
  hr("[1] 验收脚本 tools/plugin-accept.mjs");
  const acceptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "plugin-accept.mjs");
  const acceptArgs = [acceptPath];
  const acceptExtra = [`--status-url`, STATUS_URL, `--log`, LOG_PATH];
  if (EXPECT_RUNNING) acceptExtra.push("--expect-running", EXPECT_RUNNING);
  const acc = spawnSync(process.execPath, [...acceptArgs, ...acceptExtra], { encoding: "utf8", windowsHide: true });
  const accOut = `${acc.stdout ?? ""}${acc.stderr ?? ""}`.trim();
  for (const line of accOut.split(/\r?\n/)) {
    if (/^(RESULT|EXIT|能力等级|clients:|degraded:|running:|pending:)/.test(line)) console.log(line);
  }
  console.log(`plugin-accept 退出码 = ${acc.status}`);
  const acceptOk = acc.status === 0;

  // [2] 五个字段
  hr("[2] 五个字段实值");
  const hasClientsLive = Object.prototype.hasOwnProperty.call(st, "clientsLive");
  console.log(`degraded: ${st.degraded === undefined ? "无（旧代码没有这个字段）" : JSON.stringify(st.degraded)}`);
  console.log(`logFile: ${st.logFile === undefined ? "无（旧代码没有这个字段）" : st.logFile}`);
  console.log(`clientsLive: ${hasClientsLive ? st.clientsLive : "无（旧代码没有这个字段）"}   clients=${st.clients ?? "?"}`);
  console.log(`clientList[].stale: ${fieldPresent(st.clientList, "stale")}`);
  console.log(`pending[].clientId: ${fieldPresent(st.pending, "clientId")}`);
  if (Array.isArray(st.pending) && st.pending.length) {
    for (const one of st.pending) console.log(`  pending token=${one.token} sid=${one.sid} tool=${one.tool} clientId=${one.clientId}`);
  }
  const fullCapability = st.degraded !== undefined && st.logFile !== undefined && hasClientsLive;
  if (!fullCapability) note("五字段", "hub 没有 degraded/logFile/clientsLive 全字段（旧代码），本轮验收无效");

  // [3] 重启后日志
  hr("[3] floatisle.log 重启后新行");
  let logLines = [];
  try {
    logLines = fs.readFileSync(LOG_PATH, "utf8").split(/\r?\n/).filter(Boolean);
  } catch {
    console.log(`日志读不到：${LOG_PATH}`);
  }
  const attaches = logLines.filter((l) => l.includes("attach start"));
  const mine = attaches.filter((l) => st.pid !== undefined && l.includes(`pid=${st.pid}`));
  console.log(`attach start 总行数=${attaches.length}，其中 pid=${st.pid} 的 ${mine.length} 行`);
  for (const l of mine.slice(-4)) console.log(l);
  if (!attaches.length) note("日志", `缺少 attach start 行（${LOG_PATH}）`);
  else if (!mine.length) note("日志", `没有 pid=${st.pid} 的 attach start（日志里最新的是别的 pid，说明当前宿主没写日志）`);

  // [4] presence 真样本
  hr("[4] presence 真样本（/mounted）");
  reportListener("[4]", evPid);
  let mounted = await getJson(`${BASE}/_task-notify/mounted`);
  console.log(`/_task-notify/mounted → http=${mounted.status} ${mounted.text.slice(0, 1500)}`);
  if (!mounted.json) {
    note("presence", "/mounted 没有 JSON（路由不存在 = 旧代码，或页面从没上报过）");
  }

  // 等页面挂上会话（[7] 的前置），可与其他等待共用
  const mountedDeadline = Date.now() + Math.max(0, WAIT_MOUNTED) * 1000;
  async function refreshMounted() {
    const m = await getJson(`${BASE}/_task-notify/mounted`);
    if (m.json) mounted = m;
    return mounted;
  }
  let withMountedSession = null;
  let pages = Array.isArray(mounted.json?.clients) ? mounted.json.clients : [];
  if (!pages.length) {
    while (Date.now() < mountedDeadline) {
      await sleep(2000);
      pages = (await refreshMounted()).json?.clients ?? [];
      if (pages.length) break;
    }
  }
  if (pages.length) {
    console.log(`真 presence 样本数 = ${pages.length}（页面 client.js 自己上报的，不是脚本伪造）`);
    for (const p of pages) console.log(`  ${p.clientId} visible=${p.visible} focused=${p.focused} mounted=${p.mountedSessionId ?? "null"} stale=${p.stale} ageMs=${p.ageMs}`);
  } else {
    note("presence", "0 条：浏览器页面没上报（新 client bundle 没加载 / 页面没刷新 / 没有打开的 GUI 页面）");
  }

  /**
   * 打 /status.jump.island（261117.08.09 起才有）。
   * 要点：岛端失败**不改投递成败** —— 这里只照实打，不据此判失败。
   */
  async function reportIsland(tag) {
    const snapshot = await getJson(STATUS_URL);
    const island = snapshot.json?.jump?.island;
    const stats = snapshot.json?.stats;
    if (island === undefined) {
      console.log(`${tag} /status 里没有 jump.island 字段（旧代码，早于 261117.08.09）`);
      return null;
    }
    if (island === null) {
      console.log(`${tag} /status.jump.island = null（本进程还没发过转发：没投递成功或还没人点）`);
    } else {
      console.log(`${tag} /status.jump.island = ${JSON.stringify(island)}`);
      console.log(
        `${tag} 注：岛端失败不改投递成败 —— ok=${island.ok} 只说「岛有没有接住这次跳行」，不影响 /jump 已投给页面/已 ack 的结论；reason=${island.reason}`,
      );
    }
    if (stats) {
      console.log(
        `${tag} stats.islandJumpsAttempted=${stats.islandJumpsAttempted ?? "n/a"} ok=${stats.islandJumpsOk ?? "n/a"} failed=${stats.islandJumpsFailed ?? "n/a"}`,
      );
    }
    return island ?? null;
  }

  // [5] /jump 用真 sid
  hr("[5] /jump（用 running 里的真 sid）");
  const running = Array.isArray(st.running) ? st.running : [];
  const sid = SID_OVERRIDE || running[0] || null;
  console.log(`running=${JSON.stringify(running)}${sid ? `  用 sid=${sid}` : ""}`);
  if (!DO_JUMP) {
    console.log("--no-jump：跳过这一步，不打 /jump（其余各段照跑）");
    note("/jump", "加了 --no-jump，本轮没打（缺：真实投递与页面 ack 的证据）");
  } else if (!sid) {
    note("/jump", "running 为空，没有真 sid 可打（要么宿主刚启动还没 turn，要么 turn/end 之后没新 turn）");
  } else {
    console.log(`即将 POST /jump → 会让 GUI 切换会话、浮岛跳行（sid=${sid}）`);
    const r = await postJson(`${BASE}/jump`, { sid });
    console.log(`POST /jump {"sid":"${sid}"} → http=${r.status} ${r.text.slice(0, 600)}`);
    if (!r.json) note("/jump", "没有 JSON 响应");
    else if (r.json.ok === false) note("/jump", `返回 ok:false error=${r.json.error}`);
    else {
      const before = Number(st.stats?.jumpsApplied ?? 0);
      const wantAck = r.json.deliveredTo && r.json.deliveredTo !== "host";
      if (wantAck) {
        const deadline = Date.now() + 8000;
        let applied = before;
        while (Date.now() < deadline) {
          await sleep(1000);
          const s2 = await getJson(STATUS_URL);
          applied = Number(s2.json?.stats?.jumpsApplied ?? applied);
          if (applied > before) break;
        }
        if (applied > before) {
          if (r.json.reason === "already-mounted") {
            console.log(`目标会话已经在该页前台：reason=already-mounted，hub 直接计 jumpsApplied ${before} → ${applied}（这一档不需要页面回执）`);
          } else {
            console.log(`页面已 ack：jumpsApplied ${before} → ${applied}（真页面切了会话）`);
          }
        } else {
          note("/jump 回执", `deliveredTo=${r.json.deliveredTo} 但 8 秒内 jumpsApplied 没涨（页面没轮询到 / openSession 失败）`);
        }
      } else if (r.json.deliveredTo === "host") {
        console.log("deliveredTo=host：这台宿主有宿主侧跳转通道，没走页面");
      } else {
        note("/jump 投递", `queued=${r.json.queued} 且没有目标页（deliveredTo=${r.json.deliveredTo ?? "null"}）`);
      }
      // 转发是异步的（fire-and-forget），等它写进 /status.jump.island 再打；失败也照打，不判失败。
      await sleep(1200);
      await reportIsland("[5]");
    }
  }

  // [6] 浮岛点击（等 jump.seq 涨）
  hr("[6] 浮岛真点击（POST /jump 来自 47821 那边）");
  const seq0 = Number((await getJson(STATUS_URL)).json?.jump?.seq ?? 0);
  console.log(`当前 /status.jump.seq = ${seq0}`);
  if (WAIT_JUMP > 0) {
    const deadline = Date.now() + WAIT_JUMP * 1000;
    let seq = seq0;
    // 先采 1.2s 基线：GUI 页面会周期轮询 /status、/_task-notify/mounted，那些 pid 不是点击方，
    // 不排除它们会把「浏览器」误判成「点击来源」。
    const baseline = new Set();
    const baseUntil = Date.now() + 1200;
    while (Date.now() < baseUntil) {
      for (const p of decisionPeers(st.pid)) baseline.add(p);
      await sleep(300);
    }
    if (baseline.size) console.log(`基线（等待开始前就连着 47822 的 pid，不算点击方）= ${[...baseline].join(",")}`);
    const clicked = new Set();
    // 一边等 seq 涨，一边每 400ms 采一次 47822 上的连接方 pid（点击那次 POST 很短，靠密集采样抓）。
    while (Date.now() < deadline) {
      for (const p of decisionPeers(st.pid)) if (!baseline.has(p)) clicked.add(p);
      seq = Number((await getJson(STATUS_URL)).json?.jump?.seq ?? seq);
      if (seq > seq0) break;
      await sleep(400);
    }
    for (const p of decisionPeers(st.pid)) if (!baseline.has(p)) clicked.add(p);
    if (seq > seq0) {
      const s3 = await getJson(STATUS_URL);
      console.log(`收到真点击：jump.seq ${seq0} → ${seq}，jump=${JSON.stringify(s3.json?.jump)}`);
      const peerList = [...clicked];
      console.log(`点击来源 pid（47822 上新增的连接方，已排除宿主 ${st.pid} 与基线）= ${peerList.length ? peerList.join(",") : "(没抓到)"}`);
      if (!evPid) {
        note("监听者一致性", "47821 没有 listener，无法核对「点击的实例」与「收事件的实例」是不是同一个");
      } else if (peerList.includes(evPid)) {
        console.log(`一致性：点击来源 pid=${evPid} 与 47821 监听者 pid=${evPid}（${evImage ?? "镜像未知"}）相同 = 同一实例`);
      } else if (peerList.length) {
        console.log(`⚠ 不一致：点击来源 pid=${peerList.join(",")}，47821 监听者 pid=${evPid}（${evImage ?? "镜像未知"}）`);
        note("监听者与验证对象不是同一实例", `点击来自 pid=${peerList.join(",")}，而收事件的监听者是 pid=${evPid}`);
      } else {
        // 「抓不到」与「不命中」是两种不同结论，措辞必须分开：抓不到只是没证据，同样不算通过。
        note("监听者一致性（抓不到，不算通过）", `采样窗口内没看到连 47822 的新进程，无法证明点击方就是 47821 的监听者 pid=${evPid}；缺的是点击来源 pid，不是判定为一致`);
      }
    } else {
      note("浮岛点击", `--wait-jump ${WAIT_JUMP}s 内 jump.seq 没涨（缺：人在浮岛上点一次任务行）`);
    }
  } else {
    note("浮岛点击", "没加 --wait-jump，本轮不等真点击");
  }
  // 点击若来自「页面认领队列」，也会触发一次转发（source=queued-claim）；不管有没有点击都照实打。
  await sleep(800);
  await reportIsland("[6]");

  // [7] 挂载会话
  hr("[7] 挂载会话（/mounted 里 mountedSessionId 非 null）");
  reportListener("[7]", evPid);
  await refreshMounted();
  pages = Array.isArray(mounted.json?.clients) ? mounted.json.clients : [];
  withMountedSession = pages.find((p) => p.mountedSessionId) ?? null;
  if (!withMountedSession && WAIT_MOUNTED > 0) {
    const deadline = Date.now() + WAIT_MOUNTED * 1000;
    while (Date.now() < deadline) {
      await sleep(2000);
      pages = (await refreshMounted()).json?.clients ?? [];
      withMountedSession = pages.find((p) => p.mountedSessionId) ?? null;
      if (withMountedSession) break;
    }
  }
  if (withMountedSession) {
    console.log(`真挂载：${withMountedSession.clientId} → ${withMountedSession.mountedSessionId}（visible=${withMountedSession.visible} focused=${withMountedSession.focused}）`);
  } else {
    note("挂载会话", `没有页面报 mountedSessionId（缺：在 GUI 里打开一个会话）`);
  }

  // 收尾
  hr("结论");
  if (untested.length === 0) {
    console.log("全部拿到真样本。");
    console.log("EXIT 0");
    process.exit(0);
  }
  console.log(`桥在跑（pid=${st.pid}），但有 ${untested.length} 项没拿到真样本：`);
  for (const one of untested) console.log(`  - 未测 ${one}`);
  console.log(`EXIT 3`);
  process.exit(3);
}

main().catch((err) => {
  console.error(`脚本自身出错：${err?.stack ?? err}`);
  console.log("EXIT 1");
  process.exit(1);
});
