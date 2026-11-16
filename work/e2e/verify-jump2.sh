#!/usr/bin/env bash
# 真 DSH 端到端验 0.13.x 新语义（已在目标会话上时直接 ack；队列 TTL 到期记 expired）。
# 与 verify-jump.sh 的区别：那份验「投给另一页」，这份验 Chief m01026 定的两个新分支。
# 用 TASK_NOTIFY_JUMP_TTL_MS=0 启动 DSH，队列一跳就过期，能在一次运行里看到 expired。
set -u
HERE="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$HERE/work/e2e/verify-jump2"
mkdir -p "$OUT"
WS="E:/dsh-notify-test/work/ws"; mkdir -p "$WS"
NODE="C:/Users/LY/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe"
ROOT="E:/dsh-notify-test"
EXE="E:/Programs/DeepSeek Harness/DeepSeek Harness.exe"
DSH_BIN="E:/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"
BASE="http://127.0.0.1:47826"; STATUS="$BASE/status"

kill_stray() {
  powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" | Where-Object { \$_.CommandLine -like '*notifytest*' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force }" >/dev/null 2>&1
}
echo "== 清遗留 =="; kill_stray; sleep 1
echo "47826 before: $(curl -s -o /dev/null -w '%{http_code}' -m 1 "$STATUS")"

BUSY=$(netstat -ano | grep -E "^ *TCP +127\.0\.0\.1:47821 .*LISTENING" | awk '{print $5}' | head -1)
if [ -n "${BUSY:-}" ]; then
  echo "47821 已被占用（PID $BUSY），跳过假浮岛；本轮 /event 发给那个进程。"
  ISLAND=""
else
  "$NODE" "$HERE/work/e2e/island-sim.mjs" --event-port 47821 --decision-port 47826 --mode none --log "$OUT/island.jsonl" > "$OUT/island.out" 2>&1 &
  ISLAND=$!; sleep 1
fi

echo "== 起真 DSH turn（TASK_NOTIFY_JUMP_TTL_MS=0） =="
cd "$WS" || exit 1
( export DSH_HOME="$ROOT"; export MAGPIE_GATEWAY_KEY=test; export ELECTRON_RUN_AS_NODE=1; export PATH="$ROOT/bin:$PATH"
  export TASK_NOTIFY_JUMP_TTL_MS=0
  "$EXE" "$DSH_BIN" --profile notifytest "用 pwsh 把 jmp2 写到 E:/dsh-notify-test/outside/j2-$(date +%H%M%S).txt" > "$OUT/dsh.out" 2>&1 ) &
DSH=$!
SID=""
for i in $(seq 1 15); do
  sleep 3
  curl -s -m 2 "$STATUS" -o "$OUT/status-running.json" || true
  SID=$("$NODE" -e 'try{const s=require(process.argv[1]);console.log((s.running||[])[0]||"")}catch(e){console.log("")}' "$OUT/status-running.json" 2>/dev/null)
  [ -n "${SID:-}" ] && { echo "== t=$((i*3))s running sid=$SID =="; break; }
done
if [ -z "${SID:-}" ]; then echo "FAIL 没抓到 running sid"; kill $DSH >/dev/null 2>&1; [ -n "${ISLAND:-}" ] && kill $ISLAND >/dev/null 2>&1; exit 1; fi

echo "== A) 页面已挂在该会话上（visible+focused，mountedSessionId=$SID） =="
curl -s -X POST "$BASE/_task-notify/presence" -H 'Content-Type: application/json' \
  -d "{\"clientId\":\"page-e2e2\",\"visible\":true,\"focused\":true,\"mountedSessionId\":\"$SID\"}"; echo
echo "-- 跳到同一个会话（应 already-mounted，不排队）"
curl -s -X POST "$BASE/jump" -H 'Content-Type: application/json' -d "{\"sid\":\"$SID\"}" -o "$OUT/jump-already.json"; cat "$OUT/jump-already.json"; echo
sleep 1
curl -s "$STATUS" -o "$OUT/status-already.json"; "$NODE" -e '
const s=require(process.argv[1]); const j=s.jump||{};
console.log("lastDeliveredTo:", j.lastDeliveredTo, "| lastReason:", j.lastReason, "| lastAckAt:", j.lastAckAt, "| jumpsApplied:", s.stats.jumpsApplied, "| jumpsQueued:", s.stats.jumpsQueued, "| jump.sid:", j.sid);
' "$OUT/status-already.json"

echo "== B) 页面变成不可见 → 再跳同一会话（应排队，TTL=0 立刻 expired） =="
curl -s -X POST "$BASE/_task-notify/presence" -H 'Content-Type: application/json' \
  -d "{\"clientId\":\"page-e2e2\",\"visible\":false,\"focused\":false,\"mountedSessionId\":\"$SID\"}"; echo
curl -s -X POST "$BASE/jump" -H 'Content-Type: application/json' -d "{\"sid\":\"$SID\"}" -o "$OUT/jump-queued.json"; cat "$OUT/jump-queued.json"; echo
sleep 1
curl -s "$BASE/_task-notify/jump?clientId=page-e2e2" -o "$OUT/poll-expired.json"; cat "$OUT/poll-expired.json"; echo
curl -s "$STATUS" -o "$OUT/status-expired.json"; "$NODE" -e '
const s=require(process.argv[1]); const j=s.jump||{};
console.log("lastReason:", j.lastReason, "| jumpsExpired:", s.stats.jumpsExpired);
console.log("lastExpired:", JSON.stringify(j.lastExpired));
' "$OUT/status-expired.json"
echo "-- 日志尾部"
tail -5 "$ROOT/task-notify/floatisle.log" 2>/dev/null

echo "== 收工 =="
kill $DSH >/dev/null 2>&1; kill_stray; [ -n "${ISLAND:-}" ] && kill $ISLAND >/dev/null 2>&1
sleep 1
echo "47826/47821 after: $(curl -s -o /dev/null -w '%{http_code}' -m 1 "$STATUS")/$(curl -s -o /dev/null -w '%{http_code}' -m 1 http://127.0.0.1:47821/event)"
echo "未测：浏览器里真页面、真鼠标点浮岛任务行。"
