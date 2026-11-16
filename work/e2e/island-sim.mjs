/**
 * 假浮岛（island simulator）——给「DSH → 浮岛」桥做真机对打。
 *
 *   ELECTRON_RUN_AS_NODE=1 "E:/Programs/DeepSeek Harness/DeepSeek Harness.exe" tools/island-sim.mjs \
 *     --log work/e2e/allowed.jsonl --mode allow --decision-port 47826 [--delay 800]
 *
 * 它做的事（全部按浮岛 README 的协议来，不多不少）：
 *  1. 在 47821 监听 POST /event，把收到的每个报文原样落盘（带本地接收时刻），并打印一行摘要；
 *  2. 收到 type=approval 时按 --mode 决定怎么回：
 *       allow → POST /decision {"sid","decision":"allow","token"}
 *       deny  → POST /decision {"sid","decision":"deny","token"}
 *       none  → 不回（模拟「没人点」，用来验证 cancelled / 超时路径）
 *       bogus → 先用假 sid 回一次（unknown-sid），再用真 sid 回一次
 *       stale → 先正常 allow，等 approval/end 之后再用同一 token 回一次（stale）
 *       both  → allow 之后立刻再用同一 token 回一次（not-pending / stale 语义对比）
 *  3. approval/end 到达后可选再打一次同 token（--replay-after-end），拿失败码；
 *  4. --jump <sid> 时对每条 turn/start 收到的真 sid 调一次 POST /jump（验证反向跳转）；
 *  5. 全程把每一条 HTTP 响应原文记进 log（ok/error 字段是判断依据）。
 *
 * 不依赖插件内部结构：只按 README 的线路说话，所以它既是测试器也是协议样本。
 */
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import http from "node:http";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf("--" + name);
  return i === -1 ? fallback : argv[i + 1];
}
function flag(name) {
  return argv.includes("--" + name);
}

const EVENT_PORT = Number(arg("event-port", "47821"));
const DECISION_PORT = Number(arg("decision-port", "47822"));
const MODE = arg("mode", "allow");
const DELAY = Number(arg("delay", "0"));
const JUMP = arg("jump", "");
const LOG = arg("log", "work/e2e/island.jsonl");
const REPLAY_AFTER_END = flag("replay-after-end");
const SECONDS = Number(arg("seconds", "0"));

mkdirSync(dirname(resolve(LOG)), { recursive: true });
const out = createWriteStream(resolve(LOG), { flags: "a" });
function write(record) {
  const line = Object.assign({ t: new Date().toISOString() }, record);
  out.write(JSON.stringify(line) + "\n");
  const tag = record.kind ?? "event";
  const brief = record.body && typeof record.body === "object"
    ? Object.entries(record.body).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`).join(" ")
    : String(record.body ?? "");
  console.log(`[${tag}] ${brief}`);
}

/** POST 到浮岛桥的反向端口，返回状态码 + 解析后的 body（原文也记日志）。 */
function postDecision(body) {
  return new Promise((done) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port: DECISION_PORT, path: "/decision", method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      timeout: 5000,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
        write({ kind: "decision-reply", request: body, status: res.statusCode, body: parsed });
        done(parsed);
      });
    });
    req.on("error", (error) => {
      write({ kind: "decision-reply", request: body, status: 0, body: { error: String(error) } });
      done({ ok: false, error: "transport", message: String(error) });
    });
    req.write(payload);
    req.end();
  });
}

function postJump(body) {
  return new Promise((done) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port: DECISION_PORT, path: "/jump", method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      timeout: 5000,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
        write({ kind: "jump-reply", request: body, status: res.statusCode, body: parsed });
        done(parsed);
      });
    });
    req.on("error", (error) => {
      write({ kind: "jump-reply", request: body, status: 0, body: { error: String(error) } });
      done({ ok: false, error: "transport" });
    });
    req.write(payload);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 每条 approval 只处理一次（同一个 token 收到重复 approval 时不重复回）。 */
const handled = new Set();
const ended = new Map();

async function onApproval(body) {
  const token = body.token;
  if (typeof token !== "string" || token === "") {
    write({ kind: "problem", why: "approval without token", body });
    return;
  }
  if (handled.has(token)) return;
  handled.add(token);
  const sid = body.sid;
  if (DELAY > 0) await sleep(DELAY);

  if (MODE === "none") {
    write({ kind: "note", why: "mode=none: 故意不回，等 cancelled/unavailable", token });
    return;
  }
  if (MODE === "bogus") {
    await postDecision({ sid: "sid-does-not-exist-0000", decision: "allow", token });
  }
  if (MODE === "stale" || MODE === "both") {
    const first = await postDecision({ sid, decision: "allow", token });
    write({ kind: "note", why: "mode=" + MODE + " 第一次回 allow", reply: first });
    // both: 立刻重发（此时大概率还没 settled → not-pending 或 stale 二选一，看桥实现）
    await postDecision({ sid, decision: "allow", token });
    return;
  }
  const decision = MODE === "deny" ? "deny" : "allow";
  const reply = await postDecision({ sid, decision, token });
  write({ kind: "note", why: `mode=${MODE} 回 ${decision}`, reply });
}

async function onApprovalEnd(body) {
  ended.set(body.token, body.outcome);
  if (!REPLAY_AFTER_END) return;
  if (MODE === "none") {
    // 没人答却收到了 end：说明 DSH 侧自己结束了（abort / 会话结束），照样拿 token 试一次。
  }
  const reply = await postDecision({ sid: body.sid, decision: "allow", token: body.token });
  write({ kind: "note", why: "approval/end 之后用同一 token 再回一次（期望 stale）", reply, outcome: body.outcome });
}

const island = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.method !== "POST" || req.url !== "/event") {
      write({ kind: "problem", why: `unexpected ${req.method} ${req.url}` });
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = { raw: "<unparsable>" }; }
    write({ kind: "event", method: req.method, path: req.url, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
    // 应答放在 response 之后，避免把浮岛那侧的处理顺序和我们的 HTTP 回包耦在一起。
    if (body && body.type === "approval") void onApproval(body);
    else if (body && body.type === "approval/end") void onApprovalEnd(body);
    else if (body && body.type === "turn/start" && JUMP !== "") void postJump({ sid: body.sid });
  });
});

island.on("error", (error) => {
  console.error("island listen failed:", String(error));
  process.exit(2);
});

island.listen(EVENT_PORT, "127.0.0.1", () => {
  write({ kind: "boot", why: `假浮岛监听 127.0.0.1:${EVENT_PORT}，反向端口 ${DECISION_PORT}，模式 ${MODE}`, delay: DELAY });
  console.log(`island up: events on ${EVENT_PORT}, decisions to ${DECISION_PORT}, mode=${MODE}, log=${resolve(LOG)}`);
});

if (SECONDS > 0) {
  setTimeout(() => {
    write({ kind: "shutdown", why: `--seconds ${SECONDS} 到点` });
    island.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500);
  }, SECONDS * 1000);
}
