#!/usr/bin/env node
/**
 * plugin-accept.mjs 的用例自测：起一个假 /status，逐形状跑脚本，断言输出与退出码。
 *
 *   node work/e2e/accept-check-test.mjs
 *
 * 覆盖 Chief 2026-11-16 加的两条：
 *   1) pending[].clientId 必须存在且在 clientList 里对得上
 *   2) clients 与 clientsLive 都打，不等要打差值和那几条的 lastActivityAt
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ACCEPT = path.resolve(here, "../../tools/plugin-accept.mjs");
const NODE = process.execPath;
const PID = 4242;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "accept-check-"));
const logPath = path.join(tmpDir, "floatisle.log");
const nowIso = new Date().toISOString();
fs.writeFileSync(
  logPath,
  `${nowIso} INFO attach start pid=${PID} owner=true\n` +
    `${nowIso} INFO client attached ${PID}-1 ws="" probe=null probeError=null clients=1 pid=${PID}\n`,
);

const baseClient = {
  id: `${PID}-1`,
  since: new Date(Date.now() - 120_000).toISOString(),
  ws: "",
  probe: null,
  probeError: "scope.id: cannot get property \"scope\" without inject",
  lastActivityAt: new Date().toISOString(),
  stale: false,
  events: 7,
  runningSids: ["session-abc"],
};

function statusOf(overrides) {
  return {
    ok: true,
    running: ["session-abc"],
    pending: [],
    recent: [],
    clients: 1,
    clientsLive: 1,
    clientList: [baseClient],
    clientListOverflow: false,
    pid: PID,
    epoch: "test",
    degraded: null,
    logFile: logPath,
    stats: {
      enabled: true,
      listening: true,
      listenError: null,
      pid: PID,
      eventsAttempted: 10,
      eventsSent: 0,
      eventsFailed: 10,
      lastEventAt: null,
      lastEventAttemptAt: nowIso,
      lastEventError: "connect ECONNREFUSED 127.0.0.1:47821",
      heartbeats: 5,
      heartbeatsSent: 0,
      heartbeatsFailed: 5,
      eventsDeduped: 3,
      decisions: 0,
      decisionErrors: {},
      jumps: 0,
      approvals: 1,
    },
    ...overrides,
  };
}

function runCase(name, status, expect) {
  const body = JSON.stringify(status);
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    });
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      // 必须异步 spawn：同步 spawnSync 会卡住本进程的事件循环，假 /status 就答不上（实测全是 timeout）。
      const child = spawn(NODE, [ACCEPT, "--status-url", `http://127.0.0.1:${port}/status`, "--log", logPath], {
        cwd: path.resolve(here, "../.."),
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("close", (code) => {
        server.close();
        const text = `${stdout}${stderr}`;
        const problems = [];
        if (code !== expect.code) problems.push(`exit=${code} 期望 ${expect.code}`);
        for (const needle of expect.has ?? []) {
          if (!text.includes(needle)) problems.push(`输出里缺 ${JSON.stringify(needle)}`);
        }
        for (const needle of expect.hasNot ?? []) {
          if (text.includes(needle)) problems.push(`输出里不该有 ${JSON.stringify(needle)}`);
        }
        const verdict = problems.length === 0 ? "PASS" : "FAIL";
        console.log(`[${verdict}] ${name} (exit=${code})`);
        for (const p of problems) console.log(`        ${p}`);
        if (problems.length > 0) console.log(text.split("\n").map((l) => `        | ${l}`).join("\n"));
        resolve(problems.length === 0);
      });
    });
  });
}

const cases = [
  [
    "新代码 + 一张票 clientId 对得上 → 通过",
    statusOf({ pending: [{ sid: "session-abc", token: "call_1", tool: "pwsh", clientId: `${PID}-1` }] }),
    { code: 0, has: ["clients===clientsLive（1 条全部算活）", "✓ 全部 1 条票的 clientId 都能在 clientList 里对上"] },
  ],
  [
    "pending 为空 → 跳过校验，仍通过",
    statusOf({}),
    { code: 0, has: ["pending: （空）—— 没有待批审批，跳过 clientId 关联校验"] },
  ],
  [
    "票上没有 clientId → 失败",
    statusOf({ pending: [{ sid: "session-abc", token: "call_2", tool: "pwsh", clientId: null }] }),
    { code: 6, has: ["FAIL pending：第 0 条没有 clientId"] },
  ],
  [
    "clientId 在 clientList 里找不到 → 失败",
    statusOf({ pending: [{ sid: "session-abc", token: "call_3", tool: "pwsh", clientId: "9999-9" }] }),
    { code: 6, has: ["FAIL pending：第 0 条 clientId=9999-9 在 clientList 里找不到同 id 那条"] },
  ],
  [
    "clients≠clientsLive 且会话在跑 → 失败，打差值+lastActivityAt",
    (() => {
      const staleSince = new Date(Date.now() - 900_000).toISOString();
      return statusOf({
        clients: 2,
        clientsLive: 1,
        clientList: [baseClient, { ...baseClient, id: `${PID}-2`, stale: true, events: 0, runningSids: [], lastActivityAt: staleSince }],
      });
    })(),
    {
      code: 6,
      has: [
        "clients≠clientsLive：差 1 条 stale（clients=2 clientsLive=1）",
        `stale id=${PID}-2`,
        "lastActivityAt=",
        "FAIL clients：clients=2 但 clientsLive=1",
      ],
    },
  ],
  [
    "clients≠clientsLive 但没有会话在跑 → 只提示不算失败",
    (() => {
      const staleSince = new Date(Date.now() - 900_000).toISOString();
      // running 空要落在 PRECHECK_GRACE_MS 宽限里，才只测「差值不判失败」这一条；所以把 since 设在 5 秒前。
      const freshSince = new Date(Date.now() - 5_000).toISOString();
      return statusOf({
        running: [],
        clients: 2,
        clientsLive: 1,
        clientList: [
          { ...baseClient, since: freshSince },
          { ...baseClient, id: `${PID}-2`, since: freshSince, stale: true, events: 0, runningSids: [], lastActivityAt: staleSince },
        ],
      });
    })(),
    { code: 0, has: ["注：当前没有会话在跑，空闲超过 clientStaleAfterMs 后 stale 属预期，不算失败。"] },
  ],
  [
    "旧代码（无 clientsLive/degraded）→ 判旧代码、退出 6",
    (() => {
      const s = statusOf({});
      delete s.clientsLive;
      delete s.degraded;
      delete s.logFile;
      return s;
    })(),
    {
      code: 6,
      has: ["能力等级 = pre-0.12.1", "本 hub 没有 clientsLive：兼容兜底，按全部算活，**不代表这些 client 真的都活着**"],
      hasNot: ["新代码在跑"],
    },
  ],
  [
    "部分新字段（有 degraded、无 clientsLive）→ 0 但必须写明本轮验收无效",
    (() => {
      const s = statusOf({});
      delete s.clientsLive;
      return s;
    })(),
    {
      code: 0,
      has: [
        "能力等级 = 0.12.1~0.12.3",
        "→ stale / clientsLive / clientId 验收不可用（该 hub 没有这些字段，本轮验收无效）",
        "RESULT 兜底通过：hub 是 0.12.1~0.12.3",
        "相关验收本轮无效",
      ],
      hasNot: ["新代码在跑"],
    },
  ],
  [
    "部分新字段 + 有待批票（无 clientId 字段）→ 只打本轮无效，不判失败",
    (() => {
      const s = statusOf({ pending: [{ sid: "session-abc", token: "call_9", tool: "pwsh" }] });
      delete s.clientsLive;
      return s;
    })(),
    {
      code: 0,
      has: ["本 hub 没有 clientsLive/clientId（0.12.1~0.12.3），clientId 关联校验本轮无效。"],
      hasNot: ["FAIL pending"],
    },
  ],
];

let pass = 0;
for (const [name, status, expect] of cases) {
  if (await runCase(name, status, expect)) pass += 1;
}
console.log(`\n${pass}/${cases.length} pass`);
if (pass !== cases.length) process.exit(1);
