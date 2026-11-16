# 桌面宿主「同一进程多份插件实例」证据包

采集人：Bot「通知」 ｜ 采集时间：2026-11-15 21:59–22:01（本地 +08:00）
追加：2026-11-16 06:12–07:50（重启后的孤儿 hub 死因定案，见 §4.1；「4 份 apply」仍待重启后的 `clientList` 定案，见 §4.2）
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

## 4. 结论：两件事要分开——「attach 炸掉留下孤儿 hub」已定案，「4 份 apply」仍未定论

### 4.1 已定案（2026-11-16 06:12，重启后新代码现场）

重启后 `/status` 出现 `clients:0` + `running:[]` + `listening:true` + `heartbeats` 每 10 秒 +1 的怪状态。宿主的 plugin manager 直接给了死因：

```
{"entryId":"include:task-notify","moduleName":"dsh-task-notify","enabled":true,
 "fiberPhase":"failed","diagnostic":"cannot get property \"scope\" without inject","patchId":"task-notify"}
```

原因链：

1. cordis 的 `ctx` 是 Proxy，读**没有 `inject` 声明**的服务属性会直接抛异常。插件当时在 attach 里读 `ctx.scope.id` 做实例身份标记，于是抛 `cannot get property "scope" without inject`（`ctx.fiber` 不抛，`ctx.id` 也抛）。
2. 抛出的位置正好在 **hub 建好、47822 已在 listen、心跳定时器已起** 之后，**`clients.add()` 和 `ctx.on(...)` 订阅之前**。
3. 异常从 `apply()` 冒到宿主，宿主只把 fiber 标成 `failed`，**不会回收已经建好的 hub**；`dispose()` 那时还没注册，所以「关端口、停心跳」的清理逻辑一次都不会跑。
4. 结果：一个**孤儿 hub** —— 端口在听、心跳在发、`clients` 永远是 0、`running` 永远是空。`/decision` 打进来也找不到任何 pending。

真机复现（修好后的代码跑真 cordis ctx，`<DSH_HOME>/task-notify/floatisle.log`）：

```
INFO  attach start pid=46720 owner=true events=127.0.0.1:47821 decisions=127.0.0.1:47826
INFO  client attached 46720-1 ws="unknown" probe=null
      probeError="scope.id: cannot get property \"scope\" without inject | scope.name: cannot get property \"scope\" without inject | ctx.id: cannot get property \"id\" without inject"
      clients=1 pid=46720
WARN  probe read failed (identity only, bridge continues)
INFO  listening on http://127.0.0.1:47826
```

插件侧的六条约定（v0.12.1 已实现，`test/floatisle-attach.test.mjs` 覆盖）：身份读取逐 getter try/catch、attach 任一步失败即 `failAttach()` 回滚（关端口/停心跳/清 pending/running/清 globalThis 槽）再抛、attach 开头自愈上一版遗留的孤儿 hub、`/status` 自报 `degraded`、固定路径日志、`postrestart-check.mjs` 自查命令。

**教训**：attach 期间「已经拿到了资源」和「已经注册了清理」之间任何代码都可能抛；资源获取必须先注册回滚，再继续。

### 4.2 仍未定论：一个进程里 4 份 apply

`netstat` 那 4 条并发连接（§3.1）与「42 秒 16 条心跳」（§3.2）说明的是：**同一个宿主进程里曾有 4 份 hub 各发一条心跳流**。以下三种都能解释，重启前无法区分：

1. 宿主按 workspace / 会话 / agent 各挂一份（但 workspace 只有 2 个，需要「按会话挂」才凑得上 4）；
2. 同一 bundle 在同一进程被 apply 多次（重复加载）；
3. 宿主对多会话并发时的挂载逻辑本身如此（设计行为，但没做进程内资源共享）。

**重启后的 `clientList` 就是决定性证据**：每份实例都有 `ws` 和 `probe`，按这两个字段分组一眼能看出是「按 workspace」「按会话」还是「重复加载」。
- `ws` 各不相同 → 按 workspace/会话挂；
- `ws` 全相同、`probe` 全相同 → 重复加载（同一 scope 被 apply 多次）；
- `probe` 不同而 `ws` 相同 → 按 agent/scope 挂。

