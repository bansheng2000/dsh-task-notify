# 桌面宿主「同一进程多份插件实例」证据包

采集人：Bot「通知」 ｜ 采集时间：2026-11-15 21:59–22:01（本地 +08:00）
用途：如果最终确认是 **DSH 宿主重复加载插件**，用户可直接拿这个文件和同目录的原始数据去 DSH 侧报，不用再复述。

---

## 1. 现象（一句话）

桌面宿主进程（PID 39604）在**同一个进程里**把 `dsh-task-notify` 实例化了 **4 份**，4 份各自建心跳定时器、各自连 `127.0.0.1:47821`、各自去 bind `127.0.0.1:47822`（先绑上的那份独占决定通道）。

## 2. 环境

| 项 | 值 |
| --- | --- |
| 宿主进程 | `DeepSeek Harness.exe`，PID **39604** |
| 宿主启动时间 | `2026/11/15 13:17:48`（`Get-Process -Id 39604`） |
| 老大厅（内存里那份） | dsh-task-notify **0.11.0**（未含进程级单例，`/status` 没有 `clients` 字段） |
| 已部署源码 | 采集时宿主内存里跑的是 0.11.0（无单例，`/status` 无 clients 字段）；采集后部署已更新到 `eca1a2641d3e`（commit `e923c42`），重启后生效 |
| 端口 | 正向 `127.0.0.1:47821`（浮岛接收端，本次由只读探针临时占用）；反向 `127.0.0.1:47822`（插件监听，宿主 PID 39604） |

## 3. 硬证据

### 3.1 同一 PID 到 47821 的 4 条并发连接（`netstat.log` 原文）

采样时刻 `22:01:10.173`，四条 socket 全属 **PID 39604**：

```
22:01:10.173   TCP    127.0.0.1:50221        127.0.0.1:47821        ESTABLISHED     39604
22:01:10.173   TCP    127.0.0.1:50225        127.0.0.1:47821        ESTABLISHED     39604
22:01:10.173   TCP    127.0.0.1:50226        127.0.0.1:47821        ESTABLISHED     39604
22:01:10.173   TCP    127.0.0.1:50227        127.0.0.1:47821        ESTABLISHED     39604
```

42 秒采样（每 200ms 一次，共 484 行）里的并发连接数分布：

```
1 socket  : 26 samples
3 sockets : 36 samples
4 sockets : 27 samples
```

（1 和 3 是抓在心跳 burst 中间/刚结束的时刻，4 是完整 burst。）

### 3.2 42 秒内 16 条心跳 = 4 份 × 每 10 秒一拍（`probe.out`）

```
heartbeats=16  window=2026-11-15T14:00:36.884Z .. 2026-11-15T14:01:14.304Z
distinct running 内容：
  []                                                                                      × 8
  [bb07ef2a…, 40979c23…, 8426fd82…]                                                       × 4
  [40979c23…, 23aeb3c3…, bb07ef2a…]                                                       × 4
```

- 16 / 4 拍 ≈ **4 份实例**，与 4 条并发连接一致；
- 不同份的 `running` **内容不同**（一份恒 `[]`、其它各有 2~4 个 sid），并且**有重叠**；
- **注意**：本版插件的 `running` 是**全局订阅**（`ctx.on("session/event")` 不分 workspace），所以「sid 重叠」既可能是重复加载、也可能是每份都看得见全部会话 —— 这条只能算弱证据，**不能用来定论**。要定论只能看每份实例自己的身份（新版 `/status.clientList` 的 `ws`/`probe`）。

### 3.3 不是「按 workspace 各一份」：workspace 只有 2 个（`workspaces.json` 原文）

`C:/Users/LY/.dsh/storages/workspace.json`：

```json
"global": {
  "workspaceIds": [
    "eec8d7bf-734b-4ba3-aa9d-65a49aef27f8",
    "786692a1-7adb-4d7f-8f85-f13b489ea575"
  ]
},
"tables": {
  "workspaces": {
    "786692a1-7adb-4d7f-8f85-f13b489ea575": { "path": "D:\\文档\\deepseek-harness\\default-workspace", "sessionIds": 1 },
    "eec8d7bf-734b-4ba3-aa9d-65a49aef27f8": { "path": "D:\\文档\\Bot", "sessionIds": 3 }
  }
}
```

**2 个 workspace ≠ 4 份实例**，所以「一个 workspace 加载一份」不成立。

### 3.4 不是配置文件重复声明

- `C:/Users/LY/.dsh/profiles/desktop/package.json` 里 `dsh-task-notify` 只出现一次（`dependencies` 的 `file:…dsh-task-notify-0.11.0.tgz`；`bundles` 列表里同样只有一条）；
- `C:/Users/LY/.dsh/profiles/desktop/cordis.patch.yml:102` 只有一条 `- id: task-notify / name: dsh-task-notify`；
- `grep -rl "dsh-task-notify"` 全 `node_modules` 只有插件自己 references。

> **免责**：以上数据只证明**同一 PID 有 4 条并发连接到 47821**，不能区分「宿主重复加载」和「按会话/agent 各挂一份」——后者同样会产生 4 条连接。这里排除了 workspace（只有 2 个）和配置重复声明，**没有**排除按会话。三种解释留给 DSH 侧回答，不要当成已定论。

## 4. 结论：根因未定论

按现有证据，以下三种都能解释现象，**无法在重启前区分**：

1. 宿主按 workspace / 会话 / agent 各挂一份（但 workspace 只有 2 个，需要「按会话挂」才凑得上 4）；
2. 同一 bundle 在同一进程被 apply 多次（重复加载）；
3. 宿主对多会话并发时的挂载逻辑本身如此（设计行为，但没做进程内资源共享）。

插件侧不依赖根因：已改成**进程级单例**（`globalThis[Symbol.for("dsh-task-notify.floatisle.hub.v1")]`，第一份建 hub、其余只注册），单例保证「一条心跳流 / 一个 47822 / 一份 running」。

## 5. 要 DSH 侧回答的问题（报障模板）

1. `dsh-task-notify` 这样的 profile 插件，在一个宿主进程里是否会被**按 workspace / 按会话 / 按 agent** 多次 `apply()`？
2. 若确实多次 apply，官方推荐的做法是什么（是否应改为「按进程注册一次、内部按会话路由」）？有没有官方的单例/共享资源机制（等价于我用的 `globalThis` hub）？
3. 多次 apply 时端口 `listen` 冲突（47822 被先挂的一份绑走）是否属于预期？插件侧如何知道自己是第几份？

## 6. 复现/复核命令

```bash
# 只读探针：临时占 47821 收 N 秒 /event，并逐 200ms 采一次 47821 的并发连接
cd "D:/文档/Bot/浮岛×通知/evidence"
bash capture.sh 42

# 看某时刻是不是 4 条并发
grep "ESTABLISHED     39604" netstat.log | awk '{c[$1]++} END{for(t in c) print c[t], t}' | sort -rn | head -3
```

同目录文件：

| 文件 | 内容 |
| --- | --- |
| `probe.out` | 探针 stdout：心跳条数、running 内容分组、重叠分析 |
| `streams.jsonl` | 42 秒内所有 `/event` 原始报文（一行一条，含 ts） |
| `netstat.log` | 每 200ms 的 47821 连接快照（484 行） |
| `capture.sh` | 采集脚本（只读） |
| `probe-streams.mjs` | 探针本体（只读） |
