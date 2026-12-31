# 开发与验证

需要 Node.js 22.19.0 或更高版本。运行时依赖由 DeepSeek Harness 提供；普通单元测试无需安装 Harness 或调用模型。

```powershell
node --test test/*.test.js
npm run check
```

## 可选的 Harness 集成测试

0.7.1 支持 `0.4.0-rc.1` 和 `0.4.0-rc.2`，本次以 rc.2 为验收目标。将 `DSH_RUNTIME_ROOT` 指向完整分发中的 `dsh/node_modules/@deepseek-ai`，再执行上述测试。没有可用宿主时，3 项集成用例会跳过。显式指定的路径无效时，测试会失败。

对于桌面版 ASAR 安装，可在 `.test-workspace/rc2/` 下解出 `resources/app.asar` 内的 `dsh/`，并按相同相对路径合并 `resources/app.asar.unpacked/dsh/` 中的文件。保留整个 `node_modules`，包括非 scoped 依赖。使用与该分发配套的 Node。以下示例在临时 PowerShell 会话中运行，测试只使用临时目录和模拟顾问。

```powershell
$env:DSH_RUNTIME_ROOT = (Resolve-Path '.test-workspace/rc2/dsh/node_modules/@deepseek-ai').Path
node --test test/*.test.js
```

界面检查单独运行，使用真实 Harness 的 React、ModuleLoader、Connection，并以隔离服务模拟顾问结果，不发送真实模型请求：

```powershell
$env:CODEX_RUNTIME_MODULES = 'D:/dev/browser-tools/node_modules'
$env:CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
node test/client-smoke.cjs
```

`CODEX_RUNTIME_MODULES` 必须包含已安装的 `playwright` 包，`CHROME_PATH` 指向可用 Chrome。脚本输出保存在被 Git 忽略的 `.test-workspace/`。

## 打包

在项目根目录执行 `npm pack --ignore-scripts` 生成 `.tgz`。发布清单只包含 `src/`、`cordis.patch.yml`、README、LICENSE 和 CHANGELOG。Windows 便携安装包应包含该 `.tgz`、`portable/Install.cmd`、`portable/Install.ps1`、`portable/安装说明.md` 和 LICENSE；版本号需与安装脚本一致。

安装包不包含 Codex CLI、模型、账号或 Harness。CLI 在目标电脑由插件按需安装，使用者自行完成官方登录。

请不要提交本机验收记录、环境备份、聊天记录、工作区内容或任何凭据。报告问题时注明插件/Harness 版本、系统和脱敏后的错误消息。
