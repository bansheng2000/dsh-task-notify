# dsh-task-notify

DSH（DeepSeek Harness）任务通知插件：会话跑完 / 失败 / 取消 / 要你选择时，通过飞书 bot 推消息给**设置卡片里勾选的已登录收件账号**（可跨应用多选，同一账号只发一条；全不勾则不发）；打开着 DSH Web 页面时还会弹桌面提醒。旧 DSH-IM 多目标配置已删除。

## 功能

- **七种结束状态**各自开关：任务完成 / 任务失败 / 任务已取消 / 任务被拦截 / 超出最大长度 / 任务中断 / 任务已分叉。
- **要你选择也提示**：会话调 `ask_user_question` 抛待答问题时推一条（`❓ 需要你选择`），只旁听不抢答。
- **只推关心的结束原因与工作区**：`statuses` 逐项勾选；`onlyWorkspaces` 勾工作区（留空 = 全部工作区）。
- **异常结束先等一会**：`error` / `interrupted` / `max-tokens` 先等 `autoContinueGraceMs`（默认 60 秒），期间被 `dsh-auto-continue` 续上就不推。
- **我正在看就不推**：`skipWhenWatching`（默认开）+ `afkAfterMs`（默认 60 秒）——页面停在该会话且近期有键鼠操作时不推；拿不到页面信号时照常推。
- **桌面提醒**（只在页面开着时有效）：Windows 系统气泡、提示音（`none`/`beep`/`chime`/`custom`）、标签页未读标记 `(n)`，点气泡跳回对应会话。
- **正文可裁剪**：`fields` 决定带不带会话标题 / 工作区 / 原因 / 助手首句 / 会话 / 时间；`format` 选 `plain` 或 `markdown`。
- **按轮去重**：同一会话 + 同一轮次 + 同一结束原因只推一次，每轮各推一条。
- **可选浮岛桥**：本机浮岛（FloatIsle）任务面板桥接在 `lib/floatisle.js`，与通知链路互相独立。

## 安装

前提：宿主 DSH 版本 `>= 0.1.7-rc.1`（见 `package.json` 的 `dsh.engines.dsh`）。

推荐在 DSH 界面装：**设置 → 插件** 里安装 / 启用本插件，按提示重启。

手工装法（在 profile 目录，如 `~/.dsh/profiles/desktop`）：

```powershell
# 1) profile/package.json 的 dependencies 加依赖、dsh.profile.bundles 加 "dsh-task-notify"
#    github: 规格跟 main（需要本机能用 https 访问 GitHub；走 ssh 的机器先配 ssh key 或）
#    git config --global url."https://github.com/".insteadOf "git+ssh://git@github.com/"
pnpm add github:bansheng2000/dsh-task-notify

# 2) 或按 tarball 固定版本（不碰 git，不需要凭据）：
# 依赖里写 https://codeload.github.com/bansheng2000/dsh-task-notify/tar.gz/refs/tags/<tag>

# 3) 装完重启 DSH
```

DSH 自带的 pnpm 需要 `$env:ELECTRON_RUN_AS_NODE = "1"` 再调内置的 `pnpm.mjs`；pnpm 装进 profile 的是真实拷贝，改了仓库代码要重装才生效。

## 配置

**设置 → 插件 → 已安装 → dsh-task-notify → 行配置** 就是本插件自带的设置卡片，改完立即生效、不用重启。配置也落在 loader 条目 `task-notify` 的 `config.rules` 下（默认值见 `cordis.patch.yml`）：

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `statuses.*` | 全 `true` | 七种结束原因逐项开关 |
| `notifyQuestions` | `true` | 待答问题也推 |
| `skipSubagents` | `true` | 子代理轮次不推 |
| `format` | `plain` | `plain` / `markdown` |
| `onlyWorkspaces` | `[]` | 只推这些工作区，空 = 全部 |
| `autoContinueGraceMs` | `60000` | 异常结束判定前等待，0 = 立即推 |
| `skipWhenWatching` / `afkAfterMs` | `true` / `60000` | 在看就不推的判定窗口 |
| `fields.title/workspace/reason/brief/sessionId/time` | 前四项含 `brief` 开，后两项关 | 正文带哪些字段 |
| `desktopNotice` / `nativeToast` / `noticeSticky` / `titleBadge` | 全 `true` | 桌面气泡、宿主原生 Toast、气泡常驻、标签页未读 |
| `sound` / `soundUrl` | `beep` / `""` | 提示音及自定义音源地址 |
| `deliveryRecipients` | `[]` | 收件账号 `{appProfile, userOpenId}` 列表；在设置卡片勾选，空 = 不发送，不回退本人 |

排障看 `GET /_task-notify/status`（计数、最近一条、账本路径）与 `~/.dsh/task-notify/ledger.jsonl`（只记结构化字段，不含正文；路径可用 `TASK_NOTIFY_LEDGER` 改）。

## 依赖

- **`lark-cli`**（飞书官方 CLI，随 DSH 的 `@deepseek-ai/dsh-feishu` 一起提供）：查找顺序为 `TASK_NOTIFY_LARK_CLI` 环境变量 → `PATH` 上的 `lark-cli` → `<home>/.dsh/profiles/desktop/node_modules/@larksuite/cli/bin/lark-cli.exe`。
- **飞书应用凭据**：本插件不保存任何密钥。按 DSH 飞书插件 / `lark-cli auth` 的流程授权一次；用 `lark-cli auth status` 与 `lark-cli whoami --as bot` 确认 bot 身份 `ready`，并在设置卡片里勾选要收通知的已登录账号（`userOpenId`）。
- 其余环境变量（仅排障用）：`TASK_NOTIFY_FLOATISLE_LOG`、`TASK_NOTIFY_JUMP_PUSH`、`TASK_NOTIFY_NO_NATIVE` 等，留空即默认。

## 通知长什么样

```
✅ 任务完成 | task-notify | 通知插件对接飞书
工作区: default-workspace

❌ 任务失败 | task-notify | 修复登录超时
工作区: default-workspace
原因: timeout after 30000ms

❓ 需要你选择 | task-notify | 文案微调
工作区: default-workspace
问题: 用哪个文案？
  - 简洁版
  - 详细版
```

首行第三段是会话标题：优先用 `session/title`，没有标题才退回工作区名。失败 / 取消会补一行「原因」；`fields` 打开对应项才带「内容」（本轮最后一条回复首句，本地截取、不调模型）、「会话」、「时间」。

## 验证

```powershell
# 插件自检（不依赖 DSH 宿主，在仓库目录跑）
node test/selftest.mjs     # 服务端
node test/client.mjs       # 设置卡片

# 插件已挂载：应返回 200 与计数
curl http://127.0.0.1:<DSH Web 端口>/_task-notify/status

# 设置桥在：404 = 服务端没挂上
curl http://127.0.0.1:<DSH Web 端口>/api/dsh-task-notify-settings/describe
```

## 已知限制 / 未验证项

- 桌面提醒（气泡、提示音、未读标记）只在 DSH Web 页面开着时有效；页面关掉就只剩飞书推送。
- Windows 通知气泡的授权与系统「专注助手 / 通知开关」的兼容性只在本机验证过，其他环境未验证。
- 屏幕阅读器播报、真浏览器键盘 Tab 走查未实测。
- 投递以 `lark-cli` 接口接受为准，不等于飞书客户端一定已读或已展示。
- 配置里的旧字段（`targets` / `workspaces`）会被忽略并在写回时丢弃，不再生效。
