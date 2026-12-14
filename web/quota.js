'use strict';
// 额度预警与用完预测的纯计算部分，不碰页面。浏览器里挂到 window.AidQuota，node:test 里直接 require。
(function (root) {
  const HOUR = 3600_000;
  // lookbackMs：按最近多久的速度算；minSpanMs：样本至少要跨这么久才敢估
  const FORECAST_RULES = {
    five_hour: { lookbackMs: HOUR, minSpanMs: 10 * 60_000 },
    seven_day: { lookbackMs: 12 * HOUR, minSpanMs: HOUR },
  };
  const IDLE_RATE = 0.2 / HOUR; // 每小时涨不到 0.2 个百分点，当作没在用

  // samples：服务器记下的 [时间, 已用%]；now：服务器时钟；pct：当前已用%；resetsAt：重置时间（毫秒）
  // 返回 null（数据不够）或 { kind: 'idle' | 'safe' | 'out', etaMs, ratePerHour }
  function forecast(samples, { win = 'five_hour', now = Date.now(), pct, resetsAt } = {}) {
    const rule = FORECAST_RULES[win] || FORECAST_RULES.five_hour;
    const pts = (samples || []).filter(s => Array.isArray(s) && now - s[0] <= rule.lookbackMs && s[0] <= now + 60_000);
    if (pts.length < 2 || pts[pts.length - 1][0] - pts[0][0] < rule.minSpanMs) return null;
    // 最小二乘斜率：单个样本的精度抖动不会把预测带偏
    const n = pts.length;
    const mt = pts.reduce((a, s) => a + s[0], 0) / n, mp = pts.reduce((a, s) => a + s[1], 0) / n;
    let num = 0, den = 0;
    for (const [t, p] of pts) { num += (t - mt) * (p - mp); den += (t - mt) ** 2; }
    const rate = den ? num / den : 0; // 百分点 / 毫秒
    const used = Number.isFinite(pct) ? pct : pts[n - 1][1];
    if (used >= 100) return { kind: 'out', etaMs: 0, ratePerHour: rate * HOUR };
    if (!(rate > IDLE_RATE)) return { kind: 'idle', etaMs: null, ratePerHour: Math.max(0, rate * HOUR) };
    const etaMs = (100 - used) / rate;
    const kind = resetsAt && now + etaMs >= resetsAt ? 'safe' : 'out';
    return { kind, etaMs, ratePerHour: rate * HOUR };
  }

  function etaText(ms) {
    const m = Math.max(1, Math.round(ms / 60_000));
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60), r = m % 60;
    if (h >= 48) return `${Math.round(h / 24)} 天`;
    return r ? `${h} 小时 ${r} 分` : `${h} 小时`;
  }
  // 给人看的一句话；idle 时返回空串由调用方决定要不要显示
  function forecastText(f) {
    if (!f) return '';
    if (f.kind === 'out') return f.etaMs <= 0 ? '额度已用完' : `照这个速度约 ${etaText(f.etaMs)}后用完`;
    if (f.kind === 'safe') return '照这个速度重置前用不完';
    return '';
  }

  // ===== 预警：跨过 80% / 95% 各提醒一次 =====
  const LEVELS = [95, 80];
  const levelOf = pct => LEVELS.find(l => pct >= l) || 0;
  const HYSTERESIS = 10; // 估算值是滚动窗口，会上下浮动；掉回门槛 10 个点以下才允许再次提醒
  const RESET_TOLERANCE_MS = 10 * 60_000;

  // rec：上次记下的 { level, resetsAt }；返回 { fire: 0 | 80 | 95, rec: 新记录 }
  function checkLevel(rec, { pct, resetsAt }) {
    let level = rec?.level || 0;
    const newWindow = resetsAt && rec?.resetsAt && Math.abs(resetsAt - rec.resetsAt) > RESET_TOLERANCE_MS;
    if (newWindow) level = 0;
    while (level && pct < level - HYSTERESIS) level = LEVELS.find(l => l < level) || 0;
    const now = levelOf(pct);
    const fire = now > level ? now : 0;
    return { fire, rec: { level: Math.max(level, now), resetsAt: resetsAt || rec?.resetsAt || null } };
  }

  const api = { forecast, forecastText, etaText, checkLevel, levelOf, FORECAST_RULES };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AidQuota = api;
})(typeof window !== 'undefined' ? window : globalThis);
