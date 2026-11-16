#!/usr/bin/env node
/**
 * 0.13.2 的转发断言，用**真浮岛 + 岛上列表里真有的会话**跑一遍。
 *
 * 为什么不用测试 profile 的会话：那条在岛上没有行，岛只能回
 * `{"found":false,"reason":"not-listed"}` —— 能证传输，不能证「找到真落点」。
 *
 * 这里起一个**假 ctx 的 hub**（不连 DSH），把 eventPort 指向真浮岛 47821：
 *   1) fake ctx 的 sessions store 认这个真 sid → `/jump` 走 `resolvedVia:"sessions"`
 *      （不需要先发 turn/start，避免往岛上灌测试事件）；
 *   2) 页面 presence 成 `mountedSessionId === sid` → 走 already-mounted 分支；
 *   3) 该分支会 `forwardIslandJump(sid, "already-mounted")` → 真浮岛 47821；
 *   4) 读 `/status.jump.island` 断言 ok/found/scrolled/status/row。
 *
 * 用法：
 *   node work/e2e/island-forward-real.mjs [sid]
 *   sid 默认 session-ef0dafbc-f49c-454f-ba81-6c21c5df512d（岛上确有该行；Chief 手测得
 *   found:true / scrolled:true / row=dsh:session-…）。
 *
 * 退出码：0 = 转发拿到 found:true + scrolled:true；3 = 岛回了别的（如 already-open，会话正在岛前台）；
 *         6 = 47821 不通；1 = 脚本自身错。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(HERE, "verify-island-forward");
fs.mkdirSync(OUT_DIR, { recursive: true });

const REAL_SID = process.argv[2] || "session-ef0dafbc-f49c-454f-ba81-6c21c5df512d";
const ISLAND_PORT = 47821;
const DECISION_PORT = 47832; // 47822 被真宿主占着，这里换端口
const PAGE = "page-real-row";

process.env.TASK_NOTIFY_FLOATISLE_LOG = path.join(OUT_DIR, "floatisle.log");

const { attachFloatisle } = await import(pathToFileURL(path.join(HERE, "..", "..", "lib", "floatisle.js")).href);

const log = [];
function say(line) {
  console.log(line);
  log.push(line);
}

function readJson(method, urlPath, body, port = DECISION_PORT) {
  const text = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method,
        timeout: 5000,
        ...(text === null ? {} : { headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) } }),
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch {}
          resolve({ status: res.statusCode, text: data, json });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    if (text !== null) req.write(text);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fakeCtx = (sid) => ({
  logger: { info() {}, warn() {}, debug() {}, error() {} },
  on() {},
  inject() {},
  get(name) {
    if (name !== "sessions") return undefined;
    return {
      get: (id) => (id === sid ? { id: sid, cwd: "D:\\文档\\Bot" } : undefined),
      list: () => [{ id: sid, cwd: "D:\\文档\\Bot" }],
    };
  },
});

const ctx = fakeCtx(REAL_SID);
const conf = {
  enabled: true,
  eventHost: "127.0.0.1",
  eventPort: ISLAND_PORT, // 转发打的就是这个端口，必须是真浮岛
  decisionHost: "127.0.0.1",
  decisionPort: DECISION_PORT,
  heartbeatMs: 60_000,
};
const bridge = await attachFloatisle({ ctx, config: { floatisle: conf }, logger: ctx.logger, workspaceName: "通知" });
await sleep(300);

let code = 1;
let island = null;
try {
  say(`== 真浮岛转发断言 ==`);
  say(`sid = ${REAL_SID}`);
  say(`47821（浮岛）/ 47832（本 hub）`);

  const islandUp = await new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: ISLAND_PORT, path: "/status", method: "GET", timeout: 2000 }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => resolve({ ok: true, status: res.statusCode, body: d.slice(0, 300) }));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ ok: false }));
    req.end();
  });
  if (!islandUp.ok) {
    say(`47821 不通 —— 浮岛没在跑，这条断言需要真岛`);
    code = 6;
  } else {
    say(`浮岛 /status → http=${islandUp.status} ${islandUp.body}`);

    const presence = await readJson("POST", "/_task-notify/presence", {
      clientId: PAGE,
      visible: true,
      focused: true,
      mountedSessionId: REAL_SID,
    });
    say(`presence → ${presence.text}`);

    const jumped = await readJson("POST", "/jump", { sid: REAL_SID });
    say(`POST /jump ${JSON.stringify({ sid: REAL_SID })} → ${jumped.text}`);

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const status = await readJson("GET", "/status");
      island = status.json?.jump?.island ?? null;
      if (island && island.sid === REAL_SID) break;
      await sleep(120);
    }
    say(`/status.jump.island = ${JSON.stringify(island)}`);
    say(
      `/status.stats = ${JSON.stringify({
        attempted: island?.sid ? 1 : 0,
        jumpsApplied: jumped.json?.ok ? 1 : 0,
      })}`,
    );

    const pass = island && island.ok === true && island.found === true && island.scrolled === true && island.status === 200;
    if (pass) {
      say(`PASS 转发拿到真落点：found=true scrolled=true row=${island.row} status=200 ms=${island.ms}`);
      code = 0;
    } else {
      say(`未拿到 found:true —— 岛上可能正把这条会话当前台显示（already-open，短路不发 HTTP），或该 sid 没有行`);
      code = 3;
    }
  }
} catch (err) {
  say(`脚本自身出错：${err && err.stack ? err.stack : String(err)}`);
  code = 1;
} finally {
  try {
    await bridge.dispose?.();
  } catch {}
  fs.writeFileSync(path.join(OUT_DIR, "island-forward.json"), JSON.stringify({ sid: REAL_SID, island, log, at: new Date().toISOString() }, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, "island-forward.out"), log.join("\n") + "\n");
  say(`写出 ${path.join(OUT_DIR, "island-forward.json")}`);
  setTimeout(() => process.exit(code), 200);
}
