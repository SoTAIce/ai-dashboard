// 服务器的测试：Codex 的额度和任务（由 Tengen 送来）收得下、看得到。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'server.mjs');

test('Codex 的额度和任务', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aid-srv-'));
  const port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const p = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: port, HOST: '127.0.0.1', INGEST_TOKEN: 'in', VIEW_TOKEN: 'view', DATA_FILE: path.join(dir, 'state.json') }, stdio: 'ignore' });
  t.after(() => { p.kill(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); break; } catch { await new Promise(r => setTimeout(r, 50)); } }
  const now = Date.now();
  const send = (route, body) => fetch(base + route, { method: 'POST', headers: { Authorization: 'Bearer in' }, body: JSON.stringify(body) });
  assert.equal((await send('/api/batch', { device: 'desk', sentAt: now, items: [
    { kind: 'limits', source: 'codex', ts: now, limits: { rate_limits: { five_hour: { used_percentage: 83, resets_at: Math.round(now / 1000) + 3600 } } } },
    { kind: 'event', source: 'codex', event: 'UserPromptSubmit', session_id: 'c1', cwd: 'shop', prompt: '写后端', ts: now },
    { kind: 'event', source: 'codex', event: 'PermissionRequest', session_id: 'c1', cwd: 'shop', action: '运行 npm test', ts: now + 1 },
  ] })).status, 200);
  const s = await (await fetch(base + '/api/state', { headers: { Authorization: 'Bearer view' } })).json();
  assert.equal(s.limits.codex.rate_limits.five_hour.used_percentage, 83);
  assert.ok(s.limits.codex.receivedAt);
  // 团队信息：只收认得的字段；TeamUpdate 不改状态，也不会凭空多出一张卡片
  const team = { lead: true, total: 2, tokens: 5000, secret: 'x', helpers: [{ agent: 'claude', name: '写页面'.repeat(40), state: 'working', since: now - 1000, path: '/home/me' }, { agent: 'someone', state: 'working' }, { agent: 'gemini', state: '<b>' }] };
  await send('/api/batch', { sentAt: now + 5, items: [{ kind: 'event', source: 'codex', event: 'TeamUpdate', session_id: 'c1', ts: now + 2, tengen: team }, { kind: 'event', source: 'codex', event: 'TeamUpdate', session_id: 'nobody', ts: now + 2, tengen: team }] });
  const after = await (await fetch(base + '/api/state', { headers: { Authorization: 'Bearer view' } })).json();
  const c1 = after.sessions['codex:c1'];
  assert.deepEqual(Object.keys(after.sessions), ['codex:c1']);
  assert.deepEqual([c1.status, c1.attentionSince, c1.note], ['attention', s.sessions['codex:c1'].attentionSince, s.sessions['codex:c1'].note]);
  assert.deepEqual(Object.keys(c1.tengen).sort(), ['applied', 'ask', 'helpers', 'lead', 'tokens', 'total']);
  assert.deepEqual(c1.tengen.helpers.map(h => [h.agent, h.state, h.name?.length]), [['claude', 'working', 40], ['gemini', 'idle', undefined]]);
  assert.ok(!JSON.stringify(c1).includes('/home/me'));
  assert.deepEqual([s.sessions['codex:c1'].status, s.sessions['codex:c1'].project, s.sessions['codex:c1'].note], ['attention', 'shop', '等待你批准：运行 npm test']);
  for (const dir of ['avatars', 'themes/cyber', 'themes/farm']) for (const who of ['claude', 'agy', 'codex']) { // 每套主题三个形象都要有
    const img = await fetch(`${base}/${dir}/${who}.png`);
    assert.deepEqual([img.status, img.headers.get('content-type')], [200, 'image/png'], `${dir}/${who}`);
  }
});
