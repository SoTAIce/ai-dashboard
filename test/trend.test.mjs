// 额度走势的测试：每天最高值、时区、保留 30 天、存盘、只读接口、CSV。
// 服务器都用临时端口、临时 DATA_FILE 和临时口令。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TREND_DAYS, TREND_SOURCES, cleanPct, loadTrend, pruneTrend, recordTrend, trendByDay } from '../server/quota-trend.mjs';

const T = createRequire(import.meta.url)('../web/trend.js');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'server', 'server.mjs');
const FAST = pathToFileURL(path.join(HERE, '..', 'test-support', 'fast-clock.mjs')).href;
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NAMES = { claude: 'Claude', gemini: 'Antigravity', codex: 'Codex' };
const ORDER = Object.keys(NAMES);
const rl = (h5, d7) => ({ five_hour: { used_percentage: h5 }, seven_day: { used_percentage: d7 } });
const at = s => Date.parse(s);
const dayOf = (res, date) => res.days.find(d => d.date === date);

// ---------- 计算 ----------
test('走势：同一天只留最高，后来的较低值不会拉低', () => {
  const t = loadTrend(), now = at('2026-12-25T12:00:00Z');
  recordTrend(t, 'claude', rl(40, 20), now - 3 * HOUR, now);
  recordTrend(t, 'claude', rl(83.44, 21), now - 2 * HOUR, now);
  recordTrend(t, 'claude', rl(5, 22), now - HOUR, now);
  assert.deepEqual(dayOf(trendByDay(t, 'UTC', now), '2026-12-25').claude, { five_hour: 83, seven_day: 22 });
  // 只带一个窗口时，另一个不受影响
  recordTrend(t, 'claude', { five_hour: { used_percentage: 90 } }, now, now);
  assert.deepEqual(dayOf(trendByDay(t, 'UTC', now), '2026-12-25').claude, { five_hour: 90, seven_day: 22 });
});

test('走势：按看的人的时区分天', () => {
  const t = loadTrend(), now = at('2026-12-25T03:00:00Z');
  recordTrend(t, 'codex', rl(70, 1), at('2026-12-24T15:59:00Z'), now); // 上海 24 日 23:59
  recordTrend(t, 'codex', rl(30, 2), at('2026-12-24T16:00:00Z'), now); // 上海 25 日 00:00
  const sh = trendByDay(t, 'Asia/Shanghai', now);
  assert.equal(sh.today, '2026-12-25');
  assert.equal(dayOf(sh, '2026-12-24').codex.five_hour, 70);
  assert.equal(dayOf(sh, '2026-12-25').codex.five_hour, 30);
  assert.equal(dayOf(trendByDay(t, 'UTC', now), '2026-12-24').codex.five_hour, 70);
  assert.equal(dayOf(trendByDay(t, 'UTC', now), '2026-12-25').codex.five_hour, null);
  assert.equal(trendByDay(t, 'Pacific/Kiritimati', at('2026-12-25T11:00:00Z')).today, '2026-12-26');
  assert.throws(() => trendByDay(t, 'Mars/Base', now), RangeError);
});

