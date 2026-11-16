#!/usr/bin/env bash
# 真 DSH 端到端验浮岛 F2：页面 presence → /mounted → /jump 定向投递 → 目标页轮询 → ack 才算切了。
#
# 前置（不在仓库里，需本机准备好，见 README「验证」节）：
#   E:/dsh-notify-test/profiles/notifytest  插件以 file: 依赖装成本仓库，profile 里 include:task-notify
#   E:/dsh-notify-test/work/ws              一个工作区目录
#   E:/dsh-notify-test/outside              放触发审批用的写文件目标
#   E:/Programs/DeepSeek Harness/           DSH 桌面程序（ELECTRON_RUN_AS_NODE=1 当 node 用）
#
# 起什么：假浮岛（收 47821 事件，decision 端口 47826）+ 真 DSH headless turn（会挂住等审批 → running 非空）。
# 验什么：见下面每一节的断言打印；全部用 curl 冒充页面这一侧。
# 未测：浏览器里的真页面（client.js 的 fetch 走真 webServer 路由）、鼠标真点浮岛任务行。
set -u
HERE="$(cd "$(dirname "$0")/../.." && pwd)"   # 仓库根（src/）
OUT="$HERE/work/e2e/verify-jump"
mkdir -p "$OUT"
WS="E:/dsh-notify-test/work/ws"
mkdir -p "$WS" E:/dsh-notify-test/outside
NODE="C:/Users/LY/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"
ROOT="E:/dsh-notify-test"
EXE="E:/Programs/DeepSeek Harness/DeepSeek Harness.exe"
DSH_BIN="E:/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"
STATUS="http://127.0.0.1:47826/status"
BASE="http://127.0.0.1:47826"

kill_stray() {
  powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" | Where-Object { \$_.CommandLine -like '*notifytest*' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force }" >/dev/null 2>&1
}

echo "== 清遗留 =="
kill_stray
sleep 1
curl -s -o /dev/null -w "47826 before: %{http_code}\n" -m 1 "$STATUS"

echo "== 起假浮岛（mode=none，收 47821，不答审批） =="
# 47821 可能被真浮岛（floatisle.exe）占着 —— 那时别抢端口，事件会发给它，
# 本脚本只验 hub 侧（presence/jump/ack），不依赖假浮岛收件。
BUSY=$(netstat -ano | grep -E "^ *TCP +127\.0\.0\.1:47821 .*LISTENING" | awk '{print $5}' | head -1)
if [ -n "${BUSY:-}" ]; then
  echo "47821 已被占用（PID $BUSY），跳过假浮岛；本轮 /event 会发给那个进程。"
  ISLAND=""
else
  "$NODE" "$HERE/work/e2e/island-sim.mjs" --event-port 47821 --decision-port 47826 \
    --mode none --log "$OUT/island.jsonl" > "$OUT/island.out" 2>&1 &
  ISLAND=$!
  sleep 1
fi

echo "== 起真 DSH turn（会挂住等审批 → running 非空） =="
cd "$WS" || exit 1
( export DSH_HOME="$ROOT"; export MAGPIE_GATEWAY_KEY=test; export ELECTRON_RUN_AS_NODE=1; export PATH="$ROOT/bin:$PATH"
  "$EXE" "$DSH_BIN" --profile notifytest "用 pwsh 把 jmp 写到 E:/dsh-notify-test/outside/jump-$(date +%H%M%S).txt" > "$OUT/dsh.out" 2>&1 ) &
DSH=$!

SID=""
for i in $(seq 1 15); do
  sleep 3
  curl -s -m 2 "$STATUS" -o "$OUT/status-running.json" || true
  SID=$("$NODE" -e 'try{const s=require(process.argv[1]);console.log((s.running||[])[0]||"")}catch(e){console.log("")}' "$OUT/status-running.json" 2>/dev/null)
  [ -n "${SID:-}" ] && { echo "== t=$((i*3))s 抓到 running sid=$SID =="; break; }
