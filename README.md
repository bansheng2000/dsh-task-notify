# dsh-task-notify

**版本号格式**：`YYMMDD.HH.MM`，例如 `261213.21.34`（2026-12-13 21:34）。`package.json` 里写三段无前导零的等价形式 `261213.21.34`（npm/Tauri 只认三段数字 semver，四段会被判非法），两者一一对应，展示/台账/文档一律用 `261213.21.34`。

> 旧编号（`0.11.x` ~ `0.13.2`）在历史记录里保留原名，不要反推映射：`0.13.2` 与本文件里的 `261117.08.09` 是**同一份代码**的两个名字；`0.13.0` / `0.13.1` 是更早的版本，没有日期版等价名。

任务完成 / 失败 / 取消时，通过**飞书**推通知（`lark-cli`，bot 身份），支持**多目标**扇出。

- **判定来源**：事件订阅 `session/event` 的 `turn/end`，零轮询，**覆盖全部工作区的全部会话**。
- **投递通道**：复用本机已授权的飞书 CLI（`lark-cli`；账号与授权由 DSH 自带的 `@deepseek-ai/dsh-feishu` 插件托管），以 bot 身份把消息发进你指定的会话。本插件**不再依赖任何 IM 网关插件**。
- **多目标**：一条通知扇出到 `targets` 列表里的每一个目标（会话 id），某个目标失败不影响其它目标。
- **按目标启停**：每个目标自带 `enabled`；`false` 只停用它，其它目标照发。状态路由顺手给出通道是否可用（`transport`）与账户（`channels`）。
- **文案**：首行「状态 | task-notify | 会话标题」，正文逐行「字段: 值」；失败 / 取消补一行「原因: ...」。
- **未绑定 / 账户未连接**：跳过 + 记日志 + 计数，不报错打断监听。
- **去重**：按轮——同一 `sessionId` + 同一 `turn` + 同一结束原因只推一次（只吞同一轮的事件重放；整批算一次，不是每个目标一次）。**同一会话的每一轮都会各推一条。**
- **待答问题也提示**：会话调 `ask_user_question` 要你做选择时推一条 ❓ 通知（只旁听不抢答，回答权原样交回 Web / 其他回答器），单独用 `notifyQuestions` 开关控制。
- **中断 / 失败先等一会**：`error` / `interrupted` / `max-tokens` 三种结束原因默认先等 `autoContinueGraceMs`（60 秒）再判定——期间会话被 **dsh-auto-continue** 续跑接上了就**不推**（计入 `suppressed`），没续上才补推。装了自动继续插件的机器上，不会再出现「中断了」紧接着「续上了」的连环噪音。
- **我在看这个会话就不推**：`skipWhenWatching`（缺省开）+ `afkAfterMs`（缺省 120 秒）。Web 页面正停在这个会话上、且最近 2 分钟有鼠标/键盘操作时，这一轮结束**不推**（计入 `skippedWatching`）；切到别的标签页、或人离开超过 `afkAfterMs` 就照常推。拿不到这个信号（CLI / headless / 没开 Web GUI）时一律照常推——只会多推，不会漏推。
- **哪些工作区发**：`onlyWorkspaces`（或卡片上勾工作区）为空 = 全部工作区都发；非空则先按工作区拦一道，被拦下的算 `filteredWorkspace`，不算失败。卡片里的勾选列表**读宿主登记的全部工作区**（`~/.dsh/storages/workspace.json`），不是只列跑过的。
- **正文可裁剪**：`fields` 决定正文带「会话标题 / 工作区 / 原因 / 答复首句 / 会话 / 时间」哪几项，全关也仍有一条首行（谁、什么状态）。
- **顺带一句结论**：`fields.brief`（缺省开）把本轮最后一条回复的首句摘进正文「内容:」那行——插件在本地读会话事件流，**不调模型、不花 token**。
- **桌面上也叫一声**（只在打开着 DSH Web 页面时有效）：弹 Windows 系统原生通知（点气泡跳回并定位到那条会话）、响提示音（`none` / `beep` / `chime` / `custom` 音源地址）、标签页标题前加未读标记（`(1)`，看过后自动恢复）。与飞书投递**彼此独立**：没配飞书也照样弹，配了也不受影响。
- **设置里可改**：插件自带设置卡片（设置 → 插件 → dsh-task-notify → 行配置），开关、状态过滤、正文包含哪些字段、通知哪些工作区、目标列表、工作区规则都能改，**落盘即生效，不用重启**。

## 通知长什么样

```
✅ 任务完成 | task-notify | 任务完成通知插件对接飞书
工作区: ziyongchajian

❌ 任务失败 | task-notify | prompt-optimizer 我想改一下系统提示词
工作区: default-workspace
原因: OpenCode's free tier can only be used from within OpenCode.

⚠️ 任务已取消 | task-notify | 微信文案微调
工作区: ziyongchajian
原因: 用户主动终止
内容: 改完了，通知里的会话改成标题了。  # 开了 fields.brief（缺省开）才有：本轮最后一条回复的首句
会话: 微信文案微调                  # 开了 fields.sessionId 才有：会话标题，没标题才退回裸 id
时间: 2026-10-14T14:22:52.983Z      # 开了 fields.time 才有
```

首行第三段是**会话标题**——就是侧栏会话列表里那一行文字，**完整不截断**，用来认出「这次在干什么」。它读会话事件流里最后一条 `session/title`（宿主 `sessionTitle` 服务读的是同一份数据），所以**你手动重命名后的名字就是它**。

打开 `fields.sessionId` 时，正文那行「会话:」也给同一个标题，只有标题还没生成时才退回裸 session id（方便配 DSH 的 `/session` 命令）。

「内容:」那行是本轮**最后一条回复的首句**（`fields.brief`，缺省开）：插件直接读会话事件流里的 `assistant/message`，剥掉代码块与 markdown、切到第一个句末标点（`。！？；`）、超 80 字截断加 `…`。**纯本地摘取，不调模型、不花一个 token**。
本轮被打断（`interrupted`）时这行不写——宁可不给，也不拿中途某一步的解说冒充本轮结论。与宿主会话侧栏同源，所以侧栏里显示什么，这里就写什么。

标题取不到时，首行退回工作区名（不拿 session id 凑数，那串 uuid 只会占地方看不懂）。

所有目标收到的文案完全一致（同一 format 下）。

| 结束原因（`turn/end` 的 `reason.kind`） | 首行前缀 | 追加的「原因:」行 | 设置项 |
| --- | --- | --- | --- |
| `completed` | ✅ 任务完成 | 无 | `statuses.completed` |
| `error` | ❌ 任务失败 | `error.message` / `error.code` | `statuses.error` |
| `aborted` | ⚠️ 任务已取消 | cause：用户主动终止 / 上级会话取消 / 插件中断 / 会话释放 / 未知 | `statuses.aborted` |
| `blocked` | ⛔ 任务被拦截 | 无 | `statuses.blocked` |
| `max-tokens` | ⚠️ 任务中断（超出最大长度） | 无 | `statuses."max-tokens"` |
| `interrupted` | ⚠️ 任务中断 | 无 | `statuses.interrupted` |
| `forked` | 🔀 任务已分叉 | 无 | `statuses.forked` |

### 会话要你做选择时（`ask_user_question`）

会话调 `ask_user_question` 抛出待答问题时，也推一条独立的通知，单独用 `notifyQuestions` 开关（默认开，不归 `statuses` 管）：

```
❓ 需要你选择 | task-notify | 微信文案微调
工作区: ziyongchajian
待选: 用哪个文案？
  - 简洁版
  - 详细版
  - 先不改文案
```

只旁听不抢答：监听的是 cordis waterfall `user-questions/request`，插件打完招呼立刻 `return next()`，把回答权原样交给 Web 界面 / 其他回答器，绝不自己写答案。

最多列 3 道题、每题前 6 个选项，整块超 300 字截断加 `…`——手机上刷一屏就够，别把飞书刷爆。

## 桌面提醒：系统通知 / 提示音 / 标签页未读

IM 通知要经过微信/飞书，慢、还有 12 小时窗口这类坑；人就在电脑前时，直接让电脑叫一声更快。这三样在 **Web 客户端**里做（`lib/client.js`），开关在设置卡片的「桌面上也叫一声」一块：

| 设置 | 缺省 | 作用 |
| --- | --- | --- |
| `desktopNotice` | `true` | 弹 Windows 系统原生通知（浏览器 Notification）。点气泡 → 回到页面并跳到那条会话 |
| `nativeToast` | `true` | Windows **原生气泡**：由宿主直接调 PowerShell + WinRT 发出，不经过页面。便携版 Electron 没有注册 AppUserModelID，页面里的 `new Notification` 会被 Windows 静默丢掉——这条不受影响，窗口最小化、藏在后台也能弹；开着时页面不再重复弹自己那个 |
| `noticeSticky` | `true` | 气泡常驻：置 `requireInteraction`，Windows 上要人点一下或关掉才消失，不会几秒自己滑走（系统「通知显示时长」/专注助手仍可能截断） |
| `titleBadge` | `true` | 标签页标题前加未读标记，如 `(2) 我的工作台`；页面被激活查看后自动恢复 |
| `sound` | `beep` | `none` / `beep` / `chime` / `custom`；beep 与 chime 是现场合成的，不需要音频文件 |
| `soundUrl` | `""` | `sound` 为 `custom` 时的音频地址（`https://…/ding.mp3`） |

行为细节：

- **原生气泡走宿主，不依赖页面**：`nativeToast`（缺省开）在 Windows 上由宿主 `powershell.exe -EncodedCommand` → `Windows.UI.Notifications.ToastNotificationManager` 直接投递，借用系统已注册的 `Windows.SystemToast.Suggested` AUMID。这是「便携版 Electron 有声音、有页内提示、却没有 Windows 气泡」的根治手段（那类安装包没注册 AppUserModelID，页面里的 Notification 被系统丢弃）。关掉它就退回「只在页面里弹」。
- **只在打开着 DSH Web 页面时有效**——气泡、提示音、标题标记都是浏览器能力，页面关着就只有 IM 通知（这是浏览器 API 的边界，不是漏做）。
- **判定与 IM 投递完全同一套**：`enabled` → `skipSubagents` → `statuses` → `skipWhenWatching` → 去重 → `onlyWorkspaces`。宿主放行才产出提醒，客户端不再自己加一层「正在看就不弹」——不会出现「飞书发了、屏幕没弹」或反过来。
- **气泡按会话合并、预览不合并**：真任务用 `tag = dsh-task-notify:<sessionId>`（同一会话只留最新一条）；`sessionId` 为空的预览/测试则带 `kind+seq`，几条各自独立、不会互相顶掉。
- **气泡常驻**：默认置 `requireInteraction: true`，任务完成的气泡会一直挂在屏幕上直到你点它或关掉；嫌吵就把卡片的「气泡常驻」取消勾选，回到系统默认的几秒自动消失。同一会话的新提醒按 tag 覆盖旧的，不会堆满屏。
- **点气泡跳转**：优先 `uiWorkspace.openSession(sessionId)`，老宿主退回 `sessions.open(sessionId)`。跳到的是**那条会话**，不是工作区首页。
- **提示音需要一次用户手势**：浏览器禁止自动播放音频，页面加载后点一下（比如点「试听」）就解锁了，之后都能自动响。
- **系统通知权限**：第一次点「允许系统通知…」时浏览器会问；被拒了就在地址栏左侧站点设置里改成允许，再点一次。权限没给时其它两样照旧工作。
- 桌面提醒**不依赖飞书**：没配任何收件目标、或飞书那条路失败了，电脑上照样会有气泡。计数看 status 的 `alerts.since`（产出条数）与 `alerts.polls`（页面来取过几次）。
- **想马上验证一次**：点卡片上的「试一下桌面提醒」（0.10.5+）—— 客户端本地连发**三条预览**：`✅ 任务完成` → `❌ 任务失败` → `❓ 需要你选择`，每条隔 0.9 秒，附带提示音。纯前端合成，不用等任务结束、也不受「看着就不推」影响；想确认飞书那条路，用同一个卡片里的「发一条测试」或 status 的 `notified` 计数。