同时插件已做兜底（不依赖根因）：进程级单例（一条心跳流 / 一个 47822 / 一份 running）+ `emit` 内容去重（窗口 1.5 秒，同键只发一条，其余记 `stats.eventsDeduped`）+ 同一审批只建一张票（多份实例共享同一结局，避免后建 entry 覆盖 `hub.pending` 把先建的挂死）。

### 4.3 新发现（2026-11-16 00:00）：宿主 disable 插件时不调 `dispose`，所以「关再开」不能热重载

现场：有人用 `plugin_manager set_plugin(false)` → `set_plugin(true)` 对 `include:task-notify` 做了两次，两次都回
`application:"applied"`、`changed:true`，3 秒后 `/status` 出现 `degraded`/`logFile`（新代码才有的字段），日志有
`attach start pid=19680 owner=true`，看起来像「热重载成功」。复测后确认这是**假象**，只在 hub 已死时成立。

复测（同一个 pid 19680）：

1. 只在磁盘上的部署文件里给 `/status` 响应加 `"__marker":"MARKER-Z9"`（语法校验过；磁盘改动不影响内存里的 hub）。
2. `set_plugin false` → `applied`；`set_plugin true` → `applied`；等 3 秒。
3. `GET /status`：**`marker` 不存在**（跑的还是内存里的旧实现），`clients` 由 1 → 2 → 3（每关再开一次 **+1**），`epoch` 不变。
4. `floatisle.log`：`attach start pid=19680 owner=false` → `client attached 19680-3 … clients=3`，
   **没有 `client disposed`，也没有 `hub shut down`**。
5. 只做 `set_plugin=false` 后等 4 秒：`47822/status` 仍然 HTTP `200`，端口没关。

机制：hub 挂在 `globalThis` 上，`dispose()` 由插件自己通过 `ctx.on("dispose")` 注册；宿主 disable 时没有走到这条钩子，
进程里也没有任何模块卸载（新模块只是被重新 import 了一次）。于是新代码的 `attachFloatisle()` 看到的仍是旧 hub，
只以 client 身份挂上去——`/status`、事件转发、审批仲裁用的全是旧 hub 的实现。

那为什么前面那次「关再开」看起来生效了？因为当时 hub 是 **孤儿**（06:12 那次 failed attach 留下的 `clients=0`）：
新 attach 命中自愈分支 `orphan hub found …` → 旧 hub `shutdown()` → 新建 hub，47822 换成了新代码的 server，字段才变。

判活与代价：
- 判据不是「`applied`」，也不是「关再开」，而是 `/status` 有没有新字段 **且** `clientList` 长度是否稳定。
  每次关再开都 +1 就是没接管（泄漏一个 client；功能上事件已去重、审批共享同一张票，所以不致命，重启回 1）。
- 想让新代码真正接管：重启宿主；或等 hub 变成孤儿（现在 attach 会自愈）。

这条要作为第 4 个问题提交给 DSH 侧：`plugin_manager set_plugin(false)` 是否会卸载插件、是否会调用插件的
`dispose`？如果不卸载，官方的「改完代码怎么生效」是什么（是否需要显式 unload API）？

### 4.4 泄漏的 client 要用 `clientsLive` 读（2026-11-16，`clientStaleAfterMs`）

§4.3 的泄漏会让 `clients` 一路涨（每次关再开 +1），这个数因此不能当「桥活着」的证据。现在的口径：

- 每份 client 记 `lastActivityAt` / `events` / `sids`（`turn/start` 加、`turn/end` 减）；
- `stale` = 超过 `clientStaleAfterMs`（默认 10 分钟）没有任何事件，且它手上没有正在跑的会话；
- `/status` 同时报 `clients` 与 `clientsLive`，每条带 `stale`；`clientList` 最多 16 条，超出带 `clientListOverflow: true` 并写一行 WARN；
- **stale 不参与仲裁**：`pending` 里那条仍按 token 生效，`/decision` 照样答得掉（`test/floatisle-stale.test.mjs` 第 3 条：票由 stale 那份提出、仍答成 `allowed-once`）。`pending[].clientId` 只用于排查是哪份提的。

