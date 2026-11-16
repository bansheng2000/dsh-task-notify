# `verify-jump.sh` 的证据（2026-11-16）

这份目录是脚本 `work/e2e/verify-jump.sh` 真跑出来的原始输出，不是手写的示例。
环境：真 DSH `notifytest` profile（插件以 `file:` 依赖装本仓库，0.13.0），真 `ctx.sessions`。

## 三轮

| 时间（本地） | 47821 上是谁 | 用于证明 |
| --- | --- | --- |
| 15:36 | 假浮岛（`island-sim.mjs --mode none`） | hub 侧三步 + **浮岛真的收到了 presence 事件**（`island-presence-2lines.jsonl`） |
| 15:43 | **真浮岛 `floatisle.exe`（PID 18740）** | 同上一套断言，事件发给了真接收端（它自己的日志我这边没读，见「未测」） |
| 15:44 | 同上（真浮岛占着 47821，脚本跳过假浮岛） | 最终一轮，`mounted.json`/`jump.json`/`poll.json`/`status-*.json` 就是这一轮的 |

## 文件

- `mounted.json` —— `GET /_task-notify/mounted`：`count:2`，每页一条（`page-other` 在前，按 `receivedAt` 倒序），时间全是 ISO + `ageMs`。
- `jump.json` —— `POST /jump`：`deliveredTo:"page-e2e"`、`queued:false`、`resolvedVia:"events"`。
- `poll.json` —— 目标页轮询：`forYou:true`、`sid` 与 `status-running.json` 里的 `running[0]` 同一条。
- `status-running.json` —— 抓到 running sid 那一刻的 `/status`。
- `status-after.json` —— ack 之后：`jumpsApplied:1`、`jump.sid:null`、`presenceReports:2`。
- `island-presence-2lines.jsonl` —— 15:36 那轮假浮岛收到的两条 `presence` 事件原文。
- `dsh.out` / `island.out` —— 两侧进程输出（`island.out` 在真浮岛占端口那轮是空的，原因见上表）。

## 未测（别把这份当全绿）

1. **浏览器里的真页面**：`lib/client.js` 的 fetch 走真 `webServer` 路由那一段没跑；这里用 curl 冒充页面这一侧。
2. **鼠标真点浮岛任务行**：浮岛界面上的点击没测过。
3. 15:43/15:44 两轮事件进了真浮岛，但我**没有读它的日志**确认它解析成功——只有「socket 层收到了」这一侧的证据（TCP 连上、脚本没报错）。
