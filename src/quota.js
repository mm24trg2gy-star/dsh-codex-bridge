import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import manifest from '../package.json' with { type: 'json' };
import { resolveCodexCommand } from './codex-runner.js';

// Never forward raw account metadata, server messages or process diagnostics.
export function quotaSnapshot(result) {
  const bucket = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  const windows = [];
  for (const item of [bucket?.primary, bucket?.secondary]) {
    if (!item) continue;
    const { usedPercent, windowDurationMins: minutes, resetsAt } = item;
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || !Number.isSafeInteger(minutes) || minutes <= 0) continue;
    windows.push({ minutes, remaining: Math.max(0, 100 - usedPercent),
      reset: Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt < 253402300800 ? resetsAt * 1000 : null });
  }
  const credits = bucket?.credits ?? result?.rateLimits?.credits;
  const balance = credits?.balance;
  const points = credits?.unlimited === true ? '不限量' :
    typeof balance === 'string' && /^\d{1,15}(?:\.\d{1,8})?$/.test(balance) ? balance : null;
  return windows.length || points !== null ? { windows, points } : null;
}

export async function readQuota(signal, { resolveCommand = resolveCodexCommand, launch = spawn, timeout = 15000 } = {}) {
  try {
    signal?.throwIfAborted();
    const { file, args } = await resolveCommand();
    signal?.throwIfAborted();
    return await new Promise(resolve => {
      const child = launch(file, [...args, 'app-server', '--listen', 'stdio://'], {
        cwd: homedir(), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      });
      let finished = false, initialized = false, bytes = 0;
      const fail = () => finish(null);
      const timer = setTimeout(fail, timeout);
      child.stdout.on('data', chunk => { if ((bytes += chunk.length) > 1024 * 1024) fail(); });
      const lines = createInterface({ input: child.stdout });
      function finish(value) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', fail);
        lines.close();
        child.stdin.destroy();
        child.kill();
        resolve(value);
      }
      child.on('error', fail).once('close', fail);
      child.stdin.on('error', fail);
      lines.on('error', fail);
      signal?.addEventListener('abort', fail, { once: true });
      const send = message => child.stdin.write(JSON.stringify(message) + '\n');
      lines.on('line', line => {
        if (finished) return;
        try {
          const msg = JSON.parse(line);
          if (msg.method || msg.id !== (initialized ? 2 : 1)) return;
          if (msg.error || !msg.result) return fail();
          if (initialized) return finish(quotaSnapshot(msg.result));
          initialized = true;
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read', params: null });
        } catch { fail(); }
      });
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'dsh_codex_bridge', version: manifest.version } } });
    });
  } catch { return null; }
}
