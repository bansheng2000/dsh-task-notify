# verify-jump2：already-mounted 与 expired 两个分支的真机证据

**为什么有这一份**：2026-11-17 06:26 宿主上两次 `/jump` 全 `queued:true`、`jumpsApplied=0`。
根因是 `pickTarget` 用 `mountedSessionId !== sid` 过滤 → 唯一在线页面**正好挂在目标会话上**时
候选为空、进队列，认领方用同一个条件 → 永远没人认领 → 30 秒 TTL 后静默置空。
本目录是修完（`reason:"already-mounted"` + 结构化 `lastExpired`）后的复跑原文。

## 环境

| 项 | 值 |
| --- | --- |
| 启动方式 | `work/e2e/verify-jump2.sh`（真 DSH headless，profile `notifytest`，插件 `file:D:/文档/Bot/通知/src`） |
| 新语义开关 | `TASK_NOTIFY_JUMP_TTL_MS=0`（让排队跳转立刻过期，一次运行里看到 expired） |
| 47821 | 被真浮岛 `floatisle.exe` 占着（本轮 `PID 16496`），脚本因此跳过假浮岛，事件直接发给真接收端 |
| 宿主 | 真 DSH 进程由脚本临时拉起，跑完即杀；`47826` 收工为 `000` |

## 结果（原文见同目录 json）

```
$ curl -X POST 127.0.0.1:47826/jump -d '{"sid":"<页面正挂着的 sid>"}'
{"ok":true,"seq":1,"deliveredTo":"page-e2e2","deliveredAt":"2026-11-16T22:48:05.063Z",
 "resolvedVia":"events","queued":false,"reason":"already-mounted"}

/status.jump -> lastDeliveredTo:"page-e2e2" lastReason:"already-mounted"
                 lastAckAt:"2026-11-16T22:48:05.062Z" jumpsApplied:1 jumpsQueued:0 sid:null
统计 -> jumps:1 jumpsApplied:1 jumpsQueued:0 jumpsExpired:0
```

页面转成不可见后再跳同一会话（应当排队）：

```
$ curl -X POST 127.0.0.1:47826/jump -d '{"sid":"<同一 sid>"}'
{"ok":true,"seq":2,"deliveredTo":null,"deliveredAt":null,"resolvedVia":"events","queued":true,"reason":"queued"}

/status.jump -> lastReason:"expired" jumpsExpired:1
lastExpired -> {"seq":2,"sid":"session-4ee6f155-…","targetClientId":null,
                "at":"2026-11-16T22:48:06.505Z","expiredAt":"2026-11-16T22:48:07.541Z","ttlMs":0}
```

日志原文（`<DSH_HOME>/task-notify/floatisle.log`）：

```
2026-11-16T22:48:05.031Z INFO presence page-e2e2 visible=true focused=true mounted=session-4ee6f155-… pid 54392
2026-11-16T22:48:05.304Z INFO jump sid=session-4ee6f155-… already mounted on page-e2e2 seq=1 reason=already-mounted applied=1 pid 54392
2026-11-16T22:48:06.505Z INFO jump sid=session-4ee6f155-… queued seq=2 (pages=1, none eligible) pid 54392
2026-11-16T22:48:07.541Z INFO jump sid=session-4ee6f155-… seq=2 expired reason=no-claim ttlMs=0 expired=1 pid 54392
```

## 这一轮顺带抓到的真 bug

`iso()` 原来签名是 `iso(date = new Date())` 并直接 `date.toISOString()`，而 `lastExpired.at` 传的是毫秒数 →
抛 `date.toISOString is not a function`，把 `GET /_task-notify/jump` 打成
`{"ok":false,"error":"internal","message":"date.toISOString is not a function"}`（500）。
是 TTL 单测先抓到的，已改成「Date 或毫秒数都接受」。读者如果只跑 happy path 不会看见这个，
所以这里单独记一笔：**负向测试抓到了线上会 500 的缺陷**。

## 未测

- 浏览器里的**真页面**（本脚本用 curl 冒充页面，`lib/client.js` 的 fetch 未走真 webServer 路由）。
- **鼠标真点浮岛任务行**（objdump 那一档由浮岛/Chief 侧验）。
- 宿主内存里的插件：本轮没重启宿主，真宿主仍在跑 0.13.0 旧代码，`already-mounted` 要等重启才在真页面上生效。
