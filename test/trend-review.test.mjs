// 独立审查测试：针对“额度走势”的 thin()、时区/夏令时/30天边界、坏 state.json、
// 口令验证、Tengen 推送格式、以及“已重置窗口丢弃”超额读数等风险点进行验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  TREND_DAYS, TREND_SOURCES, cleanPct, loadTrend, pruneTrend, recordTrend, trendByDay,
} from '../server/quota-trend.mjs';

const T = createRequire(import.meta.url)('../web/trend.js');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'server', 'server.mjs');
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const rl = (h5, d7) => ({ five_hour: { used_percentage: h5 }, seven_day: { used_percentage: d7 } });
const at = s => Date.parse(s);
const dayOf = (res, date) => res.days.find(d => d.date === date);

// 独立朴素参考实现：不删点、不分刻钟，直接按 IANA 时区逐条归天取最大值
function naiveTrendByDay(events, tz, now) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, calendar: 'gregory', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const dateOf = ms => {
    const p = Object.fromEntries(f.formatToParts(ms).map(x => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  };
  const today = dateOf(now);
  const dates = Array.from({ length: TREND_DAYS }, (_, i) =>
    new Date(Date.parse(today) - (TREND_DAYS - 1 - i) * DAY).toISOString().slice(0, 10));
  const map = new Map(dates.map(d => [d, { five_hour: null, seven_day: null }]));
  for (const ev of events) {
    if (ev.at > now) continue;
    const cell = map.get(dateOf(ev.at));
    if (!cell) continue;
    for (const w of ['five_hour', 'seven_day']) {
      if (ev[w] === null) continue;
      if (cell[w] === null || ev[w] > cell[w]) cell[w] = ev[w];
    }
  }
  return { today, map };
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

// ---------- 1. 所有现行 IANA 时区假设验证 ----------
test('审查：验证所有 IANA 时区的午夜是否都在整刻钟、且一天长度均 > 22 小时', () => {
  const tzs = Intl.supportedValuesOf('timeZone');
  assert.ok(tzs.length > 300, `时区数量异常: ${tzs.length}`);
  const badOffsets = [];
  const shortDays = [];
  // 检查 2025-12-25 到 2027-01-01，以 15 分钟步进找日期边界
  const start = at('2026-01-01T00:00:00Z');
  const samples = [
    at('2026-01-15T00:00:00Z'), at('2026-03-08T07:00:00Z'), at('2026-03-29T01:00:00Z'),
    at('2026-04-05T02:00:00Z'), at('2026-10-04T02:00:00Z'), at('2026-10-25T01:00:00Z'),
    at('2026-11-01T06:00:00Z'),
  ];
  for (const tz of tzs) {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, calendar: 'gregory', numberingSystem: 'latn',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    const parts = ms => Object.fromEntries(f.formatToParts(ms).map(x => [x.type, x.value]));
    // 验证每个采样点的本地分钟与 UTC 分钟之差 mod 15 === 0
    for (const ms of samples) {
      const p = parts(ms);
      const localMin = Number(p.minute);
      const utcMin = new Date(ms).getUTCMinutes();
      const diff = ((localMin - utcMin) % 60 + 60) % 60;
      if (diff % 15 !== 0) badOffsets.push(`${tz}@${new Date(ms).toISOString()}:diff=${diff}`);
    }
    // 检查关键夏令时切换窗内任意一天是否 <= 22 小时（用 30 分钟步长扫一年太慢，改成找日界）
    const dFmt = ms => { const p = parts(ms); return `${p.year}-${p.month}-${p.day}`; };
    let prevD = dFmt(start), prevChange = start;
    // 以 12 小时步进？不行，用 24h 扫全年，发现日期跳变就检查相邻日长度
    for (let t = start + DAY; t <= start + 365 * DAY; t += DAY) {
      const d = dFmt(t);
      if (d !== prevD) {
        // 精确找出 t-DAY 到 t 之间的日期切换点（分钟精度足够检查 22h）
        let lo = t - DAY, hi = t;
        while (hi - lo > MIN) {
          const mid = Math.floor((lo + hi) / 2);
          if (dFmt(mid) === prevD) lo = mid; else hi = mid;
        }
        const lenH = (hi - prevChange) / HOUR;
        if (prevChange !== start && lenH <= 22) shortDays.push(`${tz} ${prevD}: ${lenH.toFixed(2)}h`);
        prevChange = hi;
        prevD = d;
      }
    }
  }
  assert.deepEqual(badOffsets, [], `发现非整刻钟时区偏移: ${badOffsets.slice(0, 5).join(', ')}`);
  assert.deepEqual(shortDays, [], `发现 <= 22 小时的一天: ${shortDays.slice(0, 5).join(', ')}`);
});

// ---------- 2. thin() 随机 + 对抗性对比 ----------
test('审查：thin() 大量随机数据、乱序补发、跨夏令时、多时区与朴素算法逐天一致', () => {
  const tzs = [
    'UTC', 'Asia/Shanghai', 'America/New_York', 'America/Los_Angeles',
    'Europe/Berlin', 'Asia/Kolkata', 'Asia/Kathmandu', 'Pacific/Chatham',
    'Australia/Lord_Howe', 'Pacific/Kiritimati', 'Etc/GMT+12', 'America/St_Johns',
    'Pacific/Auckland', 'America/Sao_Paulo',
  ];
  const nows = [
    at('2026-03-10T03:00:00Z'), // 美国春令时刚过 (23h)
    at('2026-04-06T03:00:00Z'), // 欧洲/新西兰夏令时切换后
    at('2026-11-03T03:00:00Z'), // 美国秋令时刚过 (25h)
    at('2026-12-25T23:59:59Z'), // 接近年末/午夜边界
    at('2024-03-01T00:00:00Z'), // 闰年 2/29 后一天
  ];
  const rng = makeRng(20261225);
  for (const now of nows) {
    for (let trial = 0; trial < 8; trial++) {
      const t = loadTrend();
      const raw = [];
      const count = 250 + Math.floor(rng() * 250);
      for (let i = 0; i < count; i++) {
        // 覆盖 32 天内的随机时刻，含各种极值
        const offsetMs = Math.floor(rng() * 32 * DAY);
        const ms = now - offsetMs;
        const pickPct = () => {
          const r = rng();
          if (r < 0.08) return null;
          if (r < 0.14) return 0;
          if (r < 0.22) return 100;
          if (r < 0.30) return 50; // 大量相同值，压测 thin() 等值连锁删除
          return Math.round(rng() * 1000) / 10;
        };
        const h5 = pickPct(), d7 = pickPct();
        raw.push({ at: ms, five_hour: cleanPct(h5), seven_day: cleanPct(d7), h5, d7 });
      }
      // 彻底洗牌模拟乱序补发
      const shuffled = [...raw];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      for (const ev of shuffled) {
        recordTrend(t, 'claude', {
          ...(ev.h5 !== null ? { five_hour: { used_percentage: ev.h5 } } : {}),
          ...(ev.d7 !== null ? { seven_day: { used_percentage: ev.d7 } } : {}),
        }, ev.at, now);
      }
      pruneTrend(t, now);
      for (const tz of tzs) {
        const want = naiveTrendByDay(raw, tz, now);
        const got = trendByDay(t, tz, now);
        assert.equal(got.today, want.today);
        assert.equal(got.days.length, TREND_DAYS);
        for (const d of got.days) {
          assert.deepEqual(
            d.claude, want.map.get(d.date),
            `now=${new Date(now).toISOString()} trial=${trial} tz=${tz} date=${d.date}`,
          );
        }
      }
    }
  }
});

test('审查：thin() 精确边界（相等值平台期、22h/22h15m、V 形波谷、30 天与夏令时边界）', () => {
  // 1) 等值平台期连续 200 个点（每 15 分钟一个 50%），任意一天仍应是 50%
  const now = at('2026-11-05T12:00:00Z'); // 跨美国秋令时 (2026-11-01, 25h)
  const t = loadTrend(), raw = [];
  for (let ms = now - 30 * DAY; ms <= now; ms += 15 * MIN) {
    raw.push({ at: ms, five_hour: 50, seven_day: 80 });
  }
  // 故意先插入两端再插中间，再反序插一次
  for (const ev of [...raw].sort(() => Math.random() - 0.5)) {
    recordTrend(t, 'claude', rl(ev.five_hour, ev.seven_day), ev.at, now);
  }
  for (const tz of ['UTC', 'America/New_York', 'Asia/Shanghai', 'Pacific/Kiritimati']) {
    const want = naiveTrendByDay(raw, tz, now);
    const got = trendByDay(t, tz, now);
    for (const d of got.days) {
      assert.deepEqual(d.claude, want.map.get(d.date), `plateau ${tz} ${d.date}`);
    }
  }

  // 2) 峰值恰好落在 days[0] 最早一秒（含秋令时 25 小时长天），30 天前那天不应丢失
  const fallNow = at('2026-12-01T04:59:00Z'); // 纽约 2026-11-30 23:59 (EST, UTC-5)
  // 纽约 days[0] = 2026-11-01 (25 小时，00:00 EDT = 2026-11-01T04:00:00Z)
  const nyFirstSec = at('2026-11-01T04:00:00Z'); // 距离 fallNow 为 30d + 59m
  const t2 = loadTrend();
  recordTrend(t2, 'codex', rl(97, 66), nyFirstSec, fallNow);
  pruneTrend(t2, fallNow);
  const nyGot = trendByDay(t2, 'America/New_York', fallNow);
  assert.equal(nyGot.days[0].date, '2026-11-01');
  assert.deepEqual(nyGot.days[0].codex, { five_hour: 97, seven_day: 66 });

  // 3) 相邻高点恰好相距 22h 与 22h15m，中间夹一个 85% 的较低点
  const t3 = loadTrend();
  const base = at('2026-12-20T00:00:00Z');
  const now3 = at('2026-12-25T12:00:00Z');
  // 前一日 01:00 有 90%，当日 00:00 有 85%，当日 23:15 有 90%（间距 46.25h -> 中间 85% 必须保留）
  // 紧接着改为：00:00 有 90%，11:00 有 85%，22:15 有 90%（间距 22h15m）
  recordTrend(t3, 'claude', rl(90, 0), base, now3);
  recordTrend(t3, 'claude', rl(85, 0), base + 11 * HOUR, now3);
  recordTrend(t3, 'claude', rl(90, 0), base + 22 * HOUR + 15 * MIN, now3);
  // 用 UTC 查肯定都是 90；换成 UTC-11:30... 没有 -11:30，看 Pacific/Chatham 等只要确保没丢 85：
  assert.equal(dayOf(trendByDay(t3, 'UTC', now3), '2026-12-20').claude.five_hour, 90);
  // 在某个把 base 归到前一天、base+22h15m 归到后一天的时区里，如果 85 被删就会变 null 或变低
  assert.equal(dayOf(trendByDay(t3, 'Asia/Shanghai', now3), '2026-12-20').claude.five_hour, 90);

  // 4) 同一刻钟边界 23:59:59.999 与 00:00:00.000
  const t4 = loadTrend();
  recordTrend(t4, 'gemini', rl(77, 11), at('2026-12-24T15:59:59.999Z'), now3); // 上海 24 日 23:59:59.999
  recordTrend(t4, 'gemini', rl(22, 33), at('2026-12-24T16:00:00.000Z'), now3); // 上海 25 日 00:00:00.000
  const sh4 = trendByDay(t4, 'Asia/Shanghai', now3);
  assert.deepEqual(dayOf(sh4, '2026-12-24').gemini, { five_hour: 77, seven_day: 11 });
  assert.deepEqual(dayOf(sh4, '2026-12-25').gemini, { five_hour: 22, seven_day: 33 });
});

// ---------- 3. 重点审查：“已重置窗口不记”和超额读数会不会误丢真实数据 ----------
test('审查：resets_at 比读数时间早 1 秒时（如时钟微偏或 100% 压线读数），真实峰值不会被误丢', () => {
  const t = loadTrend();
  const now = at('2026-12-25T12:00:00Z');
  // 场景：5 小时窗口刚好打满 100%，采集器因网络/时钟快了 2 秒上报，resets_at 恰好比 at 早 2 秒
  recordTrend(t, 'claude', { five_hour: { used_percentage: 100, resets_at: Math.floor(now / 1000) - 2 } }, now, now);
  assert.equal(dayOf(trendByDay(t, 'UTC', now), '2026-12-25').claude.five_hour, 100);
});

test('审查：超额使用超过 150% 时按 100% 记，不丢', () => {
  const t = loadTrend();
  const now = at('2026-12-25T12:00:00Z');
  recordTrend(t, 'claude', rl(160, 40), now, now);
  assert.equal(dayOf(trendByDay(t, 'UTC', now), '2026-12-25').claude.five_hour, 100);
});

test('审查：存盘文件里来自未来的点会被清掉', () => {
  const now = at('2026-12-25T12:00:00Z');
  const futureSlot = Math.floor((now + 365 * DAY) / (15 * MIN));
  const msLikeSlot = now; // 误把毫秒当刻钟存盘
  const t = loadTrend({ claude: { five_hour: [[futureSlot, 88], [msLikeSlot, 99]] } });
  pruneTrend(t, now);
  assert.equal(t.claude.five_hour.length, 0, `未来/异常 slot 未被清理，残留: ${JSON.stringify(t.claude.five_hour)}`);
});

// ---------- 4. 网页计算与 CSV ----------
test('审查：web/trend.js CSV 与边界值', () => {
  const days = Array.from({ length: 30 }, (_, i) => ({
    date: new Date(at('2026-12-25') - (29 - i) * DAY).toISOString().slice(0, 10),
    claude: { five_hour: i === 29 ? 0 : i === 27 ? 100 : null, seven_day: i === 27 ? 50 : null },
    gemini: { five_hour: null, seven_day: null },
    codex: { five_hour: i === 28 ? 80 : null, seven_day: null },
  }));
  const data = { tz: 'Asia/Shanghai', today: '2026-12-25', days };
  const csv = T.toCsv(data, ['claude', 'gemini', 'codex'], { claude: 'Claude', gemini: 'Antigravity', codex: 'Codex' });
  const buf = Buffer.from(csv, 'utf8');
  assert.deepEqual([...buf.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
  const lines = csv.slice(1).split('\r\n');
  assert.equal(lines[0], '日期,Claude 5 小时额度最高（%）,Claude 7 天额度最高（%）,Antigravity 5 小时额度最高（%）,Antigravity 7 天额度最高（%）,Codex 5 小时额度最高（%）,Codex 7 天额度最高（%）');
  assert.equal(lines[1], '2026-12-23,100,50,,,,');
  assert.equal(lines[2], '2026-12-24,,,,,80,');
  assert.equal(lines[3], '2026-12-25,0,,,,,');
  assert.equal(lines[4], '');

  // 完全没有数据时，只包含 BOM + 表头 + CRLF
  const empty = { tz: 'UTC', today: '2026-12-25', days: days.map(d => ({ ...d, claude: { five_hour: null, seven_day: null }, codex: { five_hour: null, seven_day: null } })) };
  assert.equal(T.toCsv(empty, ['claude', 'gemini', 'codex'], { claude: 'Claude', gemini: 'Antigravity', codex: 'Codex' }).slice(1).split('\r\n').length, 2);

  // failText 覆盖
  assert.equal(T.failText(401), '查看口令不对');
  assert.equal(T.failText(404), '服务器还是旧版本，请更新 server/ 并重启');
  assert.equal(T.failText(400), '服务器不认识这台设备的时区');
  assert.equal(T.failText(502), '服务器出错（502）');
  assert.equal(T.failText(undefined), '连不上服务器');
});

// ---------- 5. 真实服务器集成审查 ----------
async function serve(t, { saved, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aid-rev-')), env = {} } = {}) {
  const file = path.join(dir, 'state.json');
  if (saved !== undefined) fs.writeFileSync(file, typeof saved === 'string' ? saved : JSON.stringify(saved));
  const port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const p = spawn(process.execPath, [SERVER], {
    env: { ...process.env, TZ: 'UTC', PORT: port, HOST: '127.0.0.1', INGEST_TOKEN: 'rev-in', VIEW_TOKEN: 'rev-view', DATA_FILE: file, ...env },
    stdio: 'ignore',
  });
  const stop = () => new Promise(r => { if (p.exitCode !== null || p.signalCode) r(); else { p.once('exit', r); p.kill(); } });
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (await fetch(base + '/api/health').then(r => r.ok, () => false)) break;
    await new Promise(r => setTimeout(r, 50));
  }
  return { base, file, dir, stop };
}

test('审查：各种损坏的 state.json（空文件、null、数组、字段类型错）都能启动并保留 .bad', async t => {
  for (const bad of ['', 'null', '[]', '123', '"str"', '{oops']) {
    const s = await serve(t, { saved: bad });
    const r = await fetch(s.base + '/api/quota-trend?tz=UTC', { headers: { Authorization: 'Bearer rev-view' } });
    assert.equal(r.status, 200, `saved=${bad}`);
    assert.equal(fs.readFileSync(s.file + '.bad', 'utf8'), bad, `backup for ${bad}`);
    await s.stop();
  }
  // 部分字段类型损坏但其余完好
  const partial = {
    sessions: null, feed: 'bad', devices: [], settings: 42,
    limits: { claude: { rate_limits: rl(55, 66), receivedAt: 100 } },
    quotaTrend: { claude: { five_hour: [[Math.floor(Date.now() / (15 * MIN)), 55]] }, gemini: null },
  };
  const s2 = await serve(t, { saved: partial });
  const st = await (await fetch(s2.base + '/api/state', { headers: { Authorization: 'Bearer rev-view' } })).json();
  assert.deepEqual(st.limits.claude.rate_limits, rl(55, 66));
  assert.deepEqual(st.sessions, {});
  assert.deepEqual(st.settings, {});
  assert.equal(st.quotaTrend, undefined);
  const tr = await (await fetch(s2.base + '/api/quota-trend?tz=UTC', { headers: { Authorization: 'Bearer rev-view' } })).json();
  assert.equal(tr.days.at(-1).claude.five_hour, 55);
});

test('审查：/api/quota-trend 拒绝非 GET 与异常参数，且不干扰 Tengen /api/batch 和 /api/limits', async t => {
  const s = await serve(t);
  // HTTP 方法
  assert.equal((await fetch(s.base + '/api/quota-trend?tz=UTC', { method: 'DELETE', headers: { Authorization: 'Bearer rev-view' } })).status, 405);
  assert.equal((await fetch(s.base + '/api/quota-trend?tz=UTC', { method: 'POST', headers: { Authorization: 'Bearer rev-in' }, body: '{}' })).status, 404);
  assert.equal((await fetch(s.base + '/api/quota-trend?tz=UTC', { method: 'POST', headers: { Authorization: 'Bearer rev-view' }, body: '{}' })).status, 401);
  // 空 tz 回退服务器时区
  const rEmptyTz = await fetch(s.base + '/api/quota-trend?tz=', { headers: { Authorization: 'Bearer rev-view' } });
  assert.equal(rEmptyTz.status, 200);
  assert.equal((await rEmptyTz.json()).tz, 'UTC');
  // 非法 tz
  assert.equal((await fetch(s.base + '/api/quota-trend?tz=__proto__', { headers: { Authorization: 'Bearer rev-view' } })).status, 400);

  // Tengen 推送三来源（含 gemini 的 items 和 plan）
  const now = Date.now();
  const rBatch = await fetch(s.base + '/api/batch', {
    method: 'POST', headers: { Authorization: 'Bearer rev-in' },
    body: JSON.stringify({
      device: 'tengen-test', sentAt: now,
      items: [
        { kind: 'limits', source: 'claude', ts: now - 5000, limits: { rate_limits: { five_hour: { used_percentage: 81.6, resets_at: Math.round((now + HOUR) / 1000) }, seven_day: { used_percentage: 42.2 } } } },
        { kind: 'limits', source: 'codex', ts: now - 4000, limits: { rate_limits: { five_hour: { used_percentage: 0 }, seven_day: { used_percentage: 95.1 } } } },
        { kind: 'limits', source: 'gemini', ts: now - 3000, plan: 'Pro', items: [{ label: 'Gemini 2.5', usedPct: 99 }], limits: { rate_limits: { five_hour: { used_percentage: 12 }, seven_day: { used_percentage: 34 } } } },
      ],
    }),
  });
  assert.equal(rBatch.status, 200);

  // 验证 /api/state 保留原样且不含 quotaTrend
  const st = await (await fetch(s.base + '/api/state', { headers: { Authorization: 'Bearer rev-view' } })).json();
  assert.equal(st.quotaTrend, undefined);
  assert.equal(st.limits.claude.rate_limits.five_hour.used_percentage, 81.6);
  assert.equal(st.limits.gemini.plan, 'Pro');
  assert.deepEqual(st.limits.gemini.items, [{ label: 'Gemini 2.5', usedPct: 99 }]);

  // 验证 /api/quota-trend 四舍五入且 gemini 取 rate_limits 而非 items
  const tr = await (await fetch(s.base + '/api/quota-trend?tz=UTC', { headers: { Authorization: 'Bearer rev-view' } })).json();
  const today = tr.days.at(-1);
  assert.deepEqual(today.claude, { five_hour: 82, seven_day: 42 });
  assert.deepEqual(today.codex, { five_hour: 0, seven_day: 95 });
  assert.deepEqual(today.gemini, { five_hour: 12, seven_day: 34 });

  // 验证 /api/limits 旧格式含已过期 2 秒的 resets_at：走势和 /api/state 都要收下
  await fetch(s.base + '/api/limits', {
    method: 'POST', headers: { Authorization: 'Bearer rev-in' },
    body: JSON.stringify({
      source: 'codex',
      limits: { rate_limits: { five_hour: { used_percentage: 100, resets_at: Math.floor(Date.now() / 1000) - 2 } } },
    }),
  });
  const st2 = await (await fetch(s.base + '/api/state', { headers: { Authorization: 'Bearer rev-view' } })).json();
  const tr2 = await (await fetch(s.base + '/api/quota-trend?tz=UTC', { headers: { Authorization: 'Bearer rev-view' } })).json();
  assert.equal(st2.limits.codex.rate_limits.five_hour.used_percentage, 100);
  assert.equal(tr2.days.at(-1).codex.five_hour, 100, '与 /api/state 不一致：当前卡片显示 100%，但走势里却仍是 0%');
});