宿主 → 客户端的通道是一个内存信箱：`POST /api/dsh-task-notify-settings/alerts`（body `{since}`）返回 `{since, alerts, desktop}`，客户端每 3 秒轮一次、按游标取增量。用 POST 而不是 `GET ?since=` 是因为桥的路由按精确路径匹配，查询串会丢。

## 配置

插件不调 `ctx.settings.register()`，直接导出 `Config`；配置写在 loader 条目 `task-notify` 的 `config.rules` 下（见 `cordis.patch.yml`），也可被设置卡片覆盖。浮岛桥的配置在同一层级的 `config.floatisle` 下（见「浮岛（FloatIsle）桥」一节）。

```yaml
config:
  rules:
    enabled: true          # 总开关
    format: plain          # plain | markdown，所有目标共用
    skipSubagents: true    # 只报顶层任务，subagent 的轮次结束不推
    notifyQuestions: true  # 会话要你做选择时（ask_user_question）也推一条
    # 异常结束（error / interrupted / max-tokens）先等这么久再判定：
    # 期间被 dsh-auto-continue 续跑接上就不推（计入 suppressed）。0 = 立即推。
    autoContinueGraceMs: 60000
    # 你正在看这个会话（页面停在它上面 + 最近有输入）就不推；多久没输入算离开。
    skipWhenWatching: true
    afkAfterMs: 120000

    # 桌面提醒（只在打开着 DSH Web 页面时有效，与 IM 投递互不影响）：
    desktopNotice: true    # 弹 Windows 系统原生通知，点一下跳回并定位到那条会话
    noticeSticky: true     # 气泡常驻：不点不消失（Windows 系统「通知显示时长」仍可能截断）
    titleBadge: true       # 标签页标题前加未读标记，看过后自动恢复
    sound: beep            # none | beep | chime | custom（custom 用 soundUrl）
    soundUrl: ""           # sound=custom 时的音频地址

    # 每种结束原因一个开关，全开。关掉哪种就不再推哪种，
    # 被拦下的轮次计入 /_task-notify/status 的 filtered。
    statuses:
      completed: true       # ✅ 任务完成
      error: true           # ❌ 任务失败
      aborted: true         # ⚠️ 任务已取消
      blocked: true         # ⛔ 任务被拦截
      max-tokens: true      # ⚠️ 超出最大长度
      interrupted: true     # ⚠️ 任务中断
      forked: true          # 🔀 任务已分叉

    # 投递目标列表：一条通知扇出到全部项。字段名沿用旧的三个，语义已归一到飞书：
    #   channel  = 恒为 feishu（旧值 weixin / telegram / ... 已移除，留着会被跳过并计 channel-retired）
    #   botId    = 飞书应用 app_id，形如 cli_<16 hex>（describe 的 transport.botId 就是它）
    #   targetId = 会话 id，形如 oc_<32 hex>（卡片「选收件人」可直接拉列表选）
    #   enabled  = 这一条开不开；false 只是停用，别的目标照发（缺省 true）
    # 任一项缺 botId / targetId 会被丢弃（等于该目标不投递）。
    targets:
      - channel: feishu
        botId: "cli_0123456789abcdef"
        targetId: "oc_0123456789abcdef0123456789abcdef"
        enabled: true
      - channel: feishu
        botId: "cli_0123456789abcdef"
        targetId: "oc_fedcba9876543210fedcba9876543210"
        enabled: false          # 配好了但先不发

    # 只给这些工作区发通知：完整 cwd 或工作区目录名。空数组（缺省）= 全部工作区都发。
    onlyWorkspaces:
      - ziyongchajian

    # 通知正文带哪些字段。标题/工作区/原因/答复首句缺省带，会话与时间缺省不带。
    fields:
      title: true          # 首行的会话标题（关掉则退回工作区名）
      workspace: true      # 正文「工作区: X」
      reason: true         # 失败/取消的「原因: X」
      brief: true          # 正文「内容: X」= 本轮最后一条回复的首句（本地摘取，0 token）
      sessionId: true      # 正文「会话: 会话标题」（没标题才退回 session-xxx）
      time: true           # 正文「时间: ISO」

    # 按工作区覆盖目标列表。键可以是完整 cwd，也可以只写工作区目录名。
    workspaces:
      ziyongchajian:
        - channel: feishu
          botId: "cli_0123456789abcdef"
          targetId: "oc_0123456789abcdef0123456789abcdef"
      "E:/文档/deepseek-harness/default-workspace":
        - channel: feishu
          botId: "cli_0123456789abcdef"
          targetId: "oc_fedcba9876543210fedcba9876543210"
```

`targets` / `workspaces` 里每一项都能配不同会话，并各自用 `enabled` 单独开关。发到多个群/会话就多写几项 `targetId` 不同的行——插件不做去重，全发。

想「换个会话发」不用删配置：把旧目标 `enabled: false`，新目标 `enabled: true`，随时改回来。全关（或目标都被停用）= 该工作区视为未绑定，走「跳过 + 计数」那条路。

两个「先拦一道」的开关，顺序是：**工作区**（`onlyWorkspaces` 非空且不含当前工作区 → 直接 `return`，计数 `filteredWorkspace`）→ 状态开关（`statuses`，计数 `filtered`）→ 去重（计数 `deduped`，键 = 会话 + 轮次 + 结束原因）→ 找目标（找不到，计数 `skippedUnbound`）→ 真发（成功计 `notified`，失败计 `failed`）。`onlyWorkspaces` 的空缺省是「全部发」，所以只勾工作区不会把默认目标丢掉。

异常结束（`error` / `interrupted` / `max-tokens`）还会先等 `autoContinueGraceMs`（缺省 60s）再判定：期间会话被 dsh-auto-continue 续跑接上了（事件流里出现更大的 `turn`）就吞掉这条、计入 `suppressed`，没续上才真发。`0` = 不等、立即推。

`fields` 只影响正文，不影响投递与去重：全关掉时正文只剩首行（`✅ | task-notify | 工作区名`），适合只想知道「哪台机器跑完了」。`fields.brief` 摘的是事件流里已有的文本，只往外发、不写回会话，所以不会在后续每轮里重复计费。`fields.sessionId` 打开时那行给的是会话标题（重命名后就是新名字），只有标题还没生成才退回裸 id。

### 在设置里改（推荐）

装好之后不用再碰 yml：**设置 → 插件 → 已安装 → dsh-task-notify → 行配置**，就是本插件自带的一张卡片（第三方插件的设置页是插件自己写进宿主 slot 的，宿主不代填表单）。

卡片上能改的东西与上面配置一一对应：

- 总开关「启用通知」、七种结束原因的勾选、「跳过子代理」、「会话要你选择时也提示」、消息格式；
- 「中断/失败先等 N 秒再判定」：数字框，单位秒；期间被 dsh-auto-continue 续上就不推，`0` = 立即推；
- 「通知里包含」：正文带哪些字段（会话标题 / 工作区 / 原因 / 答复首句 / 会话 / 时间），逐项勾；
- 「通知哪些工作区」：把见过的工作区列出来勾（括号里是结束次数）。一个都不勾 = 全部工作区都发；
- 投递目标列表（增删改）：启用勾、通道下拉（括号里是该通道的账户数）、`botId`、`targetId`，「选收件人」按钮会列出本 bot 能发进去的飞书会话让你点。
  - 这一行的 `botId` 是空的时候点它，卡片会直接告诉你缺什么（不会静默无反应）；
  - 刚点「+ 渠道 · …」加出来的那行 `targetId` 是空的，按钮点下去会立刻出现在列表里（v0.7.0 前这种半填的行会被吞掉，表现为「点了没反应」），再点「选收件人」填上就行；
  - 飞书里没有本 bot 能发进去的会话时，按钮下面会给出「先在飞书里和 DSH 机器人发一条消息（或把它拉进目标群）」的下一步，而不是把下拉藏起来。
- 按工作区换收件目标（每行一条 `名称=channel|botId|targetId`，与「通知哪些工作区」是两件事：这里决定发给谁，那里决定发不发）；
- 「刷新」重新读配置、「发测试通知」真发一条（不受状态开关影响，用来验证通道与账户是不是通的）；
- 「我在看这个会话时不推」勾 +「无操作 N 秒算离开」数字框：判定窗口直接在卡片上改；
- 「桌面上也叫一声」：系统通知勾、气泡常驻勾、标签页未读勾、提示音下拉 +「试听」按钮 +「试一下桌面提醒」按钮 +「允许系统通知…」按钮（`custom` 时多一个音源地址输入框）；
- 底部计数：已推送 / 未绑定跳过 / 状态过滤 / 工作区过滤 / 被续跑吞掉 / 被看着跳过 / 去重 / 失败。

卡片顶部如果写着「飞书通道不可用」，说明 `lark-cli` 缺失或未授权（`describe` 的 `transport.message` 会说原因）——通知会全部跳过，不会静默丢，也不会假装发成功。

**改完立即生效，不用重启 DSH。** 与 yml 的关系：卡片写的是同一个命名空间 `task-notify` 的配置，两边是同一份数据；真要批量编辑或做版本管理时改 yml，然后重启（或在卡片上点「刷新」让它重新读）。

卡片背后是插件自己起的 HTTP 桥（`/api/dsh-task-notify-settings/*`），只接受回环请求；HTTP 直连主要用于脚本化改配置：

```bash
# 读当前配置 + 在线账户 + 计数
curl http://127.0.0.1:19387/api/dsh-task-notify-settings/describe

# 写：关掉「已分叉」这类噪音通知
curl -X POST http://127.0.0.1:19387/api/dsh-task-notify-settings/mutate \
  -H "content-type: application/json" \
  -d '{"ns":"task-notify","ops":[{"op":"set","path":["rules","statuses","forked"],"value":false}]}'

# 实发一条测试通知
curl -X POST http://127.0.0.1:19387/api/dsh-task-notify-settings/test -H "content-type: application/json" -d '{}'
```

应答一律 `{ok:true,value:...}` / `{ok:false,code,message}`；写操作只接受本插件自己的命名空间（否则 `settings-not-exposed`）。
### 账户与会话从哪来

只有一套凭据：`lark-cli` 当前 profile 对应的飞书应用（`auth status` 里 `identities.bot.status = ready`）。所以关联关系简单到只剩「发到哪个会话」，由本插件配置显式声明：

