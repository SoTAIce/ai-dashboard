// 采集器的测试：全部在临时目录里跑，只连本机的假服务器和假代理，不碰真实账号和设置。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT = path.join(HERE, '..', 'collector', 'agent.mjs');
const FAKE = pathToFileURL(path.join(HERE, '..', 'test-support', 'fake-anthropic.mjs')).href;
const MIN = 60_000;
const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const until = async (f, what) => {
  for (let i = 0; i < 200; i++) { const v = f(); if (v) return v; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('等不到：' + what);
};

async function desk(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aid-test-'));
  const posts = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => { posts.push({ path: req.url, body: JSON.parse(raw || '{}') }); res.end('{"ok":true}'); });
  });
  const proxy = http.createServer().on('connect', (_, socket) => { socket.on('error', () => {}); socket.write('HTTP/1.1 200 OK\r\n\r\n'); });
  const base = `http://127.0.0.1:${await listen(server)}`;
  const via = `http://127.0.0.1:${await listen(proxy)}`;
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.ai-dashboard'));
  fs.mkdirSync(path.join(home, 'tmp'));
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'not-a-real-token', expiresAt: Date.now() + 60 * MIN } }));
  fs.writeFileSync(path.join(home, '.ai-dashboard.json'), JSON.stringify({ server: base, token: 'x', device: 'desk', claudeProxy: via, claudeDir: path.join(home, '.claude'), antigravity: { enabled: false } }));
  const log = path.join(home, 'asked.log');
  const env = (extra = {}) => {
    const e = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMPDIR: path.join(home, 'tmp'), TEMP: path.join(home, 'tmp'), TMP: path.join(home, 'tmp'), FAKE_LOG: log, ...extra };
    for (const k of ['AID_SERVER', 'AID_TOKEN', 'AID_DEVICE', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT']) delete e[k];
    if (!extra.TENGEN_HOME) { delete e.TENGEN_HOME; delete e.TENGEN_AGENT; }
    return e;
  };
  const running = new Set();
  t.after(() => { for (const p of running) p.kill(); server.closeAllConnections(); server.close(); proxy.closeAllConnections(); proxy.close(); try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); } catch {} });
  const stateFile = path.join(home, '.ai-dashboard', 'claude-limits-state.json');
  return {
    home, posts, base,
    asked: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0),
    state: () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } },
    setState: s => fs.writeFileSync(stateFile, JSON.stringify(s)),
    // 后台采集跑完第一轮就停下，返回它那一行状态
    async watch(answer) {
      const beat = path.join(home, '.ai-dashboard', 'watch.heartbeat');
      fs.rmSync(beat, { force: true });
      fs.rmSync(path.join(home, 'tmp'), { recursive: true, force: true }); fs.mkdirSync(path.join(home, 'tmp'));
      const p = spawn(process.execPath, ['--import', FAKE, AGENT, 'watch', '--quiet'], { env: env({ FAKE_ANSWER: JSON.stringify(answer) }), stdio: 'ignore' });
      running.add(p);
      await until(() => fs.existsSync(beat) && fs.readFileSync(beat, 'utf8'), '后台采集的第一轮');
      p.kill(); running.delete(p);
      return fs.readFileSync(beat, 'utf8');
    },
    // 像 Claude Code 那样调用一次 hook，返回写进队列的事件
    async hook(extra, source = 'claude') {
      const seen = posts.length;
      const p = spawn(process.execPath, [AGENT, 'hook', source], { env: env(extra), stdio: ['pipe', 'ignore', 'ignore'] });
      p.stdin.end(JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 's1', cwd: '/x/shop', tool_name: 'Bash', tool_input: { command: 'ls' } }));
      await new Promise(r => p.on('exit', r));
      const queued = () => ['queue.jsonl', 'sending.jsonl'].map(f => path.join(home, '.ai-dashboard', f)).filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'utf8')).join('')
        + posts.slice(seen).filter(x => x.path === '/api/batch').map(x => JSON.stringify(x.body.items)).join('');
      return queued().includes('"PermissionRequest"');
    },
  };
}

