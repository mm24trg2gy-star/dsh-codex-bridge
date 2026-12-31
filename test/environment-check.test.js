import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inspectEnvironment, isSupportedDshVersion, SUPPORTED_DSH_VERSIONS, prepareTerminal, syncTerminalProxy, windowsEnvironment } from '../src/environment-check.js';

const health = { available: true, authenticated: true, version: 'codex-cli 0.146.0' };
const facts = {
  powershell: '5.1.26100.6899', arch: 'X64', os: '10.0.26100.0',
  terminalPowerShell: 'codex-cli 0.146.0', terminalCmd: 'codex-cli 0.146.0', terminalDirect: true, sameHome: true,
  node: null, npm: null, git: null, tar: 'bsdtar 3.8.1',
  homeWritable: true, installWritable: true, tempWritable: true, stateWritable: true,
  freeBytes: 5 * 1024 ** 3, systemProxy: false, terminalProxy: false,
  installNetwork: 200, releaseNetwork: 200, terminalNetwork: 200, authNetwork: 200,
};
const inspect = (overrides = {}, options = {}) => inspectEnvironment({
  health, platform: 'win32', hostVersion: '0.4.0-rc.2', nodeVersion: '24.22.3',
  probe: async () => ({ ...facts, ...overrides }), ...options,
});
const row = (report, id) => report.checks.find(item => item.id === id);

test('standalone CLI can be ready without system Node, npm or Git', async () => {
  const report = await inspect();
  assert.equal(report.ready, true);
  assert.equal(report.terminalReady, true);
  for (const id of ['node', 'npm', 'git']) {
    assert.equal(row(report, id).status, 'info');
    assert.equal(row(report, id).required, false);
  }
  assert.equal(row(report, 'runtime').status, 'ok');
  assert.equal(row(report, 'model_access').status, 'info');
});

test('unsupported Harness or embedded Node blocks readiness even if a system Node is installed', async () => {
  for (const hostVersion of ['0.2.0', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.12', '0.2.1', '0.2.10', '0.2.2-rc.1', '0.3.0', '0.4.0-alpha.3', '0.4.0-rc.0', '0.4.0-rc.1.1', '0.4.0-rc.2.0', '0.4.0-rc.3', '0.4.0-rc.20', '0.4.0', '0.4.1', '0.5.0']) {
    const report = await inspect({ node: 'v24.21.0' }, { hostVersion });
    assert.equal(row(report, 'harness').status, 'error', hostVersion);
    assert.equal(report.ready, false, hostVersion);
  }
  for (const hostVersion of ['0.4.0-rc.1', '0.4.0-rc.1+build.123', '0.4.0-rc.2', '0.4.0-rc.2+win-x64.001']) {
    const report = await inspect({}, { hostVersion });
    assert.equal(row(report, 'harness').status, 'ok', hostVersion);
    assert.equal(report.ready, true, hostVersion);
  }
  assert.equal((await inspect({ node: 'v24.21.0' }, { nodeVersion: '22.18.0' })).ready, false);
});

test('compatibility allows exactly two RCs, rejects malformed versions, and agrees with the manifest', async () => {
  for (const value of [null, undefined, 4, {}, '', 'v0.4.0-rc.1', '0.4.0-rc.01', '0.4.0-rc.1 ', '0.4.0-rc.1+', '0.4.0-rc.1+build..1', '0.4.0-rc.02', '0.4.0-rc.2+foo+bar', '0.4.0-rc.2+build.', '0.4.0-rc.2+foo_bar']) {
    assert.equal(isSupportedDshVersion(value), false, String(value));
  }
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, '0.7.1');
  assert.equal(manifest.repository.url, 'git+https://github.com/mm24trg2gy-star/dsh-codex-bridge.git');
  assert.equal(manifest.homepage, 'https://github.com/mm24trg2gy-star/dsh-codex-bridge');
  assert.equal(manifest.bugs.url, manifest.homepage + '/issues');
  assert.equal(manifest.license, 'MIT');
  assert.deepEqual(SUPPORTED_DSH_VERSIONS, ['0.4.0-rc.1', '0.4.0-rc.2']);
  assert.equal(manifest.engines.dsh, SUPPORTED_DSH_VERSIONS.map(version => '=' + version).join(' || '));
  const peers = Object.entries(manifest.peerDependencies).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'));
  assert.equal(peers.length, 9);
  for (const [name, range] of peers) assert.equal(range, manifest.engines.dsh, name);
  const report = await inspect();
  assert.match(row(report, 'harness').detail, /0\.4\.0-rc\.1 和 0\.4\.0-rc\.2/);
  assert.doesNotMatch(row(report, 'harness').detail, /0\.2\.1/);
  const unknown = await inspect({}, { hostVersion: '' });
  assert.equal(row(unknown, 'harness').status, 'warning');
  assert.equal(unknown.ready, false);
});