test('走势：精简存盘后，任何时区每天的最高值都和逐条算的一样，体积很小', () => {
  // 不用随机数种子库：线性同余，结果可重复
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  for (const now of [at('2026-12-25T03:20:00Z'), at('2026-11-10T03:20:00Z'), at('2026-04-10T13:00:00Z')]) { // 后两个跨过夏令时切换
    const t = loadTrend(), raw = [];
    let h5 = 0, d7 = 0;
    for (let ms = now - 31 * DAY; ms <= now; ms += 5 * MIN) {
      if (ms % (5 * HOUR) < 5 * MIN) h5 = 0;
      if (ms % (7 * DAY) < 5 * MIN) d7 = 0;
      h5 = Math.min(100, h5 + rnd() * 3); d7 = Math.min(100, d7 + rnd() * 0.1);
      if (rnd() < 0.3) continue; // 有时没推送
      raw.push([ms, h5, d7]);
    }
    const late = raw.filter((_, i) => i % 9 === 0); // 一部分晚到、乱序
    for (const [ms, a, b] of [...raw.filter((_, i) => i % 9), ...late.reverse()]) recordTrend(t, 'claude', rl(a, b), ms, now);
    pruneTrend(t, now);
    for (const tz of ['UTC', 'Asia/Shanghai', 'America/New_York', 'Europe/Berlin', 'Asia/Kolkata', 'Asia/Kathmandu', 'Pacific/Chatham', 'Australia/Lord_Howe', 'Pacific/Kiritimati']) {
      const f = new Intl.DateTimeFormat('sv-SE', { timeZone: tz });
      const want = new Map();
      for (const [ms, a, b] of raw) { const k = f.format(ms), o = want.get(k) || [0, 0]; want.set(k, [Math.max(o[0], cleanPct(a)), Math.max(o[1], cleanPct(b))]); }
      const got = trendByDay(t, tz, now);
      assert.equal(got.days.length, TREND_DAYS);
      for (const d of got.days) assert.deepEqual([d.claude.five_hour, d.claude.seven_day], want.get(d.date) ?? [null, null], `${tz} ${d.date}`);
    }
    const size = JSON.stringify(t.claude).length;
    assert.ok(size < 10_000, `一个来源 30 天存了 ${size} 字节`);
  }
});

test('走势：坏百分比、不认识的来源、已重置窗口的旧数都不记', () => {
  const t = loadTrend(), now = at('2026-12-25T12:00:00Z');
  for (const bad of [null, undefined, '', ' ', 'abc', NaN, Infinity, -Infinity, -1, true, {}, [50]]) {
    assert.equal(cleanPct(bad), null, String(bad));
    recordTrend(t, 'claude', rl(bad, bad), now, now);
  }
  for (const src of ['someone', '__proto__', 'constructor', '']) recordTrend(t, src, rl(50, 50), now, now);
  for (const bad of [null, 'x', [], { five_hour: null, seven_day: 'x' }]) recordTrend(t, 'claude', bad, now, now);
  recordTrend(t, 'claude', { five_hour: { used_percentage: 95, resets_at: Math.round(now / 1000) - 180 } }, now, now); // 3 分钟前就重置了
  recordTrend(t, 'claude', rl(50, 50), now - 40 * DAY, now); // 太旧
  recordTrend(t, 'claude', rl(50, 50), NaN, now);
  assert.deepEqual(t, loadTrend());
  assert.deepEqual(Object.keys(t), TREND_SOURCES);
  assert.equal(cleanPct(0), 0);          // 0% 是真实读数
  assert.equal(cleanPct('42.5'), 43);
  for (const over of [100.4, 103, 151, 5000, '250']) assert.equal(cleanPct(over), 100, String(over)); // 超过 100 都算用满
});

test('走势：刚好压着重置时间的读数，时钟差两分钟以内都算数', () => {
  const now = at('2026-12-25T12:00:00Z');
  for (const [late, want] of [[0, 100], [5, 100], [120, 100], [121, null], [3600, null], [-60, 100]]) {
    const t = loadTrend();
    recordTrend(t, 'claude', { five_hour: { used_percentage: 100, resets_at: now / 1000 - late } }, now, now);
    assert.equal(trendByDay(t, 'UTC', now).days.at(-1).claude.five_hour, want, `重置后 ${late} 秒`);
  }
});

test('走势：明显晚于现在的点会清掉；机器时钟还停在 1970 年时不清', () => {
  const now = at('2026-12-25T12:00:00Z'), slot = ms => Math.floor(ms / (15 * MIN));
  const make = () => loadTrend({ codex: { seven_day: [[slot(now - DAY), 10], [slot(now), 20], [slot(now + 3 * HOUR), 30], [slot(now + 9000 * DAY), 40]] } });
  const t = make();
  assert.equal(pruneTrend(t, now), true);
  assert.deepEqual(t.codex.seven_day.map(p => p[1]), [10, 20]);
  assert.equal(pruneTrend(t, now), false);
  const boot = make();
  assert.equal(pruneTrend(boot, 60_000), false);
  assert.equal(boot.codex.seven_day.length, 4);
});

