/* WorkBuddy 桥接防护测试：使用假的 codebuddy CLI，不访问模型、不消耗凭据。
   验证排队超时、客户端断连 kill、总超时 kill，全部在约 1 秒内完成。 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bridge-test-'));
const pidFile = path.join(temp, 'pids');
const shimLog = path.join(temp, 'shimlog');
const shim = path.join(temp, 'node-language-shim.cjs');
fs.writeFileSync(shim, `const fs = require('fs');\nfs.appendFileSync(${JSON.stringify(shimLog)}, String(process.pid) + '\\n');\n`);
const port = 36000 + Math.floor(Math.random() * 1000);
const cli = path.join(temp, 'codebuddy');
const promptLog = path.join(temp, 'prompts.jsonl');
fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1] || '';
if (prompt.includes('quick-ok')) {
  fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify(prompt) + '\\n');
  const result = prompt.includes('2 行文本')
    ? '第一句译文\\n第二句译文'
    : (prompt.includes('第1行') ? '你好\\ninterj. 你好\\nHello | 你好' : '你好，世界。');
  process.stdout.write(JSON.stringify([{ type: 'result', result }]));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n');
setInterval(() => {}, 1000);
`, { mode: 0o755 });

const bridge = spawn(process.execPath, [path.join(__dirname, 'tools/codebuddy-bridge.mjs')], {
  env: {
    ...process.env,
    // 模拟 VS Code Copilot 注入的 shim：桥接必须在 spawn CLI 前把它剔除
    NODE_OPTIONS: '--require="' + shim + '"',
    PATH: temp + path.delimiter + process.env.PATH,
    ST_BRIDGE_PORT: String(port),
    ST_BRIDGE_TIMEOUT_MS: '1000',
    ST_BRIDGE_QUEUE_TIMEOUT_MS: '80',
    ST_BRIDGE_BODY_TIMEOUT_MS: '200',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let bridgeLog = '';
bridge.stdout.on('data', (d) => { bridgeLog += d; });
bridge.stderr.on('data', (d) => { bridgeLog += d; });

const controllers = new Set();
function translate(payload) {
  const controller = new AbortController();
  controllers.add(controller);
  const request = fetch(`http://127.0.0.1:${port}/translate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || { text: 'hello', targetLang: 'zh-CN' }),
    signal: controller.signal,
  }).then(async (res) => ({ status: res.status, body: await res.json() }));
  return { controller, request };
}

function health() {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}/health`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.setTimeout(100, () => req.destroy(new Error('health timeout')));
    req.on('error', reject);
  });
}

async function waitFor(fn, message, attempts = 50) {
  for (let i = 0; i < attempts; i++) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(message);
}

function pids() {
  if (!fs.existsSync(pidFile)) return [];
  return fs.readFileSync(pidFile, 'utf8').trim().split('\n').filter(Boolean).map(Number);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

(async () => {
  try {
    await waitFor(async () => {
      try { return await health(); } catch { return false; }
    }, '桥接未在 1 秒内启动\n' + bridgeLog);

    const first = translate();
    const second = translate();
    await waitFor(() => pids().length >= 2, '两个假 CLI 未启动');
    const shimPids = fs.existsSync(shimLog)
      ? fs.readFileSync(shimLog, 'utf8').trim().split('\n').filter(Boolean).map(Number) : [];
    assert.ok(!pids().some((pid) => shimPids.includes(pid)), '桥接 spawn CLI 时未剔除 NODE_OPTIONS shim');
    console.log('  ok  : 桥接 spawn CLI 时剔除了 NODE_OPTIONS shim 预加载');

    const queued = await translate().request;
    assert.strictEqual(queued.status, 504);
    assert.match(queued.body.error, /排队超时/);
    console.log('  ok  : 排队到达 deadline 后出队并返回 504');

    first.controller.abort();
    await assert.rejects(first.request);
    const firstPid = pids()[0];
    await waitFor(() => !alive(firstPid), '断连后 CLI 未被终止');
    console.log('  ok  : 客户端断连后终止对应 CLI');

    const stopped = await second.request;
    assert.strictEqual(stopped.status, 504);
    assert.match(stopped.body.error, /超时/);
    const secondPid = pids()[1];
    await waitFor(() => !alive(secondPid), '总超时后 CLI 未被终止');
    console.log('  ok  : 总超时返回 504 并终止 CLI');

    const wRes = await translate({ text: 'quick-ok serendipity', targetLang: 'zh-CN', kind: 'word' }).request;
    assert.strictEqual(wRes.status, 200);
    assert.strictEqual(wRes.body.text, '你好\ninterj. 你好\nHello | 你好');
    const sRes = await translate({ text: 'quick-ok line1\nline2', targetLang: 'zh-CN', kind: 'sentence' }).request;
    assert.strictEqual(sRes.body.text, '你好，世界。');
    const bRes = await translate({ sentences: ['quick-ok first\npart', 'second'], targetLang: 'zh-CN' }).request;
    assert.deepStrictEqual(bRes.body.texts, ['第一句译文', '第二句译文']);
    const prompts = fs.readFileSync(promptLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(prompts[0].includes('第1行') && prompts[0].includes('词典'), 'word 走词典三行提示');
    assert.ok(prompts[1].includes('完整保留原文的换行与段落结构') && !prompts[1].includes('第1行'), 'sentence 走保留换行提示');
    assert.ok(prompts[2].includes('2 行文本') && prompts[2].endsWith('quick-ok first part\nsecond'),
      '批量句内换行被压成空格且按行对齐');
    console.log('  ok  : kind=word / kind=sentence / 批量三种提示词与响应格式正确');
    console.log('全部通过');
  } catch (err) {
    console.error('  FAIL:', err && err.stack ? err.stack : err);
    if (bridgeLog) console.error(bridgeLog);
    process.exitCode = 1;
  } finally {
    for (const controller of controllers) controller.abort();
    bridge.kill('SIGKILL');
    for (const pid of pids()) {
      if (alive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
      }
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