- `channel`：恒 `feishu`。
- `botId`（账户）：应用 `app_id`，形如 `cli_` + 16 位十六进制（`whoami --as bot` 的 `appId`，也就是 `transport.botId`）。
- `targetId`（收件目标）：会话 id，形如 `oc_` + 32 位十六进制。列表来自两处：bot 所在的群（`im +chat-list --as bot --types=group`）+ 你和这个 bot 的 p2p 会话（用用户身份列 p2p，再按 `p2p_target_id == bot open_id` 过滤——飞书不允许 bot 身份列 p2p）。

装好后先看状态路由里的 `transport`（通道是否可用、哪个应用）与 `channels`（账户数），再点卡片上的「选收件人」直接从列表挑，最省事：

```bash
curl http://127.0.0.1:19387/_task-notify/status
```

### 工作区匹配顺序

1. `workspaces` 里键 === `session.header.cwd`（完整路径）
2. `workspaces` 里键 === cwd 的目录名（如 `ziyongchajian`）
3. `targets`（默认列表）

## 安装

前提：本机能用飞书 —— DSH 已装并登录 `@deepseek-ai/dsh-feishu`（它负责托管 `lark-cli` 与授权），`lark-cli whoami --as bot` 返回 `available:true`。插件不再 `inject` 任何 IM 服务，也不需要额外的 IM 网关插件。

1. 在 DSH profile 的 `package.json` 里加依赖与 bundle：

```jsonc
{
  "dsh": { "profile": { "bundles": ["...", "dsh-task-notify"] } },
  "dependencies": {
    "dsh-task-notify": "https://codeload.github.com/bansheng2000/dsh-task-notify/tar.gz/refs/tags/v0.11.0"
  }
}
```

> 规格选择（三条都实测过，本机 `pnpm v11.7.0`）：
>
> | 规格 | 场景 | 说明 |
> | --- | --- | --- |
> | `https://codeload.github.com/bansheng2000/dsh-task-notify/tar.gz/refs/tags/v0.11.0` | **异地机器推荐** | 纯 HTTPS 下载，不碰 git，不需要任何凭据 |
> | `github:bansheng2000/dsh-task-notify` | 追 `main` 最新提交 | pnpm 会走 `git ls-remote git+ssh://git@github.com/...`，没配 ssh key 的机器 exit 128。修法：`git config --global url."https://github.com/".insteadOf "git+ssh://git@github.com/"` |
> | `file:E:/文档/deepseek-harness/dsh-task-notify` | 本机开发 | 必须**绝对正斜杠**路径，相对路径报 `ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND` |
>
> `#semver:` 前缀（`...#semver:^0.5.0`）只对 `github:` / `git+https:` 规格有意义，tarball URL 用版本号本身固定。

2. 在 profile 目录装依赖：

```powershell
cd C:\Users\12576\.dsh\profiles\desktop
pnpm install
```

> DSH 自带的 pnpm 在 `F:\Programs\DeepSeek Harness\resources\runtime\pnpm\bin\pnpm.mjs`，
> 需要 `$env:ELECTRON_RUN_AS_NODE = "1"` 才能直接跑
> （本机没装独立 node：`$env:ELECTRON_RUN_AS_NODE="1"; & "F:\Programs\DeepSeek Harness\DeepSeek Harness.exe" "<pnpm.mjs>" --dir "<profile>" install`）。
> pnpm 装进 profile 的是**真实拷贝**：改了 repo 文件必须重跑 install 才生效。

3. 重启 DSH。

> 装完确认一下：`node_modules/dsh-task-notify/` 下应有 `lib/index.js` 与 `cordis.patch.yml`。

bundle 自带的 `cordis.patch.yml` 用 `- insert:` 创建 loader 条目，**不要**手改成顶层扁平 `- id:`——扁平形态只会改已有条目，条目不存在时静默空操作，插件永不挂载。

### 卸载

**用 DSH 的插件页（推荐）**：设置 → 插件 → 已安装 → 点 `dsh-task-notify` 进详情页 → 右上角垃圾桶图标「卸载」→ 确认。它会把 `dsh-task-notify` 从 profile 的 `package.json`（`dependencies` 与 `dsh.profile.bundles` 两处）摘掉并重跑一次安装，结果是 `applied` 或 `restart-required`（后者重启 DSH 生效）。DSH 目前不做自动升级：换新版也是先卸载再装。

卸载按钮灰的只可能是这两种（`readOnlyReason`）：`management-required` = 宿主不管理这个 profile（DSH 自带的包）；`unaddressable` = 宿主条目对不上号（包内 `cordis.patch.yml` 写成扁平的 `- id:` 而不是 `- insert:`）。正常从 profile 装的 `dsh-task-notify` 不属于这两种，按钮是亮的。

**手工等价步骤**（`<profile>` 指 `~/.dsh/profiles/desktop`）：

1. 从 `<profile>/package.json` 的 `dsh.profile.bundles` 里删掉 `"dsh-task-notify"`，再从 `dependencies` 里删掉这一行（本机是 `"dsh-task-notify",`）。
2. 在 `<profile>` 目录里跑一次 `pnpm install`（本机没装 node，用上文那条 Electron-as-Node 的命令）。
3. 重启 DSH。宿主条目来自包内的 `cordis.patch.yml`，随 bundles 列表一起消失，不用手工清 `cordis.patch.yml` 覆盖层。

卸载只是不加载，通知历史（`~/.dsh/integrations/...`）与工作区登记表都不动；要恢复就按上面的安装步骤再装一次。

## 更新

```powershell
cd C:\Users\12576\.dsh\profiles\desktop
# tarball 规格：先把依赖里的版本号改掉（v0.8.1 → 新版本），再
pnpm install
# 裸 github: 规格跟 main，无需改任何东西
pnpm update dsh-task-notify
```

然后重启 DSH——不重启内存里跑的还是旧代码。

## 验证

```powershell
# 1) 插件自检（不依赖 DSH 宿主）
cd E:\文档\deepseek-harness\dsh-task-notify
& "F:\Programs\DeepSeek Harness\DeepSeek Harness.exe" test\selftest.mjs   # 服务端，54 项
& "F:\Programs\DeepSeek Harness\DeepSeek Harness.exe" test\client.mjs     # 设置卡片（含工厂 return、按钮点击、桥失败三类回归）
# 期望：dsh-task-notify selftest: ok / dsh-task-notify client selftest: ok

# 2) 确认已挂载：apply() 跑了才会注册状态路由
curl http://127.0.0.1:19387/_task-notify/status

# 3) 设置桥在（卡片靠它；404 = 桥没注册 = 服务端插件没挂上）
curl http://127.0.0.1:19387/api/dsh-task-notify-settings/describe
```

状态路由返回生效配置、飞书通道状态与计数：

```json
{
  "ok": true, "active": true, "format": "plain", "skipSubagents": true,
  "notifyQuestions": true, "skipWhenWatching": true, "afkAfterMs": 120000,
  "desktopNotice": true, "noticeSticky": true, "titleBadge": true, "sound": "beep", "soundUrl": "",
  "statuses": { "completed": true, "error": true, "aborted": true, "blocked": true,
                "max-tokens": true, "interrupted": true, "forked": true },
  "targets": [{ "channel": "feishu", "botId": "cli_...", "targetId": "oc_...", "enabled": true }],
  "workspaces": {},
  "onlyWorkspaces": ["ziyongchajian"],
  "fields": { "title": true, "workspace": true, "reason": true, "sessionId": false, "time": false },
  "observed": [{ "name": "ziyongchajian", "cwd": "E:/文档/deepseek-harness/ziyongchajian", "count": 7, "last": "session-..." }],
  "transport": { "kind": "feishu", "ok": true, "botId": "cli_...", "message": "Bot identity: ready" },
  "bots": [{ "botId": "cli_...", "channel": "feishu" }],
  "channels": [{ "channel": "feishu", "accounts": 1, "botIds": ["cli_..."] }],
  "seen": 12, "notified": 6, "failed": 0, "skippedUnbound": 3, "deduped": 1, "filtered": 0, "filteredWorkspace": 0,
  "suppressed": 1, "skippedWatching": 0, "presence": 0,
  "questions": 2,
  "alerts": { "since": 37 },
  "ledger": { "file": "C:/Users/me/.dsh/task-notify/ledger.jsonl", "lines": 421,
              "recent": [{ "at": "2026-12-13T21:30:00+08:00", "o": "sent", "sid": "session-9d45", "turn": 16, "kind": "completed", "ch": "feishu", "tgt": "oc_01234567" }] },
  "last": { "sessionId": "...", "turn": 3, "reason": "completed", "at": "..." }
}
```

`notified` 按**目标条数**计数（两个渠道都成功 = 2），不是按通知条数。

### 事件账本："有时候不发通知"靠它查

每个判定与每次投递结果都会追加一行到 `~/.dsh/task-notify/ledger.jsonl`（`TASK_NOTIFY_LEDGER` 可改路径），启动时读回来 —— 所以上面的计数是**有账以来**累计，重启不清零。每行只有结构化字段，**不含通知正文**：

| `o` | 含义 |
| --- | --- |
| `turn` | 收到一次 `turn/end`（带 `sid` 前 12 位 / `turn` / `kind` / 工作区名） |
| `sent` | 某个目标被平台收下（`ch` 渠道 + `tgt` 目标前 12 位） |
| `failed` | 某个目标失败（`err` 是错误码/首行，如 `delivery-failed`、`not-accepted`） |
| `unbound` | 没有可用目标 / 通道不可用（`err: feishu-unavailable`）、旧通道已移除（`err: channel-retired`），或 `n` 条数 |
| `deduped` / `filtered` / `workspace` | 被去重 / 被 `statuses` 开关 / 被 `onlyWorkspaces` 拦下 |
| `watching` | 你在看这个会话，主动不推 |
| `suppressed` | 异常结束但被 dsh-auto-continue 续上了，主动不推 |
| `subagent` | 子代理轮次，按 `skipSubagents` 跳过 |
| `question` | 收到一次待答问题（随后同样有 `sent` / `failed`） |

查法：`tail -n 50 ~/.dsh/task-notify/ledger.jsonl`，或看 status 的 `ledger.recent`。文件超过 2000 行会自动压到最近 500 行。