test('one broken shell or a mismatched home is not a working terminal environment', async () => {
  for (const field of ['terminalPowerShell', 'terminalCmd']) {
    const report = await inspect({ [field]: null });
    assert.equal(report.terminalReady, false);
    assert.equal(report.ready, false);
    assert.ok(report.checks.some(item => item.status === 'error' && item.fix === 'install'));
  }
  assert.equal((await inspect({ sameHome: false })).ready, false);
});

test('403 and transport failures are not reported as service success; proxy credentials stay private', async () => {
  const report = await inspect({ terminalNetwork: 403, authNetwork: 0, systemProxy: true, terminalProxy: false, secret: 'never-display-this' });
  assert.equal(report.ready, false);
  assert.equal(row(report, 'terminalNetwork').status, 'warning');
  assert.equal(row(report, 'proxy').fix, 'proxy');
  assert.equal(JSON.stringify(report).includes('never-display-this'), false);
  assert.equal(row(await inspect({ terminalProxy: true, systemProxy: true }), 'proxy').fix, null);
});

test('install dependencies and download hosts become required when CLI is missing', async () => {
  const report = await inspect({ tar: null, freeBytes: 100, releaseNetwork: 404 }, { health: { available: false, authenticated: false } });
  for (const id of ['tar', 'disk', 'installNetwork', 'releaseNetwork']) assert.equal(row(report, id).required, true);
  assert.equal(row(report, 'releaseNetwork').status, 'warning');
  assert.equal(report.ready, false);
});

test('permission failure or unavailable system probe never produces a green summary', async () => {
  assert.equal((await inspect({ homeWritable: false })).ready, false);
  const report = await inspect({}, { probe: async () => { throw new Error('检查未完成'); } });
  assert.equal(report.ready, false);
  assert.equal(row(report, 'system_check').status, 'error');
});

test('cancellation propagates instead of publishing a partial completed report', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(inspect({}, { signal: controller.signal, probe: async () => { throw new Error('cancelled'); } }));
});

test('unsupported platforms do not run Windows probes or claim complete readiness', async () => {
  const report = await inspect({}, { platform: 'linux', probe: async () => { assert.fail('No Windows process'); } });
  assert.equal(report.ready, false);
  assert.equal(report.terminalReady, false);
});

test('repair routes dispatch only fixed path/proxy operations and reject arbitrary script modes', async () => {
  const calls = [];
  const probe = async (mode, params) => { calls.push([mode, params]); return { changed: true }; };
  const command = { file: 'C:\\Codex\\codex.exe', args: [] };
  await prepareTerminal({ command, stateDir: 'C:\\Bridge', probe });
  await syncTerminalProxy({ stateDir: 'C:\\Bridge', probe });
  assert.deepEqual(calls.map(item => item[0]), ['path', 'proxy']);
  assert.equal(calls[0][1].command, command);
  await assert.rejects(windowsEnvironment('run-arbitrary-command'));
});
