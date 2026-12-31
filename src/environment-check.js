import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, release } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexEnvironment, resolveCodexCommand, terminateTree } from './codex-runner.js';

const script = fileURLToPath(new URL('./windows-environment.ps1', import.meta.url));
const error = message => new Error(message);
// Exact releases only. DSH includes prereleases even for broad SemVer ranges.
// SemVer build metadata does not affect precedence or exact-range matching.
export const SUPPORTED_DSH_VERSIONS = Object.freeze(['0.4.0-rc.1', '0.4.0-rc.2']);
export function isSupportedDshVersion(version) {
  return typeof version === 'string' &&
    SUPPORTED_DSH_VERSIONS.includes(version.replace(/\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/, ''));
}
const versionAtLeast = (value, minimum) => {
  const parts = String(value).replace(/^v/, '').split('.').map(Number);
  return minimum.every((n, i) => parts[i] === n) || minimum.some((n, i) => parts[i] > n && minimum.slice(0, i).every((m, j) => parts[j] === m));
};

/** Fixed scripts and fixed modes only; no command text or URLs from the UI. */
export async function windowsEnvironment(action, { signal, stateDir, command } = {}) {
  if (!['inspect', 'path', 'proxy'].includes(action)) throw error('未知环境操作。');
  if (process.platform !== 'win32') throw error('自动环境配置目前支持 Windows。');
  const env = await codexEnvironment();
  env.DSH_BRIDGE_STATE_DIR = stateDir;
  env.DSH_BRIDGE_ENV_BACKUP = join(stateDir, 'environment-backups');
  if (action === 'path') {
    const verified = await resolveCodexCommand({ executable: command?.file });
    env.DSH_BRIDGE_CODEX_BIN = dirname(verified.file);
    // Preserve the official installer's stable junction instead of adding its
    // versioned release target to PATH, which would break on the next update.
    const stableBin = join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'OpenAI', 'Codex', 'bin');
    try { await resolveCodexCommand({ executable: join(stableBin, 'codex.exe') }); env.DSH_BRIDGE_CODEX_BIN = stableBin; } catch { /* Reuse an existing npm CLI. */ }
  }
  if (signal?.aborted) throw error('环境检查已取消。');
  return new Promise((resolve, reject) => {
    let child, timer, settled = false, stopping = false, output = '';
    const finish = failure => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (failure) return reject(failure);
      try { resolve(JSON.parse(output.replace(/^\uFEFF/, '').trim())); }
      catch { reject(error('环境检查返回异常，请确认 PowerShell 可正常运行。')); }
    };
    const stop = message => {
      if (settled || stopping) return;
      stopping = true;
      void terminateTree(child).then(() => finish(error(message)), () => finish(error(message)));
    };
    const abort = () => stop('环境操作已取消。');
    try {
      child = spawn(join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action],
        { env, cwd: homedir(), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { finish(error('无法启动 Windows PowerShell。请修复系统 PowerShell 后重试。')); return; }
    let bytes = 0;
    const collect = (chunk, save) => { bytes += chunk.length; if (save) output += chunk.toString('utf8'); if (bytes > 65536) stop('环境检查输出异常，已停止。'); };
    child.stdout.on('data', chunk => collect(chunk, true)); child.stderr.on('data', chunk => collect(chunk, false));
    child.once('error', () => { if (!stopping) finish(error('无法启动 Windows PowerShell。')); });
    child.once('close', code => { if (!stopping) finish(code === 0 ? null : error(action === 'inspect' ? '环境检查未完成，请检查 PowerShell 和本机权限。' : '环境配置未完成，请检查用户目录和注册表权限。')); });
    timer = setTimeout(() => stop('环境检查超时，请检查终端命令与网络后重试。'), 45000);
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
  });
}

async function harnessVersion() {
  try {
    const entry = new URL(import.meta.resolve('@deepseek-ai/dsh-agent'));
    // DSH's executable filesystem intercepts string paths.
    return JSON.parse(await readFile(fileURLToPath(new URL('../package.json', entry)), 'utf8')).version;
  } catch { return null; }
}