## 常见问题排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `/_task-notify/status` 返回 404 | `apply()` 没跑：包没进 profile、bundles 没加、或 patch 写成了顶层扁平 `- id:`。查 plugin manager 的 `list_plugins`，应有 `include:task-notify` + `fiberPhase: active`。 |
| 加载时报 `Cannot find package '@deepseek-ai/schemastery'` | `@deepseek-ai/schemastery` 同时写进 `dependencies` 和 `peerDependencies` 时，pnpm 按 peer 处理、**不会**装进依赖树。本机因别的插件把它提升到 profile 根而假绿，干净机器上必炸。宿主侧 bare import 只能写进 `dependencies`，`peerDependencies` 留给宿主运行时自己提供的东西。 |
| `skippedUnbound` 一直涨 | `targets` / `workspaces` 缺 botId 或 targetId（半截配置会被整项丢弃），或该 `botId` 不在 `bots` 里 / `channel` 对不上。对照状态路由的 `bots` 核对。 |
| `notified` 涨但某个渠道没收到 | 单个目标失败不会影响其它目标，但只会在日志里留一条 warn（`send not accepted: ...` / `send failed: ...`，带 `code`）。按 `targetId` 搜日志定位是哪个目标。 |
| 「有时候」不发通知，想查是哪一步没走通 | 看账本 `~/.dsh/task-notify/ledger.jsonl`（或 status 的 `ledger.recent`）：只有 `turn` 没后续 = 卡在某个过滤/去重；`failed` = 平台拒收（看 `err`）；`unbound` = 目标没绑或账户掉线；`watching` / `suppressed` = 按设计没推。0.9.2 之前只有内存计数、重启即清零，历史无从查证。 |
| 微信 notified 但没收到 | `{sent:true}` 只代表平台接口接受，不代表送达。微信主动投递还需要用户消息里携带过的 `context_token`；先给机器人发一条微信消息再触发。 |
| 某个通道 / 账户不想收了 | 把那条目标 `enabled: false`（不用删配置）；全停用等于该工作区未绑定，`skippedUnbound` 会涨、日志写 `no enabled target bound`。 |
| 会话要你选择时没收到通知 | `notifyQuestions` 被关了；subagent 默认也不推（`skipSubagents`）。看 `questions` 计数涨没涨——涨了说明事件到了，是没绑目标或账户不在线。 |
| 我明明在看这个会话，它还推了 | 判定要求三条同时成立：页面可见、上报还新鲜、最近 `afkAfterMs` 内有鼠标/键盘操作。只看不动的画面超过 2 分钟就会被当作人不在（这是刻意的，宁可多推）；`skipWhenWatching` 关掉、或 `afkAfterMs` 调小都会让它更容易推。`presence` 为 0 说明客户端根本没上报（CLI / 没开 Web GUI / 老宿主没有 `sidebarRight.mounted`）。 |
| 重启过 DSH 之后，点「试一下桌面提醒」没反应 | 宿主重启后信箱从 seq 1 重新编号，而浏览器里记着上一轮的消费游标（比如 6）——新版客户端会按信箱纪元（`epoch`）或编号倒退自动对齐（0.10.4+），刷新页面即可；更老的版本若卡住，手动清掉 localStorage 的 `dsh-task-notify:alertCursor` 再刷新。 |
| 桌面气泡 / 提示音 / 标签页标记都没有 | 这三样只活在前端：页面得开着（关掉页面只剩 IM），`desktopNotice` / `titleBadge` 得勾上，提示音别选 `none`。看 status 的 `alerts.since` 涨没涨——涨了说明提醒已产出，是浏览器侧没弹（权限被拒 / 标签页不在前台）。 |
| 点桌面气泡没跳过去 | 老宿主没有 `uiWorkspace.openSession` 时会退回 `sessions.open`，两者都不可用（比如权限缺）就只切回窗口。气泡按会话 id 打 tag，同一会话多条只留最新一条。 |
| 点了「试一下桌面提醒」也没有气泡 | 先看卡片右侧那行权限状态：显示「还没允许通知」就点「允许系统通知…」；「已拒绝」就去地址栏站点设置改回允许。再查 Windows 通知设置：专注助手/勿扰模式，以及「Google Chrome / 该浏览器」的通知开关。status 里 `alerts.polls` 不涨说明页面根本没在轮询（页面要刷新到新版本，或开着的是别的主机端口）。 |
| 气泡几秒就自己消失了 | 想要一直挂着就勾上「气泡常驻」（`noticeSticky`，置 `requireInteraction`）；Windows 的「设置 → 辅助功能 → 视觉效果/通知」里的显示时长、以及专注助手/勿扰模式优先级更高，那部分插件改不了。 |
| 提示音不响、只弹气泡 | 浏览器禁止无手势自动播放：页面加载后点一次「试听」（或任意点击）即解锁。音量/静音是系统与浏览器标签页各自的设置，插件不改它们。 |
| 标签页一直是 `(1)` 不恢复 | 标记只在页面重新可见或窗口获得焦点时清；一直挂着不动就会一直挂着（这是刻意的，提醒你还没回那条会话）。 |
| 通知太吵 | `skipSubagents: true` 过滤 subagent；`statuses` 里关掉不关心的类型（如 `forked: false`、`blocked: false`）；`onlyWorkspaces` 只留常驻工作区。多轮就是一条一轮地推（有意为之，方便「每轮干完都知道」），要彻底静音就把目标 `enabled: false`。 |
| `filtered` 涨但一条没收到 | `statuses` 把这种结束原因关了（`filtered` 数被开关拦下的轮次）。看 `statuses` 哪项是 `false`。 |
| 任务中断了却没收到通知 | 多半是自动继续插件接手了：`error` / `interrupted` / `max-tokens` 会先等 `autoContinueGraceMs`，期间被 dsh-auto-continue 续跑接上就不推（`suppressed` 涨 1）。想无论如何都收到，把 `autoContinueGraceMs` 设为 `0`。 |
| 同一个会话里第二轮起就收不到通知（v0.8.1 修） | 0.8.0 及以前的去重键只有「会话 + 结束原因」、漏了轮次，于是**一个会话只会推第一条**，之后每一轮都静默进 `deduped`（新建工作区里连跑几轮最明显：只看得到第一条）。0.8.1 起键里带 `turn`：每轮各推一条，同一轮的事件重放才吞。验法：同一个会话连跑两轮，`deduped` 不涨而 `notified` 按轮涨。 |
| 某个工作区没通知、别的有 | 检查 `workspaces` 的键：先按完整 `cwd` 匹配、再按目录名匹配，两者都没命中才回落默认 `targets`。 |
| 有提示音、但没有 Windows 气泡 | 提示音走 WebAudio，不受通知权限约束；气泡要 `Notification.permission === "granted"`。浏览器把通知授权按 **origin（协议+主机+端口）** 存，而 DSH 的 Web 端口每次启动都在换（19387 → 50002 → 53292 → …），换端口就是换网站，授权归零。页面右下角会出现一条「允许系统通知」提示条（被拒绝过则提示去地址栏站点设置改），点一下即可；不想每次都点就把 DSH 的 Web 端口固定（`--port <number>` 或环境变量 `PORT`）。 | 桌面版（Electron）下系统气泡还可能被 Windows 吞掉（专注助手 / 该应用通知关闭 / 外壳没有 AUMID 注册），所以插件同时在**页面右下角冒一条页内提示**（12 秒自动消失，点一下跳会话），它不依赖任何权限；桌面版里 Electron 对非麦克风权限直接放行，因此那条「允许系统通知」提示条只在浏览器里才会出现。 桌面版先看 `nativeToast` 是否关着（缺省开，由宿主直发原生气泡）；仍不弹就查 Windows 侧：`设置 → 系统 → 通知` 里本应用是否允许、专注助手是否开着。页内提示（右下角卡片）不依赖任何权限，一定看得见。
| 改了 repo 代码但行为没变 | pnpm 装进 profile 的是真实拷贝。重新跑上面的 install，或直接改 `node_modules\dsh-task-notify\lib\index.js`。 |
| 设置里找不到 dsh-task-notify 的配置行 | 卡片挂在「插件 → 已安装」的**行配置**上，不是独立的设置页（宿主 rc.1 后只保留 `plugins.row.config` 这一个 slot）。若整行没有入口，先确认插件已挂载（状态路由 200）。 |
| 卡片写着「桥未注册」 | 服务端没跑或版本对不上：`/api/dsh-task-notify-settings/describe` 是 404 就是桥没注册，先查 `/_task-notify/status` 是否 200。 |
| 点「选收件人」没反应（v0.6.1 修） | 两个原因：① 这一行的 `botId` 是空的（旧版直接 `return`，什么都不做）—— 点上面的「+ 渠道 · …」按钮会自动填上；② botId 填了但飞书侧没有本 bot 能发进去的会话（新机器常见），要先去飞书里和 DSH 机器人发一条消息、或把它拉进目标群。两种情况都会在卡片上说清原因。 |
| 点「+ 渠道 · …」加了收件目标、卡片里却不出现（v0.7.0 修） | 桥和 `/_task-notify/status` 原来拿**归一化后**的配置去 describe，而归一化会把 `targetId` 为空的半填行整项丢弃 —— 写盘成功、回读却是空列表，界面表现就是「点了没反应」。v0.7.0 起 describe 走 `storedRules()`（只补默认值、不丢行），归一化只留给投递路径；`/_task-notify/status` 的 `targets` 现在能看到那行空的 `targetId`。 |
| 通知里「会话」那行是 uuid、卡片「通知哪些工作区」只列出一个（v0.7.1 修） | 标题原来只问 `ctx.sessionTitle`（本插件没 inject 到那个服务，永远拿不到）——v0.7.1 起改读会话事件流里最后一条 `session/title`，你重命名后的标题也认；工作区勾选列表原来只列跑过任务的，现在读宿主登记表 `~/.dsh/storages/workspace.json`，把全部工作区都列出来（括号里是会话数）。 |
| 卡片上按钮毫无反应、没有红字 | v0.6.1 之前 `bridgePost` 的 fetch / JSON 解析异常会直接 reject，调用方没接住。旧版本请先看浏览器控制台；新版会把「连不上设置桥」「返回 HTTP 401 而不是 JSON」直接显示在卡片底部。 |
| DSH 启动即崩，报 `invalid plugin, expect function or object with an "apply" method, received undefined`（v0.5.0 修） | `lib/client.js` 的工厂**没有 `return module.exports`**。宿主 cordis 拿工厂返回值当插件对象，只往 `exports` 上挂而不 return，得到 undefined 就崩。宿主自己 grep 不到这个字符串（它在 `app.asar/app.asar` 内层），错误原文见 `%APPDATA%\@deepseek-ai\dsh-desktop\logs\crash-*-web-boot.log`。`test/client.mjs` 里已加断言兜这条：`factory()` 的返回值必须有 `apply`。 |

## 浮岛（FloatIsle）桥

桌面浮岛（`D:\文档\Bot\floatisle\ref\FloatIsle`）的任务面板要显示「哪个会话在跑 / 在等你回答 / 在等你批准」，并且让人在岛上直接点「批准 / 拒绝」——点下去要真的过 DSH 的审批，不是只能看。这一段只在 `lib/floatisle.js`，与上面的 IM 推送、系统通知、未读标记完全独立：桥挂了不影响通知，通知挂了也不影响桥。

```yaml
config:
  floatisle:
    enabled: true            # 总开关；关掉就不推事件也不开反向端口
    eventHost: 127.0.0.1     # 浮岛的接收端
    eventPort: 47821
    decisionHost: 127.0.0.1  # 本插件监听（浮岛 POST /jump /decision 到这里）
    decisionPort: 47822
    heartbeatMs: 10000       # 浮岛 25 秒收不到心跳就隐藏任务区
    turnEndHoldMs: 5000      # 只是记账口径，和浮岛那侧的 5 秒对齐
    approvalHoldMs: 0        # 0 = 审批不设超时；设了到点按 unavailable 收摊
```

### 正向：本插件 → 浮岛（`POST 127.0.0.1:47821/event`）

