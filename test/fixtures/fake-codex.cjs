const fs = require('node:fs');
const { spawn } = require('node:child_process');

const mode = process.argv[2];
const capture = process.argv[3];
const args = process.argv.slice(4);
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { prompt += chunk; });
process.stdin.on('end', async () => {
  const schemaPath = args[args.indexOf('--output-schema') + 1];
  if (capture !== '-') fs.writeFileSync(capture, JSON.stringify({ args, prompt, cwd: process.cwd(), schemaPath, schema: JSON.parse(fs.readFileSync(schemaPath, 'utf8')), environment: { hasParentSession: !!process.env.CODEX_SESSION_ID, hasParentThread: !!process.env.CODEX_THREAD_ID, hasParentTools: !!process.env.CODEX_APP_TOOLS_PIPE_PATH, explicitFixtureProxy: process.env.HTTPS_PROXY === 'http://127.0.0.1:45678' } }));
  const valid = { answer: '分析完成：龙与中文 ✓', decision: 'proceed', nextSteps: ['运行指定测试'], checks: ['需要主代理验证'] };
  const item = value => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(value) } });
  const completed = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 20, secret: 'not-returned' } });
  if (mode === 'hang' || mode === 'tree') {
    if (mode === 'tree') {
      const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(capture + '.child', String(descendant.pid));
    }
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'nonzero') { process.stdout.write(item(valid) + '\n' + completed); process.stderr.write('fake-sensitive-value'); process.exitCode = 7; return; }
  if (mode === 'invalid') { process.stdout.write(item({ ...valid, decision: 'made_up' }) + '\n' + completed); return; }
  if (mode === 'extra') { process.stdout.write(item({ ...valid, unexpected: true }) + '\n' + completed); return; }
  if (mode === 'malformed') { process.stdout.write('not-json\n'); return; }
  if (mode === 'incomplete') { process.stdout.write(item(valid) + '\n'); return; }
  if (mode === 'failed') { process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'fake-sensitive-value' } }) + '\n'); return; }
  if (mode === 'network') { process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'stream disconnected: error sending request for url https://example.test/fake-sensitive-value' } }) + '\n'); return; }
  if (mode === 'flood') { process.stdout.write('x'.repeat(3 * 1024 * 1024)); return; }
  let output = JSON.stringify({ type: 'thread.started', thread_id: 'fake' }) + '\n' + item(valid) + '\n' + completed;
  if (mode === 'events') output = (JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'fake-sensitive-value' } }) + '\n').repeat(700) + output;
  if (mode === 'chunked') {
    const bytes = Buffer.from(output);
    for (let index = 0; index < bytes.length; index += 3) {
      process.stdout.write(bytes.subarray(index, index + 3));
      await new Promise(resolve => setImmediate(resolve));
    }
  } else process.stdout.write(output);
});
