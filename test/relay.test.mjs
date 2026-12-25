// 转交接口：只经手，不看、不存盘。服务器用临时端口、临时文件和临时口令。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createRelay } from '../server/relay.mjs';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'server.mjs');
const PAIR = 'pairpairpairpair01';
const q = o => new URLSearchParams({ pair: PAIR, ...o });

test('转交：手机不能开通编号，消息排队、确认后才删，过期作废', async () => {
  let t = 1_000_000; const r = createRelay({ now: () => t }), req = new EventEmitter();
  assert.equal((await r.handle('phone', 'POST', q(), { msg: { a: 1 } }, req))[0], 404);
  assert.equal((await r.handle('phone', 'GET', q(), null, req))[0], 404);
  assert.deepEqual((await r.handle('pc', 'GET', q(), null, req))[1], { ok: true, slot: false, msgs: [] });
  await r.handle('phone', 'POST', q(), { msg: { a: 1 } }, req);
  await r.handle('phone', 'POST', q(), { msg: { a: 2 } }, req);
  const first = (await r.handle('pc', 'GET', q(), null, req))[1].msgs;
  assert.deepEqual(first.map(m => m.msg.a), [1, 2]);
  assert.equal((await r.handle('pc', 'GET', q(), null, req))[1].msgs.length, 2, '没确认的再给一次');
  assert.deepEqual((await r.handle('pc', 'GET', q({ after: first[0].id }), null, req))[1].msgs.map(m => m.msg.a), [2]);
  t += 59_000; await r.handle('pc', 'GET', q(), null, req); t += 2_000;
  assert.equal((await r.handle('pc', 'GET', q(), null, req))[1].msgs.length, 0, '过期作废');
  for (let i = 0; i < 32; i++) assert.equal((await r.handle('phone', 'POST', q(), { msg: { i } }, req))[0], 200);
  assert.equal((await r.handle('phone', 'POST', q(), { msg: {} }, req))[0], 429);
  assert.equal((await r.handle('phone', 'POST', q(), { msg: { x: 'x'.repeat(17_000) } }, req))[0], 413);
  assert.equal((await r.handle('pc', 'POST', q(), { msg: { x: 'x'.repeat(260_000) } }, req))[0], 200);
  assert.equal((await r.handle('pc', 'POST', q(), { msg: { x: 'x'.repeat(263_000) } }, req))[0], 413);
  for (const bad of [undefined, {}, { msg: 'x' }, { msg: [1] }]) assert.equal((await r.handle('phone', 'POST', q(), bad, req))[0], 400);
  assert.equal((await r.handle('pc', 'GET', new URLSearchParams({ pair: 'short' }), null, req))[0], 400);
  t += 61_000; r.sweep();
  assert.equal(r.size(), 0, '电脑不来了，内容就丢掉');
  for (let i = 0; i < 20; i++) { t++; await r.handle('pc', 'GET', new URLSearchParams({ pair: 'pairpairpairpair' + i }), null, req); }
  assert.equal(r.size(), 8);
});

test('转交：长轮询马上醒来，断开或被挤掉也会结束', async () => {
  const r = createRelay(), req = () => new EventEmitter();
  await r.handle('pc', 'POST', q(), { msg: { n: 1 } }, req());
  const one = (await r.handle('phone', 'GET', q({ wait: 25 }), null, req()))[1];
  assert.equal(one.msg.n, 1);
  const waits = r.handle('phone', 'GET', q({ wait: 25, after: one.id }), null, req());
  await r.handle('pc', 'POST', q(), { msg: { n: 2 } }, req());
  const two = (await waits)[1];
  assert.ok(two.msg.n === 2 && two.id > one.id);
  const gone = req(), left = r.handle('pc', 'GET', q({ wait: 25 }), null, gone);
  gone.emit('close'); assert.deepEqual((await left)[1].msgs, []);
  const many = Array.from({ length: 6 }, () => r.handle('phone', 'GET', q({ wait: 25, after: two.id }), null, req()));
  assert.equal((await many[0])[1].msg, null, '最早的被挤掉');
  await r.handle('pc', 'POST', q(), { msg: null }, req()); // 电脑收回内容
  assert.ok((await Promise.all(many)).every(([code, x]) => code === 200 && x.msg === null));
});

test('转交：口令分开，只认请求头；内容不进 state.json，也不进看板数据', async () => {
  const port = await new Promise(ok => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aid-relay-')), file = path.join(dir, 'state.json');
  const p = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, HOME: dir, PORT: port, HOST: '127.0.0.1', INGEST_TOKEN: 'in-token', VIEW_TOKEN: 'view-token', DATA_FILE: file }, stdio: ['ignore', 'pipe', 'pipe'] });
  let printed = ''; p.stdout.on('data', x => (printed += x)); p.stderr.on('data', x => (printed += x));
  const call = (side, method, token, extra = '', body) => fetch(`http://127.0.0.1:${port}/api/relay/${side}?pair=${PAIR}${extra}`, { method, headers: token ? { Authorization: 'Bearer ' + token } : {}, body: body && JSON.stringify(body) });
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await new Promise(r => setTimeout(r, 60)); } }
    for (const [side, wrong] of [['pc', 'view-token'], ['phone', 'in-token'], ['pc', ''], ['phone', '']]) for (const m of ['GET', 'POST']) assert.equal((await call(side, m, wrong, '', m === 'POST' ? { msg: {} } : undefined)).status, 401);
    assert.equal((await call('pc', 'GET', '', '&token=in-token')).status, 401, '网址里的口令不算');
    assert.equal((await call('pc', 'POST', 'in-token', '', { msg: { data: 'SECRET-IN-TRANSIT' } })).status, 200);
    assert.equal((await (await call('phone', 'GET', 'view-token')).json()).msg.data, 'SECRET-IN-TRANSIT');
    await fetch(`http://127.0.0.1:${port}/api/limits`, { method: 'POST', headers: { Authorization: 'Bearer in-token' }, body: JSON.stringify({ source: 'claude', limits: { rate_limits: { five_hour: { used_percentage: 5 } } } }) });
    await new Promise(r => setTimeout(r, 1300));
    const seen = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { Authorization: 'Bearer view-token' } })).text();
    assert.ok(fs.existsSync(file) && ![fs.readFileSync(file, 'utf8'), seen, printed].some(x => x.includes('SECRET')));
    const begun = Date.now(), id = (await (await call('phone', 'GET', 'view-token')).json()).id;
    assert.equal((await (await call('phone', 'GET', 'view-token', `&wait=1&after=${id}`)).json()).msg, null);
    assert.ok(Date.now() - begun >= 950, '真的等了');
    const waits = call('pc', 'GET', 'in-token', '&wait=20'); await new Promise(r => setTimeout(r, 200));
    await call('phone', 'POST', 'view-token', '', { msg: { n: 7 } });
    assert.equal((await (await waits).json()).msgs[0].msg.n, 7);
    assert.equal((await call('phone', 'DELETE', 'view-token')).status, 405);
  } finally { p.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
});