| type | 字段 | 说明 |
| --- | --- | --- |
| `turn/start` | `sid, ws, turn, ts` | 会话开始跑一轮；同时进 `running` |
| `turn/end` | `sid, ws, turn, reason, ts` | `reason` 取 `reason.kind`（`completed` / `failed` / `cancelled` / …）；先摘 `running` 再发，浮岛那边自己留 5 秒 |
| `question` | `sid, ws, brief, ts` | `ask_user` 类选择，`brief` 是首个问题（无问题文本时退化成第一个选项的 label），截 200 字 |
| `approval` | `sid, ws, tool, token, callId, reason?, displayReason?, ts` | 有工具要人批；`token` 优先取 DSH 的 `callId`，没有才自造 UUID |
| `approval/end` | `sid, token, outcome, from, ts` | `outcome` ∈ `allowed-once` / `rejected` / `cancelled` / `unavailable`；`from` ∈ `island` / `downstream`（谁先答的） |
| `heartbeat` | `running, ts` | 每 10 秒一次。`running` **只装真实在跑的 sid**：`turn/end` 当场摘掉，答完的审批也不会让它多留 |
| `presence` | `clientId, visible, focused, mountedSessionId, ts` | 页面 presence **变化时**才发（15 秒一次的周期上报不进 `/event`，别把接收端刷爆）；hub 单例处理，不参与去重 |

冒烟用的一条命令（浮岛接收端还没起也能验，`ok:true` 就说明格式没被拒）：

```bash
curl -s http://127.0.0.1:47822/status | head -c 400
```

浮岛 25 秒收不到心跳就隐藏任务区，所以心跳是常驻定时器（`unref`，不阻塞进程退出）。浮岛没开着时推送失败只计数，不刷屏。

### 反向：浮岛 → 本插件（本插件监听 `127.0.0.1:47822`）

只有本机来源能进来（非环回一律 403）。

| 路径 | body | 回 |
| --- | --- | --- |
| `POST /jump` | `{"sid"}`；可选 `{"targetClientId"}`（测试/人工指定） | `{"ok":true,"seq","deliveredTo","deliveredAt","resolvedVia","queued","reason"}`；`reason` ∈ `delivered` \| `already-mounted` \| `queued` / `{"ok":false,"error":"no-page"\|"not-found"\|"not-yet-seen"\|"no-such-client","message"}` |
| `POST /decision` | `{"sid","decision":"allow"\|"deny","token"}` | `{"ok":true,"outcome"}` / `{"ok":false,"error":"stale"\|"not-pending"\|"unknown-sid"\|"internal","message"}` |
| `POST /_task-notify/presence`（别名 `/presence`） | `{"clientId","visible","focused","mountedSessionId","reportedAt"?}` | `{"ok":true,"clientId","receivedAt"}` / `{"ok":false,"error":"bad-presence","message"}` |
| `GET /_task-notify/mounted`（别名 `/mounted`） | — | `{"ok":true,"ts","count","clients":[…]}`，每页一条、永不合并 |
| `GET /_task-notify/jump?clientId=…` | — | `{"ok":true,"epoch","seq","sid","forYou","targetClientId"}` |
| `POST /_task-notify/jump-ack`（别名 `/jump-ack`） | `{"clientId","seq","sid"}` | `{"ok":true,"seq","appliedAt","jumpsApplied"}` / `{"ok":false,"error":"stale"\|"not-target"\|"bad-ack"}` |
| `GET /status` | — | `{running, pending, recent, clients, clientsLive, clientList, clientListOverflow, pid, epoch, degraded, logFile, presence, jump, stats}`，排障用 |

`/_task-notify/mounted`（别名 `/mounted`）的 `clients[]` 字段与类型 —— **时间一律 ISO 字符串**，别猜格式（2026-11-16 这里曾经 `ts` 是 ISO、`receivedAt` 是毫秒数，浮岛要算新鲜度时只能猜）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `clientId` | string | 页面自报的 id（`page-`+UUID） |
| `mountedSessionId` | string \| null | 该页当前挂的会话；没挂是 `null` |
| `visible` / `focused` | boolean | 页面自报 |
| `reportedAt` | ISO string \| null | 页面自己给的时间，没给就是 `null` |
| `receivedAt` | ISO string | hub 收到的时间（**不是毫秒数**） |
| `ageMs` | number | 距最近一次上报多少毫秒；算新鲜度直接用这个，别自己减两个时间字符串 |
| `stale` | boolean | `ageMs > 60_000` |
| `reports` | number | 这个 id 累计上报次数（排障用） |

`POST /_task-notify/presence` 的回包同样是 ISO：`{"ok":true,"clientId","receivedAt":"2026-11-16T07:36:43.978Z"}`。

#### `/jump` 为什么不是「回 ok 就算跳了」

浮岛的 F2 硬要求是「点了没跳」不许再靠 `ok:true` 猜。所以跳转拆成三步，每一步都有可核对的字段：

1. **服务端挑页**：页面每 15 秒（以及 visible/focused/挂载变化时）上报 presence。`/jump` 先投给**新鲜**（60 秒内）且 `mountedSessionId !== sid` 的页面，优先级 `visible && focused` → `visible` → `focused`，同档取最近上报的那页。响应里的 `deliveredTo` 是**投给了谁**，`queued:true` 表示「有页面但都不合适，先排队」。
1b. **目标已经在某页前台**（`mountedSessionId === sid` 且 visible/focused）：直接判 `reason:"already-mounted"`、回 `deliveredTo`、写 `jump.lastAckAt`、`jumpsApplied += 1`，**不排队**。2026-11-17 的 bug 就是漏了这一档：唯一在线页面正好挂着目标会话 → 候选被 `!== sid` 过滤成空 → 进队列 → 认领方用同一个条件 → 30 秒 TTL 后静默置空，`jumps=3 jumpsQueued=3 jumpsApplied=0`。
1c. **队列 TTL 到期**（默认 30 秒，`TASK_NOTIFY_JUMP_TTL_MS` 可覆盖）不再只是把 `sid` 置空：`/status.jump.lastExpired` 记结构化 `{seq,sid,targetClientId,at,expiredAt,ttlMs}`，同时 `jump.lastReason:"expired"`、`stats.jumpsExpired += 1`、日志一行 `jump sid=… seq=… expired reason=no-claim ttlMs=…`。
1d. **岛上的落点（261117.08.09）**：投递成功（`delivered` / `already-mounted` / 页面认领 `queued-claim`）后再向浮岛 `POST http://<eventHost>:47821/jump`，body **只有** `{"sid":…}`；回包归一成 `/status.jump.island = {sid,source,at,ok,status,found,scrolled,row,reason,ms}`（`source` ∈ `delivered|already-mounted|queued-claim`，`reason` 取岛自己的词，如 `ok`/`not-listed`；47821 连不上/超时 1500ms 时 `reason:"unreachable"`，此时 `status/found/scrolled/row` 全为 `null`、另带 `error` 原文、`ms` 是耗时）。
   `stats.islandJumpsAttempted` 只数**我们出站打到 47821 的次数**，入站 `/jump` 一律不碰它：岛上「这个会话已经在前台」时它自己短路、不回 HTTP，所以我们只能看到自己那次 POST 的应答（`reason` 取岛的词，如 `already-open`，此时 `found/scrolled/row` 记 `null`，不编 `false`）。
   **岛上这一跳是加分项，不是投递的前提**：47821 不可达、超时、回 4xx/5xx 或 `found:false` 时，`/jump` 自己的回包仍是 `ok:true`（浏览器已经 ack），只在 `island.ok=false` + `reason` 里如实记；`stats.islandJumpsAttempted/islandJumpsOk/islandJumpsFailed` 单独计数，不混进 `jumpsApplied`。
   实测边界：岛对**它自己列表里没有的行**回 `{"found":false,"reason":"not-listed","ok":true}`，此时 `island.ok` 仍为 `true`（岛正常回答了）；`row` 只在岛已有该行时有值（形如 `dsh:session-…`）。

2. **页面确认自己是不是目标**：页面轮询 `GET /_task-notify/jump?clientId=…`，非目标页拿到 `forYou:false`、`sid:null`（不会误切别人的当前会话）。
3. **真切了才计数**：页面 `openSession` 成功后才 `POST /_task-notify/jump-ack`，hub 此时才 `stats.jumpsApplied += 1`。`deliveredTo` 只证明「派给了谁」，`jumpsApplied` 才证明「页面确认切过去了」。

`/status.jump` 的排障字段：`island`（见 1d）、`lastReason`（`delivered|already-mounted|queued|expired`）、`lastDeliveredTo`（最近一次判给了谁，`already-mounted` 时 `targetClientId` 会清空，看这个）、`lastAckAt`（页面回执/hub 判落地的时间）、`lastExpired`（见 1c）。

两个**只给测试用**的环境变量（生产别设）：`TASK_NOTIFY_JUMP_TTL_MS=0` 让排队跳转立刻过期（验 expired 分支）；`TASK_NOTIFY_DISABLE_ALREADY_MOUNTED=1` 关掉 1b（负向：必须回到 `queued:true`）。两条都有对应单测：`test/floatisle-presence.test.mjs` 的「负向：把 already-mounted 分支关掉」「负向：目标页面不存在 → 排队；TTL 到期记 expired」。

`sid` 的两种失败必须分开：`not-found`（DSH 确实没有这个会话）、`not-yet-seen`（问不到 DSH 的会话库，不知道有没有）——前者是用户点错了，后者是桥的问题，别混。插件没订阅到的**历史会话**会走 `ctx.sessions` 二次解析（`resolvedVia:"sessions"`），所以重启前的旧会话也能跳。

#### 浮岛点一下之后，哪里能看到（排障用）

两条记录面都有，但**都不写 `ledger.jsonl`**——账本只记「任务完成/失败/取消」的通知送达，不记点击、不记批准（2026-11-17 Chief 问过这个，别再去账本里找点击）：

| 浮岛的动作 | 它发的请求 | `/status` 变化 | `floatisle.log` 一行 |
| --- | --- | --- | --- |
| 点任务行 | `POST /jump {"sid"}` | `stats.jumps+1`、`jump.seq+1`，`lastReason` / `lastDeliveredTo` / `lastAckAt`（页面回执后） | `INFO jump sid=… already mounted on page-x seq=… reason=already-mounted applied=1 pid N`；失败时 `queued seq=… (pages=1, none eligible)` 或 `seq=… expired reason=no-claim ttlMs=30000 expired=1` |
| 点允许 / 拒绝 | `POST /decision {"sid","token","decision"}` | `stats.decisions+1`、`pending` 少一条、`recent` 里多一条 `approval/end` | `INFO decision sid=… token=… decision=allow outcome=allowed-once from=island pid N` |
| 被拒（token 过期、会话对不上等） | 同上 | `stats.decisionErrors[哪一类]+1` | `WARN decision rejected sid=… token=… error=stale from=island pid N` |

#### 页面 presence（v1）

`POST /_task-notify/presence`，页面 → hub：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `clientId` | string（≤64） | 是 | `page-` + UUID，存 `sessionStorage`（刷新不变，新标签页新 id） |
| `visible` | boolean | 是 | `document.visibilityState === "visible"` |
| `focused` | boolean | 是 | `document.hasFocus()` |
| `mountedSessionId` | string \| null | 是（键必须在） | 该页当前挂的会话；没挂会话传 `null`，**不是省略** |
| `reportedAt` | ISO string | 否 | 页面自己的时间；hub 只记录，判定一律用 `receivedAt` |

