# 开发与验证

需要 Node.js 22.19.0 或更高版本。运行时依赖由 DeepSeek Harness 提供；普通单元测试无需安装 Harness 或调用模型。

```powershell
node --test test/*.test.js
npm run check
```

## 可选的 Harness 集成测试

已验证的宿主版本为 `0.2.1-rc.3`。设置 `DSH_RUNTIME_ROOT` 指向安装目录下 `resources/app/dsh/node_modules/@deepseek-ai`，再执行上述测试。没有可用宿主时，相关集成用例会跳过；跳过不代表已完成宿主验收。

界面检查单独运行，使用真实 Harness 的 React、ModuleLoader、Connection，并以隔离服务模拟顾问结果，不发送真实模型请求：

```powershell
$env:DSH_MODULES = 'D:/Apps/DeepSeek Harness/resources/app/dsh/node_modules'
$env:CODEX_RUNTIME_MODULES = 'D:/dev/browser-tools/node_modules'
$env:CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
node test/client-smoke.cjs
```

`CODEX_RUNTIME_MODULES` 必须包含已安装的 `playwright` 包，`CHROME_PATH` 指向可用 Chrome。脚本输出保存在被 Git 忽略的 `.test-workspace/`。

## 打包

在项目根目录执行 `npm pack --ignore-scripts` 生成 `.tgz`。发布清单只包含 `src/`、`cordis.patch.yml`、README、LICENSE 和 CHANGELOG。Windows 便携安装包应包含该 `.tgz`、`portable/Install.cmd`、`portable/Install.ps1`、`portable/安装说明.md` 和 LICENSE；版本号需与安装脚本一致。

安装包不包含 Codex CLI、模型、账号或 Harness。CLI 在目标电脑由插件按需安装，使用者自行完成官方登录。

请不要提交本机验收记录、环境备份、聊天记录、工作区内容或任何凭据。报告问题时注明插件/Harness 版本、系统和脱敏后的错误消息。