const good = { status: 200, body: JSON.stringify({ five_hour: { utilization: 42, resets_at: '2026-12-24T20:00:00Z' }, seven_day: { utilization: 7, resets_at: '2026-12-30T00:00:00Z' } }) };
const limited = headers => ({ status: 429, headers, body: 'slow down' });

test('Claude 额度：10 分钟内不重复读，重启也一样', async t => {
  const d = await desk(t);
  assert.match(await d.watch(good), /Claude 额度 ✓/);
  assert.equal(d.asked(), 1);
  const sent = await until(() => d.posts.find(p => p.path === '/api/limits' && p.body.limits), '额度上报');
  assert.equal(sent.body.limits.rate_limits.five_hour.used_percentage, 42);
  await d.watch(good);
  assert.equal(d.asked(), 1, '刚读过，不该再读');
  d.setState({ ...d.state(), lastAttemptAt: Date.now() - 11 * MIN });
  await d.watch(good);
  assert.equal(d.asked(), 2);
});

test('Claude 额度：遇到 429 按 10/20/40/60 分钟退避，成功后重新计', async t => {
  const d = await desk(t);
  for (const [i, min] of [10, 20, 40, 60, 60].entries()) {
    assert.match(await d.watch(limited()), /限流429/);
    assert.equal(d.asked(), i + 1);
    const left = (d.state().nextAllowedAt - Date.now()) / MIN;
    assert.ok(left > min - 1 && left <= min, `第 ${i + 1} 次该等 ${min} 分钟，实际 ${left}`);
    assert.match(await d.watch(good), /冷却中/);
    assert.equal(d.asked(), i + 1, '冷却期间不该请求');
    d.setState({ ...d.state(), lastAttemptAt: Date.now() - 100 * MIN, nextAllowedAt: Date.now() - 1 });
  }
  await d.watch(good);
  assert.equal(d.state().streak, 0);
  const err = d.posts.find(p => p.path === '/api/limits' && p.body.error);
  assert.equal(err.body.error.code, 'rate_limited');
});

test('Claude 额度：服务器要求等更久时听它的', async t => {
  const d = await desk(t);
  await d.watch(limited({ 'retry-after': String(90 * 60) }));
  const left = (d.state().nextAllowedAt - Date.now()) / MIN;
  assert.ok(left > 89 && left <= 90, `${left}`);
});

test('hook：Tengen 自己上报的对话不再报一次', async t => {
  const d = await desk(t);
  const tengen = path.join(d.home, 'tengen');
  fs.mkdirSync(tengen);
  const env = { TENGEN_HOME: tengen, TENGEN_AGENT: 'claude' };
  const to = server => fs.writeFileSync(path.join(tengen, 'dashboard.json'), JSON.stringify({ version: 1, server }));
  to(d.base + '/');
  assert.equal(await d.hook(env), false, 'Tengen 在推送，跳过');
  assert.equal(await d.hook({ TENGEN_HOME: tengen, TENGEN_AGENT: 'antigravity' }, 'agy'), false);
  assert.equal(await d.hook(), true, '不是 Tengen 启动的，照常上报');
});

test('hook：Tengen 没在推送、推给别的看板，或只是在它的终端里手动启动时，照常上报', async t => {
  const d = await desk(t);
  const tengen = path.join(d.home, 'tengen');
  fs.mkdirSync(tengen);
  assert.equal(await d.hook({ TENGEN_HOME: tengen, TENGEN_AGENT: 'claude' }), true, '没有开启推送');
  const d2 = await desk(t);
  fs.writeFileSync(path.join(tengen, 'dashboard.json'), JSON.stringify({ server: 'https://other.example' }));
  assert.equal(await d2.hook({ TENGEN_HOME: tengen, TENGEN_AGENT: 'claude' }), true, '另一个看板');
  const d3 = await desk(t);
  fs.writeFileSync(path.join(tengen, 'dashboard.json'), JSON.stringify({ server: d3.base }));
  assert.equal(await d3.hook({ TENGEN_HOME: tengen }), true, '终端里手动启动的');
});