频率：变化即时 + 15 秒周期。hub 侧 60 秒没收到当拍就标 `stale:true`（仍留在 `clients` 里，不删，方便排障），10 分钟没上报才清掉，最多留 32 页。

`visible` 和 `focused` 是两件事，投递需要区分：一个窗口可以可见但没焦点（旁边开着别的窗口），也可以有焦点但被遮住（少见）。**投递优先 visible**（用户看得见才谈得上「跳过去」），visible 里再挑 focused。


`stats` 的计数口径（别混用；2026-11-15 因为「心跳在涨」被误读成「桥在正常送」，所以拆开了）：

| 字段 | 含义 |
| --- | --- |
| `eventsAttempted` | 发起的 POST 总数 |
| `eventsSent` | 拿到 200/204 的次数 —— **只有它能跟浮岛收到的条数对账** |
| `eventsFailed` | 连不上 / 超时 / 非 2xx 的次数 |
| `eventsDeduped` | 被内容去重吞掉的重复事件数（多份实例各订阅一次时才会涨，不计入 `eventsAttempted`） |
| `lastEventAt` | 最近一次**送达**的时间；浮岛没在听时它会冻住，这是它的用途 |
| `lastEventAttemptAt` | 最近一次**发起**的时间；心跳还活着就能看出在重试 |
| `heartbeats` / `heartbeatsSent` / `heartbeatsFailed` | 心跳拍数 / 其中送达 / 其中失败 |
| `clients` | 这个进程里挂了几份插件实例（共享同一套桥，见下节） |

### 一个进程多份实例：进程级单例（2026-11-15 实测）

桌面宿主会在**同一个进程**里把插件多次实例化。实测 PID 39604：同一个 10 秒周期里
47821 收到 **4 条心跳**（`netstat` 确认 58161/58166/58167/58168 四条连接都属 39604），
每份实例各有一张 `running` 表、各起一个定时器、各自去 bind 47822。后果是实打实的两个：

- 浮岛按「`running` 权威」处理，会拿到 4 个内容不同的 `running` 数组（有的空、有的 2 个 sid、有的 3 个）→ 行会闪；
- 47822 被其中**恰好没有会话**的那份绑走 → 读 `/status` 永远 `running: []`，`/decision` 也打不中真正持有 `pending` 的那份实例（回 `unknown-sid`）。

所以共享资源（`sendEvent`/`running`/`pending`/`knownSids`/`recent`/心跳定时器/47822/jump 队列）
全挂在 `globalThis[Symbol.for("dsh-task-notify.floatisle.hub.v1")]` 的进程级 hub 上：
**第一份 attach 创建，其余只注册成 client**（`/status.clients` 就是注册数）。
`workspaceName` / `onJump` 这类与 fiber 相关的东西仍按 client 各自保留；`pending` 是共享的，
所以任何一份实例提出的审批，都能被唯一那个 47822 答掉。

`/status` 新增 `clientList`：每份实例一条 `{id, since, ws, probe, probeError, lastActivityAt, events, sids, runningSids, stale}`（`probe` 是 `ctx.fiber.id` / `ctx.scope.id` / `ctx.id` 里能拿到的字符串；某个 getter 读不了时记在 `probeError`，`probe` 只留能读到的）。桌面宿主实测有 4 份实例，**它们的出现原因在重启前没有定论**（见已知限制），所以要能一眼看出这 4 条是「4 个不同 workspace」还是「同一份被挂了 4 次」。

### `clients` 会因泄漏变大：用 `clientsLive` 和 `stale` 读它（2026-11-16）

关再开一次就多一份 client（宿主 disable 不调 `dispose`），所以 `clients` 只会涨、证明不了桥还活着。为此每份 client 都记「最近一次真收到事件的时刻」：

- **`stale` 的判据**：超过 `clientStaleAfterMs`（默认 10 分钟，配置项，也可写进 `config.floatisle`）没有任何事件，**且**它手上的 `sids` 里没有正在 `running` 的会话。`attach` 本身算第一次活动，所以刚挂上的实例不会被误判。
- `/status` 同时报 `clients`（总数）与 `clientsLive`（`stale === false` 的条数）；每条的 `lastActivityAt` / `events` / `runningSids` 都能看。
- **`stale` 只标注，不参与仲裁**：票只认 token，`pending` 里那一条由哪份实例提的只看 `clientId`；stale 那份提的票照样能被 `/decision` 答掉（`test/floatisle-stale.test.mjs` 钉住这条）。
- 每次有新 client 变 stale，固定日志会写一行 `client stale id=… since=… lastActivity=… events=…`，只写一次、恢复活动后重置。
- `clientList` 最多列 16 条；超过时 `/status` 带 `clientListOverflow: true`，日志写 `clientList overflow: clients=N > 16`（只 warn 一次）。
- **注意**：空闲超过 10 分钟且没有任何会话在跑时，`clientsLive` 归 0 是预期的（不是桥坏了）。`tools/plugin-accept.mjs` 因此只在「`clientsLive=0` 但 `running` 非空」时判失败。

`dispose` 只有 **client 数为 0** 时才真的拆桥并关端口 —— 桌面宿主按会话/按 agent 卸载实例时，
不能让第一条卸载把整条桥带走。`test/floatisle-singleton.test.mjs` 用「同进程 attach 两次」覆盖了这四条。

### 单例不等于一份订阅：事件去重与「同一审批一张票」（2026-11-16）

单例只保证「一个 hub」，**不保证「一份订阅」**：一个进程里 4 份 apply 就在 hub 上订阅了 4 次
`session/event` 和 `approval/request`。不处理会有两个后果：

- 同一 `turn/start` 被 `emit` 4 次 → 浮岛上出现 4 行一样的任务；
- 同一审批被 4 份实例各拦一次 → 后建的 entry 覆盖 `hub.pending`，先建的那份永远等不到
  `/decision`，**会话被自己挂死**（比第一版 `Promise.race` 那个 bug 更难查）。

所以：

- `emit()` 按内容去重（`type|sid|token|turn|tool|outcome|brief`，窗口 1.5 秒），窗口内同键只发第一条，
  其余记 `stats.eventsDeduped` 不发送。心跳不去重（一个 hub 本来就一条）。
- `approval/request` 里先看 `hub.pending.has(token)`：已有票就直接返回那张票的结论，不再建 entry、
  不再发第二条 `approval`。多份实例因此拿到同一个结局（`allowed-once` 就都是 `allowed-once`）。

`test/floatisle-fanout.test.mjs` 用「同进程 attach 四份」把这三件事钉住：同一 turn/start 只送出 1 条
（`eventsDeduped=3`）、同一审批只送 1 条 `approval` + 1 条 `approval/end` 且四份都拿到结局、
心跳只有一条流。`tools/measure-heartbeat.mjs` 是同一现象的独立实测：
4 份 attach、真 socket 打 47821、10.5 秒收到 **2 条**心跳（首次 + 一个周期 = 每 10 秒 1 条），
旧版会是 8 条。

### 新代码加载验收：`tools/plugin-accept.mjs`（2026-11-16，原名 `postrestart-accept`）

先给结论（2026-11-16 00:00 实测更正，见下方「改完代码怎么生效」）：**关再开只在 hub 已死时能让新代码接管**，
hub 健康时它只会多挂一个 client。所以正确的生效方式是重启宿主；重启**不是**唯一触发点，
`set_plugin` 关再开也能（但只在孤儿 hub 场景）。两种情形都用这一条命令验收：

```bash
node tools/plugin-accept.mjs            # 六项一次出：version / clients(+分组+clientsLive 差) / running / degraded / 日志 / pending
node tools/plugin-accept.mjs --expect-running <sid>
```

它会先按**能力等级**报（`[1/6]` 逐字段打表：`degraded` / `logFile` / `clientsLive` / `clientList[].stale` / `pending[].clientId`）：
`0.12.4` 全齐 = stale/clientsLive/clientId 三项验收可用；`0.12.1~0.12.3` 只有 `degraded` = 本轮验收无效；
`pre-0.12.1` 一个都没有 = 判旧代码、退出 6。**缺字段时 `RESULT` 只会写「兜底通过：… 本轮验收无效」，不会写「新代码在跑」**——
0.12.2/0.12.3 的 hub 恰恰缺 `clientsLive`/`stale`/`clientId`，拿它的 EXIT 0 当「已验证」是错的。

然后打 `clients` 与 `clientsLive`（判桥还在收事件）、`clientList` 全量
（`id/since/ws/probe/probeError/lastActivityAt/stale/events/runningSids` 一个不省）+ 按 `ws`/`probe` 分组
（用来给「4 份 apply」定案）、`running` 全文、`degraded` 必须 `null`、
以及 `floatisle.log` 今天有没有 `client attached` 行（打印原文，优先贴本进程 pid 那一行）。退出码：`0` 通过
（含「兜底通过但本轮无效」）/ `2` 端口不通 / `5` running 空 / `6` 新代码完全没上（无 `degraded`/`logFile`）、degraded 非空、
clients=0、`clientsLive` 少于 `clients`（有会话在跑时）或票上的 `clientId` 对不上 / `7` 日志缺失或今天没有 attach 行。

两处口径（2026-11-16 按 Chief 要求加）：

- **`clients === clientsLive` 才算干净。** 不等时脚本把差值（几条 stale）和那几条的 `lastActivityAt` 打出来；
  有会话在跑时判失败（活动期不该有死订阅），纯空闲时只提示不算失败。
- **`pending[].clientId` 必须能在 `clientList` 里找到同 id 那条**（票要能定位到提出它的那份实例，否则 `/decision` 打空时无从查起）。
  找不到直接判失败，不接受「旧字段名/格式不同」这类解释；`pending` 为空时跳过这项。

两个别误判的地方：

- **别拿心跳「送达」当验收条件。** `heartbeatsSent` 可能是 `0`（47821 无人听），也可能是少量成功
  （本地有假浮岛在听时实测会收到）。验收只看「在尝试、计数在动」（`eventsAttempted`/`heartbeats` 递增），
  不看 `heartbeatsSent` 的大或小。
- **刚加载完 `running` 会是空的。** `running` 靠 `turn/start` 填，下一次 turn 还没开始时它必然空。
  脚本给 30 秒宽限：最早那份 client 的 `since` 距今不到 30 秒时，空 `running` 只打注、不算失败
  （`--expect-running` 同样宽限）。


`/jump` 的三步（挑页 → 目标页轮询 → ack）见上面「反向」那节。补一条实测（2026-11-16，真 DSH `notifytest` 单实例；脚本与原始输出都在仓库里：`work/e2e/verify-jump.sh` + `work/e2e/verify-jump/README.md`，同目录有各步的原始 JSON）：

```
presence ×2 → /mounted count:2（page-other 在前，按最近上报倒序）
/jump → {"ok":true,"seq":1,"deliveredTo":"page-e2e","resolvedVia":"events","queued":false}
非目标页 → {"forYou":false,"sid":null,"targetClientId":"page-e2e"}
目标页   → {"forYou":true,"sid":"session-c806e3c4-…"}
冒充回执 → {"ok":false,"error":"not-target"}
真回执   → {"ok":true,"jumpsApplied":1}，随后 jump.sid:null
不存在的 sid → {"ok":false,"error":"not-found"}（真 ctx.sessions 在，不是 not-yet-seen）
浮岛收到 → {"type":"presence","clientId":"page-e2e","visible":true,"focused":true,"mountedSessionId":null,"ts":…}
```