export async function inspectEnvironment({ health, signal, stateDir, platform = process.platform, nodeVersion = process.versions.node, hostVersion, probe = windowsEnvironment } = {}) {
  const checks = [];
  const add = (id, label, status, required, detail, fix = null) => checks.push({ id, label, status, required, detail, fix });
  const hv = hostVersion ?? await harnessVersion();
  const compatible = isSupportedDshVersion(hv);
  add('harness', 'Harness 兼容版本', hv ? compatible ? 'ok' : 'error' : 'warning', true, hv ? `${hv}；本插件支持 ${SUPPORTED_DSH_VERSIONS.join(' 和 ')}，其他版本需重新验证。版本匹配不代表端到端调用已验证。` : '无法确认宿主版本，请在 Harness 关于页面核对。');
  add('runtime', 'Harness 内置 Node.js', versionAtLeast(nodeVersion, [22, 19, 0]) ? 'ok' : 'error', true, `${nodeVersion}；要求 22.19.0 或更高，随 Harness 更新。`);
  add('cli', 'Codex CLI 启动', health?.available ? 'ok' : 'error', true, health?.available ? health.version || 'CLI 可以运行。' : '未找到可运行的 CLI，点击配置环境安装。', health?.available ? null : 'install');
  add('login', 'Codex 账号登录', health?.authenticated ? 'ok' : 'warning', true, health?.authenticated ? 'CLI 报告已登录；账号额度与模型权限需实际请求验证。' : '请在浏览器完成登录。', health?.authenticated ? null : 'login');
  let facts = {};
  if (platform === 'win32') {
    try { facts = await probe('inspect', { signal, stateDir }); }
    catch (failure) {
      if (signal?.aborted) throw failure;
      add('system_check', 'Windows 环境检查', 'error', true, failure.message);
    }
    if (facts.powershell) {
      add('windows', 'Windows 与处理器', /^(X64|Arm64)$/i.test(facts.arch) && /^10\./.test(facts.os) ? 'ok' : 'warning', true, `Windows ${facts.os} / ${facts.arch}；自动安装面向 Windows 10/11 x64、ARM64。`);
      add('powershell', 'Windows PowerShell', versionAtLeast(facts.powershell, [5, 1, 0]) ? 'ok' : 'error', true, facts.powershell);
      for (const [id, label, field] of [['terminal_ps','PowerShell 中的 codex','terminalPowerShell'], ['terminal_cmd','CMD 中的 codex','terminalCmd']]) {
        add(id, label, facts[field] ? 'ok' : 'error', true, facts[field] || '按持久化 PATH 启动的新终端无法运行 codex；点击配置环境修复。', facts[field] ? null : 'install');
      }
      add('terminal_home', '终端与插件的 Codex 配置目录', facts.sameHome ? 'ok' : 'warning', true, facts.sameHome ? '使用相同的 CODEX_HOME 配置。' : 'Harness 继承的 CODEX_HOME 与新终端不同，登录或模型配置可能不同；请统一环境后重启。');
      for (const [id, label] of [['node','系统 Node.js'], ['npm','系统 npm'], ['git','Git']]) add(id, label, facts[id] ? 'ok' : 'info', false, facts[id] || '未检测到；独立 Codex CLI 与本插件无需此项。具体项目使用时再安装。');
      add('tar', '安装解包工具 tar', facts.tar ? 'ok' : 'warning', !health?.available, facts.tar || '未找到 tar；独立安装器解包需要 Windows 自带 tar。请修复或更新 Windows 后安装 CLI。');
      for (const [id, label] of [['homeWritable','Codex 用户目录'], ['installWritable','CLI 安装目录'], ['tempWritable','临时目录'], ['stateWritable','插件配置目录']]) add(id, label, facts[id] ? 'ok' : 'error', true, facts[id] ? '临时文件写入与删除测试通过。' : '目录或其已有父目录不可写，请检查当前用户权限。');
      const gb = Number(facts.freeBytes) / 1024 ** 3;
      add('disk', '安装与临时磁盘空间', facts.freeBytes == null ? 'warning' : gb >= 1 ? 'ok' : 'warning', !health?.available, facts.freeBytes == null ? '无法读取可用空间。' : `相关磁盘最少剩余 ${gb.toFixed(1)} GiB；安装预留 1 GiB 更稳妥。`);
      add('proxy', '终端代理环境', facts.systemProxy && !facts.terminalProxy ? 'warning' : 'ok', false, facts.terminalProxy ? '新终端已有代理环境变量，保留原配置。' : facts.systemProxy ? 'Windows 已启用手动代理，新终端未配置代理变量；网络不通时可点击同步系统代理。' : '未检测到终端代理变量或已启用的系统手动代理，将使用直连。', facts.systemProxy && !facts.terminalProxy ? 'proxy' : null);
      for (const [id, label, required] of [['installNetwork','官方安装脚本网络',!health?.available],['releaseNetwork','官方发布文件网络',!health?.available],['terminalNetwork','终端到 ChatGPT 的网络',true],['authNetwork','账号登录服务网络',!health?.authenticated]]) {
        const status = facts[id];
        const reachable = status >= 200 && status < 400;
        add(id, label, reachable ? 'ok' : 'warning', required, reachable ? `HTTPS 可达（HTTP ${status}）；未请求模型。` : status ? `HTTPS 已到达服务器，但匿名探测返回 HTTP ${status}；这不等于 CLI 调用失败，请通过实际请求验证。` : '连接失败或超时，请检查网络与代理。', ['terminalNetwork', 'authNetwork'].includes(id) && facts.systemProxy && !facts.terminalProxy ? 'proxy' : null);
      }
    }
  } else add('platform', '系统环境检查', 'warning', true, `${platform} ${release()}；当前完整检测及自动配置面向 Windows。`);
  add('model_access', '模型权限、额度与项目依赖', 'info', false, '环境检查不发送模型请求。请用手动协作请求验证模型；训练项目的 Python/CUDA 等按项目另行配置。');
  return {
    checkedAt: new Date().toISOString(), checks,
    ready: checks.filter(row => row.required).every(row => row.status === 'ok'),
    localReady: checks.filter(row => row.required && !row.id.endsWith('Network')).every(row => row.status === 'ok'),
    terminalReady: Boolean(facts.terminalPowerShell && facts.terminalCmd), terminalDirect: facts.terminalDirect === true,
  };
}

export async function prepareTerminal({ command, stateDir, signal, probe = windowsEnvironment } = {}) {
  return probe('path', { command, stateDir, signal });
}

export async function syncTerminalProxy({ stateDir, signal, probe = windowsEnvironment } = {}) {
  return probe('proxy', { stateDir, signal });
}
