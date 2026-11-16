# 重启后八段验收原文（2026-11-17 07:33 本地）

- 环境：宿主 `DeepSeek Harness.exe` pid=53740（23:16:03 attach，内存里是 0.13.1）；47821 = 浮岛 `floatisle.exe` pid=52996；47822 = 53740。
- 命令：`cd /e/dsh-notify-test && env -u NODE_PATH node "D:/文档/Bot/通知/src/tools/postrestart-verify.mjs"`
- 结果：`EXIT 3`。唯一未测 = 「浮岛点击：没加 `--wait-jump`，本轮不等真点击」。
- 关键真值：`[1] EXIT 0`（新代码在跑、clients=1/clientsLive=1）；`[4]` 真 presence 1 条；`[5]` `{"ok":true,"seq":6,"deliveredTo":"page-cf6bac7f-…","reason":"already-mounted"}` 且 `jumpsApplied 5 → 6`；`[7]` 真挂载。
- 同一轮之前还有两次失败运行，不当作证据：一次 `EXIT 1`（`ReferenceError: jump is not defined`，已修 `f4331cd`），一次因 `reportListener` 的 `evPid` 越界。
- `[0]` 的 `ESTABLISHED 0 条` 是短连接常态；判事件通道看 `TIME_WAIT` 增量。