test('走势：存盘字段坏了只丢坏的部分', () => {
  for (const raw of [undefined, null, 1, 'x', [], { claude: 5 }, { claude: { five_hour: {} } }]) assert.deepEqual(loadTrend(raw), loadTrend());
  const t = loadTrend({ claude: { five_hour: [[200, 30], null, 'x', [100, 20], [200, 50], [300, 'zz'], [1.5, 3], [-1, 3], [400]] }, codex: 'x', other: {} });
  assert.deepEqual(t.claude.five_hour, [[100, 20], [200, 50]]);
  assert.deepEqual(Object.keys(t), TREND_SOURCES);
});

// ---------- 网页共用的计算 ----------
const fakeData = fill => {
  const today = at('2026-12-25');
  const days = Array.from({ length: 30 }, (_, i) => {
    const v = fill(29 - i) || {};
    const d = { date: new Date(today - (29 - i) * DAY).toISOString().slice(0, 10) };
    for (const s of ORDER) d[s] = { five_hour: v[s]?.[0] ?? null, seven_day: v[s]?.[1] ?? null };
    return d;
  });
  return { tz: 'Asia/Shanghai', today: '2026-12-25', days };
};

test('图：只有今天时画 7 天，空缺处折线断开，没有记录和 0% 分得清', () => {
  const only = fakeData(ago => ago === 0 && { claude: [12, 0] });
  assert.equal(T.visibleDays(only, ORDER).length, 7);
  assert.equal(T.firstDate(only, ORDER), '2026-12-25');
  assert.deepEqual([T.hasData(only, 'claude'), T.hasData(only, 'codex')], [true, false]);
  const gap = fakeData(ago => ago < 10 && ago !== 4 && ago !== 5 && { claude: [ago * 10, ago] });
  assert.equal(T.visibleDays(gap, ORDER).length, 10);
  assert.deepEqual(T.segments(T.visibleDays(gap, ORDER), 'claude', 'seven_day').map(s => s.length), [4, 4]);
  assert.deepEqual(T.summary(gap, 'claude'), { last: { date: '2026-12-25', isToday: true, five_hour: 0, seven_day: 0 }, top: { date: '2026-12-16', pct: 90, win: 'five_hour' } });
  const none = fakeData(() => null);
  assert.equal(T.firstDate(none, ORDER), null);
  assert.equal(T.summary(none, 'claude'), null);
  assert.deepEqual([79.9, 80, 95, null].map(T.levelOf), ['', 'warn', 'crit', '']);
});

