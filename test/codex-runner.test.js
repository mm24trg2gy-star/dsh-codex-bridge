import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { access, chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCodex, resolveCodexCommand } from '../src/codex-runner.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-codex.cjs', import.meta.url));

async function discoveryFixture(t, probe) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-discovery-test-'));
  const originalExecFile = childProcess.execFile;
  const originalPath = process.env.PATH;
  const originalAppData = process.env.APPDATA;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const stub = () => { throw new Error('Discovery must use the bounded asynchronous probe.'); };
  stub[promisify.custom] = probe;
  childProcess.execFile = stub;
  syncBuiltinESMExports();
  process.env.PATH = directory;
  process.env.APPDATA = directory;
  process.env.LOCALAPPDATA = directory;
  t.after(async () => {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    if (originalAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = originalAppData;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = originalLocalAppData;
    await rm(directory, { recursive: true, force: true });
  });
  const resolver = (await import(`../src/codex-runner.js?discovery=${encodeURIComponent(directory)}`)).resolveCodexCommand;
  const makeExecutable = async (relative, subsystem = 3) => {
    const file = join(directory, relative);
    await mkdir(dirname(file), { recursive: true });
    // A small PE header lets Windows discovery distinguish console and GUI
    // candidates. Process execution is stubbed, so these are never launched.
    const bytes = Buffer.alloc(256);
    bytes.writeUInt16LE(0x5a4d, 0);
    bytes.writeUInt32LE(64, 60);
    bytes.writeUInt32LE(0x4550, 64);
    bytes.writeUInt16LE(112, 84);
    bytes.writeUInt16LE(0x20b, 88);
    bytes.writeUInt16LE(subsystem, 156);
    await writeFile(file, bytes);
    await chmod(file, 0o755);
    return file;
  };
  return { directory, resolver, makeExecutable };
}

test('discovery skips a broken native package and a non-CLI executable, then uses the nested npm CLI', async t => {
  const calls = [];
  let broken, nonCli, valid;
  const f = await discoveryFixture(t, async (file, args, options) => {
    calls.push(file);
    assert.deepEqual(args, ['--version']);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 3000);
    assert.equal(options.maxBuffer, 16384);
    if (file === broken) throw Object.assign(new Error('fake-sensitive-value'), { code: 'UNKNOWN' });
    if (file === nonCli) return { stdout: 'some other tool 1.2.3\n' };
    assert.equal(file, valid);
    return { stdout: 'codex-cli 0.146.0\n' };
  });
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const triplet = process.platform === 'win32' ? `${arch}-pc-windows-msvc`
    : process.platform === 'darwin' ? `${arch}-apple-darwin` : `${arch}-unknown-linux-musl`;
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const pkg = `codex-${process.platform}-${process.arch}`;
  nonCli = await f.makeExecutable(join('first', name));
  broken = await f.makeExecutable(join('npm', 'node_modules', '@openai', pkg, 'vendor', triplet, 'bin', name));
  valid = await f.makeExecutable(join('npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai', pkg, 'vendor', triplet, 'bin', name));
  process.env.PATH = [join(f.directory, 'first'), join(f.directory, 'npm')].join(delimiter);
  assert.deepEqual(await f.resolver(), { file: valid, args: [] });
  assert.deepEqual(calls, [nonCli, broken, valid]);
});

test('discovery rejects version timeouts and wrong identities without leaking process errors', async t => {
  let mode = 'timeout';
  const f = await discoveryFixture(t, async () => {
    if (mode === 'timeout') throw Object.assign(new Error('fake-sensitive-value'), { killed: true });
    return { stdout: 'codex desktop 1.2.3\n' };
  });
  const executable = await f.makeExecutable(process.platform === 'win32' ? 'codex.exe' : 'codex');
  for (mode of ['timeout', 'wrong-identity']) {
    await assert.rejects(f.resolver({ executable }), error => error.code === 'CODEX_NOT_FOUND'
      && !error.message.includes('fake-sensitive-value') && !error.message.includes('插件设置'));
  }
});

test('Windows discovery never launches GUI programs or Store execution aliases', { skip: process.platform !== 'win32' }, async t => {
  const f = await discoveryFixture(t, async () => assert.fail('GUI and alias candidates must not be launched'));
  const gui = await f.makeExecutable('gui.exe', 2);
  const alias = await f.makeExecutable(join('Microsoft', 'WindowsApps', 'codex.exe'));
  for (const executable of [gui, alias]) await assert.rejects(f.resolver({ executable }), { code: 'CODEX_NOT_FOUND' });
});

