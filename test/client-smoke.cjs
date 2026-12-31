/* Manual UI integration smoke: node test/client-smoke.cjs
 * Uses the installed DSH React, ModuleLoader and authenticated RPC caller.
 * Only the host endpoints and slot placement are isolated fixtures.
 * This file intentionally does not match node --test test/*.test.js.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { pathToFileURL } = require("node:url");
const { createRequire } = require("node:module");

const project = path.resolve(__dirname, "..");
const dshRoot = process.env.DSH_RUNTIME_ROOT || (process.env.DSH_MODULES && path.join(process.env.DSH_MODULES, "@deepseek-ai"));
assert.ok(dshRoot, "Set DSH_RUNTIME_ROOT to the extracted node_modules/@deepseek-ai directory");
const runtimeModules = process.env.CODEX_RUNTIME_MODULES || path.join(process.env.USERPROFILE, ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules");
const runtimeRequire = createRequire(path.join(runtimeModules, "package.json"));
const { chromium } = runtimeRequire("playwright");
const output = path.join(project, ".test-workspace", "client-smoke");
const defaults = { enabled: false, mode: "auto", features: ["plan", "review"], shareHistory: true, shareRecords: true, recordSteps: true, model: "", reasoningEffort: "", maxCallsPerTurn: 3, timeoutSeconds: 300 };

async function main() {
  fs.mkdirSync(output, { recursive: true });
  // The 0.4 browser loader resolves React through a stage-one provider and its
  // local chunks. No minified shell symbols or full desktop boot are needed.
  const reactPackage = path.join(dshRoot, "dsh-client-ui-react");
  const react = JSON.parse(fs.readFileSync(path.join(reactPackage, "package.json"), "utf8"));
  const reactLib = path.join(reactPackage, "lib");
  const reactBundle = fs.readdirSync(reactLib).filter(file => /^client(?:\.[\w.-]+)?\.js$/.test(file))
    .map(file => fs.readFileSync(path.join(reactLib, file), "utf8")).join("\n");
  const modulePackage = path.join(dshRoot, "dsh-client-modules/lib");
  const { bootInjections } = await import(pathToFileURL(path.join(modulePackage, "index.js")).href);
  const { name: id, version: rev } = react;
  const manifest = {
    rev: "isolated-client-smoke", release: { version: rev },
    entries: [{ id, rev, url: "react.js", immediately: react.dsh.client.immediately }],
    batches: [{ phase: "bootstrap", rev, url: "react.js", entries: [id] }],
  };
  const bootstrap = bootInjections(manifest).find(row => row.kind === "script").text;
  const records = new Map();
  const calls = [];
  let rejectConfigure = false;
  let healthDelayMs = 1000;
  let setupState = { phase: "idle", busy: false, action: null, message: "可检查环境，或安装 Codex CLI。", health: null, errorCode: null };
  let setupStartDelayMs = 0;
  let setupStarted;
  const getState = sessionId => {
    assert.ok(["session-A", "session-B"].includes(sessionId), "RPC must bind an exact known session");
    if (!records.has(sessionId)) records.set(sessionId, {
      sessionId, settings: structuredClone(defaults), runtime: { status: "idle" }, lastResult: null,
      workspace: "E:/smoke-project", recordsPath: `E:/smoke-project/.codex-bridge/${sessionId}`,
    });
    return records.get(sessionId);
  };
  const assets = new Map([
    ["/bootstrap.js", bootstrap],
    ["/modules.js", fs.readFileSync(path.join(modulePackage, "client.js"), "utf8")],
    ["/connection.js", fs.readFileSync(path.join(dshRoot, "dsh-client-connection/lib/client.browser.js"), "utf8")],
    ["/bridge.js", fs.readFileSync(path.join(project, "src/client.js"), "utf8")],
    ["/react.js", reactBundle],
  ]);

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DSH Codex Bridge UI smoke</title><style>body{font:14px system-ui;margin:28px;background:#f7f8fb;color:#20242c}#app{padding:20px;background:#fff;border:1px solid #ddd;border-radius:12px}</style><script src="/bootstrap.js"></script><script src="/modules.js"></script><script src="/connection.js"></script><script src="/bridge.js"></script></head><body><h1>DSH session toolbar</h1><div id="app"></div><script type="module">
    import '/react.js';
    const modules = window.__ModuleLoader__.create({boot:${JSON.stringify(manifest)},staticModules:[]});
    const connectionPlugin = await modules.import('@deepseek-ai/dsh-client-connection');
    const plugin = await modules.import('dsh-codex-bridge');
    const React = await modules.import('react');
    const ReactDOM = await modules.import('react-dom/client');
    let registration;
    const cleanups=[];
    const ctx={
      effect(fn){const cleanup=fn();if(typeof cleanup==='function')cleanups.push(cleanup);},
      provide(name,value){this[name]=value;},
      slots:{inject(name,callback){if(name!=='conversation.input.right')throw new Error('Unexpected slot');return callback();},register(options,Component){registration={options,Component};return()=>{};}}
    };
    connectionPlugin.installConnection(ctx,{location:window.location});
    plugin.apply(ctx);
    const root=ReactDOM.createRoot(document.getElementById('app'));
    window.mountSession=sessionId=>root.render(React.createElement(registration.Component,{sessionId,...registration.options.inject(sessionId)}));
    window.disposeSmoke=()=>{root.unmount();cleanups.reverse().forEach(fn=>fn());};
    window.mountSession('session-A');
    window.smokeReady={reactVersion:React.version,loader:window.__ModuleLoader__.mode,connection:typeof ctx.connection.rpc.call};
  </script></body></html>`;

  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, "http://localhost").pathname;
      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "bridge_smoke_auth=authenticated; HttpOnly; SameSite=Strict; Path=/" });
        return res.end(html);
      }
      if (pathname === "/favicon.ico") { res.writeHead(204); return res.end(); }
      if (req.method === "GET" && assets.has(pathname)) {
        res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
        return res.end(assets.get(pathname));
      }
      if (req.method === "POST" && pathname.startsWith("/api/codex-bridge/")) {
        if (!req.headers.cookie?.includes("bridge_smoke_auth=authenticated")) { res.writeHead(401); return res.end("unauthorized"); }
        let text = "";
        for await (const chunk of req) text += chunk;
        const envelope = JSON.parse(text);
        assert.equal(envelope.type, "client-request");
        assert.equal(pathname, "/api/" + envelope.method);
        assert.ok(envelope.method.startsWith("codex-bridge/"));
        assert.ok(envelope.rpcId);
        const method = envelope.method.slice("codex-bridge/".length);
        calls.push({ method, payload: envelope.payload });
        const reply = result => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ type: "server-response", rpcId: envelope.rpcId, result }));
        };
        if (method === "quota") {
          assert.deepEqual(envelope.payload, {});
          return reply({ ok: true, value: { windows: [{ minutes: 300, remaining: 0 }], points: "92" } });
        }
        if (method === "models") {
          assert.deepEqual(envelope.payload, {});
          return reply({ ok: true, value: [
            { slug: "example", displayName: "Example", levels: ["low", "high", "future"] },
            { slug: "small", displayName: "Small", levels: ["low"] },
          ] });
        }
        if (method === "health") {
          await new Promise(resolve => setTimeout(resolve, healthDelayMs));
          if (!res.destroyed) return reply({ ok: true, value: { available: true, authenticated: true, version: "installed-runtime-smoke", message: "Codex CLI 可用" } });
          return;
        }
        if (method.startsWith("setup-")) {
          assert.equal(envelope.payload.sessionId, undefined, "environment RPC is global, never session-bound");
          if (method === "setup-start") {
            assert.equal(setupState.busy, false, "UI must not submit duplicate setup actions");
            assert.ok(["install", "login", "check", "proxy"].includes(envelope.payload.action));
            setupState = { ...setupState, phase: envelope.payload.action === "install" ? "installing" : "logging_in", action: envelope.payload.action, busy: true,
              message: envelope.payload.action === "install" ? "正在下载官方 Codex CLI…" : envelope.payload.action === "login" ? "请在浏览器完成登录。" : "正在检查完整环境…", health: null };
            setupStarted?.();
            if (setupStartDelayMs) await new Promise(resolve => setTimeout(resolve, setupStartDelayMs));
          } else if (method === "setup-cancel") setupState = { ...setupState, phase: "cancelled", busy: false, message: "已取消环境配置。" };
          else assert.equal(method, "setup-get");
          return reply({ ok: true, value: setupState });
        }
        const state = getState(envelope.payload.sessionId);
        if (method === "configure") {
          if (rejectConfigure) { rejectConfigure = false; return reply({ ok: false, error: { code: "smoke/rejected", message: "模拟：设置保存失败", details: {} } }); }
          state.settings = structuredClone(envelope.payload.settings);
          if (!state.settings.enabled) state.runtime = { status: "idle" };
        } else if (method === "run") {
          assert.equal(state.settings.enabled, true);
          state.runtime = { status: "running", runId: "smoke-run", startedAt: new Date().toISOString(), kind: envelope.payload.kind };
        } else if (method === "cancel") state.runtime = { status: "idle" };
        else assert.equal(method, "get");
        return reply({ ok: true, value: state });
      }
      res.writeHead(404); res.end("not found");
    } catch (error) { res.writeHead(500); res.end(String(error.stack || error)); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  let browser;
  let page;
  const errors = [];
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe" });
    page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
    await page.route("**/*", route => route.request().url().startsWith(url) ? route.continue() : route.abort());
    page.setDefaultTimeout(10000);
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.goto(url, { waitUntil: "networkidle" });
    await page.waitForFunction(() => window.smokeReady);
    const runtime = await page.evaluate(() => window.smokeReady);
    assert.equal(runtime.loader, "live");
    assert.equal(runtime.connection, "function");
    assert.ok(runtime.reactVersion.startsWith("19."));
    await page.getByRole("button", { name: "Codex 协作设置：关闭" }).click();
    // DSH's parent slot may render repeatedly while an RPC is pending. Function
    // identities created by inject must not repeatedly abort the same session.
    await page.evaluate(() => {
      const timer = setInterval(() => window.mountSession("session-A"), 50);
      window.stopSmokeChurn = () => clearInterval(timer);
    });
    await page.getByText("Codex CLI 可用 · installed-runtime-smoke", { exact: true }).waitFor({ timeout: 2500 });
    await page.evaluate(() => window.stopSmokeChurn());
    assert.equal(calls.filter(call => call.method === "health").length, 1, "same-session parent rerenders must not restart health");
    healthDelayMs = 0;
    assert.equal(calls.filter(call => call.method === "models").length, 1);
    assert.equal(calls.some(call => call.method === "setup-start"), false, "opening the panel must never install or log in");
    assert.equal(calls.some(call => call.method === "quota"), false, "opening the panel must not query quota");
    await page.getByRole("button", { name: "查看额度", exact: true }).click();
    await page.getByText("5 小时 · 剩余 0%", { exact: true }).waitFor();
    await page.getByText("剩余点数：92", { exact: true }).waitFor();
    assert.equal(calls.filter(call => call.method === "quota").length, 1);
    await page.getByRole("button", { name: "完整环境检查", exact: true }).click();
    await page.getByText("正在检查完整环境…", { exact: true }).waitFor();
    setupState = { ...setupState, phase: "ready", busy: false, message: "检查已完成，请处理下方标出的项目。",
      environment: { checkedAt: new Date().toISOString(), ready: false, terminalReady: false, checks: [
        { id: "runtime", label: "Harness 内置 Node.js", status: "ok", required: true, detail: "24.21.0" },
        { id: "node", label: "系统 Node.js", status: "info", required: false, detail: "未检测到；独立 CLI 无需此项。" },
        { id: "terminal_ps", label: "PowerShell 中的 codex", status: "error", required: true, detail: "请修复用户 PATH。", fix: "install" },
        { id: "proxy", label: "终端代理环境", status: "warning", required: false, detail: "终端尚未继承系统代理。", fix: "proxy" },
      ] } };
    await page.getByRole("list", { name: "逐项环境检查结果" }).waitFor();
    await page.getByText("未检测到；独立 CLI 无需此项。", { exact: true }).waitFor();
    await page.getByRole("button", { name: "同步系统代理到终端", exact: true }).click();
    await page.getByText("正在检查完整环境…", { exact: true }).waitFor();
    setupState = { ...setupState, phase: "ready", busy: false, message: "代理环境已检查。" };
    await page.getByText("代理环境已检查。", { exact: true }).waitFor();
    assert.equal(getState("session-A").settings.enabled, false);
    setupStartDelayMs = 600;
    const started = new Promise(resolve => { setupStarted = resolve; });
    await page.getByRole("button", { name: "配置 CLI 与终端", exact: true }).click();
    await started;
    assert.equal(await page.getByRole("button", { name: "配置 CLI 与终端", exact: true }).isEnabled(), false);
    assert.equal(await page.getByRole("button", { name: "打开浏览器登录", exact: true }).isEnabled(), false);
    await page.getByRole("button", { name: "关闭协作设置面板" }).click();
    assert.equal(setupState.busy, true, "closing panel preserves the explicit background operation");
    await page.getByRole("button", { name: "Codex 协作设置：关闭" }).click();
    await page.getByText("正在下载官方 Codex CLI…", { exact: true }).waitFor();
    await page.getByRole("button", { name: "取消环境配置", exact: true }).click();
    await page.getByText("已取消环境配置。", { exact: true }).waitFor();
    setupStartDelayMs = 0; setupStarted = null;
    await page.getByRole("button", { name: "打开浏览器登录", exact: true }).click();
    await page.getByText("请在浏览器完成登录。", { exact: true }).waitFor();
    setupState = { ...setupState, phase: "ready", busy: false, message: "Codex CLI 已登录，可以开始协作。",
      health: { available: true, authenticated: true, version: "installed-runtime-smoke", message: "Codex CLI 可用" } };
    await page.getByText("Codex CLI 已登录，可以开始协作。", { exact: true }).waitFor();
    assert.equal(getState("session-A").settings.enabled, false, "setup never enables a session");
    await page.getByText("安装教程与排错", { exact: true }).click();
    await page.getByText("打开 Codex 官方安装教程", { exact: true }).waitFor();
    await page.screenshot({ path: path.join(output, "setup.png"), fullPage: true });
    await page.getByText("安装教程与排错", { exact: true }).click();
    const enabled = page.getByRole("checkbox", { name: "在本会话启用协作" });
    const vision = page.getByRole("checkbox", { name: "自动识图（当前会话）", exact: true });
    assert.equal(await enabled.isChecked(), false);
    assert.equal(await vision.isChecked(), false);
    await enabled.click();
    await page.waitForFunction(() => document.querySelector('.dcb-entry').textContent.includes('已开启'));
    const model = page.getByRole("combobox", { name: /Codex 模型/ });
    const effort = page.getByRole("combobox", { name: /⚡ 推理强度/ });
    await model.selectOption("example");
    await effort.selectOption("high");
    await model.selectOption("small");
    assert.equal(await effort.inputValue(), "");
    await effort.selectOption("low");
    await page.getByText("调用限制", { exact: true }).click();
    await page.getByRole("spinbutton", { name: "每轮最多调用次数" }).fill("13");
    assert.equal(await page.getByRole("button", { name: "保存本会话设置" }).isEnabled(), false);
    await page.getByRole("spinbutton", { name: "每轮最多调用次数" }).fill("3");
    await page.getByRole("spinbutton", { name: "单次调用超时（秒）" }).fill("29");
    assert.equal(await page.getByRole("button", { name: "保存本会话设置" }).isEnabled(), false);
    await page.getByRole("spinbutton", { name: "单次调用超时（秒）" }).fill("300");
    await page.getByText("调用限制", { exact: true }).click();
    await page.getByRole("checkbox", { name: "训练结果分析", exact: true }).check();
    await vision.check();
    await page.getByRole("combobox", { name: /调用模式/ }).selectOption("manual");
    await page.getByText("不自动请求方案或审查；可点击下方按钮，或让 DeepSeek 按需调用。", { exact: true }).waitFor();
    await page.getByRole("button", { name: "保存本会话设置" }).click();
    await page.getByText("本会话设置已保存。", { exact: true }).waitFor();
    assert.equal(getState("session-A").settings.mode, "manual");
    assert.equal(getState("session-A").settings.model, "small");
    assert.equal(getState("session-A").settings.reasoningEffort, "low");
    assert.equal(getState("session-A").settings.autoVision, true);
    assert.ok(getState("session-A").settings.features.includes("training"));

    // A rejected mutation must leave the checked switch at the host-confirmed value.
    rejectConfigure = true;
    await enabled.click();
    await page.getByText("模拟：设置保存失败", { exact: true }).waitFor();
    assert.equal(await enabled.isChecked(), true);
    await page.getByRole("button", { name: "重新读取状态" }).click();
    await page.getByRole("button", { name: "关闭协作设置面板" }).click();
    await page.evaluate(() => window.mountSession("session-B"));
    await page.getByRole("button", { name: "Codex 协作设置：关闭" }).click();
    assert.equal(await enabled.isChecked(), false);
    assert.equal(await vision.isChecked(), false);
    assert.equal(await page.getByRole("checkbox", { name: "训练结果分析", exact: true }).isChecked(), false);
    await page.getByRole("button", { name: "关闭协作设置面板" }).click();
    await page.evaluate(() => window.mountSession("session-A"));
    await page.getByRole("button", { name: "Codex 协作设置：已开启" }).click();
    assert.equal(await enabled.isChecked(), true);
    assert.equal(await page.getByRole("combobox", { name: /调用模式/ }).inputValue(), "manual");
    await page.getByLabel("需要解决的问题", { exact: true }).fill("请分析本轮训练结果并决定下一步。");
    await page.getByRole("combobox", { name: /请求类型/ }).selectOption("training");
    await page.getByRole("button", { name: "发送请求", exact: true }).click();
    await page.getByRole("button", { name: "取消当前调用", exact: true }).waitFor();
    await page.getByRole("button", { name: "取消当前调用", exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, "running.png"), fullPage: true });
    await page.getByRole("button", { name: "取消当前调用", exact: true }).click();
    await page.getByText("已请求取消本会话的协作调用。", { exact: true }).waitFor();
    assert.equal(getState("session-A").runtime.status, "idle");
    await page.getByRole("button", { name: "发送请求", exact: true }).click();
    await page.getByRole("button", { name: "取消当前调用", exact: true }).waitFor();
    getState("session-A").runtime = { status: "idle" };
    getState("session-A").lastResult = { answer: "验证集指标改善，建议继续当前配置。", decision: "继续训练", nextSteps: ["保持学习率", "保留当前检查点"], checks: ["核对验证集指标"], finishedAt: new Date().toISOString() };
    await page.getByText("验证集指标改善，建议继续当前配置。", { exact: true }).waitFor({ timeout: 10000 });
    await page.getByText("保持学习率", { exact: true }).waitFor();
    await page.getByText("验证集指标改善，建议继续当前配置。", { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, "result.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: path.join(output, "mobile.png"), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    assert.equal(await page.evaluate(() => { const dialog=document.querySelector('dialog'); return dialog.scrollWidth > dialog.clientWidth; }), false);
    await enabled.click();
    await page.waitForFunction(() => document.querySelector('.dcb-entry').textContent.includes('关闭'));
    assert.equal(getState("session-A").settings.enabled, false);
    assert.ok(calls.some(call => call.method === "cancel"));
    assert.ok(calls.some(call => call.method === "run" && call.payload.sessionId === "session-A"));
    assert.ok(calls.every(call => ["health", "models", "quota"].includes(call.method) || call.method.startsWith("setup-") || ["session-A", "session-B"].includes(call.payload.sessionId)));
    await page.evaluate(() => window.disposeSmoke());
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: ["installed-react-moduleloader", "authenticated-rpc-carrier", "delayed-health-parent-rerenders", "explicit-quota-only", "explicit-setup-only", "full-environment-checklist", "optional-node-explanation", "explicit-proxy-sync", "setup-cancel-reopen", "setup-login-poll", "setup-does-not-enable-session", "setup-tutorial", "default-off", "configure-and-save", "numeric-bounds", "rejected-toggle", "session-isolation", "manual-run", "cancel", "poll-result", "narrow-layout"], dsh: rev, runtime, screenshots: output, rpcCalls: calls.length }, null, 2));
  } catch (error) {
    if (page) {
      await page.screenshot({ path: path.join(output, "failure.png"), fullPage: true }).catch(() => {});
      fs.writeFileSync(path.join(output, "failure.html"), await page.content().catch(() => ""));
    }
    if (errors.length) console.error("Browser errors:", errors);
    throw error;
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
