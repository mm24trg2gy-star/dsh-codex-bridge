import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { codexEnvironment, resolveCodexCommand, terminateTree } from './codex-runner.js';
import { inspectEnvironment, prepareTerminal, syncTerminalProxy } from './environment-check.js';

// This is fixed application code, never assembled from an RPC payload. The
// official installer verifies its release archives and configures user PATH.
// Verify its publisher before executing it; do not relax TLS/signature checks.
const INSTALL_BOOTSTRAP = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
try {
  $proxyUri = @($env:HTTPS_PROXY, $env:HTTP_PROXY, $env:ALL_PROXY) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1
  if ($proxyUri) {
    $proxy = New-Object System.Net.WebProxy($proxyUri)
    $proxy.BypassProxyOnLocal = $true
    [System.Net.WebRequest]::DefaultWebProxy = $proxy
    $PSDefaultParameterValues['Invoke-WebRequest:Proxy'] = $proxyUri
    $PSDefaultParameterValues['Invoke-RestMethod:Proxy'] = $proxyUri
  }
  Invoke-WebRequest -UseBasicParsing -Uri 'https://chatgpt.com/codex/install.ps1' -TimeoutSec 60 -OutFile $env:DSH_CODEX_INSTALL_SCRIPT
} catch { exit 20 }
try {
  $signature = Get-AuthenticodeSignature -LiteralPath $env:DSH_CODEX_INSTALL_SCRIPT
  if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?:^|,\s*)O="?OpenAI OpCo, LLC"?(?:,|$)') { exit 21 }
} catch { exit 21 }
try {
  $global:LASTEXITCODE = 0
  & $env:DSH_CODEX_INSTALL_SCRIPT
  if ($LASTEXITCODE -ne 0) { exit 22 }
  exit 0
} catch { exit 22 }
`;

const MESSAGES = {
  SETUP_UNSUPPORTED: '一键安装目前支持 Windows；已有 CLI 可以继续使用登录功能。',
  SETUP_BUSY: '安装或登录正在进行，请等待完成或先取消。',
  SETUP_DISPOSED: '安装服务已关闭，请重新打开插件。',
  SETUP_ARGUMENT: '只能选择环境检查、配置 CLI、同步系统代理或登录。',
  SETUP_CANCELLED: '已取消。已完成的安装步骤不会自动撤销。',
  SETUP_TIMEOUT: '操作超时。请检查网络和代理设置后重试。',
  SETUP_LAUNCH_FAILED: '无法启动安装或登录程序，请检查 Windows 安全软件或程序权限。',
  SETUP_OUTPUT_LIMIT: '安装或登录程序输出异常，操作已停止。',
  SETUP_DOWNLOAD_FAILED: '无法下载官方安装程序，请检查网络和代理设置后重试。',
  SETUP_SIGNATURE_FAILED: '官方安装程序的数字签名未通过验证，已停止安装。',
  SETUP_INSTALL_FAILED: 'Codex CLI 安装未完成。请检查网络、目录权限或已有安装冲突后重试。',
  SETUP_VERIFY_FAILED: '安装已结束，但尚未找到可运行的 Codex CLI，请重新检查连接。',
  SETUP_LOGIN_FAILED: '登录未完成，请重新点击登录并在浏览器中完成确认。',
  SETUP_NOT_FOUND: '尚未找到可运行的 Codex CLI，请先安装。',
  SETUP_ENVIRONMENT: '当前用户安装目录配置无效，请检查 Windows 用户目录设置。',
  SETUP_CHECK_FAILED: '暂时无法检查 Codex 状态，请重新检查连接。',
  SETUP_TERMINAL_FAILED: 'CLI 可运行，但终端环境尚未配好。请查看检测结果中的 PATH、PowerShell 和权限提示。',
};

function fail(code) {
  return Object.assign(new Error(MESSAGES[code] || MESSAGES.SETUP_CHECK_FAILED), { code });
}

/** Runs one fixed setup operation. Never returns or retains stdout/stderr. */
export async function runSetupProcess({ file, args, env, signal, timeoutMs }) {
  if (!isAbsolute(file) || !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw fail('SETUP_ARGUMENT');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) throw fail('SETUP_ARGUMENT');
  if (signal?.aborted) throw fail('SETUP_CANCELLED');
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let stopping = false;
    let timer;
    let bytes = 0;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(result);
    };
    const stop = error => {
      if (settled || stopping) return;
      stopping = true;
      void terminateTree(child).then(() => finish(error), () => finish(error));
    };
    const abort = () => stop(fail('SETUP_CANCELLED'));
    try {
      child = spawn(file, args, {
        cwd: homedir(), env, shell: false, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch { finish(fail('SETUP_LAUNCH_FAILED')); return; }
    const drain = chunk => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) stop(fail('SETUP_OUTPUT_LIMIT'));
    };
    child.stdout.on('data', drain);
    child.stderr.on('data', drain);
    child.once('error', () => { if (!stopping) finish(fail('SETUP_LAUNCH_FAILED')); });
    child.once('close', code => { if (!stopping) finish(null, { code }); });
    timer = setTimeout(() => stop(fail('SETUP_TIMEOUT')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function safeHealth(health) {
  const available = health?.available === true;
  const authenticated = available && health?.authenticated === true;
  const version = typeof health?.version === 'string' && /^codex(?:-cli)?\s+\d[\w.+-]{0,60}$/i.test(health.version) ? health.version : null;
  return {
    available, authenticated, version,
    reason: authenticated ? 'ready' : available ? 'not_authenticated' : 'not_found',
    message: authenticated ? 'Codex CLI 已登录。' : available ? 'Codex CLI 可运行，请完成 ChatGPT 登录。' : '未找到可运行的 Codex CLI。',
  };
}

function installerEnvironment(source, scriptPath) {
  const env = { ...source };
  // Ignore ambient updater/installer switches, so this button always means a
  // regular current-user CLI install, never a daemon migration or custom path.
  for (const key of Object.keys(env)) {
    if (/^CODEX_INSTALL|^CODEX_RELEASE$|^CODEX_UPDATE_FROM_RELEASE$|^CODEX_NON_INTERACTIVE$/i.test(key)) delete env[key];
  }
  const localAppData = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  if (!isAbsolute(localAppData) || (env.CODEX_HOME && !isAbsolute(env.CODEX_HOME))) throw fail('SETUP_ENVIRONMENT');
  env.LOCALAPPDATA = localAppData;
  env.CODEX_INSTALL_DIR = join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin');
  env.CODEX_NON_INTERACTIVE = '1';
  env.CODEX_RELEASE = 'latest';
  env.CODEX_INSTALLER_USE_RELEASES_OPENAI_COM = 'true';
  env.DSH_CODEX_INSTALL_SCRIPT = scriptPath;
  // Keep the official installer's own download/extraction directories inside
  // our cleanup scope even if cancellation prevents its PowerShell finally.
  env.TEMP = env.TMP = dirname(scriptPath);
  return env;
}

/** Global machine setup; construction/get never install, log in, or spawn. */
export class SetupService {
  #healthCheck;
  #resolveCommand;
  #runProcess;
  #environment;
  #platform;
  #stateDir;
  #environmentCheck;
  #terminalSetup;
  #proxySetup;
  #controller;
  #task;
  #disposed = false;
  #state = { phase: 'idle', busy: false, supported: false, action: null, message: '可检查完整环境，并配置 CLI 与终端命令。', health: null, environment: null, errorCode: null };

  constructor({ healthCheck, resolveCommand = resolveCodexCommand, runProcess = runSetupProcess, environment = codexEnvironment, platform = process.platform,
    stateDir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugins', 'codex-bridge'),
    environmentCheck = inspectEnvironment, terminalSetup = prepareTerminal, proxySetup = syncTerminalProxy } = {}) {
    if (typeof healthCheck !== 'function') throw new TypeError('SetupService requires a healthCheck function.');
    this.#healthCheck = healthCheck;
    this.#resolveCommand = resolveCommand;
    this.#runProcess = runProcess;
    this.#environment = environment;
    this.#platform = platform;
    this.#stateDir = stateDir;
    this.#environmentCheck = environmentCheck;
    this.#terminalSetup = terminalSetup;
    this.#proxySetup = proxySetup;
    this.#state.supported = platform === 'win32';
  }

  get() { return structuredClone(this.#state); }

  start(payload) {
    if (this.#disposed) throw fail('SETUP_DISPOSED');
    if (!payload || Array.isArray(payload) || Object.keys(payload).length !== 1 || !['install', 'login', 'check', 'proxy'].includes(payload.action)) throw fail('SETUP_ARGUMENT');
    if (this.#state.busy) throw fail('SETUP_BUSY');
    if (['install', 'proxy'].includes(payload.action) && this.#platform !== 'win32') throw fail('SETUP_UNSUPPORTED');
    const action = payload.action;
    const controller = this.#controller = new AbortController();
    this.#state = {
      ...this.#state, phase: action === 'login' ? 'logging_in' : action === 'check' ? 'checking' : 'installing', busy: true, action, errorCode: null,
      message: action === 'login' ? '正在准备登录，请在打开的浏览器中完成 ChatGPT 确认…' : '正在检查运行时、终端命令、目录权限、空间和网络…',
    };
    this.#task = Promise.resolve().then(() => this.#perform(action, controller.signal)).catch(error => {
      const code = controller.signal.aborted ? 'SETUP_CANCELLED' : Object.hasOwn(MESSAGES, error?.code) ? error.code : 'SETUP_CHECK_FAILED';
      this.#state = { ...this.#state, phase: code === 'SETUP_CANCELLED' ? 'cancelled' : 'error', errorCode: code, message: MESSAGES[code] };
    }).finally(() => {
      this.#state.busy = false;
      this.#controller = undefined;
    });
    return this.get();
  }

  cancel() {
    if (this.#state.busy) {
      this.#controller?.abort();
      this.#state = { ...this.#state, phase: 'cancelled', errorCode: 'SETUP_CANCELLED', message: '正在停止安装或登录…' };
    }
    return this.get();
  }

  async dispose() {
    this.#disposed = true;
    this.cancel();
    await this.#task;
  }

  #assertActive(signal) { if (signal.aborted) throw fail('SETUP_CANCELLED'); }

  async #health(signal) {
    const result = await this.#healthCheck(signal);
    this.#assertActive(signal);
    const health = safeHealth(result);
    this.#state.health = health;
    return health;
  }

  #ready(health) {
    this.#state = {
      ...this.#state, phase: 'ready', errorCode: null, health,
      message: this.#state.environment && !this.#state.environment.ready
        ? this.#state.environment.localReady ? '本地必要环境已就绪；网络探测提示请查看下方。' : '检查已完成，请处理下方标出的项目。'
        : health.authenticated ? 'Codex CLI 已就绪，可以在终端或需要的会话中使用。' : 'Codex CLI 已就绪。点击“打开浏览器登录”完成账号连接。',
    };
  }

  async #inspect(health, signal) {
    const report = await this.#environmentCheck({ health, signal, stateDir: this.#stateDir, platform: this.#platform });
    this.#assertActive(signal);
    this.#state.environment = report;
    return report;
  }

  async #perform(action, signal) {
    this.#assertActive(signal);
    const before = await this.#health(signal);
    if (action === 'check') { await this.#inspect(before, signal); this.#ready(before); return; }
    if (action === 'proxy') {
      this.#state.message = '正在将当前已启用的系统手动代理同步到新终端…';
      await this.#proxySetup({ signal, stateDir: this.#stateDir });
      this.#assertActive(signal);
      await this.#inspect(before, signal); this.#ready(before); return;
    }
    if (action === 'login' && before.authenticated) { this.#ready(before); return; }
    const env = await this.#environment();
    this.#assertActive(signal);
    if (action === 'install') {
      const report = await this.#inspect(before, signal);
      if (before.available && report.terminalReady && report.terminalDirect) { this.#ready(before); return; }
      let command;
      if (before.available) { try { command = await this.#resolveCommand(); } catch { /* Repair with the installer. */ } }
      const desktopCache = command && /[\\/]OpenAI[\\/]Codex[\\/]bin[\\/][^\\/]+[\\/]codex\.exe$/i.test(command.file);
      if (!command || desktopCache) {
        const directory = await mkdtemp(join(tmpdir(), 'dsh-codex-setup-'));
        try {
          this.#assertActive(signal);
          const installEnv = installerEnvironment(env, join(directory, 'install.ps1'));
          this.#state.message = '正在下载并验证官方安装程序，安装 CLI 和配置用户 PATH…';
          const result = await this.#runProcess({
            file: join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
            args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(INSTALL_BOOTSTRAP, 'utf16le').toString('base64')],
            env: installEnv, signal, timeoutMs: 600000,
          });
          this.#assertActive(signal);
          if (result.code !== 0) throw fail(({ 20: 'SETUP_DOWNLOAD_FAILED', 21: 'SETUP_SIGNATURE_FAILED' })[result.code] || 'SETUP_INSTALL_FAILED');
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
      try { command = await this.#resolveCommand(); } catch { throw fail('SETUP_VERIFY_FAILED'); }
      this.#assertActive(signal);
      this.#state.message = '正在配置用户 PATH，并验证新 PowerShell / CMD 中的 codex 命令…';
      await this.#terminalSetup({ command, signal, stateDir: this.#stateDir });
      this.#assertActive(signal);
      const after = await this.#health(signal);
      if (!after.available) throw fail('SETUP_VERIFY_FAILED');
      const afterReport = await this.#inspect(after, signal);
      if (!afterReport.terminalReady) throw fail('SETUP_TERMINAL_FAILED');
      this.#ready(after);
    } else {
      let command;
      try { command = await this.#resolveCommand(); } catch { throw fail('SETUP_NOT_FOUND'); }
      this.#assertActive(signal);
      const result = await this.#runProcess({ file: command.file, args: [...command.args, 'login'], env, signal, timeoutMs: 300000 });
      this.#assertActive(signal);
      if (result.code !== 0) throw fail('SETUP_LOGIN_FAILED');
      const after = await this.#health(signal);
      if (!after.authenticated) throw fail('SETUP_LOGIN_FAILED');
      await this.#inspect(after, signal);
      this.#ready(after);
    }
  }
}