**未测**：浏览器里的真页面（`lib/client.js` 的 fetch 走真 webServer 路由）——上面那个 curl 冒充的就是页面这一侧。

**已验（样本来源要写清，别混）**：

| 事实 | 状态 | 样本来源 |
|---|---|---|
| 岛上点任务行 → 我们收到 `POST /jump` 并投递 | ✅ 已验 | **用户真手点**；岛端日志 `agent-jump.log`：`delivered \| POST /jump sid=session-ef0dafbc-… \| status=200 \| {"ok":true,"seq":7,…,"reason":"delivered"} \| delivered in 2 ms`；同一文件还有 `already-open \| status=- \| 1 ms`（点的是已在前台的会话，岛短路没发 HTTP）。这是 **0.13.1 的入站链路**（岛 → `47822` → 投递 → 页面 ack） |
| 261117.08.09 转发拿到真落点（`found=true/scrolled=true/row=dsh:session-…`） | ✅ 已验 | **合成页面 + 真 sid + 真浮岛**：`work/e2e/island-forward-real.mjs`（`clientId:"page-real-row"` 由脚本 POST，sid 由假 ctx 的 sessions store 认，`resolvedVia:"sessions"`）；原始值见 `work/e2e/verify-island-forward/NOTE.md`。**不是真页面样本** |
| 真页面 + 0.13.2 转发 | ⬜ 未测 | 等宿主内存换成 0.13.2；真页面那一档目前只有 Chief 侧 0.13.1 的 `seq=7 reason=delivered` 样本 |

`{"ok":true}` 的含义是**决定已注入 DSH 并落定**（等瀑布真的把结果返回去了才回），不是「我收到了」。注入失败必须 `ok:false`；浮岛 1 秒超时会显示「超时」，与「被拒(stale)」分开。

`token` 的寿命不是时间，是「该审批还 pending」：`approval/end` 一发出去，这个 token 再送来一律 `stale`。

### 注入路径（为什么不是调什么「注入 API」）

`@deepseek-ai/dsh-user-approval` 决定一条审批时走

```
ctx.waterfall(scopeTarget(agent, agent), "approval/request", req, () => Promise.resolve("unavailable"))
```

瀑布里**谁先答谁赢**，兜底 `unavailable`（fail-closed）。本插件用 `prepend` 抢在 `dsh-api-remotes`（转浏览器审批卡的那一位）之前注册应答者，拿到请求后：

1. **立刻**调 `next()` 把下游（浏览器卡、ACP、SDK）挂起来——不 await 它再返回，那是阻断；Chief 定版明确要求不得阻断浏览器卡；
2. 同时把这条审批挂进 `pending`，往浮岛发 `approval` 事件；
3. 仲裁下游与岛：下游给出**真答案**（`allowed-once` / `rejected` / `cancelled`）就用下游的，先答先赢；下游只给出兜底的 `unavailable` 就继续等岛。
   **不能直接 `Promise.race([下游, 岛])`**：瀑布末端的缺省应答者 `() => 'unavailable'` 是立刻兑现的，race 会永远由下游瞬赢，岛连说话的机会都没有（真机首跑就是这样，DSH 报 `requires approval, but no approval channel is available`）；
4. 不管谁赢都发一条 `approval/end`，浮岛据此把那行收掉，不留「等你批准」僵尸；
5. 会话被 abort（`req.signal`）时岛那一侧立刻按 `cancelled` 收掉，不把浮岛的行挂着；
6. 浮岛没开着（`approval` 送不到 47821）或反向端口没绑上（收不到决定）时，立刻按 `unavailable` 收摊，保持 DSH 原来的 fail-closed——不能让会话等一个永远不会来的答案。

### 真机证据（2026-11-15，真 DSH CLI + 假浮岛，`work/e2e/`）

跑法：测试 home `E:/dsh-notify-test`（`profiles/notifytest`，bundles `dsh-base + dsh-headless`，approval policy `ask`，IM 通道用桩（假 `lark-cli`）），插件以 `file:` 装进该 profile；浮岛侧用 `tools/island-sim.mjs` 真监听 47821、真往 47826 回 `/decision`。沙箱必须在 E: 盘（D: 盘上 `SetNamedSecurityInfoW failed (Win32 5)`，命令跑不起来）。

| 场景 | 结果 | 关键证据 |
| --- | --- | --- |
| 岛答 allow（进程级单例版复跑） | ✅ 实测 | `work/e2e/hub1.jsonl`（2026-11-15 21:45）：重构后单实例 1 条 `approval`，`token===callId`、`tool=pwsh`；`/decision allow` 回 `{"ok":true,"outcome":"allowed-once"}`；`approval/end from=island`；同 token 重放 `stale`；`turn/end reason=completed` |
| 岛答 allow | ✅ 实测 | `approval` 带 `token=callId`、`tool=pwsh`、`reason`、`displayReason`（中文字符串）；`/decision` 2ms 回 `{"ok":true,"outcome":"allowed-once"}`；工具真执行（写出 `hello`）、`turn/end reason=completed`。最终版代码复跑 `work/e2e/allow-final2.jsonl`：连续 7 条 approval 全部 `token===callId`、7 次 `/decision` 全 `allowed-once`、7 条 `approval/end from=island`，每条随后重放都得 `stale` |
| 岛答 deny | ✅ 实测 | `{"ok":true,"outcome":"rejected"}`；DSH 没有绕过沙箱，那一轮以 `completed` 结束 |
| 旧 token 再发 | ✅ 实测 | `{"ok":false,"error":"stale"}` |
| 已答再发（同 token） | ✅ 实测 | `{"ok":false,"error":"stale"}` |
| 空 token | ✅ 实测 | `{"ok":false,"error":"not-pending"}` |
| attach 抗 getter 抛异常 + 固定路径日志（2026-11-16 修复后复跑） | ✅ 实测 | 真 DSH headless（`E:/dsh-notify-test/profiles/notifytest`，cordis 真实 ctx）：`clients=1`、`running=["session-3cc5c8f2-8ed3-4004-bd44-608967952891"]` 连续 9 次采样（27 秒）都在、第 9 次采样 `pending=["call_a0839ea6205e45f0a3ff4ac4"]`；`task-notify/floatisle.log` 记下真死因 `probeError="scope.id: cannot get property \"scope\" without inject | … | ctx.id: cannot get property \"id\" without inject"`，而 attach 继续成功 |
| 四份实例同进程：事件去重与同一审批一张票 | ✅ 实测 | `test/floatisle-fanout.test.mjs` 4/4：同进程 attach 四份，同一 `turn/start` 只送出 1 条（`stats.eventsDeduped=3`）、同一审批只送 1 条 `approval` + 1 条 `approval/end`、四份实例都拿到 `allowed-once`（无一份挂住）、心跳只有一条流；`tools/measure-heartbeat.mjs` 独立实测：4 份 attach、真 socket 打 47821、10.5 秒收到 **2 条**心跳（首拍 + 一个周期），旧版是 8 条 |
| 不认识的 sid + 有效 token | ✅ 实测 | `{"ok":false,"error":"unknown-sid"}` |
| 非法 decision | ✅ 实测 | `{"ok":false,"error":"internal"}` |
| 令牌属于别的 sid | ✅ 实测 | `{"ok":false,"error":"stale"}`（token 存在但 sid 不符，按 stale 报） |
| 岛答 cancelled（会话被取消） | ⬜ 未测 | headless 没有取消入口；MSYS 的 `kill -INT` 对原生 exe 是强杀、`AttachConsole` 失败（6/87），拿不到真的 `signal.abort()`。桥内 abort→`cancelled` 由 `test/floatisle.test.mjs` 覆盖（2ms），真机待桌面客户端空闲时补 |

### attach 要么完整挂上，要么一点资源不留（2026-11-16 孤儿 hub 事故）

宿主里 `/status` 一度是 `clients:0` + `running:[]` + `listening:true`，心跳每 10 秒 +1。
`plugin_manager list_plugins` 给的是真正的死因：

```
{ "entryId": "include:task-notify", "fiberPhase": "failed",
  "diagnostic": "cannot get property \"scope\" without inject" }
```

cordis 的 `ctx` 是 Proxy，读一个没有 `inject` 的服务属性会直接抛异常。原来的 attach 里
`probe` 的 IIFE 把 `ctx.fiber.id` / `ctx.scope.id` / `ctx.id` 串在一起读、**没有 try/catch**，
异常正好落在「hub 已建、47822 已在听」之后、「`clients.add` + 订阅 `session/event`」之前，
于是留下一个有心跳、有端口、零客户端的**孤儿 hub**，而 `apply()` 的异常被插件系统吞掉。
真机复现（`E:/dsh-notify-test`，headless profile + cordis 真实上下文，`task-notify/floatisle.log`）：

```
INFO client attached 46720-1 ws="unknown" probe=null
     probeError=["scope.id: cannot get property \"scope\" without inject", ...] clients=1
```

现在的约定：

- 身份只用于取证：`readProbe()` 对每个 getter 单独 try/catch，读不到就 `null`，绝不阻断挂桥，失败原因写进 `probeError`。
- attach 内任何一步失败都走 `failAttach()`：把自己从 clients 摘掉 → 最后一份时 `shutdown()`（关端口、停心跳、清 pending、清 running）→ 清 `globalThis` 槽 → 再把原异常抛给宿主。**不许留孤儿 hub**。
- 反过来，attach 开始时若发现槽里是一个 `clients === 0` 的 hub（上一版留下的尸体），先 `shutdown()` 再建新的，自愈。
- `/status` 自报异常：`degraded: "no-clients"`（端口在听但没人订阅）/ `"no-decision-channel"`（有人订阅但端口没起来）/ `null`（正常）。
- 固定路径日志：`<DSH_HOME 或 ~/.dsh>/task-notify/floatisle.log`（`TASK_NOTIFY_FLOATISLE_LOG` 可覆盖，>2MB 轮转一份 `.1`），记 `attach start` / `client attached` / `probe read failed` / `listening` / `attach failed at <step>` / `hub shut down` / `client disposed`。宿主的 logger 不落盘，出问题只能靠这个文件。
- 自查（会话正在跑时执行）：

  ```bash
  node tools/plugin-accept.mjs                    # 六项 + 能力等级，判「新代码在不在」
  node tools/postrestart-verify.mjs --wait-jump 120 --wait-mounted 90
  node tools/postrestart-verify.mjs --no-jump     # 逃生开关：不打 /jump，不动界面
  ```

  前一条的退出码见上面那节；`postrestart-verify.mjs` 是重启后**一次跑完整套**：宿主身份
  （含 47821 的 listener pid = 浮岛接收端、47821 上 ESTABLISHED 的 pid 是否就是 `/status.pid`）、
  `plugin-accept` 的 RESULT、五个字段实值、重启后日志、`/mounted` 真 presence、`/jump` 真投递、
  浮岛点击（等 `jump.seq` 涨）、挂载会话。它只读不写，**不会伪造 presence**；哪一项没拿到
  真样本就写「未测 + 缺什么」并给 `EXIT 3`。默认**真打** `/jump`（打之前先打印
  「即将 POST /jump → 会让 GUI 切换会话、浮岛跳行（sid=…）」），不想动界面加 `--no-jump`。
  浮岛接收端的 pid **不写死**（它正改成 explorer 拉起常驻、pid 每次不同）：`[0]` 现场读
  47821 的 listener pid 和镜像名（`tasklist`），`[6]` 在等 `jump.seq` 涨的窗口里每 400ms
  采一次 47822 的连接方 pid，先采 1.2s 基线排掉周期性轮询的页面，再看新增的 pid 里有没有
  那个 listener：命中就写「同一实例」，不命中就单列一行
  「未测 监听者与验证对象不是同一实例」并给 `EXIT 3`，**不当作通过**。这条分支只用假 hub
  测过（`/tmp` 端口、模拟点击），真点击仍算未测。
  两个脚本只 import Node 内置模块（`node:fs/os/path/http/child_process/url`），从
  `D:/文档/Bot/通知/src/tools/` 直接跑即可，不依赖 profile 的 `node_modules`。
  （`tools/postrestart-check.mjs` 是早期版本，只看 `recent` 字段在不在，已被上面两条取代。）