test('Windows desktop CLI discovery works without PATH or npm and tries newest directories first', { skip: process.platform !== 'win32' }, async t => {
  const calls = [];
  let broken, valid;
  const f = await discoveryFixture(t, async file => {
    calls.push(file);
    if (file === broken) throw new Error('stale binary');
    assert.equal(file, valid);
    return { stdout: 'codex-cli 0.166.0-alpha.6\n' };
  });
  const base = join('OpenAI', 'Codex', 'bin');
  const old = await f.makeExecutable(join(base, 'a-old', 'codex.exe'));
  valid = await f.makeExecutable(join(base, 'b-working', 'codex.exe'));
  broken = await f.makeExecutable(join(base, 'c-new-broken', 'codex.exe'));
  const gui = await f.makeExecutable(join(base, 'd-newest-gui', 'codex.exe'), 2);
  for (const [index, file] of [old, valid, broken, gui].entries()) {
    const time = new Date(1700000000000 + index * 60000);
    await utimes(dirname(file), time, time);
  }
  assert.deepEqual(await f.resolver(), { file: valid, args: [] });
  assert.deepEqual(calls, [broken, valid]);
});

test('Windows desktop discovery only examines direct version directories in the fixed product path', { skip: process.platform !== 'win32' }, async t => {
  const f = await discoveryFixture(t, async () => assert.fail('Unrelated or nested programs must not be launched'));
  await f.makeExecutable(join('OpenAI', 'Codex', 'bin', 'codex.exe'));
  await f.makeExecutable(join('OpenAI', 'Codex', 'bin', 'version', 'deeper', 'codex.exe'));
  await f.makeExecutable(join('OpenAI', 'ChatGPT', 'bin', 'version', 'codex.exe'));
  await assert.rejects(f.resolver(), { code: 'CODEX_NOT_FOUND' });
});

