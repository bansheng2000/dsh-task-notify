#!/usr/bin/env node
/**
 * 只读探针：临时占 127.0.0.1:47821，收 N 秒内所有 /event，按 running 分组成「实例流」，
 * 输出每条流的 sid 集合、心跳条数、彼此是否互斥 —— 用来判「一份实例一个 workspace」还是「重复加载」。
 *
 * 用法：
 *   ELECTRON_RUN_AS_NODE=1 "E:/Programs/DeepSeek Harness/DeepSeek Harness.exe" \
 *     work/e2e/probe-streams.mjs --seconds 40 --log work/e2e/streams.jsonl
 *
 * 落盘：不给 --log 时默认按时间戳取名（work/e2e/streams-<YYYYMMDD-HHMMSS>.jsonl），
 * 每次一条证据，不会被下一次覆盖；显式给 --log 就按给的名字写（同名会覆盖，要留证据请自己带时间戳）。
 */
import http from "node:http";
import fs from "node:fs";

process.noAsar = true;
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const seconds = Number(arg("seconds", 40));
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
const logPath = arg("log", `work/e2e/streams-${stamp}.jsonl`);

const lines = [];
const server = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url.split("?")[0] !== "/event") {
    res.writeHead(404).end('{"ok":false}');
    return;
  }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = { type: "(unparsable)", raw };
    }
    lines.push({ t: new Date().toISOString(), body });
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
});
server.on("error", (e) => {
  console.error(`listen failed: ${e.code || e.message}`);
  process.exit(2);
});

server.listen(47821, "127.0.0.1", () => {
  console.log(`probe listening 127.0.0.1:47821 for ${seconds}s`);
});

setTimeout(() => {
  server.close();
  fs.writeFileSync(logPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const beats = lines.filter((l) => l.body?.type === "heartbeat");
  const groups = new Map();
  for (const l of beats) {
    const key = JSON.stringify(l.body.running ?? []);
    if (!groups.has(key)) groups.set(key, { n: 0, first: l.t, last: l.t, sids: l.body.running ?? [] });
    const g = groups.get(key);
    g.n += 1;
    g.last = l.t;
  }
  console.log(`\nheartbeats=${beats.length}  distinct_running_sets=${groups.size}  window=${lines[0]?.t ?? "-"} .. ${lines.at(-1)?.t ?? "-"}`);
  console.log("注意：按 running 内容分组不等于实例数（running 会随 turn 变化），实例数看同一 PID 的并发连接数（capture.sh 的 netstat.log）。");
  const sets = [...groups.values()];
  sets.forEach((g, i) => {
    console.log(`  stream[${i}] beats=${g.n} sids=${g.sids.length} ${JSON.stringify(g.sids)}`);
  });
  let overlaps = 0;
  for (let i = 0; i < sets.length; i += 1) {
    for (let j = i + 1; j < sets.length; j += 1) {
      const a = new Set(sets[i].sids);
      const common = sets[j].sids.filter((s) => a.has(s));
      if (common.length) {
        overlaps += 1;
        console.log(`  OVERLAP stream[${i}] ∩ stream[${j}] = ${JSON.stringify(common)}`);
      }
    }
  }
  console.log(`overlapping_pairs=${overlaps}  verdict=${overlaps === 0 ? "disjoint (each stream owns its own sessions)" : "shared sessions across streams"}`);
  for (const l of lines) {
    if (l.body?.type === "turn/start") console.log(`turn/start ws=${JSON.stringify(l.body.ws)} sid=${l.body.sid}`);
  }
  console.log("EXIT 0");
  process.exit(0);
}, seconds * 1000);