### 已知限制

- **岛先答会让已经弹出来的浏览器审批卡变成哑点击**（那张卡还在，再点也不生效）。这是「先答先赢」+「并存」的必然结果，定版时明确不做拦截：先不做，等真用出痛点再加机制。
- 插件只在**见过 `turn/start` 之后**才知道一个会话在跑；插件重新加载或宿主重启时已经在跑的那一轮，要等下一次 `turn/start` 才进 `running`（没有历史扫描）。所以刚加载完 `running` 空是正常的，`tools/plugin-accept.mjs` 给 30 秒宽限。
- 没有 `turn/end` 也没有任何事件的 sid 会在 `running` 里留到 2 小时（`RUNNING_MAX_AGE_MS`），防的是宿主异常退出留下的僵尸行。
- `/jump` 的延迟上限是 3 秒（客户端轮询间隔）；页面没开着时跳不过去，返回 `ok:false`，浮岛那边请按失败给可见反馈。
- **端口被占**：47822 绑不上时（例如上一个宿主的进程还没退）事件照样推得出去，但决定收不到——此时每条审批都会在送达后立刻按 `unavailable` 收摊，`GET /status` 的 `listenError` 会写明原因，日志里也有 `cannot listen on 127.0.0.1:47822`。
- **改完代码怎么生效：`set_plugin` 关再开只在 hub 已死时有用，正常情况要重启宿主**（2026-11-16 00:00 实测更正）。
  之前写的「关再开就能热重载」只对了一半，实测过程：在部署文件里给 `/status` 响应加一个 `__marker:"MARKER-Z9"`（只改磁盘，
  不动内存里的 hub）→ `set_plugin false` 回 `applied` → `true` 回 `applied` → 3 秒后 `/status` 里 **`marker=(无)`**，
  而 `clients` 从 1 涨到 2 又到 3、`epoch` 不变，日志是 `attach start pid=19680 owner=false` → `client attached 19680-3 … clients=3`，
  **没有 `client disposed` / `hub shut down`**；只 `set_plugin=false` 后等 4 秒，`47822/status` 仍然 `200`。
  机制：hub 挂在 `globalThis`，宿主 disable 时没调插件的 `dispose`，新模块 import 后只以 client 身份挂到**旧 hub** 上，
  `/status` 与事件行为还是旧代码，每关再开一次多泄漏一个 client（1→2→3→4）。
  那为什么 07:57 那次看起来生效了？因为当时 hub 是 **孤儿**（failed attach 留下的 `clients=0`），新 attach 走自愈分支
  `orphan hub found` → shutdown → 建新 hub（新代码的 47822），字段才换成新的。**只在 hub 已死时成立。**
  判活方法：看 `/status` 有没有 `degraded`/`logFile` 这些新字段，并看 `clientList` 是**稳定**还是**每次 +1**——
  稳定且新字段在 = 新代码接管；每次 +1 = 还是旧 hub。一条命令给结论：`node tools/plugin-accept.mjs`。
- **同一个进程里插件可能被挂多份，原因未定论**（2026-11-15 实测，桌面宿主 PID 39604）：一个 10 秒周期内 47821 收到 4 条心跳、`netstat` 里 4 条 ESTABLISHED 连接全属 39604，各份 `running` 分别是 `[]` / 2 个 sid / 3 个 sid / `[]`，5 个 sid 分散在不同份里。已经排除两件事：①不是配置重复声明（`profiles/desktop/package.json` 里 `dsh-task-notify` 只出现一次，`cordis.patch.yml` 只有一条 `- id: task-notify`）；②不是 workspace 数量对得上（`storages/workspace.json` 只登记了 2 个 workspace，实例却是 4 份）。4 份的 sid 集合**有重叠**（`session-40979…` 出现在 3 份里），按 workspace 分实例的话本该互斥，但本插件的 `running` 是全局订阅的，所以这条只能算弱证据。**结论：根因未定论**（按 workspace / 按会话·agent / 宿主重复加载，三种都可能），所以走进程级单例兜底，不依赖根因。重启后看 `/status.clientList` 的 `ws`/`probe` 就能定论：4 条的 `ws` 互不相同 = 按 workspace；`ws` 相同 = 重复加载，该往 DSH 侧报。
  未上单例的旧版（部署环境实测）代价很明确：读 `/status` 永远 `running: []`（被恰好没有会话的那份绑走了 47822），`/decision` 打不中真正持有 `pending` 的那份（回 `unknown-sid`）——之前那次「unknown-sid + unavailable」不是协议 bug，是抢端口。
- **4 倍心跳流量：插件侧已实测压到 1 条流（2026-11-16）**。实测方式：`node tools/measure-heartbeat.mjs --clients 4` 在**一个真进程**里 attach 四份、真 socket 打 47821，10.5 秒只收到 2 条心跳（首拍 + 一个周期 = 每 10 秒 1 条），旧版同条件会是 8 条；`test/floatisle-fanout.test.mjs` 也钉住「同一 turn/start 只送 1 条、同一审批只建一张票」。生产侧现状：本机现役 hub 是 0.12.2（07:57 孤儿自愈时建立），`clients=4` 但 `eventsDeduped` 在涨、心跳只有一条流；验收跑 `node tools/plugin-accept.mjs`（看 `clientList` 与 `eventsDeduped`），再用 `node tools/probe-streams.mjs --seconds 42` 数 `heartbeats`（期望 ≈4）。
- **装这个插件必须用 `file:` 依赖，别手工往 `node_modules` 里拷**（2026-11-16 实测踩过）。桌面 profile 原来的依赖是发布版
  tarball（`file:C:/Users/LY/.dsh/plugins/dsh-task-notify-0.11.0.tgz`），19:06–19:08 有几轮别的插件的 `pnpm install`
  （billion-context / dsh-memory-evolve / dsh-cost-meter / dsh-free-search），pnpm 按 tarball 把 `node_modules/dsh-task-notify`
  整份冲回 0.11.0——`lib/floatisle.js` 还在（没人 import 的孤儿），`lib/index.js` 1344 行、`grep -c floatisle` = 0，
  宿主重启后 `47821`/`47822` 都没有监听，而通知照旧能发（走的是 `index.js` 老路径），很容易误判「桥好了」。
  现在的依赖写成 `"dsh-task-notify": "file:D:/文档/Bot/通知/src"`，并在 profile 目录用 DSH 自带 pnpm 装：

  ```bash
  ELECTRON_RUN_AS_NODE=1 "E:/Programs/DeepSeek Harness/DeepSeek Harness.exe" \
    "C:/Users/LY/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/../pnpm/bin/pnpm.mjs" install
  ```

  以后改完源码**不用 `cp`**，同一条 `pnpm install`（约 18 秒）会把 `file:` 依赖重新打一份进 `node_modules`；
  但它是**拷贝**语义，改完不 install 就还是旧文件。
- **旧宿主可能留下孤儿进程，且端口与 cmdline 会对不上**（台账备查，别顺手杀）：2026-11-16 19:08 那次重启后，
  旧宿主 pid 19680 已退出，它的子进程 **pid 34552** 还活着（`DeepSeek Harness.exe`，跑 `dsh-cost-meter/lib/billion-context-preload.js`
  → `billion-context/dist/index.js start --host 127.0.0.1 --port 18787`）。它的 cmdline 写 18787，实际 **LISTENING 在 18788**，
  18787 无人监听，新宿主 48896 有 4 条 `ESTABLISHED → 18788` 连的正是它——**这是新宿主正在用的唯一一份 billion-context**，
  杀掉会断当前所有会话的上下文管理。全机只有这一个 billion-context 进程，没有双份。
- **多个 DSH 实例同时开着**：先绑上 47822 的那个实例独占决定通道，其它实例的会话会因 `unknown-sid` 答不上（这是实测踩到的坑，会让人误以为 `stale`/`unknown-sid` 判定错了）。要跑两个实例做实验，给其中一个改 `decisionPort`。
- **审批不设超时**（`approvalHoldMs: 0`）：跟浏览器卡一样，没人答就一直挂着，直到有人答或会话被取消。想给个上限就把它设成毫秒数，到点按 `unavailable` 收摊。

## 文件

```
lib/index.js       插件本体（Config / apply / 文案 / 去重 / 飞书投递扇出 / 状态路由 / 桥接线）
lib/bridge.js      设置桥：describe / mutate / targets / test / presence / alerts 回环路由
lib/floatisle.js   浮岛桥：47821 正向推送（心跳 + 四类事件）、47822 反向接收（/jump /decision）、审批应答位
lib/feishu.js      飞书通道：lark-cli 子进程封装（status / listChats / sendText，bot 身份）
lib/client.js      设置卡片（window.__ModuleLoader__.load 形态，挂 plugins.row.config）
cordis.patch.yml   bundle patch（- insert: 创建 loader 条目 + 配置示例）
package.json       main=lib/index.js, exports./client=lib/client.js, dsh.bundle.patch / dsh.client
README.md          本文件
test/selftest.mjs  服务端自检（54 项断言）
test/client.mjs    设置卡片自检（假 window + 假 react，渲染成纯对象树断言；含按钮点击、字段/工作区勾选写回、桥失败的回归用例，11 组）
test/floatisle.test.mjs  浮岛桥自检（假 ctx + 假浮岛接收端，29 项断言：四类事件、心跳 running、审批赛跑两个方向、token 一次性、abort、error 码、跳转队列）
test/floatisle-presence.test.mjs  presence 与定向 jump 自检（9 项：不合并、脏形状、只在变化时进 /event、forYou/ack/冒充、退 focused、resolvedVia/not-found/not-yet-seen）
tools/plugin-accept.mjs  新代码加载验收（六项 + 能力等级，退出码 0/2/5/6/7）
tools/postrestart-verify.mjs  重启后一次跑完（宿主身份 / 验收 RESULT / 五字段 / 日志 / presence / jump / 点击 / 挂载会话；只读，缺样本给 EXIT 3）
tools/measure-heartbeat.mjs   心跳条数实测（4 份 attach 时 10 秒应 1 条）
tools/probe-streams.mjs       只读探针：数 47821 上的心跳与 running 分组
```