test('Windows standalone installer directory is discovered without restarting for PATH updates', { skip: process.platform !== 'win32' }, async t => {
  let executable;
  const f = await discoveryFixture(t, async file => {
    assert.equal(file, executable);
    return { stdout: 'codex-cli 0.166.0\n' };
  });
  executable = await f.makeExecutable(join('Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
  assert.deepEqual(await f.resolver(), { file: executable, args: [] });
});

async function setup(t, mode, overrides = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-runner-test-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const capture = join(workspace, 'capture.json');
  return {
    workspace, capture,
    options: { workspace, prompt: '请审查代码，只给建议。', timeoutMs: 5000, command: { file: process.execPath, args: [fixture, mode, capture] }, ...overrides },
  };
}

test('parses split UTF-8 JSONL and final line without newline; schema file is cleaned', async t => {
  const { options, capture } = await setup(t, 'chunked');
  const events = [];
  const result = await runCodex({ ...options, onEvent: event => events.push(event) });
  assert.equal(result.answer, '分析完成：龙与中文 ✓');
  assert.equal(result.decision, 'proceed');
  assert.deepEqual(result.usage, { input_tokens: 10, output_tokens: 20 });
  assert.equal(events.at(-1).type, 'turn.completed');
  const recorded = JSON.parse(await readFile(capture, 'utf8'));
  assert.equal(recorded.args[recorded.args.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(recorded.args.includes('--ephemeral'));
  assert.ok(recorded.args.includes('approval_policy="never"'));
  assert.ok(!recorded.args.includes('--model'));
  assert.ok(!recorded.args.some(arg => arg.startsWith('model_reasoning_effort=')));
  assert.equal(recorded.args.at(-1), '-');
  assert.ok(recorded.prompt.endsWith(options.prompt));
  assert.deepEqual(recorded.schema.required.sort(), ['answer', 'checks', 'decision', 'nextSteps']);
  await assert.rejects(access(recorded.schemaPath));
});

test('reasoning override is a separate config argument and cannot inject options', async t => {
  const { options, capture } = await setup(t, 'valid');
  await assert.rejects(runCodex({ ...options, reasoningEffort: 'high" --bad' }), { code: 'CODEX_REASONING' });
  await runCodex({ ...options, model: 'example', reasoningEffort: 'xhigh' });
  const { args } = JSON.parse(await readFile(capture, 'utf8'));
  assert.equal(args[args.indexOf('--model') + 1], 'example');
  assert.ok(args.includes('approval_policy="never"'));
  assert.ok(args.some((arg, i) => arg === '-c' && args[i + 1] === 'model_reasoning_effort="xhigh"'));
  await runCodex({ ...options, reasoningEffort: '' });
  assert.ok(!JSON.parse(await readFile(capture, 'utf8')).args.some(arg => arg.startsWith('model_reasoning_effort=')));
});

test('does not execute shell syntax in prompt or allow option injection in model', async t => {
  const { options, workspace, capture } = await setup(t, 'valid');
  const marker = join(workspace, 'injected.txt');
  const prompt = `请分析：\n$(Set-Content -LiteralPath '${marker}' -Value bad); & echo bad | cmd`;
  await runCodex({ ...options, prompt, model: 'example-model' });
  const recorded = JSON.parse(await readFile(capture, 'utf8'));
  assert.ok(recorded.prompt.endsWith(prompt));
  assert.equal(recorded.args[recorded.args.indexOf('--model') + 1], 'example-model');
  await assert.rejects(access(marker));
  await assert.rejects(runCodex({ ...options, model: '--sandbox danger-full-access' }), { code: 'CODEX_MODEL' });
});

for (const [mode, code] of [['nonzero','CODEX_EXIT'], ['invalid','CODEX_INVALID_OUTPUT'], ['extra','CODEX_INVALID_OUTPUT'], ['malformed','CODEX_INVALID_OUTPUT'], ['incomplete','CODEX_INCOMPLETE'], ['failed','CODEX_TURN_FAILED'], ['flood','CODEX_OUTPUT_LIMIT']]) {
  test(`rejects ${mode} and does not expose stderr or provider error text`, async t => {
    const { options } = await setup(t, mode);
    await assert.rejects(runCodex(options), error => error.code === code && !error.message.includes('fake-sensitive-value'));
  });
}

test('events are bounded and contain only safe metadata', async t => {
  const { options } = await setup(t, 'events');
  const events = [];
  const result = await runCodex({ ...options, onEvent: event => events.push(event) });
  assert.equal(result.decision, 'proceed');
  assert.equal(events.length, 300);
  assert.equal(JSON.stringify(events).includes('fake-sensitive-value'), false);
});

test('classifies provider connection errors without returning raw URLs', async t => {
  const { options } = await setup(t, 'network');
  await assert.rejects(runCodex(options), error => error.code === 'CODEX_TURN_FAILED' && error.reason === 'network' && !error.message.includes('example.test') && !error.message.includes('fake-sensitive-value'));
});

test('preserves explicit proxy environment and removes parent chat handles', async t => {
  const fixtureEnvironment = { HTTPS_PROXY: 'http://127.0.0.1:45678', CODEX_SESSION_ID: 'fixture-session', CODEX_THREAD_ID: 'fixture-thread', CODEX_APP_TOOLS_PIPE_PATH: 'fixture-pipe' };
  const old = Object.fromEntries(Object.keys(fixtureEnvironment).map(key => [key, process.env[key]]));
  Object.assign(process.env, fixtureEnvironment);
  try {
    const { options, capture } = await setup(t, 'valid');
    await runCodex(options);
    const recorded = JSON.parse(await readFile(capture, 'utf8'));
    assert.deepEqual(recorded.environment, { hasParentSession: false, hasParentThread: false, hasParentTools: false, explicitFixtureProxy: true });
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('a throwing UI callback cannot corrupt a successful result', async t => {
  const { options } = await setup(t, 'valid');
  const result = await runCodex({ ...options, onEvent: () => { throw new Error('display failure'); } });
  assert.equal(result.decision, 'proceed');
});

test('times out and removes the schema file', async t => {
  const { options, capture } = await setup(t, 'hang', { timeoutMs: 800 });
  const start = Date.now();
  await assert.rejects(runCodex(options), { code: 'CODEX_TIMEOUT', name: 'TimeoutError' });
  assert.ok(Date.now() - start < 6000);
  const recorded = JSON.parse(await readFile(capture, 'utf8'));
  await assert.rejects(access(recorded.schemaPath));
});

test('cancellation stops the process tree and rejects late results', async t => {
  const controller = new AbortController();
  const { options, capture } = await setup(t, 'tree');
  const pending = runCodex({ ...options, signal: controller.signal });
  const rejection = assert.rejects(pending, { name: 'AbortError', code: 'ABORT_ERR' });
  let childPid;
  for (let retry = 0; retry < 100; retry++) {
    try { childPid = Number(await readFile(capture + '.child', 'utf8')); break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  assert.ok(childPid, 'fake child process starts');
  controller.abort();
  await rejection;
  let alive = true;
  for (let retry = 0; retry < 100; retry++) {
    try { process.kill(childPid, 0); await new Promise(resolve => setTimeout(resolve, 20)); }
    catch { alive = false; break; }
  }
  assert.equal(alive, false, 'descendant process must be terminated');
});

test('already aborted requests never start; relative or missing workspaces rejected', async t => {
  const { options, capture } = await setup(t, 'valid');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runCodex({ ...options, signal: controller.signal }), { code: 'ABORT_ERR' });
  await assert.rejects(access(capture));
  await assert.rejects(runCodex({ ...options, workspace: '.' }), { code: 'CODEX_WORKSPACE' });
  await assert.rejects(runCodex({ ...options, workspace: capture }), { code: 'CODEX_WORKSPACE' });
  await assert.rejects(runCodex({ ...options, command: { file: 'node', args: [] } }), { code: 'CODEX_NOT_FOUND' });
  await assert.rejects(resolveCodexCommand({ executable: 'codex.cmd' }), { code: 'CODEX_NOT_FOUND' });
});
