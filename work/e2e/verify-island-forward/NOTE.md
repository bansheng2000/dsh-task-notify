# 0.13.2 转发断言：样本来源写清楚

跑的时间：2026-11-17 07:54:15（本地；UTC 2026-11-16T23:54:15Z）。
脚本：`work/e2e/island-forward-real.mjs`；原始输出：`island-forward.out` / `island-forward.json`。

## 结论（原文）

```
/status.jump.island = {"sid":"session-ef0dafbc-f49c-454f-ba81-6c21c5df512d","source":"already-mounted",
 "at":"2026-11-16T23:54:15.709Z","ok":true,"status":200,"found":true,"scrolled":true,
 "row":"dsh:session-ef0dafbc-f49c-454f-ba81-6c21c5df512d","reason":"ok","ms":6}
PASS 转发拿到真落点；EXIT 0
```

## 这条样本是什么、不是什么（照 Chief 的口径，别混）

- **是**：`sid` 是真的（`session-ef0dafbc-f49c-454f-ba81-6c21c5df512d`，浮岛列表里确有 `dsh:session-ef0dafbc-…` 这一行）；47821 是真浮岛（`floatisle.exe`）；转发走的是 0.13.2 的真实代码路径 `forwardIslandJump(…, "already-mounted")`。
- **不是**：**不是真页面样本**。触发用的是**合成 presence**（`clientId:"page-real-row"` 由脚本 POST），sid 的解析用的是**假 ctx 的 sessions store**（`resolvedVia:"sessions"`），不是 DSH 真会话、也不是浏览器里那页上报的。
- 所以台账写「**合成页面 + 真 sid + 真浮岛**」。真页面那一档 Chief 另有样本（真页面 `page-cf6bac7f-…`、`seq=7`、`reason:"delivered"`、`lastAckAt` 有值）。

## 另一个方向的样本（不是 0.13.2 的事）

岛上点行＝用户真手点，样本是**岛端日志** `C:/Users/LY/AppData/Roaming/com.bansheng2000.floatisle/agent-jump.log`：

```
1794873110419 delivered | POST /jump sid=session-ef0dafbc-… | status=200 | {"ok":true,"seq":7,…,"reason":"delivered"} | delivered in 2 ms
1794873107510 already-open | POST /jump sid=session-4ca07802-… | status=- | delivered in 1 ms   ← 点的是已在前台的会话，岛上短路、没发 HTTP
```

这是**0.13.1 的入站链路**（岛 → `47822` → 投递 → 页面 ack），与 0.13.2 的「投递后转发 47821」是两条，别写成同一条。
