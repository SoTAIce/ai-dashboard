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
  assert.deepEqual([s.sessions['codex:c1'].status, s.sessions['codex:c1'].project, s.sessions['codex:c1'].note], ['attention', 'shop', '等待你批准：运行 npm test']);
  for (const dir of ['avatars', 'themes/cyber', 'themes/farm']) for (const who of ['claude', 'agy', 'codex']) { // 每套主题三个形象都要有
    const img = await fetch(`${base}/${dir}/${who}.png`);
    assert.deepEqual([img.status, img.headers.get('content-type')], [200, 'image/png'], `${dir}/${who}`);
  }
});
