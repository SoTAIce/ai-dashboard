// 额度预警与用完预测的基础测试：node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { updateHistory } from '../server/quota-history.mjs';

const { forecast, forecastText, etaText, checkLevel } = createRequire(import.meta.url)('../web/quota.js');
const MIN = 60_000, HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-14T10:00:00Z');

test('匀速消耗：按最近一小时的速度算出用完时间', () => {
  // 每 5 分钟涨 2 个点 = 每小时 24 点；现在 60%，剩 40 点 ≈ 100 分钟
  const samples = Array.from({ length: 13 }, (_, i) => [T0 + i * 5 * MIN, 36 + i * 2]);
  const now = T0 + 60 * MIN;
  const f = forecast(samples, { win: 'five_hour', now, pct: 60, resetsAt: now + 3 * HOUR });
  assert.equal(f.kind, 'out');
  assert.ok(Math.abs(f.etaMs - 100 * MIN) < MIN, `etaMs=${f.etaMs / MIN} 分钟`);
  assert.equal(forecastText(f), '照这个速度约 1 小时 40 分后用完');
});

test('重置前用不完时说用不完', () => {
  const samples = [[T0, 10], [T0 + 30 * MIN, 12]];
  const now = T0 + 30 * MIN;
  const f = forecast(samples, { now, pct: 12, resetsAt: now + HOUR });
  assert.equal(f.kind, 'safe');
  assert.equal(forecastText(f), '照这个速度重置前用不完');
});

test('没在用、样本太少或跨度太短时不预测', () => {
  const now = T0 + 30 * MIN;
  assert.equal(forecast([[T0, 50], [now, 50]], { now, pct: 50 }).kind, 'idle');
  assert.equal(forecast([[now, 50]], { now, pct: 50 }), null);
  assert.equal(forecast([[now - 5 * MIN, 40], [now, 50]], { now, pct: 50 }), null); // 不到 10 分钟
  assert.equal(forecast([[T0 - 3 * HOUR, 10], [T0 - 2 * HOUR, 20]], { now, pct: 20 }), null); // 都超出回看范围
});

test('7 天窗口按最近 12 小时的速度', () => {
  const now = T0 + 12 * HOUR;
  const samples = Array.from({ length: 13 }, (_, i) => [T0 + i * HOUR, 40 + i]); // 每小时 1 点
  const f = forecast(samples, { win: 'seven_day', now, pct: 52, resetsAt: now + 5 * 24 * HOUR });
  assert.equal(f.kind, 'out');
  assert.equal(etaText(f.etaMs), '2 天');
});

test('预警：80% 和 95% 各提醒一次', () => {
  const resetsAt = T0 + 3 * HOUR;
  let r = checkLevel(undefined, { pct: 70, resetsAt });
  assert.equal(r.fire, 0);
  r = checkLevel(r.rec, { pct: 81, resetsAt }); assert.equal(r.fire, 80);
  r = checkLevel(r.rec, { pct: 88, resetsAt }); assert.equal(r.fire, 0);
  r = checkLevel(r.rec, { pct: 96, resetsAt }); assert.equal(r.fire, 95);
  r = checkLevel(r.rec, { pct: 99, resetsAt }); assert.equal(r.fire, 0);
});

test('预警：一次跳过两档只响 95%；窗口重置后重新计', () => {
  let r = checkLevel(undefined, { pct: 97, resetsAt: T0 });
  assert.equal(r.fire, 95);
  r = checkLevel(r.rec, { pct: 3, resetsAt: T0 + 5 * HOUR }); assert.equal(r.fire, 0);
  r = checkLevel(r.rec, { pct: 82, resetsAt: T0 + 5 * HOUR }); assert.equal(r.fire, 80);
});

test('预警：估算值在门槛附近来回抖不会反复响', () => {
  let r = checkLevel(undefined, { pct: 81 });
  assert.equal(r.fire, 80);
  r = checkLevel(r.rec, { pct: 78 }); assert.equal(r.fire, 0);
  r = checkLevel(r.rec, { pct: 81 }); assert.equal(r.fire, 0);
  r = checkLevel(r.rec, { pct: 60 }); assert.equal(r.fire, 0);
  r = checkLevel(r.rec, { pct: 80 }); assert.equal(r.fire, 80); // 掉到 70 以下再上来才算新的一次
});

test('服务器历史：按间隔记样本，窗口重置时清空', () => {
  const resets = Math.round((T0 + 4 * HOUR) / 1000); // 采集器给的是 Unix 秒
  let h;
  for (let i = 0; i <= 10; i++) {
    h = updateHistory(h, { five_hour: { used_percentage: 20 + i, resets_at: resets } }, T0 + i * 20_000);
  }
  // 200 秒里每 20 秒一个，最密 1 分钟：留下 4 个左右，而且最后一个是最新值
  const s = h.five_hour.samples;
  assert.ok(s.length >= 3 && s.length <= 5, `样本数 ${s.length}`);
  assert.deepEqual(s.at(-1), [T0 + 200_000, 30]);
  assert.equal(s[0][1], 20);

  // 只带了 5 小时数据时，7 天的历史不动
  h = updateHistory({ ...h, seven_day: { resetsAt: 1, samples: [[T0, 5]] } }, { five_hour: { used_percentage: 31, resets_at: resets } }, T0 + 5 * MIN);
  assert.deepEqual(h.seven_day.samples, [[T0, 5]]);

  // 重置时间换了：清空
  h = updateHistory(h, { five_hour: { used_percentage: 1, resets_at: resets + 5 * 3600 } }, T0 + 6 * MIN);
  assert.deepEqual(h.five_hour.samples, [[T0 + 6 * MIN, 1]]);

  // 百分比明显往回掉（另一个来源报的新窗口）：清空；精度差 1 点不清
  h = updateHistory(h, { five_hour: { used_percentage: 10, resets_at: resets + 5 * 3600 } }, T0 + 8 * MIN);
  h = updateHistory(h, { five_hour: { used_percentage: 9.2, resets_at: resets + 5 * 3600 } }, T0 + 10 * MIN);
  assert.equal(h.five_hour.samples.length, 3);
  h = updateHistory(h, { five_hour: { used_percentage: 2, resets_at: resets + 5 * 3600 } }, T0 + 12 * MIN);
  assert.equal(h.five_hour.samples.length, 1);
});

test('服务器历史：超过保留时长的旧样本丢掉', () => {
  let h = { five_hour: { resetsAt: null, samples: [[T0, 10], [T0 + HOUR, 20]] } };
  h = updateHistory(h, { five_hour: { used_percentage: 30 } }, T0 + 2.5 * HOUR);
  assert.deepEqual(h.five_hour.samples.map(s => s[1]), [20, 30]);
});
