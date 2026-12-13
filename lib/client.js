// dsh-task-notify — 设置卡片（免构建，直接注入宿主 ModuleLoader）
//
// 挂载点：侧栏 插件 → 已安装 → dsh-task-notify → 行配置。
// key 规则见 ui-plugin-manager 的 rowConfigKey：<包名>#<patch 里声明的行 id>。
// 所有改动经桥写回配置存储，插件的 config 对象随之更新，落盘即生效、不用重启。
window.__ModuleLoader__.load({
  id: "dsh-task-notify",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;

    const { useCallback, useEffect, useState } = require("react");
    const { jsx } = require("react/jsx-runtime");

    const BRIDGE = "/api/dsh-task-notify-settings";
    const NS = "task-notify";
    const STATUS_ROWS = [
      ["completed", "完成"],
      ["error", "失败"],
      ["aborted", "取消"],
      ["blocked", "被拦截"],
      ["max-tokens", "超长中断"],
      ["interrupted", "中断"],
      ["forked", "已分叉"],
    ];

    /**
     * 桥调用。fetch / JSON.parse 抛出的异常在这里一律折成 {ok:false,message}：
     * 原来直接往上抛，调用方的 catch 接不到，界面表现就是「点了没反应」。
     */
    /** 桥最多等这么久。没有它，桥卡住时按钮上的 busy 会永远转（M5）。 */
    const BRIDGE_TIMEOUT_MS = 20_000;

    /** 老渲染进程没有 AbortSignal.timeout 时退回无信号（fetch 行为与改动前一致）。 */
    function bridgeSignal() {
      return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(BRIDGE_TIMEOUT_MS)
        : undefined;
    }

    async function bridgeCall(path, method, body) {
      try {
        const response = await fetch(BRIDGE + path, body === undefined
          ? { method, signal: bridgeSignal() }
          : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: bridgeSignal() });
        if (response.status === 404) return { ok: false, code: "bridge-missing", message: "桥未注册 —— 插件服务端没跑起来？" };
        const text = await response.text();
        try {
          return JSON.parse(text);
        } catch {
          return {
            ok: false,
            code: "bridge-unreadable",
            message: "设置桥返回 HTTP " + response.status + " 而不是 JSON：" + text.slice(0, 120),
          };
        }
      } catch (error) {
        const name = String(error?.name ?? "");
        if (name === "TimeoutError" || name === "AbortError") {
          return { ok: false, code: "bridge-timeout", message: "设置桥 " + Math.round(BRIDGE_TIMEOUT_MS / 1000) + " 秒没应答（超时，别反复重试）" };
        }
        return { ok: false, code: "bridge-unreachable", message: "连不上设置桥：" + String(error?.message ?? error) };
      }
    }

    const bridgeGet = (path) => bridgeCall(path, "GET");
    const bridgePost = (path, body) => bridgeCall(path, "POST", body);

    /**
     * 打「根路径」上的浮岛桥路由（/_task-notify/*）。注意不能用 bridgePost ——
     * 那个会拼上 BRIDGE 前缀（/api/dsh-task-notify-settings），跑到设置桥上去了。
     * 装没装浮岛都可能 404，失败一律静默。
     */
    async function islandPost(path, body) {
      try {
        const response = await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: bridgeSignal(),
        });
        if (!response.ok) return { ok: false, code: "island-http-" + response.status };
        return await response.json();
      } catch (error) {
        return { ok: false, code: "island-unreachable", message: String(error?.message ?? error) };
      }
    }

    /** 正文里可选带的字段；与服务端 FIELD_DEFAULTS 一致（缺省不带的就是 false）。 */
    const FIELD_ROWS = [
      ["title", "会话标题"],
      ["workspace", "工作区"],
      ["reason", "原因"],
      ["brief", "答复首句"],
      ["sessionId", "会话 id"],
      ["time", "时间"],
    ];
    // 渲染进程 import 不到宿主的 lib/index.js，所以这里只能有一份镜像；
    // 只是 describe 没给出该字段时的兜底 —— 权威值永远以 describe 的 config.fields 为准。
    const FIELD_DEFAULTS = { title: true, workspace: true, reason: true, brief: true, sessionId: false, time: false };

    /** 工作区勾选项标签：目录名（· 工作区标题）（跑过几次）。没次数就不写括号。 */
    function wsLabel(item) {
      const title = typeof item.title === "string" && item.title !== "" && item.title !== item.name ? " · " + item.title : "";
      const count = Number(item.count) > 0 ? "（" + Number(item.count) + " 次）" : "";
      return item.name + title + count;
    }

    // 方向 A：语义 token + 5 分区。颜色只走 --tn-*，浅深两套由
    // @media (prefers-color-scheme:dark) 切换，不引 JS 主题、不引外部资源。
    // token 取值与实测对比度见「界面」03-design-token表.md / wcag-contrast.py。
    const CSS = [
      ":root{",
      "--tn-font:-apple-system,'Segoe UI',system-ui,sans-serif;",
      "--tn-canvas:#F5F6F8;--tn-surface:#FFFFFF;--tn-surface-2:#F0F1F4;",
      "--tn-text:#1D1D1F;--tn-text-2:#4A4A52;--tn-text-3:#6E6E76;",
      "--tn-border:#C7C7CC;--tn-border-2:#8E8E93;",
      "--tn-accent:#0062CC;--tn-accent-fg:#FFFFFF;",
      "--tn-success:#1A7F37;--tn-error:#B3261E;",
      "--tn-warn-fg:#7A4E00;--tn-warn-bg:#FFF4E5;--tn-warn-bd:#F0A500;--tn-focus:#0062CC;",
      "--tn-space-1:4px;--tn-space-2:8px;--tn-space-3:12px;--tn-space-4:16px;--tn-space-6:24px;",
      "--tn-fs-title:15px;--tn-fs-section:13px;--tn-fs-label:12px;--tn-fs-body:13px;--tn-fs-hint:12px;--tn-fs-mono:11px;",
      "--tn-radius-sm:6px;--tn-radius-md:8px;--tn-radius-lg:12px;--tn-border-w:1px;--tn-focus-w:2px;",
      "--tn-shadow-1:0 1px 3px rgba(0,0,0,.12);--tn-motion-fast:120ms ease;",
      "}",
      "@media (prefers-color-scheme:dark){:root{",
      "--tn-canvas:#000000;--tn-surface:#1C1C1E;--tn-surface-2:#2C2C2E;",
      "--tn-text:#F5F5F7;--tn-text-2:#C7C7CC;--tn-text-3:#9A9AA2;",
      "--tn-border:#48484A;--tn-border-2:#747478;",
      "--tn-accent:#4D9BFF;--tn-accent-fg:#0A0A0A;",
      "--tn-success:#4ADE80;--tn-error:#FF6B6B;",
      "--tn-warn-fg:#FFD966;--tn-warn-bg:#3A2E00;--tn-warn-bd:#B8860B;--tn-focus:#4D9BFF;",
      "--tn-shadow-1:0 1px 3px rgba(0,0,0,.5);",
      "}}",
      ".tn-card{font-family:var(--tn-font);color:var(--tn-text);background:var(--tn-surface);border:var(--tn-border-w) solid var(--tn-border);border-radius:var(--tn-radius-lg);padding:var(--tn-space-4);display:flex;flex-direction:column;gap:var(--tn-space-3);min-width:0}",
      ".tn-section{display:flex;flex-direction:column;gap:var(--tn-space-3);padding:var(--tn-space-4);border:var(--tn-border-w) solid var(--tn-border);border-radius:var(--tn-radius-lg);background:var(--tn-surface);min-width:0}",
      ".tn-sectionHead{display:flex;flex-direction:column;gap:var(--tn-space-1)}",
      ".tn-title{font-size:var(--tn-fs-title);font-weight:700;color:var(--tn-text)}",
      ".tn-hint{font-size:var(--tn-fs-hint);color:var(--tn-text-3);line-height:1.5}",
      ".tn-row{display:flex;flex-direction:column;gap:var(--tn-space-2)}",
      ".tn-label{font-size:var(--tn-fs-label);font-weight:600;color:var(--tn-text-2)}",
      ".tn-subTitle{font-size:var(--tn-fs-label);font-weight:600;color:var(--tn-text-2)}",
      ".tn-checks{display:flex;flex-wrap:wrap;gap:var(--tn-space-2) var(--tn-space-4)}",
      ".tn-check{display:inline-flex;align-items:center;gap:var(--tn-space-1);font-size:var(--tn-fs-body);color:var(--tn-text);cursor:pointer}",
      ".tn-check input[type=checkbox]{width:15px;height:15px;accent-color:var(--tn-accent);cursor:pointer}",
      ".tn-input{padding:6px 9px;border-radius:var(--tn-radius-md);border:var(--tn-border-w) solid var(--tn-border-2);background:var(--tn-surface-2);color:var(--tn-text);font-size:var(--tn-fs-body);font-family:inherit;min-width:0}",
      ".tn-input::placeholder{color:var(--tn-text-3);opacity:1}",
      ".tn-input:hover{border-color:var(--tn-accent)}",
      ".tn-input:focus{outline:var(--tn-focus-w) solid var(--tn-focus);outline-offset:1px;border-color:var(--tn-accent)}",
      ".tn-input:focus-visible{outline:var(--tn-focus-w) solid var(--tn-focus);outline-offset:1px;border-color:var(--tn-accent)}",
      ".tn-textarea{min-height:70px;resize:vertical;line-height:1.6}",
      ".tn-field{display:flex;flex-direction:column;gap:2px;font-size:var(--tn-fs-label);font-weight:600;color:var(--tn-text-2);min-width:0}",
      ".tn-field .tn-input{width:100%}",
      ".tn-item{display:flex;flex-direction:column;gap:var(--tn-space-2);padding:var(--tn-space-3);border-radius:var(--tn-radius-md);border:var(--tn-border-w) solid var(--tn-border);background:var(--tn-surface-2)}",
      ".tn-itemTop{display:flex;align-items:flex-end;gap:var(--tn-space-2);flex-wrap:wrap}",
      ".tn-itemTop>input[type=checkbox]{flex:0 0 auto;align-self:center}",
      ".tn-itemTop>select{flex:0 1 92px;min-width:76px}",
      ".tn-itemTop>.tn-field{flex:1 1 120px}",
      ".tn-itemBottom{display:flex;justify-content:flex-end;gap:var(--tn-space-2);flex-wrap:wrap}",
      ".tn-actions{display:flex;align-items:center;gap:var(--tn-space-2);flex-wrap:wrap}",
      ".tn-btn{padding:6px 14px;border-radius:var(--tn-radius-md);border:var(--tn-border-w) solid var(--tn-border-2);background:transparent;color:var(--tn-text);font-size:var(--tn-fs-body);cursor:pointer;font-family:inherit;transition:background var(--tn-motion-fast)}",
      ".tn-btn:hover{background:var(--tn-surface-2)}",
      ".tn-btn:focus{outline:var(--tn-focus-w) solid var(--tn-focus);outline-offset:1px}",
      ".tn-btn:focus-visible{outline:var(--tn-focus-w) solid var(--tn-focus);outline-offset:1px}",
      ".tn-btnPrimary{background:var(--tn-accent);border-color:var(--tn-accent);color:var(--tn-accent-fg)}",
      ".tn-btnPrimary:hover{background:var(--tn-accent);filter:brightness(.92)}",
      ".tn-btn:disabled{opacity:.5;cursor:not-allowed}",
      ".tn-status{font-size:var(--tn-fs-mono);color:var(--tn-text-2);font-family:ui-monospace,monospace;white-space:pre-wrap;word-break:break-all}",
      ".tn-err{color:var(--tn-error);font-weight:600;line-height:1.5}",
      ".tn-err::before{content:'! '}",
      ".tn-warn{font-size:var(--tn-fs-hint);padding:var(--tn-space-2) var(--tn-space-3);border-radius:var(--tn-radius-md);background:var(--tn-warn-bg);border-left:3px solid var(--tn-warn-bd);color:var(--tn-warn-fg);line-height:1.5}",
      ".tn-details{min-width:0}",
      ".tn-summary{display:flex;align-items:center;justify-content:space-between;gap:var(--tn-space-2);min-height:44px;padding:var(--tn-space-2) var(--tn-space-3);border-radius:var(--tn-radius-md);font-size:var(--tn-fs-section);font-weight:600;color:var(--tn-text);cursor:pointer;list-style:none}",
      ".tn-summary::-webkit-details-marker{display:none}",
      ".tn-summary::marker{content:''}",
      ".tn-summary:hover{background:var(--tn-surface-2)}",
      ".tn-summary:focus{outline:var(--tn-focus-w) solid var(--tn-focus);outline-offset:1px}",
      ".tn-summary:focus-visible{outline:var(--tn-focus-w) solid var(--tn-focus);outline-offset:1px}",
      ".tn-summaryTitle::before{content:'\\25B8 ';color:var(--tn-text-2)}",
      ".tn-details[open]>.tn-summary{background:var(--tn-surface-2)}",
      ".tn-details[open]>.tn-summary .tn-summaryTitle::before{content:'\\25BE '}",
      ".tn-badge{font-size:var(--tn-fs-label);font-weight:400;color:var(--tn-text-2);background:var(--tn-surface);border:var(--tn-border-w) solid var(--tn-border);border-radius:var(--tn-radius-sm);padding:2px 6px;white-space:nowrap}",
      ".tn-detailsBody{display:flex;flex-direction:column;gap:var(--tn-space-3);padding:var(--tn-space-2) 0 0}",
      ".tn-foot{display:flex;flex-direction:column;gap:var(--tn-space-2);padding-top:var(--tn-space-3);border-top:var(--tn-border-w) solid var(--tn-border)}",
      ".tn-off{opacity:.5}",
      "@media (prefers-reduced-motion:reduce){.tn-card *{transition:none!important;animation:none!important}}"
    ].join("\n");

    function injectCss() {
      if (document.getElementById("dsh-task-notify-css")) return;
      const el = document.createElement("style");
      el.id = "dsh-task-notify-css";
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    /** workspaces 在卡片里存成一行一条：名称=channel|botId|targetId。 */
    function parseWorkspaces(text) {
      const out = {};
      for (const raw of String(text ?? "").split(String.fromCharCode(10))) {
        const line = raw.trim();
        if (line === "") continue;
        const cut = line.indexOf("=");
        if (cut <= 0) continue;
        const name = line.slice(0, cut).trim();
        const parts = line.slice(cut + 1).split("|").map((part) => part.trim());
        if (name !== "" && parts.length >= 3) {
          out[name] = [{ channel: parts[0], botId: parts[1], targetId: parts[2] }];
        }
      }
      return out;
    }

    /** 显示用：优先第一条启用的，否则第一条。停用的目标仍在配置里，只是不显示。 */
    function displayTarget(list) {
      if (!Array.isArray(list)) return null;
      return list.find((row) => row && row.enabled !== false) ?? list[0] ?? null;
    }

    /**
     * 保存时按行合并，不做整块覆盖：文本里那一行还是显示值（用户没动它）→ 把原数组原样留下，
     * 同一工作区的第 2..N 条目标与 enabled:false 才不会因为「打开卡片点一下保存」就消失。
     * 行被改写或新增 → 按文本写一条（文本语法只放得下一条）；文本里删掉的行 = 用户要删这条规则。
     */
    function mergeWorkspaces(before, parsed) {
      const out = {};
      const old = before && typeof before === "object" ? before : {};
      for (const [name, list] of Object.entries(parsed)) {
        const prev = Array.isArray(old[name]) ? old[name] : null;
        const shown = displayTarget(prev);
        const want = list[0] ?? null;
        const same = prev !== null && shown !== null && want !== null
          && shown.channel === want.channel && shown.botId === want.botId && shown.targetId === want.targetId;
        out[name] = same ? prev : list;
      }
      return out;
    }

    function formatWorkspaces(workspaces) {
      if (!workspaces || typeof workspaces !== "object") return "";
      return Object.entries(workspaces)
        .map(([name, list]) => {
          const first = displayTarget(list);
          if (first === null) return null;
          return name + "=" + (first.channel ?? "feishu") + "|" + (first.botId ?? "") + "|" + (first.targetId ?? "");
        })
        .filter((line) => line !== null)
        .join(String.fromCharCode(10));
    }

    function NotifyCard() {
      const [value, setValue] = useState(null);
      const [error, setError] = useState(null);
      const [note, setNote] = useState(null);
      const [busy, setBusy] = useState(false);
      const [wsText, setWsText] = useState(null);
      const [picked, setPicked] = useState(null);
      // 浏览器通知权限（null = 还没问过）。放在最后，别动前面 useState 的顺序：
      // 自检按声明顺序喂种子值。
      const [permission, setPermission] = useState(null);

      useEffect(() => {
        injectCss();
      }, []);

      const refresh = useCallback(async () => {
        try {
          const described = await bridgeGet("/describe");
          if (described.ok && described.value) {
            setValue(described.value);
            setError(null);
          } else {
            setError(described.message ?? "读取配置失败");
          }
        } catch (error) {
          setError(String(error.message ?? error));
        }
      }, []);

      useEffect(() => {
        void refresh();
      }, [refresh]);

      useEffect(() => {
        if (value && wsText === null) setWsText(formatWorkspaces(value.config.workspaces));
      }, [value, wsText]);

      /** 一次改若干配置项；describe 回来的 config 才是权威值，直接替换本地 state。 */
      const patch = useCallback(async (ops) => {
        setBusy(true);
        setError(null);
        const result = await bridgePost("/mutate", { ns: NS, ops });
        setBusy(false);
        if (result.ok && result.value) {
          setValue(result.value);
          setNote(null);
        } else {
          setError(result.message ?? "保存失败");
        }
      }, []);

      const setRule = useCallback((key, next) => {
        void patch([{ op: "set", path: ["rules", key], value: next }]);
      }, [patch]);

      /** 配置面兜底：宿主给的可能是 {config} 也可能是裸 rules，缺了不能直接取 .targets。 */
      const ruleRows = useCallback(() => {
        const rules = (value && (value.config ?? value.rules)) ?? {};
        return Array.isArray(rules.targets) ? rules.targets : [];
      }, [value]);

      /** 点击兜底：回调里抛出的任何错都要变成红字 —— 静默无反应是最难查的 bug。 */
      const safely = useCallback((run) => () => {
        try {
          const result = run();
          if (result && typeof result.catch === "function") {
            result.catch((error) => setError(String(error?.message ?? error)));
          }
        } catch (error) {
          setError(String(error?.message ?? error));
        }
      }, []);

      const setTarget = useCallback((index, field, next) => {
        const list = ruleRows().map((row, i) => (i === index ? Object.assign({}, row, { [field]: next }) : row));
        void patch([{ op: "set", path: ["rules", "targets"], value: list }]);
      }, [patch, ruleRows]);

      const addTarget = useCallback((account) => {
        const list = [...ruleRows()];
        list.push({ enabled: true, channel: account.channel, botId: account.botId, targetId: "" });
        void patch([{ op: "set", path: ["rules", "targets"], value: list }]);
      }, [patch, ruleRows]);

      const removeTarget = useCallback((index) => {
        const list = ruleRows().filter((row, i) => i !== index);
        void patch([{ op: "set", path: ["rules", "targets"], value: list }]);
      }, [patch, ruleRows]);

      /** 从飞书拉本 bot 能发进去的会话，省得手抄 oc_... 会话 id。 */
      const pickTargets = useCallback(async (index, botId) => {
        setPicked(null);
        setError(null);
        // 空 botId 原来直接 return，点下去什么都不发生 —— 新装机器上这正是「点了没反应」。
        if (String(botId).trim() === "") {
          setError("先填这一行的 botId：点上面的「+ 渠道 · …」按钮会自动填上。");
          return;
        }
        const result = await bridgePost("/targets", { botId: String(botId).trim() });
        if (result.ok && result.value) setPicked({ index, options: result.value.targets ?? [] });
        else setError(result.message ?? "读取收件目标失败");
      }, []);

      const sendTest = useCallback(async () => {
        setBusy(true);
        setError(null);
        try {
          const result = await bridgePost("/test", {});
          const sent = result.ok && result.value && result.value.sent === true;
          const code = result.value && result.value.code ? result.value.code : result.message;
          setNote(sent ? "测试通知已交给通道（不代表已送达）。" : "没发出去：" + (code ?? "未知原因"));
        } finally {
          // 桥超时 / 返回非 JSON / 代码抛错，任何一条路径都要放掉 busy，按钮不能永远转。
          setBusy(false);
        }
      }, []);

      /** 浏览器通知权限只能在用户手势里问，所以挂在按钮上。 */
      const askPermission = useCallback(() => {
        if (typeof Notification !== "function") {
          setError("这个浏览器不支持系统通知（或宿主不是 Web GUI）。");
          return;
        }
        try {
          const result = Notification.requestPermission((state) => setPermission(state));
          if (result && typeof result.then === "function") {
            void result.then((state) => {
              setPermission(state);
              if (state !== "granted") setError("浏览器没给通知权限：在地址栏左侧的站点设置里允许「通知」，再点一次。");
            });
          }
        } catch (error) {
          setError(String(error?.message ?? error));
        }
      }, []);

      /**
       * 「试一下桌面提醒」：本地连发三条预览（完成 / 失败 / 需要选择），间隔 0.9 秒。
       * 纯前端合成，不等真任务结束、也不依赖宿主版本 —— 就想看看三种提示长什么样。
       */
      const testAlert = useCallback(() => {
        const rules = (value && (value.config ?? value.rules)) ?? {};
        const sticky = rules.noticeSticky !== false;
        PREVIEW_ALERTS.forEach((one, index) => {
          setTimeout(() => {
            // 页内先冒一条：系统气泡拿不到权限或被 Windows 拦掉时，至少这个看得见。
            pageToast({ label: one.label, title: one.title, brief: one.brief, kind: one.key });
            try {
              if (typeof Notification === "function" && Notification.permission === "granted") {
                new Notification(one.label, {
                  body: one.title + " · " + one.brief,
                  tag: "dsh-task-notify:preview:" + one.key,
                  silent: true,
                  requireInteraction: sticky,
                });
              }
            } catch { /* 忽略：系统通知发不出去就只留页内那条 */ }
          }, index * 900);
        });
        playSound(rules.sound ?? "beep", rules.soundUrl ?? "");
        setNote("三条预览依次弹出（页内 + 系统气泡）：✅ 完成 → ❌ 失败 → ❓ 需要选择（每条隔 0.9 秒）");
      }, [askPermission, value]);

      const saveWorkspaces = useCallback(() => {
        // wsText 还没从 describe 填上时，空文本会解析成 {} 并把工作区规则整块清空。
        if (wsText === null) {
          setError("还没读到配置，先点「刷新」再保存（免得把工作区规则清空）。");
          return;
        }
        const rules = (value && (value.config ?? value.rules)) ?? {};
        void patch([{ op: "set", path: ["rules", "workspaces"], value: mergeWorkspaces(rules.workspaces, parseWorkspaces(wsText)) }]);
      }, [patch, value, wsText]);

      if (value === null) {
        return jsx("div", { className: "tn-card", children: error ?? "加载中…" });
      }

      const config = value.config ?? {};
      const accounts = Array.isArray(value.accounts) ? value.accounts : [];
      const channels = Array.isArray(value.channels) ? value.channels : [];
      const targets = Array.isArray(config.targets) ? config.targets : [];
      const statuses = config.statuses ?? {};
      const fields = config.fields ?? {};
      const only = Array.isArray(config.onlyWorkspaces) ? config.onlyWorkspaces : [];
      const graceMs = typeof config.autoContinueGraceMs === "number" ? config.autoContinueGraceMs : 60000;
    const afkMs = typeof config.afkAfterMs === "number" ? config.afkAfterMs : 120000;
      const observed = Array.isArray(value.observed) ? value.observed : [];
      const sound = typeof config.sound === "string" && config.sound !== "" ? config.sound : "beep";
      const permissionNow = permission ?? (typeof Notification === "function" ? Notification.permission : "unsupported");
      const permissionText = permissionNow === "granted"
        ? "浏览器已允许通知"
        : permissionNow === "denied"
          ? "浏览器已拒绝通知（去站点设置里改）"
          : permissionNow === "unsupported"
            ? "这个环境不支持系统通知"
            : "还没允许通知";

      const check = (key, label, checked, onChange) =>
        jsx("label", { key: key, className: "tn-check", children: [
          jsx("input", { type: "checkbox", checked: checked === true, onChange }),
          jsx("span", { children: label }),
        ] });

      const transport = value.transport ?? {};
      const online = accounts.length === 0
        ? jsx("div", {
            className: "tn-warn",
            children: transport.ok === false
              ? "飞书通道不可用：" + (transport.message || "lark-cli 缺失或未授权")
                + "。去 设置 → 插件 → 飞书 连上账号，再回来加收件目标。"
              : "飞书通道已就绪，但上报不了账户；点「刷新」重试。",
          })
        : null;

      const targetRows = targets.map((row, index) => {
        const botId = row.botId ?? "";
        const options = picked !== null && picked.index === index ? picked.options : [];
        let picker = null;
        if (options.length > 0) {
          picker = jsx("select", {
            key: "pick",
            className: "tn-input",
            defaultValue: "",
            onChange: (event) => {
              if (event.target.value !== "") setTarget(index, "targetId", event.target.value);
              setPicked(null);
            },
            children: [jsx("option", { key: "none", value: "", children: "— 选一个会话 —" })].concat(
              options.map((option) => jsx("option", {
                key: option.targetId,
                value: option.targetId,
                children: (option.name ?? option.targetId) + " · " + option.targetId,
              })),
            ),
          });
        } else if (picked !== null && picked.index === index) {
          // 空列表必须说出下一步，否则「点了没反应」：飞书侧没有本 bot 能发进去的会话。
          picker = jsx("div", {
            key: "pick-empty",
            className: "tn-warn",
            children: "飞书里没有本 bot 能发进去的会话。先在飞书里和 DSH 机器人发一条消息（或把它拉进目标群），再回来点这里。",
          });
        }
        // key 用内容而不是下标：删掉中间一行后 React 不会拿旧行的内部状态（下拉选择态）去填新行。
        const rowKey = "tgt-" + row.channel + "-" + botId + "-" + (row.targetId ?? "") + "-" + index;
        return jsx("div", { key: rowKey, className: row.enabled === false ? "tn-item tn-off" : "tn-item", children: [
          // 第一行：勾选 + 渠道 + botId + targetId（各控件明确 flex basis，窄卡片换行有序）
          jsx("div", { className: "tn-itemTop", children: [
            jsx("input", {
              type: "checkbox",
              checked: row.enabled !== false,
              title: "启用这个收件目标",
              onChange: (event) => setTarget(index, "enabled", event.target.checked),
            }),
            jsx("select", {
              className: "tn-input",
              value: row.channel ?? "feishu",
              onChange: (event) => setTarget(index, "channel", event.target.value),
              children: channels.length === 0
                ? [jsx("option", { key: "cur", value: row.channel ?? "feishu", children: row.channel ?? "feishu" })]
                : channels.map((item) => jsx("option", {
                    key: item.channel,
                    value: item.channel,
                    children: item.channel + "（" + item.accounts + "）",
                  })),
            }),
            jsx("label", { className: "tn-field", children: [
              jsx("span", { children: "botId" }),
              jsx("input", {
                className: "tn-input",
                list: "tn-botids",
                placeholder: "机器人 id",
                value: botId,
                onChange: (event) => setTarget(index, "botId", event.target.value),
              }),
            ] }),
            jsx("label", { className: "tn-field", children: [
              jsx("span", { children: "targetId" }),
              jsx("input", {
                className: "tn-input",
                placeholder: "收件人 id",
                value: row.targetId ?? "",
                onChange: (event) => setTarget(index, "targetId", event.target.value),
              }),
            ] }),
          ] }),
          // 第二行：选收件人 + 删除（右对齐）
          jsx("div", { className: "tn-itemBottom", children: [
            jsx("button", {
              type: "button",
              className: "tn-btn",
              onClick: safely(() => pickTargets(index, botId)),
              children: "选收件人",
            }),
            jsx("button", {
              type: "button",
              className: "tn-btn",
              title: "删除这个收件目标",
              onClick: safely(() => removeTarget(index)),
              children: "删除",
            }),
          ] }),
          picker,
        ] });
      });

      // 折叠分区徽标口径（04-布局重组方案.md 的分节表）
      const statusOn = STATUS_ROWS.filter(([kind]) => statuses[kind] !== false).length;
      const rulesOn = [
        config.skipSubagents !== false,
        config.notifyQuestions !== false,
        config.skipWhenWatching !== false,
        afkMs > 0,
        graceMs > 0,
        (config.format ?? "plain") !== "plain",
      ].filter(Boolean).length;
      const desktopOn = [
        config.desktopNotice !== false,
        config.titleBadge !== false,
        config.noticeSticky !== false,
        sound !== "none",
      ].filter(Boolean).length;
      const fieldsOn = FIELD_ROWS.filter(([key]) =>
        fields[key] === undefined ? FIELD_DEFAULTS[key] : fields[key] !== false).length;
      const liveTargets = targets.filter((row) => row && row.enabled !== false && row.botId && row.targetId).length;

      return jsx("div", { className: "tn-card", children: [
        jsx("datalist", {
          key: "bots",
          id: "tn-botids",
          children: accounts.map((account) => jsx("option", { key: account.botId, value: account.botId })),
        }),

        // ① 概览与状态（常驻）
        jsx("section", { key: "overview", className: "tn-section", children: [
          jsx("div", { className: "tn-sectionHead", children: [
            jsx("div", { className: "tn-title", children: "任务完成通知" }),
            jsx("div", { className: "tn-hint", children: "任意工作区的会话一轮结束时推一条；改动即时生效，不用重启。" }),
          ] }),
          online,
          check("enabled", "启用通知", config.enabled, (event) => setRule("enabled", event.target.checked)),
        ] }),

        // ② 发送时机（details，默认 open）
        jsx("details", { key: "timing", className: "tn-details", open: true, children: [
          jsx("summary", { className: "tn-summary", children: [
            jsx("span", { className: "tn-summaryTitle", children: "发送时机" }),
            jsx("span", { className: "tn-badge", children: statusOn + "/7 状态 · " + rulesOn + " 项规则" }),
          ] }),
          jsx("div", { className: "tn-detailsBody", children: [
            jsx("div", { key: "statuses", className: "tn-row", children: [
              jsx("div", { className: "tn-subTitle", children: "推送哪些状态" }),
              jsx("div", { className: "tn-checks", children: STATUS_ROWS.map(([kind, label]) =>
                check(kind, label, statuses[kind] !== false, (event) => {
                  const next = Object.assign({}, statuses);
                  next[kind] = event.target.checked;
                  void patch([{ op: "set", path: ["rules", "statuses"], value: next }]);
                })) }),
            ] }),
            jsx("div", { key: "misc", className: "tn-row", children: [
              jsx("div", { className: "tn-subTitle", children: "其他规则" }),
              jsx("div", { className: "tn-checks", children: [
                check("subagents", "跳过子代理", config.skipSubagents !== false, (event) => setRule("skipSubagents", event.target.checked)),
                check("questions", "会话要你选择时也提示", config.notifyQuestions !== false, (event) => setRule("notifyQuestions", event.target.checked)),
                check("watching", "我在看这个会话时不推", config.skipWhenWatching !== false, (event) => setRule("skipWhenWatching", event.target.checked)),
                jsx("label", { key: "afk", className: "tn-check", children: [
                  jsx("span", { children: "无操作" }),
                  jsx("input", {
                    className: "tn-input",
                    type: "number",
                    min: 0,
                    step: 10,
                    title: "秒；超过这么久没动鼠标键盘，就当作人不在、照常推",
                    value: String(Math.round(afkMs / 1000)),
                    onChange: (event) => setRule("afkAfterMs", Math.max(0, Number(event.target.value) || 0) * 1000),
                  }),
                  jsx("span", { children: "秒算离开" }),
                ] }),
                jsx("label", { key: "grace", className: "tn-check", children: [
                  jsx("span", { children: "中断/失败先等" }),
                  jsx("input", {
                    className: "tn-input",
                    type: "number",
                    min: 0,
                    step: 5,
                    title: "秒；0 = 立即推",
                    value: String(Math.round(graceMs / 1000)),
                    onChange: (event) => setRule("autoContinueGraceMs", Math.max(0, Number(event.target.value) || 0) * 1000),
                  }),
                  jsx("span", { children: "秒再判定（被 auto-continue 续上就不推）" }),
                ] }),
                jsx("label", { key: "format", className: "tn-check", children: [
                  jsx("span", { children: "格式" }),
                  jsx("select", {
                    className: "tn-input",
                    value: config.format ?? "plain",
                    onChange: (event) => setRule("format", event.target.value),
                    children: ["plain", "markdown"].map((item) => jsx("option", { key: item, value: item, children: item })),
                  }),
                ] }),
              ] }),
            ] }),
          ] }),
        ] }),

        // ③ 桌面提醒（details，默认收起）
        jsx("details", { key: "desktop", className: "tn-details", children: [
          jsx("summary", { className: "tn-summary", children: [
            jsx("span", { className: "tn-summaryTitle", children: "桌面提醒" }),
            jsx("span", { className: "tn-badge", children: desktopOn + " 项已开" }),
          ] }),
          jsx("div", { className: "tn-detailsBody", children: [
            jsx("div", { key: "desktopBody", className: "tn-row", children: [
              jsx("div", { className: "tn-label", children: "桌面上也叫一声（只在打开着这个页面时有效）" }),
              jsx("div", { className: "tn-checks", children: [
                check("desktopNotice", "系统通知（点一下跳到那条会话）", config.desktopNotice !== false, (event) => setRule("desktopNotice", event.target.checked)),
                check("titleBadge", "标签页未读标记", config.titleBadge !== false, (event) => setRule("titleBadge", event.target.checked)),
                check("noticeSticky", "气泡常驻（不点不消失）", config.noticeSticky !== false, (event) => setRule("noticeSticky", event.target.checked)),
                jsx("label", { key: "sound", className: "tn-check", children: [
                  jsx("span", { children: "提示音" }),
                  jsx("select", {
                    className: "tn-input",
                    value: sound,
                    onChange: (event) => setRule("sound", event.target.value),
                    children: SOUND_ROWS.map((row) => jsx("option", { key: row[0], value: row[0], children: row[1] })),
                  }),
                ] }),
                jsx("button", {
                  type: "button",
                  className: "tn-btn",
                  title: "按当前设置放一声，不产生通知",
                  onClick: safely(() => playSound(sound, config.soundUrl ?? "")),
                  children: "试听",
                }),
                jsx("button", {
                  key: "testAlert",
                  type: "button",
                  className: "tn-btn",
                  title: "让宿主发一条测试提醒：气泡 + 提示音 + 未读标记",
                  onClick: safely(() => testAlert()),
                  children: "试一下桌面提醒",
                }),
                permissionNow === "granted" || sound === "none" ? null : jsx("button", {
                  key: "perm",
                  type: "button",
                  className: "tn-btn",
                  onClick: safely(() => askPermission()),
                  children: "允许系统通知…",
                }),
                jsx("span", { key: "permState", className: "tn-hint", children: permissionText }),
              ] }),
              sound === "custom"
                ? jsx("label", { key: "soundUrl", className: "tn-field", children: [
                    jsx("span", { children: "自定义音频地址" }),
                    jsx("input", {
                      className: "tn-input",
                      type: "url",
                      placeholder: "音频地址，如 https://…/ding.mp3",
                      value: config.soundUrl ?? "",
                      onChange: (event) => setRule("soundUrl", event.target.value),
                    }),
                  ] })
                : null,
              jsx("div", { className: "tn-hint", children: "系统通知由浏览器弹 Windows 原生气泡：点气泡会回到页面并跳到那条会话；beep/chime 是现场合成的，不用额外文件。页面关着时只有 IM 通知。" }),
            ] }),
          ] }),
        ] }),

        // ④ 通知内容（details，默认收起）
        jsx("details", { key: "fields", className: "tn-details", children: [
          jsx("summary", { className: "tn-summary", children: [
            jsx("span", { className: "tn-summaryTitle", children: "通知内容" }),
            jsx("span", { className: "tn-badge", children: fieldsOn + "/6 字段" }),
          ] }),
          jsx("div", { className: "tn-detailsBody", children: [
            jsx("div", { key: "fieldsBody", className: "tn-row", children: [
              jsx("div", { className: "tn-label", children: "通知里包含" }),
              jsx("div", { className: "tn-checks", children: FIELD_ROWS.map(([key, label]) =>
                check("f-" + key, label, fields[key] === undefined ? FIELD_DEFAULTS[key] : fields[key] !== false, (event) => {
                  const next = Object.assign({}, fields);
                  next[key] = event.target.checked;
                  void patch([{ op: "set", path: ["rules", "fields"], value: next }]);
                })) }),
            ] }),
          ] }),
        ] }),

        // ⑤ 送达（常驻）
        jsx("section", { key: "delivery", className: "tn-section", children: [
          jsx("div", { className: "tn-sectionHead", children: [
            jsx("div", { className: "tn-title", children: "送达" }),
            jsx("span", { className: "tn-badge", children: liveTargets + " 个目标" }),
          ] }),
          jsx("div", { key: "wsPick", className: "tn-row", children: [
            jsx("div", { className: "tn-label", children: "通知哪些工作区" }),
            observed.length === 0
              ? jsx("div", { className: "tn-hint", children: "没读到任何工作区。不勾任何一项 = 全部工作区都通知。" })
              : jsx("div", { className: "tn-checks", children: observed.map((item) =>
                  check("w-" + item.name, wsLabel(item), only.indexOf(item.name) >= 0 || only.indexOf(item.cwd) >= 0, (event) => {
                    const next = event.target.checked
                      ? only.concat([item.name]).filter((one, i, all) => all.indexOf(one) === i)
                      : only.filter((one) => one !== item.name && one !== item.cwd);
                    void patch([{ op: "set", path: ["rules", "onlyWorkspaces"], value: next }]);
                  })) }),
            jsx("div", { className: "tn-hint", children: "这里列的是宿主的全部工作区（括号里是跑完的任务数）。勾中的才发；全部取消勾选=所有工作区都发。" }),
          ] }),
          jsx("div", { key: "targets", className: "tn-row", children: [
            jsx("div", { className: "tn-label", children: "收件目标（渠道 + 账户）" }),
            accounts.length === 0
              ? null
              : jsx("div", { className: "tn-itemTop", children: accounts.map((account) => jsx("button", {
                  key: "add-" + account.botId,
                  type: "button",
                  className: "tn-btn",
                  title: account.botId,
                  onClick: safely(() => addTarget(account)),
                  children: "+ " + account.channel + " · …" + account.botId.slice(-6),
                })) }),
            targetRows.length === 0 && accounts.length > 0
              ? jsx("div", { className: "tn-hint", children: "还没有收件目标 —— 点上面任一在线账户加一条，再点「选收件人」填 targetId。" })
              : null,
            targetRows,
            jsx("div", { className: "tn-hint", children: "每行的勾选框=是否启用这条；botId / targetId 对不上会记 skippedUnbound 并跳过，不报错。改一下即存。" }),
          ] }),
          jsx("div", { key: "ws", className: "tn-row", children: [
            jsx("div", { className: "tn-label", children: "按工作区换收件目标（可选，与上面「通知哪些工作区」无关）" }),
            jsx("textarea", {
              className: "tn-input tn-textarea",
              placeholder: "项目目录名=feishu|cli_...|oc_...",
              value: wsText ?? "",
              onChange: (event) => setWsText(event.target.value),
            }),
            jsx("div", { className: "tn-actions", children: jsx("button", {
              type: "button",
              className: "tn-btn",
              disabled: busy,
              onClick: saveWorkspaces,
              children: "保存工作区规则",
            }) }),
            jsx("div", { className: "tn-hint", children: "一行一条：工作区目录名=channel|botId|targetId。匹配顺序：完整路径 → 目录名 → 上面的默认目标。没改动的行原样保留（同工作区的第 2 条起、停用的目标都不会因为保存而丢）；删掉整行才是删这条规则。" }),
          ] }),
        ] }),

        // 底栏（常驻）
        jsx("div", { key: "foot", className: "tn-foot", children: [
          jsx("div", { key: "actions", className: "tn-actions", children: [
            jsx("button", { type: "button", className: "tn-btn tn-btnPrimary", disabled: busy, onClick: () => void refresh(), children: "刷新" }),
            jsx("button", { type: "button", className: "tn-btn", disabled: busy, onClick: () => void sendTest(), children: busy ? "发送中…" : "发测试通知" }),
            note === null ? null : jsx("span", { key: "note", className: "tn-status", children: note }),
          ] }),
          jsx("div", {
            key: "counts",
            className: "tn-status",
            children: "已推送 "
              + (value.notified ?? 0)
              + " · 未绑定跳过 " + (value.skippedUnbound ?? 0)
              + " · 状态过滤 " + (value.filtered ?? 0)
              + " · 去重 " + (value.deduped ?? 0)
              + " · 失败 " + (value.failed ?? 0),
          }),
          error === null ? null : jsx("div", { key: "error", className: "tn-status tn-err", role: "alert", "aria-live": "polite", children: error }),
        ] }),
      ] });
    }

    /** 插件列表页那一行的摘要文字。 */
    function summaryText(state) {
      const rules = (state && (state.rules ?? state.config?.rules ?? state)) ?? {};
      if (rules.enabled !== true) return "未启用";
      const list = Array.isArray(rules.targets) ? rules.targets : [];
      const live = list.filter((row) => row && row.enabled !== false && row.botId && row.targetId).length;
      return live + " 个收件目标";
    }

    /**
     * 页面身份（浮岛定向投递用）：存 sessionStorage —— 刷新不变，新标签页是新 id，
     * 这样一个窗口被点了不会带着另一个窗口一起跳。
     */
    function pageClientId() {
      const KEY = "dsh-task-notify:pageId";
      try {
        const stored = window.sessionStorage?.getItem?.(KEY);
        if (typeof stored === "string" && stored !== "") return stored;
        const fresh =
          "page-" +
          (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : Math.random().toString(36).slice(2) + Date.now().toString(36));
        window.sessionStorage?.setItem?.(KEY, fresh);
        return fresh;
      } catch {
        return "page-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      }
    }

    /** 屏幕上正在显示的会话 id；宿主没提供该服务（老版本 / CLI）时返回 undefined。 */
    function mountedSessionId(ctx) {
      try {
        const value = ctx?.get?.("sidebarRight")?.mounted?.getSnapshot?.();
        return typeof value === "string" && value !== "" ? value : undefined;
      } catch {
        return undefined;
      }
    }

    /** 跳到某个会话：0.1.6 之后的宿主把主视图选择挪到了 uiWorkspace 面，老宿主还在 sessions 上。 */
    function openSession(ctx, sessionId) {
      if (typeof sessionId !== "string" || sessionId === "") return false;
      try {
        const workspace = ctx?.get?.("uiWorkspace");
        if (workspace && typeof workspace.openSession === "function") {
          workspace.openSession(sessionId);
          return true;
        }
      } catch { /* 老宿主没有这个面 */ }
      try {
        if (typeof ctx?.sessions?.open === "function") {
          ctx.sessions.open(sessionId);
          return true;
        }
      } catch { /* 没有就没有 */ }
      return false;
    }

    /**
     * 提示音：beep / chime 用 WebAudio 现场合成 —— 不打包音频文件，也就不多一个文件要同步。
     * custom 放用户给的地址（http(s) 或站内路径）。
     */
    let audioContext = null;
    function soundContext() {
      const Ctor = typeof window !== "undefined" ? (window.AudioContext ?? window.webkitAudioContext) : undefined;
      if (typeof Ctor !== "function") return null;
      if (audioContext === null) {
        try { audioContext = new Ctor(); } catch { return null; }
      }
      return audioContext;
    }

    const SOUND_PATTERNS = {
      beep: [[880, 0, 0.12], [1320, 0.14, 0.12]],
      chime: [[784, 0, 0.16], [988, 0.16, 0.16], [1175, 0.32, 0.24]],
    };
    const SOUND_ROWS = [["none", "不响"], ["beep", "短促 beep"], ["chime", "三声 chime"], ["custom", "自定义地址"]];

    /** 「试一下桌面提醒」用的三条预览稿：一条一个结束原因，好对着看文案与图标。 */
    const PREVIEW_ALERTS = [
      { key: "completed", label: "✅ 任务完成", title: "重构通知链路", brief: "三个状态的气泡都试一遍，看完就成" },
      { key: "error", label: "❌ 任务失败", title: "重构通知链路", brief: "TypeError: 端口 19387 上没有任何监听" },
      { key: "question", label: "❓ 需要你选择", title: "重构通知链路", brief: "用飞书还是微信发这条通知？" },
    ];

    function playSound(kind, url) {
      if (!kind || kind === "none") return;
      if (kind === "custom") {
        if (typeof url !== "string" || url === "") return;
        try {
          const audio = new window.Audio(url);
          void audio.play?.()?.catch?.(() => {});
        } catch { /* 放不出来就安静 */ }
        return;
      }
      const pattern = SOUND_PATTERNS[kind] ?? SOUND_PATTERNS.beep;
      const audio = soundContext();
      if (audio === null) return;
      try {
        if (audio.state === "suspended") void audio.resume?.();
        const start = audio.currentTime;
        for (const [freq, at, duration] of pattern) {
          const osc = audio.createOscillator();
          const gain = audio.createGain();
          osc.type = "sine";
          osc.frequency.value = freq;
          gain.gain.setValueAtTime(0.0001, start + at);
          gain.gain.exponentialRampToValueAtTime(0.18, start + at + 0.01);
          gain.gain.exponentialRampToValueAtTime(0.0001, start + at + duration);
          osc.connect(gain).connect(audio.destination);
          osc.start(start + at);
          osc.stop(start + at + duration + 0.02);
        }
      } catch { /* 音频被策略挡住：静默 */ }
    }

    /** 标签页标题上的未读前缀：「(3) 原标题」。 */
    const BADGE_RE = /^\(\d+\)\s*/;
    function titleBase(title) {
      return String(title ?? "").replace(BADGE_RE, "");
    }

    /** 桌面通知的轮询间隔。本机请求，3 秒足够，也不算负担。 */
    const DESKTOP_POLL_MS = 3000;
    /**
     * 推送开启时的低频兜底：SSE 正常时每 10 秒补一次 /jump，防止推送静默失效；
     * 推送关闭（老 hub / TASK_NOTIFY_JUMP_PUSH=0）时仍用 DESKTOP_POLL_MS=3000。
     * 只用于 jump 兜底，通知信箱 /alerts 仍固定 3 秒，不拖慢气泡送达。
     */
    const JUMP_FALLBACK_POLL_MS = 10000;

    /**
     * 已消费游标存在 localStorage：同一个 DSH 开了两个窗口/标签页时，
     * 两边都会轮询同一个信箱 —— 不共享的话一条提醒会各弹一次。
     */
    const ALERT_CURSOR_KEY = "dsh-task-notify:alertCursor";
    /** 宿主每一轮 apply 换一个纪元：换了就说明信箱重头开始，旧游标必须作废。 */
    let cursorEpoch = "";
    function readCursor() {
      try {
        const parsed = JSON.parse(window.localStorage?.getItem(ALERT_CURSOR_KEY) ?? "null");
        if (typeof parsed === "number") return parsed > 0 ? parsed : 0; // 0.10.3 及以前存的是裸数字，照读，别当 0
        if (parsed === null || typeof parsed !== "object") return 0;
        const seq = Number(parsed.seq);
        return Number.isFinite(seq) && seq > 0 ? seq : 0;
      } catch {
        return 0;
      }
    }
    function readEpoch() {
      try {
        const parsed = JSON.parse(window.localStorage?.getItem(ALERT_CURSOR_KEY) ?? "null");
        return parsed !== null && typeof parsed === "object" && typeof parsed.epoch === "string" ? parsed.epoch : "";
      } catch {
        return "";
      }
    }
    function writeCursor(seq) {
      try { window.localStorage?.setItem(ALERT_CURSOR_KEY, JSON.stringify({ epoch: cursorEpoch, seq })); } catch { /* 隐私模式没有 localStorage：退回单页去重 */ }
    }

    /** 页内提示挂靠的 ctx：卡片预览也要能点着跳会话。 */
    let pageContext = null;

    /** 页内提示：Windows 专注助手 / 应用通知关闭 / 桌面外壳没有 AUMID 时，系统气泡会被静默吞掉，这里一定看得见。 */
    function pageToast(alert) {
      if (typeof document === "undefined" || typeof document.createElement !== "function") return;
      const host = document.body ?? document.documentElement;
      if (!host) return;
      const box = document.createElement("div");
      box.setAttribute("style", "position:fixed;right:16px;bottom:76px;z-index:2147482900;max-width:320px;padding:10px 12px;border-radius:10px;background:#0f172a;color:#e8ecf4;font:12px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.45);cursor:pointer;border-left:3px solid #3b82f6");
      const head = document.createElement("div");
      head.textContent = String(alert.label ?? "任务通知");
      head.setAttribute("style", "font-weight:600;margin-bottom:4px");
      const line = document.createElement("div");
      line.textContent = [alert.title, alert.brief || alert.ws].filter((one) => typeof one === "string" && one !== "").join(" · ");
      line.setAttribute("style", "color:#c3cbd8;word-break:break-word");
      box.appendChild(head);
      box.appendChild(line);
      const close = () => {
        try { if (box.parentNode) box.parentNode.removeChild(box); } catch { /* 忽略 */ }
      };
      box.onclick = () => {
        close();
        if (!alert.sessionId) return;
        try { window.focus(); } catch { /* 忽略 */ }
        openSession(pageContext, alert.sessionId);
      };
      host.appendChild(box);
      try { setTimeout(close, 12000); } catch { /* 忽略 */ }
    }

    /** 一个页面只装一次：宿主重复 apply（热重载 / 双实例）时不要起第二个轮询。 */
    let desktopStarted = false;

    /**
     * 桌面提醒三件套：系统通知（原生 Windows 气泡，点一下跳会话）、提示音、标签页未读。
     * 数据来自宿主信箱 POST /alerts；没开 Web 页面时这里根本不跑，宿主的 IM 通道照旧。
     */
    function installDesktop(ctx) {
      if (typeof window === "undefined" || typeof document === "undefined" || typeof fetch !== "function") return;
      if (desktopStarted) return;
      desktopStarted = true;
      let cursor = readCursor();
      cursorEpoch = readEpoch();
      let unread = 0;
      let base = document.title;
      let timer = null;

      const paint = () => {
        const next = unread > 0 ? "(" + unread + ") " + base : base;
        if (document.title !== next) document.title = next;
      };
      const clear = () => {
        if (unread === 0) return;
        base = titleBase(document.title);
        unread = 0;
        paint();
      };
      const notify = (alert, desktop) => {
        if (typeof Notification !== "function" || Notification.permission !== "granted") return;
        let note;
        try {
          note = new Notification(String(alert.label ?? "任务通知"), {
            body: [alert.title, alert.brief || alert.ws].filter((one) => typeof one === "string" && one !== "").join(" · "),
            // 真任务按会话合并（同一会话只留最新一条）；预览/测试没有会话 id，
            // 必须带上 kind+seq，否则后一条会把前一条顶掉（用户只会看到最后一个）。
            tag: "dsh-task-notify:" + (alert.sessionId ? String(alert.sessionId) : "preview:" + String(alert.kind ?? "test") + ":" + String(alert.seq ?? 0)),
            silent: true, // 声音按配置自己放，别双响
            // 常驻：Windows 上不点就不滑走（系统「通知显示时长」仍可能截断）。
            requireInteraction: desktop?.sticky !== false,
          });
        } catch { return; }
        note.onclick = () => {
          try { window.focus(); } catch { /* 忽略 */ }
          openSession(ctx, alert.sessionId);
          try { note.close(); } catch { /* 忽略 */ }
        };
      };
      const consume = (alert, desktop) => {
        // 判定只在宿主做（和投递飞书同一套：enabled / 子代理 / statuses / skipWhenWatching / 去重 / 白名单）。
        // 客户端这里不再自己判「是不是正在看」——否则会出现「飞书发了、屏幕没弹」的两套口径。
        if (desktop.badge !== false) {
          base = titleBase(base);
          unread += 1;
          paint();
        }
        playSound(desktop.sound, desktop.soundUrl);
        // 宿主在 Windows 上已经用 PowerShell 直发了真·系统气泡，这里不再重复弹；
        // 页内提示始终保留（桌面版气泡被系统吞掉时至少能看见）。
        if (desktop.notice !== false && desktop.native !== true) notify(alert, desktop);
        // 页内提示和系统气泡独立：Windows 专注助手/应用通知关掉时，这里还能看见。
        pageToast(alert);
      };
      // 浮岛点了任务行 → 宿主的浮岛桥登记了待跳 sid，这里消费它，把界面切到那条会话。
      // 轮询间隔 DESKTOP_POLL_MS 就是跳转延迟上限（3 秒）；没装浮岛时这只是白跑一趟的请求。
      // 2026-11-16 起带 clientId 定向：只有被选中的那一页才会拿到 sid（forYou），切完必须 ack。
      const jumpClientId = pageClientId();
      let jumpEpoch = "";
      let jumpSeq = 0;
      let jumpTimer = null;
      let jumpStream = null;
      let pushActive = false;

      /**
       * 消费一条「待跳会话」——轮询与 SSE 共用这一份语义，避免两条路径各写一套游标/回执。
       * alignOnlyOnNewEpoch=true（轮询）：纪元变了只对齐、这一帧不消费（老行为，丢掉旧 hub 残留）。
       * alignOnlyOnNewEpoch=false（SSE）：帧是 hub 明确推给本页的有效票，对齐纪元后照常消费。
       */
      const consumeJumpValue = (value, alignOnlyOnNewEpoch = true) => {
        if (!value || typeof value !== "object") return;
        const epoch = typeof value.epoch === "string" ? value.epoch : "";
        // 宿主重启过：seq 从头编号，先把游标对齐，别把旧的大数字拿去比新序列。
        if (epoch !== jumpEpoch) {
          jumpEpoch = epoch;
          jumpSeq = 0;
          if (alignOnlyOnNewEpoch) return;
        }
        if (typeof value.seq !== "number" || value.seq <= jumpSeq) return;
        jumpSeq = value.seq;
        // 老 hub 不带 forYou：照老规矩看 sid。新 hub 明确说「不是给你的」就不许动。
        // SSE 帧定向推给本页、不带 forYou → undefined → 按老规矩消费。
        const forYou = value.forYou === undefined ? true : value.forYou === true;
        if (!forYou) return;
        if (typeof value.sid !== "string" || value.sid === "") return;
        if (!openSession(ctx, value.sid)) return;
        // 切成功了才回执：宿主那边把 jumpsApplied +1，浮岛据此判断「真切了」而不是「回了 ok」。
        void islandPost("/_task-notify/jump-ack", { clientId: jumpClientId, seq: value.seq, sid: value.sid });
      };

      const pumpJump = async () => {
        let value = null;
        try {
          const response = await fetch("/_task-notify/jump?clientId=" + encodeURIComponent(jumpClientId), { signal: bridgeSignal() });
          if (!response.ok) return;
          value = await response.json();
        } catch {
          return;
        }
        consumeJumpValue(value);
      };

      /** 重建 jump 兜底计时器：推送开 → 10s，关 → 3s。 */
      const armJumpTimer = (period) => {
        if (jumpTimer !== null) clearInterval(jumpTimer);
        jumpTimer = setInterval(() => { void pumpJump(); }, period);
        if (typeof jumpTimer?.unref === "function") jumpTimer.unref();
      };

      /**
       * 能力探测：直接试连 SSE，不另改 index.js 的 /status（超出本任务两文件范围）。
       * 新 hub 注册了 /_task-notify/jump-stream → onopen 成功 → 切 10s 兜底；
       * 老 hub 没这条路由 → 404/error → close 掉连接、退回 3s 轮询。
       * 5 秒还没开门也没报错（网络挂起）同样退回轮询。
       */
      const startJumpStream = () => {
        if (jumpStream !== null || typeof EventSource !== "function") return;
        try {
          jumpStream = new EventSource(
            "/_task-notify/jump-stream?clientId=" + encodeURIComponent(jumpClientId) + "&lastSeq=" + jumpSeq,
          );
        } catch {
          jumpStream = null;
          return;
        }
        let settled = false; // onopen 或回退只认第一次；之后断开由 EventSource 原生重连。
        const fallback = () => {
          if (settled) return;
          settled = true;
          try { jumpStream?.close(); } catch { /* 忽略 */ }
          jumpStream = null;
        };
        jumpStream.onopen = () => {
          if (settled) return;
          settled = true;
          pushActive = true;
          armJumpTimer(JUMP_FALLBACK_POLL_MS);
        };
        jumpStream.onmessage = (event) => {
          if (!pushActive) return;
          let value = null;
          try { value = JSON.parse(event.data); } catch { return; }
          consumeJumpValue(value, false);
        };
        jumpStream.onerror = () => {
          if (!settled) fallback();
          // 已连过又断：EventSource 原生重连（带 Last-Event-ID），保留 10s 兜底，不 close。
        };
        setTimeout(() => { if (!settled) fallback(); }, 5000);
      };
      const poll = async () => {
        const askedSince = cursor;
        const result = await bridgePost("/alerts", { since: askedSince });
        if (!result.ok || !result.value) return;
        const value = result.value;
        const desktop = value.desktop ?? {};
        // 宿主重启过：信箱从头编号，上一轮的游标（比如 6）会把新的 1、2、3 全当旧的跳过 —— 直接对齐。
        const epoch = typeof value.epoch === "string" ? value.epoch : "";
        if (epoch !== "" && epoch !== cursorEpoch) {
          cursorEpoch = epoch;
          cursor = typeof value.since === "number" ? value.since : 0;
          writeCursor(cursor);
          return;
        }
        // 老宿主不回带纪元时的兜底：编号倒退 = 宿主重启过，游标跟着退回去。
        if (typeof value.since === "number" && value.since < askedSince) {
          cursor = value.since;
          writeCursor(cursor);
          return;
        }
        for (const alert of Array.isArray(value.alerts) ? value.alerts : []) {
          if (typeof alert?.seq !== "number") continue;
          cursor = Math.max(cursor, alert.seq);
          // 另一个窗口可能刚消费过这条（游标在 localStorage 里共享）。
          if (alert.seq <= readCursor()) continue;
          writeCursor(alert.seq);
          consume(alert, desktop);
        }
        if (typeof value.since === "number") cursor = Math.max(cursor, value.since);
      };

      window.addEventListener("focus", clear);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") clear();
      });
      // 首次交互后解锁 WebAudio（浏览器策略：没有用户手势不许出声）。
      const unlock = () => {
        const audio = soundContext();
        if (audio !== null && audio.state === "suspended") void audio.resume?.();
      };
      for (const type of ["pointerdown", "keydown"]) {
        window.addEventListener(type, unlock, { passive: true, capture: true });
      }
      // 通知信箱固定 3 秒，与跳转推送解耦（SSE 开/关都不影响气泡送达）。
      timer = setInterval(() => { void poll(); }, DESKTOP_POLL_MS);
      if (typeof timer?.unref === "function") timer.unref();
      // jump 兜底先按 3s 起跑（能力探测未定前的老行为），SSE onopen 后切到 10s。
      armJumpTimer(DESKTOP_POLL_MS);
      void poll();
      void pumpJump();
      startJumpStream();
      try {
        ctx?.on?.("dispose", () => {
          clearInterval(timer);
          if (jumpTimer !== null) clearInterval(jumpTimer);
          try { jumpStream?.close(); } catch { /* 忽略 */ }
        });
      } catch { /* 忽略 */ }
    }

    /** 心跳间隔：远小于宿主的 afkAfterMs（缺省 2 分钟），保证判定窗口内总有新鲜上报。 */
    const PRESENCE_EVERY_MS = 15_000;

    /**
     * 把「屏幕上是哪个会话 + 人还有没有在动」报给宿主，宿主据此决定「你正看着就不推」。
     * 读不到会话 / 没有浏览器环境时一律不报 —— 宿主那边于是照常推，绝不吞通知。
     */
    function installPresence(ctx) {
      if (typeof window === "undefined" || typeof document === "undefined") return;
      if (typeof window.addEventListener !== "function") return;

      let lastInputAt = Date.now();
      let sent = { sessionId: undefined, at: 0 };
      const markInput = () => { lastInputAt = Date.now(); };
      const send = (sessionId, visible) => { void bridgePost("/presence", { sessionId, visible, lastInputAt }); };
      const report = (force) => {
        const sessionId = mountedSessionId(ctx);
        const now = Date.now();
        if (sessionId !== sent.sessionId) {
          // 切走了：把旧会话标成「没在看」，否则它最多 afkAfterMs 内还会被误判成看着。
          if (sent.sessionId !== undefined) send(sent.sessionId, false);
          sent = { sessionId, at: 0 };
        }
        if (sessionId === undefined) return;
        if (!force && now - sent.at < PRESENCE_EVERY_MS) return;
        sent.at = now;
        send(sessionId, document.visibilityState !== "hidden");
      };

      for (const type of ["pointerdown", "keydown", "wheel", "touchstart"]) {
        window.addEventListener(type, markInput, { passive: true, capture: true });
      }
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") markInput();
        report(true);
      });
      // 切换会话要立刻上报，不能等下一个心跳。
      let unsubscribe;
      try {
        unsubscribe = ctx?.get?.("sidebarRight")?.mounted?.subscribe?.(() => report(true));
      } catch { /* 老宿主没有 mounted observable：靠心跳兜底 */ }

      // ── 浮岛定向投递用的页面 presence（和上面那条给宿主的 /presence 分开） ──────────
      // 上面那条回答「用户是不是正看着这个会话」（宿主据此抑制通知），必须有会话才发；
      // 这条回答「哪个窗口活着、该往哪投」，没挂会话也必须发 —— 否则历史会话点不动。
      const clientId = pageClientId();
      let sentPage = { at: 0, visible: null, focused: null, mounted: undefined };
      const sendPage = (force) => {
        const mounted = mountedSessionId(ctx) ?? null;
        const focused = typeof document.hasFocus === "function" ? document.hasFocus() === true : false;
        const visible = document.visibilityState !== "hidden";
        const now = Date.now();
        const changed = sentPage.visible !== visible || sentPage.focused !== focused || sentPage.mounted !== mounted;
        if (!force && !changed && now - sentPage.at < PRESENCE_EVERY_MS) return;
        sentPage = { at: now, visible, focused, mounted };
        void islandPost("/_task-notify/presence", {
          clientId,
          visible,
          focused,
          // 没挂会话就是 null（不省略这个键），浮岛据此知道这页能不能接跳转。
          mountedSessionId: mounted,
          reportedAt: new Date(now).toISOString(),
        });
        if (changed) report(true);
      };
      window.addEventListener("focus", () => sendPage(true));
      window.addEventListener("blur", () => sendPage(true));
      document.addEventListener("visibilitychange", () => sendPage(true));
      try {
        ctx?.get?.("sidebarRight")?.mounted?.subscribe?.(() => sendPage(true));
      } catch { /* 老宿主没有 mounted observable：靠心跳兜底 */ }

      const timer = setInterval(() => {
        report(false);
        sendPage(false);
      }, PRESENCE_EVERY_MS);
      if (typeof timer?.unref === "function") timer.unref();
      sendPage(true);
      try {
        ctx?.on?.("dispose", () => {
          clearInterval(timer);
          if (typeof unsubscribe === "function") unsubscribe();
        });
      } catch { /* 忽略 */ }
      report(true);
    }

    const inject = ["slots"];

    /** 通知权限一键条：授权按 origin（协议+主机+端口）存，DSH 每次换端口就得重给一次 —— 把这次点击放到页面上。 */
    let permissionDismissed = false;
    function installPermissionBar(ctx) {
      if (typeof window === "undefined" || typeof document === "undefined" || typeof Notification !== "function") return;
      if (typeof document.createElement !== "function") return;
      let bar = null;
      let noticeEnabled = null;
      const detach = () => {
        if (bar && bar.parentNode && typeof bar.parentNode.removeChild === "function") {
          try { bar.parentNode.removeChild(bar); } catch { /* 忽略 */ }
        }
        bar = null;
      };
      const ask = () => {
        try {
          const result = Notification.requestPermission((value) => { if (value === "granted") detach(); else paint(); });
          if (result && typeof result.then === "function") result.then(() => paint(), () => {});
        } catch { /* 老浏览器回调式：上面已经传了回调 */ }
      };
      const paint = () => {
        if (permissionDismissed || Notification.permission === "granted") { detach(); return; }
        if (noticeEnabled === false) { detach(); return; }
        detach();
        const host = document.body ?? document.documentElement;
        if (!host) return;
        const denied = Notification.permission === "denied";
        const origin = typeof location === "object" && location ? String(location.origin ?? "") : "";
        bar = document.createElement("div");
        bar.id = "dsh-task-notify-perm";
        bar.setAttribute("style", "position:fixed;right:16px;bottom:16px;z-index:2147483000;max-width:320px;padding:10px 12px;border-radius:10px;background:#1f2430;color:#e8ecf4;font:12px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35)");
        const line = document.createElement("div");
        line.textContent = denied
          ? "系统通知被拒绝了：点地址栏左侧的站点图标 → 通知 → 允许，再刷新页面" + (origin ? "（" + origin + "）" : "")
          : "任务通知还差一步：允许系统通知才会有 Windows 气泡" + (origin ? " · " + origin : "");
        bar.appendChild(line);
        const row = document.createElement("div");
        row.setAttribute("style", "display:flex;gap:8px;margin-top:8px;align-items:center");
        if (!denied) {
          const ok = document.createElement("button");
          ok.type = "button";
          ok.textContent = "允许系统通知";
          ok.setAttribute("style", "cursor:pointer;border:0;border-radius:6px;padding:4px 10px;background:#3b82f6;color:#fff;font-size:12px");
          ok.onclick = ask;
          row.appendChild(ok);
        }
        const later = document.createElement("button");
        later.type = "button";
        later.textContent = "以后再说";
        later.setAttribute("style", "cursor:pointer;border:0;background:transparent;color:#9aa4b2;font-size:12px;padding:4px 2px");
        later.onclick = () => { permissionDismissed = true; detach(); };
        row.appendChild(later);
        bar.appendChild(row);
        host.appendChild(bar);
      };
      const recheck = () => { if (document.visibilityState === undefined || document.visibilityState === "visible") paint(); };
      const boot = () => {
        // 卡片里关掉「系统通知」就别来烦人；问一次就够。
        Promise.resolve(bridgeGet("/describe")).then(
          (res) => { noticeEnabled = res && res.ok && res.value && res.value.config ? res.value.config.desktopNotice !== false : true; paint(); },
          () => { noticeEnabled = true; paint(); },
        );
      };
      boot();
      try { document.addEventListener("visibilitychange", recheck); } catch { /* 忽略 */ }
      try { window.addEventListener("focus", recheck); } catch { /* 忽略 */ }
      if (ctx && typeof ctx.on === "function") {
        ctx.on("dispose", () => {
          try { document.removeEventListener("visibilitychange", recheck); } catch { /* 忽略 */ }
          try { window.removeEventListener("focus", recheck); } catch { /* 忽略 */ }
          detach();
        });
      }
    }

    function apply(ctx) {
      pageContext = ctx;
      // 侧栏 插件 → 已安装 → dsh-task-notify → 行配置页。
      ctx.slots.inject("plugins.row.config", () =>
        ctx.slots.register(
          {
            name: "plugins.row.config",
            key: "dsh-task-notify#task-notify",
          },
          (slotProps) =>
            slotProps && slotProps.view === "summary"
              ? summaryText(slotProps.state ?? slotProps.config)
              : jsx(NotifyCard, {}),
        ),
      );
      // 「我在看这个会话就不推」的上报端；拿不到信息时静默，宿主照常推。
      installPresence(ctx);
      // 系统通知 / 提示音 / 标签页未读；宿主信箱没起来时静默退化成「只有 IM 通知」。
      installDesktop(ctx);
      // 权限没给时在页面右下角放一条一键授权（DSH 换端口 = 换 origin，要重给一次）。
      installPermissionBar(ctx);
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.NotifyCard = NotifyCard;
    exports.summaryText = summaryText;
    exports.parseWorkspaces = parseWorkspaces;
    exports.formatWorkspaces = formatWorkspaces;
    exports.displayTarget = displayTarget;
    exports.mergeWorkspaces = mergeWorkspaces;
    exports.bridgeCall = bridgeCall;
    exports.mountedSessionId = mountedSessionId;
    exports.openSession = openSession;
    exports.installDesktop = installDesktop;
    exports.pageToast = pageToast;
    exports.installPermissionBar = installPermissionBar;
    exports.playSound = playSound;
    exports.titleBase = titleBase;

    // 必须 return：宿主 cordis 拿工厂的返回值当插件对象。只往 exports 上挂而
    // 不 return，渲染进程会拿到 undefined，直接崩在 "invalid plugin, expect
    // function or object with an apply method, received undefined"。
    return module.exports;
  },
});