`/status` 与 `stale` 单测：`test/floatisle-stale.test.mjs`（4 条，全过）。真机在 0.12.2 旧 hub 上只能看到 `clients=4`、没有 `clientsLive`（旧代码），重启或孤儿自愈后才会有新字段。

**仍未测**（写清楚，不推断）：在真宿主 4 份 client 都在的情况下，来一个真审批、看 `pending` 是否非空、`/decision` 是否命中——需要桌面上出现一次真实审批（当前会话预设是 `danger-full-access`，审批根本不进 waterfall）。已有的是：①真 DSH 单实例里 approval → `pending` 非空 → `/decision` 命中（`work/e2e/hub1.jsonl`）；②同进程 4 份 fake-ctx 实例共享 hub 时，B 份提的审批被唯一端口的 `/decision` 答成 `allowed-once`（`test/floatisle-singleton.test.mjs`）。等真审批出现时，用 `curl 127.0.0.1:47822/status` 看 `pending[0].clientId` 与该条 `clientList[].stale`，即可给这条定案。

重启后那次验收已把这两条做成脚本判据（`tools/plugin-accept.mjs` 第 6 项与第 2 项的差值段，2026-11-16 加）：

1. `pending[].clientId` 必须存在，且能在 `clientList` 里找到同 `id` 那条；找不到直接判失败（退出码 6），不接受「旧字段名/格式不同」；
2. `clients` 与 `clientsLive` 两个数都打，`clients === clientsLive` 才算干净；不等就打差值（几条 stale）与那几条的 `lastActivityAt`，有会话在跑时判失败。

脚本自测：`node work/e2e/accept-check-test.mjs`（9 个形状，含票缺 `clientId`、`clientId` 不在 `clientList`、`clients≠clientsLive` 两种、旧代码、以及「有 `degraded` 无 `clientsLive` 的部分字段 hub」两种），9/9 pass。

**能力分层（2026-11-16 补，验收脚本不许用一个「新代码」概括）**：`[1/6]` 逐字段打表 `degraded` / `logFile` /
`clientsLive` / `clientList[].stale` / `pending[].clientId`，再给等级：`0.12.4` 全齐（三项验收可用）、
`0.12.1~0.12.3` 只有 `degraded`（**本轮验收无效**）、`pre-0.12.1` 全无（判旧代码、退出 6）。
缺字段时结论行只写「兜底通过：… 本轮验收无效」，不写「新代码在跑」——0.12.2/0.12.3 的 hub 正是缺 `clientsLive`/`stale`/`clientId` 的那种，
拿它的 `EXIT 0` 当「已验证」是错的。退出码仍给 0（老 hub 不阻塞），判断留给结论行。

## 5. 要 DSH 侧回答的问题（报障模板）

1. `dsh-task-notify` 这样的 profile 插件，在一个宿主进程里是否会被**按 workspace / 按会话 / 按 agent** 多次 `apply()`？
2. 若确实多次 apply，官方推荐的做法是什么（是否应改为「按进程注册一次、内部按会话路由」）？有没有官方的单例/共享资源机制（等价于我用的 `globalThis` hub）？
3. 多次 apply 时端口 `listen` 冲突（47822 被先挂的一份绑走）是否属于预期？插件侧如何知道自己是第几份？
4. `plugin_manager set_plugin(false)` 会不会卸载插件 / 调插件 `dispose`？实测（§4.3）没有：端口不关、没有 `client disposed`、每关再开多一个 client。改完代码的官方生效方式是什么？

## 6. 复现/复核命令

```bash
# 新代码加载验收（version / clients+分组 / running / degraded / 日志，五项一次出；重启或关再开后都跑它）
node tools/plugin-accept.mjs
# 只看硬结论：clients≥1 且 running 非空
node tools/postrestart-check.mjs --require-active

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