done
if [ -z "${SID:-}" ]; then echo "FAIL 没抓到 running sid，后面的都验不了"; kill $DSH >/dev/null 2>&1; [ -n "${ISLAND:-}" ] && kill $ISLAND >/dev/null 2>&1; exit 1; fi

echo "== 1) 页面 presence 上报（两个页面，第二个不可见） =="
curl -s -X POST "$BASE/_task-notify/presence" -H 'Content-Type: application/json' \
  -d '{"clientId":"page-e2e","visible":true,"focused":true,"mountedSessionId":null}'; echo
curl -s -X POST "$BASE/_task-notify/presence" -H 'Content-Type: application/json' \
  -d '{"clientId":"page-other","visible":false,"focused":true,"mountedSessionId":"session-elsewhere"}'; echo

echo "== 2) /mounted（每页一条，不合并；时间都是 ISO） =="
curl -s "$BASE/_task-notify/mounted" -o "$OUT/mounted.json"; "$NODE" -e '
const s=require(process.argv[1]);
console.log("count:", s.count);
for (const c of s.clients||[]) console.log(" -", c.clientId, "visible:", c.visible, "focused:", c.focused, "mounted:", c.mountedSessionId, "receivedAt:", c.receivedAt, "ageMs:", c.ageMs, "stale:", c.stale);
' "$OUT/mounted.json"

echo "== 3) /jump 定向投递（应是 visible 那页） =="
curl -s -X POST "$BASE/jump" -H 'Content-Type: application/json' -d "{\"sid\":\"$SID\"}" -o "$OUT/jump.json"
cat "$OUT/jump.json"; echo

echo "== 4) 非目标页轮询（应 forYou:false, sid:null） =="
curl -s "$BASE/_task-notify/jump?clientId=page-other"; echo

echo "== 5) 目标页轮询（应 forYou:true, sid 与 running 一致） =="
curl -s "$BASE/_task-notify/jump?clientId=page-e2e" -o "$OUT/poll.json"; cat "$OUT/poll.json"; echo
SEQ=$("$NODE" -e 'console.log(require(process.argv[1]).seq)' "$OUT/poll.json" 2>/dev/null)

echo "== 6) 冒充回执（应 not-target） =="
curl -s -X POST "$BASE/_task-notify/jump-ack" -H 'Content-Type: application/json' \
  -d "{\"clientId\":\"page-other\",\"seq\":$SEQ,\"sid\":\"$SID\"}"; echo

echo "== 7) 目标页回执（应 jumpsApplied:1） =="
curl -s -X POST "$BASE/_task-notify/jump-ack" -H 'Content-Type: application/json' \
  -d "{\"clientId\":\"page-e2e\",\"seq\":$SEQ,\"sid\":\"$SID\"}"; echo
curl -s "$STATUS" -o "$OUT/status-after.json"; "$NODE" -e '
const s=require(process.argv[1]);
console.log("jumpsApplied:", s.stats.jumpsApplied, "jump.sid:", s.jump && s.jump.sid, "presenceReports:", s.stats.presenceReports);
' "$OUT/status-after.json"

echo "== 8) 真没有的 sid（应 not-found，不是 not-yet-seen） =="
curl -s -X POST "$BASE/jump" -H 'Content-Type: application/json' -d '{"sid":"session-00000000-dead-beef-0000-000000000000"}'; echo

echo "== 9) 浮岛收到的 presence 事件（只在变化时发） =="
grep '"type":"presence"' "$OUT/island.jsonl" 2>/dev/null | head -4 || echo "（没有 presence 行）"

echo "== 收工 =="
kill $DSH >/dev/null 2>&1
kill_stray
[ -n "${ISLAND:-}" ] && kill $ISLAND >/dev/null 2>&1
sleep 1
echo "47826/47821 after: $(curl -s -o /dev/null -w '%{http_code}' -m 1 "$STATUS")/$(curl -s -o /dev/null -w '%{http_code}' -m 1 http://127.0.0.1:47821/event)"
echo "未测：浏览器里真页面、真鼠标点浮岛任务行。"
