import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SetupService, runSetupProcess } from '../src/codex-setup.js';

const missing = { available: false, authenticated: false, version: null };
const installed = { available: true, authenticated: false, version: 'codex-cli 0.166.0' };
const ready = { ...installed, authenticated: true };

async function idle(service) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const state = service.get();
    if (!state.busy) return state;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Setup should have reached an idle state.');
}

function fixture(t, overrides = {}) {
  const calls = [];
  let checks = 0;
  const service = new SetupService({
    platform: 'win32',
    healthCheck: async () => checks++ ? installed : missing,
    environment: async () => ({ SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\fixture\\AppData\\Local', HTTPS_PROXY: 'http://127.0.0.1:45678' }),
    resolveCommand: async () => ({ file: process.execPath, args: [] }),
    runProcess: async invocation => { calls.push(invocation); return { code: 0 }; },
    environmentCheck: async ({ health }) => ({ checks: [], ready: health.authenticated, terminalReady: health.available, terminalDirect: health.available }),
    terminalSetup: async () => ({ changed: false }),
    proxySetup: async () => ({ changed: false }),
    ...overrides,
  });
  t.after(() => service.dispose());
  return { service, calls };
}

test('construction and get are passive; install starts explicitly and returns busy immediately', async t => {
  let checked = false;
  const { service, calls } = fixture(t, { healthCheck: async () => { checked = true; return ready; } });
  assert.equal(service.get().phase, 'idle');
  assert.equal(service.get().supported, true);
  await Promise.resolve();
  assert.equal(checked, false);
  assert.equal(calls.length, 0);
  const started = service.start({ action: 'install' });
  assert.equal(started.phase, 'installing');
  assert.equal(started.busy, true);
  assert.throws(() => service.start({ action: 'install' }), { code: 'SETUP_BUSY' });
  const done = await idle(service);
  assert.equal(done.phase, 'ready');
  assert.equal(calls.length, 0, 'An existing working CLI is reused without reinstalling.');
  done.health.authenticated = false;
  assert.equal(service.get().health.authenticated, true, 'get returns a detached DTO.');
});

test('installation uses only a fixed signed official source, user directory, explicit proxy, and no npm', async t => {
  const { service, calls } = fixture(t, {
    environment: async () => ({
      SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\fixture\\AppData\\Local', HTTPS_PROXY: 'http://127.0.0.1:45678',
      CODEX_INSTALL_DIR: 'C:\\unexpected', CODEX_INSTALL_DAEMON_ONLY: '1', CODEX_INSTALL_DEFER_SELECTION: '1', CODEX_RELEASE: 'unexpected',
    }),
  });
  service.start({ action: 'install' });
  const done = await idle(service);
  assert.equal(done.phase, 'ready');
  assert.equal(done.health.authenticated, false, 'Installation does not implicitly launch OAuth.');
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.file, join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  assert.deepEqual(call.args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
  const script = Buffer.from(call.args.at(-1), 'base64').toString('utf16le');
  assert.ok(script.includes("-Uri 'https://chatgpt.com/codex/install.ps1'"));
  assert.ok(script.includes('Get-AuthenticodeSignature'));
  assert.ok(script.includes("$signature.Status -ne 'Valid'"));
  assert.ok(script.includes('OpenAI OpCo, LLC'));
  assert.ok(script.includes('Invoke-WebRequest:Proxy'));
  assert.equal(/npm\s+(?:install|exec)|iex|Invoke-Expression/i.test(script), false);
  assert.equal(call.env.CODEX_INSTALL_DIR, join('C:\\Users\\fixture\\AppData\\Local', 'Programs', 'OpenAI', 'Codex', 'bin'));
  assert.equal(call.env.CODEX_NON_INTERACTIVE, '1');
  assert.equal(call.env.CODEX_RELEASE, 'latest');
  assert.equal(call.env.CODEX_INSTALL_DAEMON_ONLY, undefined);
  assert.equal(call.env.CODEX_INSTALL_DEFER_SELECTION, undefined);
  assert.equal(call.env.HTTPS_PROXY, 'http://127.0.0.1:45678');
  assert.equal(call.env.TEMP, dirname(call.env.DSH_CODEX_INSTALL_SCRIPT));
  assert.equal(call.env.TMP, dirname(call.env.DSH_CODEX_INSTALL_SCRIPT));
  assert.equal(call.timeoutMs, 600000);
  await assert.rejects(access(dirname(call.env.DSH_CODEX_INSTALL_SCRIPT)), 'temporary script directory is removed');
  assert.equal(JSON.stringify(done).includes('45678'), false);
});

test('setup payload never accepts URLs, paths, commands, or unknown actions', t => {
  const { service } = fixture(t);
  for (const payload of [null, [], {}, { action: 'exec' }, { action: 'install', url: 'https://example.test' }, { action: 'login', command: 'bad' }, { action: 'install', path: 'bad' }]) {
    assert.throws(() => service.start(payload), { code: 'SETUP_ARGUMENT' });
  }
  assert.equal(service.get().busy, false);
});

test('complete check never installs, repairs PATH, syncs proxy or enables a session', async t => {
  const { service, calls } = fixture(t, {
    terminalSetup: async () => assert.fail('No PATH writes on check'),
    proxySetup: async () => assert.fail('No proxy writes on check'),
  });
  assert.equal(service.start({ action: 'check' }).phase, 'checking');
  const result = await idle(service);
  assert.equal(result.phase, 'ready');
  assert.equal(result.environment.ready, false);
  assert.equal(calls.length, 0);
});

test('an existing CLI still needs terminal repair when codex is not on persistent PATH', async t => {
  let repaired = false;
  const { service, calls } = fixture(t, {
    healthCheck: async () => ready,
    environmentCheck: async () => ({ checks: [], ready: repaired, terminalReady: repaired, terminalDirect: repaired }),
    terminalSetup: async ({ command }) => { assert.ok(command.file); repaired = true; },
  });
  service.start({ action: 'install' });
  const result = await idle(service);
  assert.equal(result.environment.terminalReady, true);
  assert.equal(repaired, true);
  assert.equal(calls.length, 0, 'No duplicate CLI download');
});

test('failed terminal verification is not reported as successful configuration', async t => {
  const { service } = fixture(t, {
    healthCheck: async () => ready,
    environmentCheck: async () => ({ checks: [], ready: false, terminalReady: false }),
  });
  service.start({ action: 'install' });
  assert.equal((await idle(service)).errorCode, 'SETUP_TERMINAL_FAILED');
});

test('proxy synchronization is a separate explicit action followed by fresh checks', async t => {
  let synced = false;
  const { service, calls } = fixture(t, {
    proxySetup: async () => { synced = true; },
    environmentCheck: async () => ({ checks: [], ready: synced, terminalReady: true }),
  });
  assert.equal(synced, false);
  service.start({ action: 'proxy' });
  assert.equal((await idle(service)).environment.ready, true);
  assert.equal(calls.length, 0);
});

for (const [exitCode, expected] of [[20, 'SETUP_DOWNLOAD_FAILED'], [21, 'SETUP_SIGNATURE_FAILED'], [22, 'SETUP_INSTALL_FAILED']]) {
  test(`installer exit ${exitCode} has a fixed diagnostic and no raw process output`, async t => {
    const { service } = fixture(t, { runProcess: async () => ({ code: exitCode, stderr: 'fake-sensitive-value' }) });
    service.start({ action: 'install' });
    const done = await idle(service);
    assert.equal(done.phase, 'error');
    assert.equal(done.errorCode, expected);
    assert.equal(JSON.stringify(done).includes('fake-sensitive-value'), false);
  });
}

test('installer success still requires actual CLI discovery and health verification', async t => {
  const { service } = fixture(t, { resolveCommand: async () => { throw new Error('fake-sensitive-value'); } });
  service.start({ action: 'install' });
  const done = await idle(service);
  assert.equal(done.errorCode, 'SETUP_VERIFY_FAILED');
  assert.equal(done.phase, 'error');
  assert.equal(JSON.stringify(done).includes('fake-sensitive-value'), false);
});

test('login uses only codex login and completes only after authenticated health', async t => {
  let count = 0;
  const { service, calls } = fixture(t, { healthCheck: async () => count++ ? { ...ready, token: 'fake-sensitive-value', message: 'fake-sensitive-value' } : installed });
  assert.equal(service.start({ action: 'login' }).phase, 'logging_in');
  const done = await idle(service);
  assert.equal(done.phase, 'ready');
  assert.equal(done.health.authenticated, true);
  assert.deepEqual(calls[0].args, ['login']);
  assert.equal(calls[0].timeoutMs, 300000);
  assert.equal(JSON.stringify(done).includes('fake-sensitive-value'), false);
});

test('non-Windows install is disabled, while existing CLI login remains available', async t => {
  let count = 0;
  const { service } = fixture(t, { platform: 'linux', healthCheck: async () => count++ ? ready : installed });
  assert.equal(service.get().supported, false);
  assert.throws(() => service.start({ action: 'install' }), { code: 'SETUP_UNSUPPORTED' });
  service.start({ action: 'login' });
  assert.equal((await idle(service)).phase, 'ready');
});

test('cancel remains busy until process cleanup ends and never accepts a late success', async t => {
  let release;
  let signal;
  const { service } = fixture(t, {
    runProcess: async call => { signal = call.signal; return new Promise(resolve => { release = resolve; }); },
  });
  service.start({ action: 'install' });
  while (!release) await new Promise(resolve => setTimeout(resolve, 5));
  const cancelled = service.cancel();
  assert.equal(cancelled.phase, 'cancelled');
  assert.equal(cancelled.busy, true);
  assert.equal(signal.aborted, true);
  assert.throws(() => service.start({ action: 'login' }), { code: 'SETUP_BUSY' });
  release({ code: 0 });
  const done = await idle(service);
  assert.equal(done.phase, 'cancelled');
  assert.equal(done.errorCode, 'SETUP_CANCELLED');
});

test('dispose cancels an operation before it starts and prevents future operations', async t => {
  const { service, calls } = fixture(t);
  service.start({ action: 'install' });
  await service.dispose();
  assert.equal(service.get().phase, 'cancelled');
  assert.equal(service.get().busy, false);
  assert.equal(calls.length, 0);
  assert.throws(() => service.start({ action: 'install' }), { code: 'SETUP_DISPOSED' });
});

test('process wrapper discards stdout/stderr and returns only the exit code', async () => {
  const result = await runSetupProcess({
    file: process.execPath, args: ['-e', "process.stdout.write('fake-sensitive-value');process.stderr.write('token=fake-sensitive-value');process.exitCode=7"],
    env: process.env, timeoutMs: 5000,
  });
  assert.deepEqual(result, { code: 7 });
});

test('process timeout kills the child without leaking output', async () => {
  const start = Date.now();
  await assert.rejects(runSetupProcess({
    file: process.execPath, args: ['-e', "process.stderr.write('fake-sensitive-value');setInterval(()=>{},1000)"], env: process.env, timeoutMs: 200,
  }), error => error.code === 'SETUP_TIMEOUT' && !error.message.includes('fake-sensitive-value'));
  assert.ok(Date.now() - start < 6000);
});

test('process output is bounded without retaining its contents', async () => {
  await assert.rejects(runSetupProcess({
    file: process.execPath, args: ['-e', "process.stdout.write('x'.repeat(2*1024*1024));setInterval(()=>{},1000)"], env: process.env, timeoutMs: 5000,
  }), { code: 'SETUP_OUTPUT_LIMIT' });
});

test('process launch failures return a static error without the attempted path', async () => {
  await assert.rejects(runSetupProcess({
    file: join(tmpdir(), 'fake-sensitive-value-does-not-exist.exe'), args: [], env: process.env, timeoutMs: 5000,
  }), error => error.code === 'SETUP_LAUNCH_FAILED' && !error.message.includes('fake-sensitive-value'));
});

test('process cancellation terminates a descendant process and rejects late success', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-setup-tree-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const marker = join(directory, 'child.pid');
  const controller = new AbortController();
  const script = "const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(process.argv[1],String(child.pid));setInterval(()=>{},1000)";
  const pending = runSetupProcess({ file: process.execPath, args: ['-e', script, marker], env: process.env, timeoutMs: 10000, signal: controller.signal });
  const rejected = assert.rejects(pending, { code: 'SETUP_CANCELLED' });
  let pid;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { pid = Number(await readFile(marker, 'utf8')); break; } catch { await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  assert.ok(pid);
  controller.abort();
  await rejected;
  assert.throws(() => process.kill(pid, 0));
});

test('already cancelled process requests never launch', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runSetupProcess({ file: process.execPath, args: ['-e', 'process.exit(0)'], env: process.env, signal: controller.signal, timeoutMs: 1000 }), { code: 'SETUP_CANCELLED' });
});