test('CSV：BOM、中文表头、空格子', () => {
  const data = fakeData(ago => (ago === 2 && { claude: [83, 0] }) || (ago === 0 && { codex: [10, null], gemini: [5, 100] }));
  const csv = T.toCsv(data, ORDER, NAMES);
  assert.deepEqual([...Buffer.from(csv).subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
  assert.deepEqual(csv.slice(1).split('\r\n'), [
    '日期,Claude 5 小时额度最高（%）,Claude 7 天额度最高（%）,Antigravity 5 小时额度最高（%）,Antigravity 7 天额度最高（%）,Codex 5 小时额度最高（%）,Codex 7 天额度最高（%）',
    '2026-12-23,83,0,,,,', '2026-12-24,,,,,,', '2026-12-25,,,5,100,10,', '',
  ]);
});

// ---------- 真的启动服务器 ----------
async function serve(t, { saved, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aid-trend-')), args = [], env = {} } = {}) {
  const file = path.join(dir, 'state.json');
  if (saved !== undefined) fs.writeFileSync(file, typeof saved === 'string' ? saved : JSON.stringify(saved));
  const port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const p = spawn(process.execPath, [...args, SERVER], { env: { ...process.env, TZ: 'UTC', PORT: port, HOST: '127.0.0.1', INGEST_TOKEN: 'in', VIEW_TOKEN: 'view', DATA_FILE: file, ...env }, stdio: 'ignore' });
  const stop = () => new Promise(r => { if (p.exitCode !== null || p.signalCode) r(); else { p.once('exit', r); p.kill(); } });
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const base = `http://127.0.0.1:${port}`;
  await until(() => fetch(base + '/api/health').then(r => r.ok, () => false), '服务器启动');
  const get = (route, token = 'view') => fetch(base + route, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
  return {
    dir, file, base, stop, get,
    send: async (route, body) => assert.equal((await fetch(base + route, { method: 'POST', headers: { Authorization: 'Bearer in' }, body: JSON.stringify(body) })).status, 200),
    trend: async (tz = 'Asia/Shanghai') => (await get('/api/quota-trend?tz=' + encodeURIComponent(tz))).json(),
    state: async () => (await get('/api/state')).json(),
    disk: () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } },
  };
}
async function until(f, what) {
  for (let i = 0; i < 200; i++) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('等不到：' + what);
}
const shanghai = ms => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(ms);

test('接口：三个来源、口令、不混进 state 和 SSE、重启后还在', async t => {
  const s = await serve(t);
  const now = Date.now();
  await s.send('/api/batch', { device: 'desk', sentAt: now, items: [
    { kind: 'limits', source: 'claude', ts: now - 2, limits: { rate_limits: rl(83, 41) } },
    { kind: 'limits', source: 'claude', ts: now - 1, limits: { rate_limits: rl(12, 40) } },
    { kind: 'limits', source: 'codex', ts: now, limits: { rate_limits: rl(96, 60) } },
    { kind: 'limits', source: 'someone', ts: now, limits: { rate_limits: rl(1, 1) } },
  ] });
  await s.send('/api/limits', { source: 'gemini', limits: { rate_limits: rl(7, 100) }, items: [{ label: 'x', usedPct: 99 }] });
  const got = await s.trend();
  assert.deepEqual(Object.keys(got), ['tz', 'today', 'days']);
  assert.equal(got.days.length, 30);
  const { date, ...today } = got.days.at(-1);
  // 正好跨零点时这几条可能落在前一天，按各自的日期看
  assert.equal(date, got.today);
  if (shanghai(now) === got.today) assert.deepEqual(today, { claude: { five_hour: 83, seven_day: 41 }, codex: { five_hour: 96, seven_day: 60 }, gemini: { five_hour: 7, seven_day: 100 } });
  assert.deepEqual(got.days[0].claude, { five_hour: null, seven_day: null });

  for (const token of ['', 'wrong', 'in']) assert.equal((await s.get('/api/quota-trend?tz=UTC', token)).status, 401, token);
  assert.equal((await fetch(s.base + '/api/quota-trend?tz=UTC&token=view')).status, 200);
  assert.equal((await s.get('/api/quota-trend?tz=Mars/Base')).status, 400);
  assert.equal((await (await s.get('/api/quota-trend')).json()).tz, 'UTC'); // 不带时区：服务器的

  const st = await s.state();
  assert.equal(st.quotaTrend, undefined);
  assert.equal(st.limits.claude.rate_limits.five_hour.used_percentage, 12); // 当前额度仍是最新值
  const ac = new AbortController();
  const reader = (await fetch(s.base + '/api/stream?token=view', { signal: ac.signal })).body.getReader();
  let sse = '';
  while (!sse.includes('\n\n')) sse += Buffer.from((await reader.read()).value).toString();
  ac.abort();
  assert.ok(sse.includes('"limits"') && !sse.includes('quotaTrend'));

  await until(() => s.disk()?.quotaTrend?.gemini?.seven_day?.length, '存盘');
  await s.stop();
  const again = await serve(t, { dir: s.dir });
  assert.deepEqual((await again.trend()).days, got.days);
});

test('接口：断网后补发的旧读数算进它自己那天，不覆盖当前额度', async t => {
  const s = await serve(t);
  const now = Date.now(), old = now - 3 * DAY;
  await s.send('/api/limits', { source: 'claude', limits: { rate_limits: rl(20, 30) } });
  await s.send('/api/batch', { sentAt: now, items: [
    { kind: 'limits', source: 'claude', ts: old, limits: { rate_limits: { five_hour: { used_percentage: 88, resets_at: Math.round((old + HOUR) / 1000) } } } },
  ] });
  assert.equal((await s.state()).limits.claude.rate_limits.five_hour.used_percentage, 20);
  const got = await s.trend();
  assert.deepEqual(dayOf(got, shanghai(old)).claude, { five_hour: 88, seven_day: null });
  assert.notEqual(got.days.at(-1).claude.five_hour, 88);
});

const legacy = () => ({
  sessions: { 'claude:s1': { key: 'claude:s1', source: 'claude', id: 's1', status: 'running', updatedAt: Date.now(), startedAt: 1, events: 3 } },
  usage: { claude: { receivedAt: 5 } }, limits: { claude: { rate_limits: rl(33, 44), receivedAt: 9 } },
  feed: [], devices: { desk: 7 }, settings: { theme: 'farm' },
});

test('旧 state.json 没有新字段、或新字段坏了，都照常启动', async t => {
  const now = Date.now(), slot = Math.floor(now / (15 * MIN));
  for (const quotaTrend of [undefined, null, 'broken', [1], { claude: { five_hour: [[slot, 61], 'x', [slot, null]] }, codex: 3 }]) {
    const s = await serve(t, { saved: { ...legacy(), quotaTrend } });
    const st = await s.state();
    assert.deepEqual([st.limits.claude.rate_limits, st.settings.theme, st.devices.desk, st.usage.claude.receivedAt, !!st.sessions['claude:s1']], [rl(33, 44), 'farm', 7, 5, true]);
    const kept = (await s.trend()).days.map(d => d.claude.five_hour).filter(v => v !== null);
    assert.deepEqual(kept, quotaTrend?.claude ? [61] : []);
    await s.send('/api/limits', { source: 'claude', limits: { rate_limits: rl(70, 45) } });
    assert.ok((await s.trend()).days.some(d => d.claude.five_hour === 70));
    await s.stop();
  }
});

test('state.json 整个读不出来：能启动，原文件另存一份', async t => {
  const s = await serve(t, { saved: '{"limits": {"claude"' });
  assert.equal((await s.trend()).days.length, 30);
  assert.equal(fs.readFileSync(s.file + '.bad', 'utf8'), '{"limits": {"claude"');
});

test('过期记录：没有新推送也会从存盘文件里清掉', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aid-trend-'));
  const clock = path.join(dir, 'clock');
  const now = Date.now(), slot = ms => Math.floor(ms / (15 * MIN));
  const saved = { ...legacy(), quotaTrend: { claude: { five_hour: [[slot(now - 40 * DAY), 99], [slot(now - 5 * DAY), 50], [slot(now - HOUR), 60], [slot(now + 400 * DAY), 77]] } } };
  const s = await serve(t, { dir, saved, args: ['--import', FAST], env: { FAKE_NOW_FILE: clock } });
  const left = () => s.disk()?.quotaTrend?.claude?.five_hour?.map(p => p[1]).join();
  await until(() => left() === '50,60', '启动时清掉 40 天前和一年后的');
  fs.writeFileSync(clock, String(26 * DAY)); // 过了 26 天，一直没有推送
  await until(() => left() === '60', '定时清掉');
  assert.equal((await s.state()).settings.theme, 'farm');
});
