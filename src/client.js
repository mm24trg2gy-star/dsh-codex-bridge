window.__ModuleLoader__.load({
  id: "dsh-codex-bridge",
  factory: (require) => {
    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;
    const CHANNEL = "/api";
    const ENDPOINT_PREFIX = "codex-bridge/";
    const STYLE_ID = "dsh-codex-bridge-client-style";
    const FEATURES = [["plan", "方案与决策"], ["review", "代码审查"], ["training", "训练结果分析"]];
    const DEFAULTS = {
      enabled: false, mode: "auto", features: ["plan", "review"],
      shareHistory: true, shareRecords: true, recordSteps: true, autoVision: false,
      model: "", reasoningEffort: "", maxCallsPerTurn: 3, timeoutSeconds: 300,
    };

    const CSS = `
      .dcb-entry,.dcb button,.dcb input,.dcb select,.dcb textarea { font:inherit; }
      .dcb-entry { display:inline-flex; align-items:center; gap:6px; padding:5px 9px; border:1px solid var(--dsw-alias-border-l2,#80808055); border-radius:8px; background:transparent; color:inherit; cursor:pointer; font-size:12px; white-space:nowrap; }
      .dcb-entry:disabled { cursor:default; opacity:.65; }
      .dcb-dot { width:6px; height:6px; border-radius:50%; background:var(--dsw-alias-label-tertiary,#8b909a); }
      .dcb-dot[data-state=enabled] { background:#39a16d; }
      .dcb-dot[data-state=running] { background:#6085ee; }
      .dcb-dot[data-state=error] { background:#db7856; }
      .dcb { --dcb-bg:light-dark(#fff,#22252b); --dcb-fg:light-dark(#22252b,#edf0f5); --dcb-sub:light-dark(#646c78,#aeb7c5); --dcb-line:light-dark(#dfe4ed,#474e59); --dcb-soft:light-dark(#f5f7fa,#2c313a); color-scheme:inherit; color:var(--dcb-fg); background:var(--dcb-bg); border:1px solid var(--dcb-line); border-radius:16px; padding:0; width:min(660px,calc(100vw - 32px)); max-height:calc(100dvh - 48px); font:14px/1.55 system-ui,sans-serif; overflow:auto; }
      .dcb::backdrop { background:#0008; }
      .dcb * { box-sizing:border-box; }
      .dcb [hidden] { display:none; }
      .dcb-head { position:sticky; top:0; z-index:1; display:flex; align-items:center; gap:12px; justify-content:space-between; padding:18px 22px; background:var(--dcb-bg); border-bottom:1px solid var(--dcb-line); }
      .dcb h2 { font-size:18px; line-height:1.4; margin:0; font-weight:600; }
      .dcb h3 { font-size:14px; margin:0 0 10px; font-weight:600; }
      .dcb p { margin:0; }
      .dcb-main { display:grid; gap:22px; padding:22px; }
      .dcb-row { display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
      .dcb-between { justify-content:space-between; }
      .dcb-grid { display:grid; grid-template-columns:1fr 1fr; gap:12px 18px; }
      .dcb-label { display:grid; gap:6px; min-width:0; }
      .dcb-check { display:flex; gap:9px; align-items:flex-start; min-height:30px; cursor:pointer; }
      .dcb-check input { width:17px; height:17px; margin:3px 0 0; accent-color:var(--dsw-alias-button-primary-fill,#5077e7); flex:none; }
      .dcb-switch { font-weight:600; }
      .dcb-switch input { width:20px; height:20px; }
      .dcb-help { font-size:12px; color:var(--dcb-sub); overflow-wrap:anywhere; }
      .dcb-space { margin-top:8px !important; }
      .dcb input[type=text],.dcb input[type=number],.dcb select,.dcb textarea { width:100%; border:1px solid var(--dcb-line); border-radius:8px; background:var(--dcb-bg); color:var(--dcb-fg); padding:9px 10px; min-width:0; }
      .dcb textarea { min-height:92px; resize:vertical; }
      .dcb button { padding:7px 12px; border:1px solid var(--dcb-line); border-radius:8px; background:var(--dcb-bg); color:var(--dcb-fg); cursor:pointer; }
      .dcb button:disabled,.dcb input:disabled,.dcb select:disabled,.dcb textarea:disabled { opacity:.55; cursor:not-allowed; }
      .dcb button.dcb-primary { background:var(--dsw-alias-button-primary-fill,#4267d4); border-color:transparent; color:var(--dsw-alias-button-primary-text,#fff); }
      .dcb button.dcb-close { flex:none; }
      .dcb-status { border-radius:10px; padding:12px 14px; background:var(--dcb-soft); display:grid; gap:6px; }
      .dcb-error { color:var(--dsw-alias-state-error-primary,light-dark(#ad352c,#ff9e92)); overflow-wrap:anywhere; }
      .dcb code { font-family:ui-monospace,Consolas,monospace; overflow-wrap:anywhere; }
      .dcb details summary { cursor:pointer; font-weight:500; }
      .dcb details[open] summary { margin-bottom:12px; }
      .dcb-result { white-space:pre-wrap; overflow-wrap:anywhere; margin:0; font:inherit; }
      .dcb-result-list { margin:8px 0 0; padding-left:20px; overflow-wrap:anywhere; }
      .dcb-divider { border-top:1px solid var(--dcb-line); padding-top:20px; }
      .dcb-env-list { list-style:none; padding:0; margin:8px 0; display:grid; gap:8px; }
      .dcb-env-item { padding:8px 0; border-top:1px solid var(--dcb-line); }
      .dcb-env-badge { font-size:12px; white-space:nowrap; }
      .dcb-env-badge[data-status=ok] { color:light-dark(#24693d,#82d49a); }
      .dcb-env-badge[data-status=warning],.dcb-env-badge[data-status=error] { color:light-dark(#9b4821,#ffba83); }
      .dcb :focus-visible,.dcb-entry:focus-visible { outline:2px solid var(--dsw-alias-button-primary-fill,#5077e7); outline-offset:3px; }
      @media(max-width:520px) { .dcb-main,.dcb-head { padding:16px; } .dcb-grid { grid-template-columns:1fr; } .dcb button,.dcb select { min-height:42px; } .dcb-check { min-height:38px; } }
    `;

    function settingsOf(value) {
      const s = value || DEFAULTS;
      return {
        enabled: s.enabled === true,
        mode: s.mode === "manual" ? "manual" : "auto",
        features: Array.isArray(s.features) ? s.features.filter(x => FEATURES.some(([key]) => key === x)) : [...DEFAULTS.features],
        shareHistory: s.shareHistory !== false,
        shareRecords: s.shareRecords !== false,
        recordSteps: s.recordSteps !== false,
        autoVision: s.autoVision === true,
        model: typeof s.model === "string" ? s.model : "",
        reasoningEffort: typeof s.reasoningEffort === "string" ? s.reasoningEffort : "",
        maxCallsPerTurn: Number.isInteger(s.maxCallsPerTurn) ? s.maxCallsPerTurn : DEFAULTS.maxCallsPerTurn,
        timeoutSeconds: Number.isInteger(s.timeoutSeconds) ? s.timeoutSeconds : DEFAULTS.timeoutSeconds,
      };
    }

    function errorText(error) {
      return typeof error?.message === "string" ? error.message : String(error || "操作失败，请重试。");
    }

    function resultText(value) {
      return typeof value === "string" ? value : value == null ? "" : JSON.stringify(value, null, 2);
    }

    function check(label, checked, change, disabled, extraClass = "") {
      return h("label", { className: "dcb-check " + extraClass },
        h("input", { type: "checkbox", checked, disabled, onChange: event => change(event.target.checked) }),
        h("span", null, label));
    }

    function Result({ result }) {
      if (!result) return null;
      const list = (label, items) => {
        if (!Array.isArray(items) || items.length === 0) return null;
        return h("div", { className: "dcb-space" }, h("h3", null, label),
          h("ul", { className: "dcb-result-list" }, items.map((item, index) => h("li", { key: index }, resultText(item)))));
      };
      return h("section", { className: "dcb-divider", "aria-label": "最近一次协作结果" },
        h("h3", null, "最近一次结果"),
        result.finishedAt && h("p", { className: "dcb-help" }, new Date(result.finishedAt).toLocaleString()),
        result.decision && h("p", { className: "dcb-space" }, resultText(result.decision)),
        result.answer && h("pre", { className: "dcb-result dcb-space" }, resultText(result.answer)),
        list("下一步", result.nextSteps), list("验收检查", result.checks));
    }

    function EnvironmentReport({ report }) {
      if (!Array.isArray(report?.checks)) return null;
      const statuses = { ok: "正常", warning: "需处理", error: "失败", info: "说明" };
      const passed = report.checks.filter(row => row.status === "ok").length;
      const pending = report.checks.filter(row => ["warning", "error"].includes(row.status)).length;
      return h("details", { className: "dcb-space", open: true },
        h("summary", null, `环境检查：${passed} 项正常${pending ? `，${pending} 项需留意` : ""}`),
        h("p", { className: "dcb-help" }, report.ready ? "已检查的必要环境项通过。" : report.localReady ? "本地必要环境已通过；部分网络探测仍需实际调用确认。" : "请按下方说明处理缺失或待确认的项目。"),
        h("ul", { className: "dcb-env-list", "aria-label": "逐项环境检查结果" }, report.checks.map(row => h("li", { className: "dcb-env-item", key: row.id },
          h("div", { className: "dcb-row dcb-between" }, h("span", null, row.label),
            h("span", { className: "dcb-env-badge", "data-status": row.status }, `${statuses[row.status] || "未检查"} · ${row.required ? "必需" : "参考"}`)),
          h("p", { className: "dcb-help" }, row.detail)))),
        h("p", { className: "dcb-help" }, "检查时间：" + new Date(report.checkedAt).toLocaleString()));
    }

    function SetupPanel({ open, rpc, healthState, healthBusy, checkHealth, onHealth, running }) {
      const [state, setState] = useState(null);
      const [pending, setPending] = useState(false);
      const [error, setError] = useState("");
      const alive = useRef(false);
      const working = useRef(false);
      const epoch = useRef(0);
      const controllers = useRef(new Set());
      const wasBusy = useRef(false);
      const call = useCallback(async (endpoint, payload = {}) => {
        const controller = new AbortController();
        controllers.current.add(controller);
        try { return await rpc(endpoint, payload, controller.signal); }
        finally { controllers.current.delete(controller); }
      }, [rpc]);
      const accept = useCallback(value => {
        if (!value || typeof value.phase !== "string" || typeof value.busy !== "boolean") throw new Error("环境配置服务返回了无效状态。");
        setState(value);
        // A completed operation supplies a fresh check. An old completed setup
        // must not replace the independent health check when reopening a panel.
        if (value.health && wasBusy.current && !value.busy) onHealth(value.health);
        wasBusy.current = value.busy;
      }, [onHealth]);
      useEffect(() => {
        if (!open) return;
        alive.current = true;
        working.current = false; setPending(false);
        let stopped = false;
        let timer;
        const poll = async () => {
          let busy = false;
          const current = epoch.current;
          try {
            if (!working.current) {
              const value = await call("setup-get");
              if (!stopped && current === epoch.current) { accept(value); setError(""); busy = value.busy; }
            }
          } catch (failure) {
            if (!stopped && current === epoch.current && failure?.name !== "AbortError") setError(errorText(failure));
          }
          if (!stopped) timer = setTimeout(poll, busy ? 1000 : 3000);
        };
        poll();
        return () => {
          stopped = true; alive.current = false; epoch.current++; clearTimeout(timer);
          for (const controller of controllers.current) controller.abort();
          controllers.current.clear();
        };
      }, [open, call, accept]);
      const act = async action => {
        if (working.current) return;
        const current = ++epoch.current;
        working.current = true; setPending(true); setError("");
        try {
          const value = await call(action === "cancel" ? "setup-cancel" : "setup-start", action === "cancel" ? {} : { action });
          if (alive.current && current === epoch.current) accept(value);
        } catch (failure) {
          if (alive.current && current === epoch.current && failure?.name !== "AbortError") setError(errorText(failure));
        } finally {
          if (current === epoch.current) {
            working.current = false;
            if (alive.current) setPending(false);
          }
        }
      };
      const blocked = pending || !state || state.busy;
      const failed = healthState?.available === false || healthState?.authenticated === false;
      return h("section", { className: "dcb-status", "aria-label": "Codex 安装与登录" },
        h("div", { className: "dcb-row dcb-between" }, h("h3", null, "环境安装与登录"),
          h("button", { type: "button", disabled: healthBusy || pending || state?.busy, onClick: checkHealth }, healthBusy ? "检查中…" : "检查连接")),
        h("p", { className: "dcb-help" }, "本机共用此环境；协作开关仍按会话独立设置。"),
        healthState && h("p", { className: failed ? "dcb-error" : "dcb-help" },
          healthState.message || (healthState.available ? "Codex CLI 可用" : "Codex CLI 不可用"), healthState.version ? " · " + healthState.version : ""),
        h("div", { "aria-live": "polite", "aria-busy": state?.busy || pending },
          h("p", { className: state?.phase === "error" ? "dcb-error" : "dcb-help" }, state?.message || "正在读取环境配置状态…"),
          error && h("p", { className: "dcb-error", role: "alert" }, error)),
        h("div", { className: "dcb-row dcb-space" },
          h("button", { type: "button", className: "dcb-primary", disabled: blocked || running, onClick: () => act("check") }, "完整环境检查"),
          h("button", { type: "button", disabled: blocked || running || state?.supported === false, onClick: () => act("install") }, "配置 CLI 与终端"),
          h("button", { type: "button", disabled: blocked || running || healthState?.available !== true, onClick: () => act("login") }, "打开浏览器登录"),
          state?.busy && h("button", { type: "button", disabled: pending, onClick: () => act("cancel") }, "取消环境配置")),
        h("p", { className: "dcb-help" }, "配置按钮会按需安装官方 CLI、修复用户 PATH，并验证 PowerShell / CMD 中的 codex 命令。独立 CLI 无需另装 Node/npm；登录需要你在浏览器确认。"),
        h("p", { className: "dcb-help" }, "配置完成后，请完全关闭已有终端程序，再重新打开终端运行 codex。"),
        state?.environment?.checks?.some(row => row.fix === "proxy") && h("div", { className: "dcb-space" },
          h("button", { type: "button", disabled: blocked || running, onClick: () => act("proxy") }, "同步系统代理到终端"),
          h("p", { className: "dcb-help dcb-space" }, "此按钮把当前已启用的系统手动代理写入用户 HTTP_PROXY / HTTPS_PROXY，影响后续新终端中的联网程序。已有代理变量会保留；以后关闭或更换系统代理时，也需同步调整这些变量。")),
        h(EnvironmentReport, { report: state?.environment }),
        running && h("p", { className: "dcb-help" }, "当前会话正在调用 Codex，完成后可安装或登录。"),
        state?.busy && h("p", { className: "dcb-help" }, "关闭面板后继续配置；需要停止时请点击取消。"),
        h("details", { className: "dcb-space" }, h("summary", null, "安装教程与排错"),
          h("ol", { className: "dcb-result-list" },
            h("li", null, "先点击“完整环境检查”，查看运行时、CLI、终端、权限、磁盘和网络的逐项结果。检查不会自动安装或修改环境。"),
            h("li", null, "Windows 点击“配置 CLI 与终端”，补齐 CLI 并修复用户 PATH。已有可用安装会复用。"),
            h("li", null, "点击“打开浏览器登录”，用这台电脑自己的 ChatGPT 账号完成授权，然后检查连接。"),
            h("li", null, "网络失败时，检查本机网络或代理后重试；其他系统请按官方教程安装。")),
          h("p", { className: "dcb-help dcb-space" }, "也可在终端执行 ", h("code", null, "codex login"), " 登录，再运行 ", h("code", null, "codex login status"), " 检查。账号需具备 Codex 使用权限和额度。"),
          h("a", { href: "https://developers.openai.com/codex/cli", target: "_blank", rel: "noopener noreferrer" }, "打开 Codex 官方安装教程")));
    }

    const EFFORTS = { low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高", ultra: "极限" };

    function ModelPicker({ rpc, draft, blocked, change }) {
      const [models, setModels] = useState([]);
      const [loading, setLoading] = useState(true);
      const [revision, setRevision] = useState(0);
      useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        rpc("models", {}, controller.signal).then(value => {
          if (!controller.signal.aborted) setModels(Array.isArray(value) ? value : []);
        }).catch(() => {
          if (!controller.signal.aborted) setModels([]);
        }).finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
        return () => controller.abort();
      }, [rpc, revision]);

      const selected = models.find(item => item.slug === draft.model);
      const levels = selected?.levels ?? [];
      const missing = draft.reasoningEffort && !levels.includes(draft.reasoningEffort);
      const chooseModel = event => {
        const model = event.target.value;
        change("model", model);
        if (draft.reasoningEffort && !models.find(item => item.slug === model)?.levels.includes(draft.reasoningEffort)) {
          change("reasoningEffort", "");
        }
      };
      return h("section", null,
        h("div", { className: "dcb-grid" },
          h("label", { className: "dcb-label" }, "Codex 模型",
            h("select", { value: draft.model, disabled: blocked, onChange: chooseModel },
              h("option", { value: "" }, "CLI 默认"),
              draft.model && !selected && h("option", { value: draft.model }, draft.model + "（自定义）"),
              models.map(({ slug, displayName }) => h("option", { key: slug, value: slug }, displayName === slug ? slug : displayName + " · " + slug)))),
          h("label", { className: "dcb-label" }, "⚡ 推理强度",
            h("select", { value: draft.reasoningEffort, disabled: blocked || (!levels.length && !missing), onChange: event => change("reasoningEffort", event.target.value) },
              h("option", { value: "" }, "CLI 默认"),
              missing && h("option", { value: draft.reasoningEffort, disabled: true }, draft.reasoningEffort + "（目录未列出）"),
              levels.map(level => {
                const known = Object.hasOwn(EFFORTS, level);
                return h("option", { key: level, value: level, disabled: !known }, known ? EFFORTS[level] + "（" + level + "）" : level);
              })))),
        h("div", { className: "dcb-row dcb-between dcb-space" },
          h("span", { className: "dcb-help", role: "status" }, loading ? "正在读取本机模型目录…" :
            !models.length ? "无法读取可用模型，可沿用 CLI 默认或手动输入。" :
            missing ? "当前档位未在目录中列出，建议改用 CLI 默认。" : "仅影响本会话的 Codex 调用。"),
          h("button", { type: "button", disabled: loading || blocked, onClick: () => setRevision(n => n + 1) }, "刷新模型")),
        h("details", { className: "dcb-space" }, h("summary", null, "手动输入模型"),
          h("label", { className: "dcb-label" }, "模型标识（留空使用 CLI 默认）",
            h("input", { type: "text", value: draft.model, disabled: blocked, maxLength: 128, onChange: chooseModel }))));
    }

    function QuotaPanel({ rpc }) {
      const [snapshot, setSnapshot] = useState(undefined);
      const [loading, setLoading] = useState(false);
      const active = useRef(null);
      useEffect(() => () => active.current?.abort(), []);
      async function refresh() {
        if (active.current) return;
        const controller = new AbortController();
        active.current = controller;
        setLoading(true);
        const result = await rpc('quota', {}, controller.signal).catch(() => null);
        if (controller.signal.aborted) return;
        active.current = null;
        setSnapshot(result ?? null);
        setLoading(false);
      }
      return h('section', { className: 'dcb-space', 'aria-label': 'Codex 额度' },
        h('div', { className: 'dcb-row dcb-between' }, h('strong', null, 'Codex 额度'),
          h('button', { type: 'button', disabled: loading, onClick: refresh },
            loading ? '读取中…' : snapshot ? '刷新额度' : '查看额度')),
        h('div', { role: 'status', className: 'dcb-help' },
          loading ? '正在查询本机登录的 Codex 账号…' : snapshot === undefined ? '仅点击时查询，不调用模型。' :
          !snapshot ? '未取得额度，请检查 Codex 登录、网络和客户端版本。' : [
            ...snapshot.windows.map(({ minutes, remaining, reset }, i) => {
              const label = minutes === 10080 ? '每周' : minutes % 60 ? minutes + ' 分钟' : minutes / 60 + ' 小时';
              return h('div', { key: i }, label + ' · 剩余 ' + remaining + '%',
                reset && ' · ' + new Date(reset).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' 重置');
            }),
            snapshot.points !== null && h('div', { key: 'points' }, '剩余点数：' + snapshot.points),
          ]));
    }

    function SessionControl({ sessionId, request, health, rpc }) {
      const [open, setOpen] = useState(false);
      const [snapshot, setSnapshot] = useState(null);
      const [draft, setDraft] = useState(() => settingsOf());
      const [busy, setBusy] = useState("");
      const [error, setError] = useState("");
      const [readError, setReadError] = useState("");
      const [notice, setNotice] = useState("");
      const [healthState, setHealthState] = useState(null);
      const [healthBusy, setHealthBusy] = useState(false);
      const [question, setQuestion] = useState("");
      const [kind, setKind] = useState("plan");
      const dialog = useRef(null);
      const alive = useRef(false);
      const epoch = useRef(0);
      const busyRef = useRef(false);
      const controllers = useRef(new Set());
      const dirtyRef = useRef(false);
      const healthEpoch = useRef(0);

      const call = useCallback(async (endpoint, payload) => {
        const controller = new AbortController();
        controllers.current.add(controller);
        try { return await request(endpoint, payload, controller.signal); }
        finally { controllers.current.delete(controller); }
      }, [request]);

      const accept = useCallback((value, resetDraft) => {
        if (!value || value.sessionId !== sessionId || !value.settings || !value.runtime) {
          throw new Error("协作服务返回了无效的会话状态。");
        }
        setSnapshot(value);
        if (resetDraft || !dirtyRef.current) {
          dirtyRef.current = false;
          setDraft(settingsOf(value.settings));
        }
      }, [sessionId]);

      const refresh = useCallback(async () => {
        if (busyRef.current) return;
        const current = ++epoch.current;
        try {
          const value = await call("get", {});
          if (alive.current && current === epoch.current) { accept(value, false); setReadError(""); }
        } catch (failure) {
          if (alive.current && current === epoch.current && failure?.name !== "AbortError") setReadError(errorText(failure));
        }
      }, [call, accept]);

      const perform = useCallback(async (action, endpoint, payload) => {
        if (busyRef.current) return;
        busyRef.current = true;
        const current = ++epoch.current;
        setBusy(action); setError(""); setNotice("");
        try {
          const value = await call(endpoint, payload);
          if (alive.current && current === epoch.current) {
            accept(value, endpoint === "configure");
            setReadError("");
            setNotice(action === "保存设置" ? "本会话设置已保存。" : action === "取消调用" ? "已请求取消本会话的协作调用。" : "");
          }
        } catch (failure) {
          if (alive.current && current === epoch.current && failure?.name !== "AbortError") setError(errorText(failure));
        } finally {
          busyRef.current = false;
          if (alive.current) setBusy("");
        }
      }, [call, accept]);

      const checkHealth = useCallback(async () => {
        const current = ++healthEpoch.current;
        const controller = new AbortController();
        controllers.current.add(controller);
        setHealthBusy(true);
        try {
          const value = await health(controller.signal);
          if (alive.current && current === healthEpoch.current) setHealthState(value);
        } catch (failure) {
          if (alive.current && current === healthEpoch.current && failure?.name !== "AbortError") setHealthState({ available: false, message: errorText(failure) });
        } finally {
          controllers.current.delete(controller);
          if (alive.current && current === healthEpoch.current) setHealthBusy(false);
        }
      }, [health]);
      const acceptSetupHealth = useCallback(value => {
        healthEpoch.current++;
        setHealthState(value); setHealthBusy(false);
      }, []);

      useEffect(() => {
        alive.current = true;
        refresh();
        return () => {
          alive.current = false;
          epoch.current++;
          for (const controller of controllers.current) controller.abort();
          controllers.current.clear();
        };
      }, [refresh]);

      useEffect(() => {
        const element = dialog.current;
        if (!element) return;
        if (open && !element.open) element.showModal();
        else if (!open && element.open) element.close();
      }, [open]);

      useEffect(() => {
        if (open) { refresh(); checkHealth(); }
      }, [open, refresh, checkHealth]);

      const enabled = snapshot?.settings.enabled === true;
      const running = snapshot?.runtime.status === "running";
      useEffect(() => {
        if (!open && !enabled && !running) return;
        let stopped = false;
        let timer;
        const tick = async () => {
          await refresh();
          if (!stopped) timer = setTimeout(tick, running ? 1500 : 5000);
        };
        timer = setTimeout(tick, running ? 1500 : 5000);
        return () => { stopped = true; clearTimeout(timer); };
      }, [open, enabled, running, refresh]);

      const saved = settingsOf(snapshot?.settings);
      const dirty = snapshot !== null && JSON.stringify(draft) !== JSON.stringify(saved);
      dirtyRef.current = dirty;
      const change = (key, value) => {
        dirtyRef.current = true;
        setNotice("");
        setDraft(previous => ({ ...previous, [key]: value }));
      };
      const toggleFeature = (feature, checked) => change("features", checked ? [...new Set([...draft.features, feature])] : draft.features.filter(x => x !== feature));
      const valid = Number.isInteger(draft.maxCallsPerTurn) && draft.maxCallsPerTurn >= 1 && draft.maxCallsPerTurn <= 12 && Number.isInteger(draft.timeoutSeconds) && draft.timeoutSeconds >= 30 && draft.timeoutSeconds <= 1800;
      const blocked = Boolean(busy) || !snapshot;
      const statusLabel = !snapshot ? (readError ? "未连接" : "读取中") : readError ? "连接异常" : running ? "运行中" : snapshot.runtime.status === "error" ? "调用失败" : enabled ? "已开启" : "关闭";
      const statusKind = error || readError || snapshot?.runtime.status === "error" ? "error" : running ? "running" : enabled ? "enabled" : "disabled";
      const runtimeLabel = running ? "Codex 正在处理本会话的请求" : snapshot?.runtime.status === "error" ? "上次协作调用失败" : enabled ? "协作已开启，等待请求" : "协作已关闭";

      return h(React.Fragment, null,
        h("button", { className: "dcb-entry", type: "button", onClick: () => setOpen(true), "aria-label": `Codex 协作设置：${statusLabel}`, title: "仅管理当前会话的 Codex 协作" },
          h("span", { className: "dcb-dot", "data-state": statusKind, "aria-hidden": true }), "Codex 协作", h("span", null, statusLabel)),
        h("dialog", { ref: dialog, className: "dcb", "aria-label": "当前会话的 Codex 协作", "data-shortcut-modal": "codex-bridge", onCancel: event => { event.preventDefault(); setOpen(false); }, onClose: () => setOpen(false) },
          h("header", { className: "dcb-head" },
            h("div", null, h("h2", null, "Codex 协作"), h("p", { className: "dcb-help" }, "仅对当前会话生效")),
            h("button", { className: "dcb-close", type: "button", onClick: () => setOpen(false), "aria-label": "关闭协作设置面板" }, "关闭面板")),
          h("div", { className: "dcb-main" },
            h("section", null,
              check("在本会话启用协作", enabled, value => {
                // Disabling always uses the saved configuration so an unfinished edit cannot block cancellation.
                const settings = value ? { ...draft, enabled: true } : { ...saved, enabled: false };
                if (value && !valid) { setError("每轮调用次数须为 1–12 的整数，超时须为 30–1800 秒的整数。"); return; }
                perform(value ? "开启协作" : "关闭协作", "configure", { settings });
              }, blocked, "dcb-switch"),
              h("p", { className: "dcb-help dcb-space" }, "关闭会停止新的协作请求并取消进行中的协作调用。已有训练任务仍由 Harness 管理。")),
            h("div", { className: "dcb-status", "aria-live": "polite" },
              h("div", { className: "dcb-row dcb-between" }, h("span", null, busy ? busy + "…" : runtimeLabel),
                running && h("button", { type: "button", disabled: Boolean(busy), onClick: () => perform("取消调用", "cancel", {}) }, "取消当前调用")),
              snapshot?.runtime.startedAt && running && h("p", { className: "dcb-help" }, "开始于 " + new Date(snapshot.runtime.startedAt).toLocaleString()),
              snapshot?.runtime.error && h("p", { className: "dcb-error" }, errorText(snapshot.runtime.error)),
              (error || readError) && h("div", { role: "alert" }, h("p", { className: "dcb-error" }, error || readError), h("button", { type: "button", className: "dcb-space", disabled: Boolean(busy), onClick: () => { setError(""); refresh(); } }, "重新读取状态")),
              notice && h("p", { className: "dcb-help" }, notice)),
            open && h(ModelPicker, { rpc, draft, blocked, change }),
            open && h(QuotaPanel, { rpc }),
            h(SetupPanel, { open, rpc, healthState, healthBusy, checkHealth, onHealth: acceptSetupHealth, running }),
            h("section", null, h("h3", null, "协作功能"),
              h("div", { className: "dcb-grid" }, FEATURES.map(([feature, label]) => h(React.Fragment, { key: feature }, check(label, draft.features.includes(feature), value => toggleFeature(feature, value), blocked)))),
              check("自动识图（当前会话）", draft.autoVision, value => change("autoVision", value), blocked),
              h("p", { className: "dcb-help" }, "收到图片时交给 Codex 分析，图片会发送给所配置的模型服务；占用本轮调用额度。"),
              h("label", { className: "dcb-label dcb-space" }, "调用模式",
                h("select", { value: draft.mode, disabled: blocked, onChange: event => change("mode", event.target.value) },
                  h("option", { value: "auto" }, "自动协作"), h("option", { value: "manual" }, "仅手动请求"))),
              h("p", { className: "dcb-help dcb-space" }, draft.mode === "auto" ? "每轮开始请求方案，轮末进行审查；DeepSeek 执行时按需调用已选功能。" : "不自动请求方案或审查；可点击下方按钮，或让 DeepSeek 按需调用。")),
            h("section", null, h("h3", null, "共享上下文与记录"),
              check("共享本会话的对话上下文", draft.shareHistory, value => change("shareHistory", value), blocked),
              check("读取本会话的 TASK / PROGRESS 记录", draft.shareRecords, value => change("shareRecords", value), blocked),
              check("每步保存本会话的进度记录", draft.recordSteps, value => change("recordSteps", value), blocked),
              h("p", { className: "dcb-help dcb-space" }, "Codex 以只读方式访问当前工作区，DeepSeek 负责执行修改。"),
              h("p", { className: "dcb-help" }, "开关只控制自动附带内容，不限制工作区文件读取。"),
              snapshot?.workspace && h("p", { className: "dcb-help dcb-space" }, "工作区：", h("code", null, snapshot.workspace)),
              snapshot?.recordsPath && h("p", { className: "dcb-help" }, "协作记录：", h("code", null, snapshot.recordsPath))),
            h("details", null, h("summary", null, "调用限制"),
              h("div", { className: "dcb-grid dcb-space" },
                h("label", { className: "dcb-label" }, "每轮最多调用次数", h("input", { type: "number", min: 1, max: 12, step: 1, value: draft.maxCallsPerTurn, disabled: blocked, onChange: event => change("maxCallsPerTurn", Number(event.target.value)) })),
                h("label", { className: "dcb-label" }, "单次调用超时（秒）", h("input", { type: "number", min: 30, max: 1800, step: 1, value: draft.timeoutSeconds, disabled: blocked, onChange: event => change("timeoutSeconds", Number(event.target.value)) })))),
            h("div", { className: "dcb-row dcb-between" },
              h("span", { className: "dcb-help", "aria-live": "polite" }, dirty ? "有未保存的设置" : snapshot ? "设置已与当前会话同步" : "正在读取设置"),
              h("button", { type: "button", className: "dcb-primary", disabled: blocked || !dirty || !valid, onClick: () => perform("保存设置", "configure", { settings: { ...draft, enabled } }) }, "保存本会话设置")),
            !valid && h("p", { className: "dcb-error", role: "alert" }, "每轮调用次数须为 1–12 的整数，超时须为 30–1800 秒的整数。"),
            h("section", { className: "dcb-divider" },
              h("h3", null, "手动请求 Codex"),
              h("label", { className: "dcb-label dcb-space" }, "请求类型",
                h("select", { value: kind, disabled: blocked || running, onChange: event => setKind(event.target.value) }, FEATURES.map(([key, label]) => h("option", { key, value: key }, label)))),
              h("label", { className: "dcb-label dcb-space" }, "需要解决的问题",
                h("textarea", { value: question, disabled: blocked || running, placeholder: "例如：结合当前任务与进度记录，比较下一步的实现方案。", onChange: event => setQuestion(event.target.value) })),
              h("div", { className: "dcb-row dcb-between dcb-space" },
                h("span", { className: "dcb-help" }, !enabled ? "先为本会话开启协作" : !saved.features.includes(kind) ? "先启用并保存对应的协作功能" : dirty ? "请求使用已保存的设置" : "结果会显示在下方"),
                h("button", { type: "button", className: "dcb-primary", disabled: blocked || running || !enabled || !saved.features.includes(kind) || !question.trim() || healthState?.available === false || healthState?.authenticated === false,
                  onClick: () => perform("启动请求", "run", { kind, question: question.trim() }) }, running ? "正在运行" : "发送请求"))),
            h(Result, { result: snapshot?.lastResult }))));
    }

    function SessionEntry({ sessionId, rpc }) {
      // Slot injections can be recalculated for ordinary parent renders. Bind
      // callbacks here so only an actual session change restarts its effects.
      const request = useCallback((endpoint, payload, signal) => rpc(endpoint, { ...payload, sessionId }, signal), [rpc, sessionId]);
      const health = useCallback(signal => rpc("health", {}, signal), [rpc]);
      if (typeof sessionId !== "string" || !sessionId) return null;
      return h(SessionControl, { sessionId, request, health, rpc, key: sessionId });
    }

    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => style.remove();
      }, "codex-bridge: client styles");

      const rpc = async (endpoint, payload, signal) => {
        const result = await ctx.connection.rpc.call(CHANNEL, ENDPOINT_PREFIX + endpoint, payload, signal);
        if (!result || result.ok !== true) throw new Error(errorText(result?.error || "协作服务返回无效响应。"));
        return result.value;
      };
      ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
        name: "conversation.input.right",
        id: "codex-bridge",
        order: 30,
        inject: () => ({ rpc }),
      }, SessionEntry));
    }

    return { apply, inject: ["slots", "connection"] };
  },
});
