import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCodexHealth } from '../src/host.js';

const cli = { code: 0, output: 'codex-cli 0.166.0-alpha.6\n' };
const loggedIn = { code: 0, output: 'Logged in using ChatGPT\n' };
const secret = 'fake-sensitive-provider-value';

function healthWith(version = cli, login = loggedIn, signal) {
  return checkCodexHealth(signal, {
    resolveCommand: async () => ({ file: 'test-codex', args: [] }),
    runCheck: async (_command, args) => args[0] === '--version' ? version : login,
  });
}

test('health returns only fixed ready diagnostics and a bounded CLI version', async () => {
  const status = await healthWith(cli, { ...loggedIn, output: loggedIn.output + secret });
  assert.deepEqual(status, {
    available: true, authenticated: true, version: 'codex-cli 0.166.0-alpha.6',
    reason: 'ready', message: 'Codex CLI 已登录，可在当前会话开启协作。',
  });
  assert.equal(JSON.stringify(status).includes(secret), false);
});

test('already cancelled health requests do not resolve or spawn a CLI', async () => {
  const controller = new AbortController();
  controller.abort();
  const status = await checkCodexHealth(controller.signal, {
    resolveCommand: async () => { throw new Error('must not run'); },
  });
  assert.equal(status.reason, 'cancelled');
  assert.match(status.message, /已取消/);
});

test('cancellation during discovery is not shown as a missing installation', async () => {
  const controller = new AbortController();
  const status = await checkCodexHealth(controller.signal, {
    resolveCommand: async () => { controller.abort(); throw new Error(secret); },
  });
  assert.equal(status.reason, 'cancelled');
  assert.equal(JSON.stringify(status).includes(secret), false);
});

test('missing executable errors do not expose filesystem or provider details', async () => {
  const status = await checkCodexHealth(undefined, {
    resolveCommand: async () => { throw new Error(secret); },
  });
  assert.equal(status.reason, 'not_found');
  assert.equal(status.available, false);
  assert.equal(JSON.stringify(status).includes(secret), false);
});

for (const [name, version, reason] of [
  ['cancelled version check', { code: null, output: '', reason: 'cancelled' }, 'cancelled'],
  ['version timeout', { code: null, output: '', reason: 'timeout' }, 'timeout'],
  ['spawn error', { code: null, output: secret, reason: 'launch_failed' }, 'launch_failed'],
  ['nonzero version exit', { code: 1, output: secret }, 'launch_failed'],
  ['desktop application output', { code: 0, output: 'Welcome to Codex Desktop ' + secret }, 'invalid_cli'],
  ['unbounded output', { code: null, output: '', reason: 'output_limit' }, 'invalid_cli'],
]) {
  test(`health distinguishes ${name}`, async () => {
    const status = await healthWith(version);
    assert.equal(status.reason, reason);
    assert.equal(status.available, false);
    assert.equal(status.authenticated, false);
    assert.equal(JSON.stringify(status).includes(secret), false);
  });
}

test('not logged in is distinct from failed or timed-out login inspection', async () => {
  const signedOut = await healthWith(cli, { code: 1, output: 'Not logged in\n' });
  const timedOut = await healthWith(cli, { code: null, output: '', reason: 'timeout' });
  const failed = await healthWith(cli, { code: 1, output: secret });
  assert.equal(signedOut.reason, 'not_authenticated');
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(failed.reason, 'login_check_failed');
  for (const status of [signedOut, timedOut, failed]) {
    assert.equal(status.available, true);
    assert.equal(status.authenticated, false);
    assert.equal(JSON.stringify(status).includes(secret), false);
  }
});

test('real health subprocess output is recognized without returning login output', async () => {
  const program = `console.log(process.argv.includes('--version') ? 'codex-cli 1.2.3' : 'Logged in using ChatGPT ${secret}')`;
  const status = await checkCodexHealth(undefined, {
    resolveCommand: async () => ({ file: process.execPath, args: ['-e', program, '--'] }),
  });
  assert.equal(status.reason, 'ready');
  assert.equal(status.version, 'codex-cli 1.2.3');
  assert.equal(JSON.stringify(status).includes(secret), false);
});

test('aborting real health subprocesses reports cancellation, not timeout', async () => {
  const controller = new AbortController();
  const pending = checkCodexHealth(controller.signal, {
    resolveCommand: async () => ({ file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)', '--'] }),
  });
  const timer = setTimeout(() => controller.abort(), 40);
  try {
    const status = await pending;
    assert.equal(status.reason, 'cancelled');
    assert.equal(status.available, false);
  } finally { clearTimeout(timer); }
});
