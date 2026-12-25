// 额度走势：最近 30 天，每个来源、每个窗口（five_hour / seven_day）每天最高用到多少。
//
// 「一天」按看看板的人所在时区算，而服务器常在 UTC，收数据时也不知道谁会来看，所以存盘时不分天：
// 只记 [刻钟序号, 已用%]（刻钟序号 = 毫秒时间戳 / 15 分钟），读取时再按对方的时区归到各天。
// 世界上所有时区的零点都落在整刻钟上，因此换哪个时区看都准确，夏令时也不例外。
//
// 体积靠 thin() 控制：不可能成为任何一天最高值的点直接丢掉，每天通常只剩几个点。
import { toMs } from './quota-history.mjs';

export const TREND_SOURCES = ['claude', 'codex', 'gemini'];
export const TREND_WINDOWS = ['five_hour', 'seven_day'];
export const TREND_DAYS = 30;

const SLOT_MS = 15 * 60_000;
const HOUR = 3600_000, DAY = 24 * HOUR;
const KEEP_MS = TREND_DAYS * DAY + 2 * HOUR; // 多留 2 小时：换夏令时的那天有 25 小时
const THIN_SLOTS = 22 * 4;                   // 22 小时，比最短的一天（换夏令时，23 小时）还短
const RESET_SLACK_MS = 2 * 60_000;           // 电脑、服务器和官方的时钟会差一点，刚重置 2 分钟内的读数照样算数
const FUTURE_SLACK_MS = HOUR;                // 比现在晚这么多的点不可能是真的
const CLOCK_SANE = Date.UTC(2025, 0, 1);     // 有的机器刚开机时钟是 1970 年，这时不能把所有记录都当成「未来」清掉

// 认不出、为空或负数的百分比返回 null；超过 100 的按 100 记，和卡片一致（注意 Number(null) 和 Number('') 都是 0，不能直接转）
export function cleanPct(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(100, Math.round(n)); // 取整数，和看板卡片上的数字、80% / 95% 的判断一致，存盘的点也少得多
}

// 前后 22 小时内都有不低于它的点时，这个点可以丢：任何一天只要包含它，就一定也包含前后两点之一。
function thin(points) {
  for (let i = points.length - 2; i > 0; i--) {
    const pct = points[i][1];
    let l = i - 1, r = i + 1;
    while (l >= 0 && points[l][1] < pct) l--;
    while (r < points.length && points[r][1] < pct) r++;
    if (l >= 0 && r < points.length && points[r][0] - points[l][0] <= THIN_SLOTS) points.splice(i, 1);
  }
  return points;
}

// 把一个点放进按时间排好的数组，同一格只留较高的。返回有没有变化
function put(points, slot, pct) {
  let i = points.length;
  while (i > 0 && points[i - 1][0] > slot) i--;
  const same = points[i - 1];
  if (same && same[0] === slot) {
    if (same[1] >= pct) return false;
    same[1] = pct;
  } else points.splice(i, 0, [slot, pct]);
  return true;
}

// 读盘时整理：没有这个字段（旧 state.json）得到空记录；坏掉的部分丢掉，好的部分留下
export function loadTrend(raw) {
  const out = {};
  for (const src of TREND_SOURCES) {
    out[src] = {};
    for (const win of TREND_WINDOWS) {
      const points = [];
      const list = raw?.[src]?.[win];
      for (const p of Array.isArray(list) ? list : []) {
        const pct = Array.isArray(p) ? cleanPct(p[1]) : null;
        if (pct !== null && Number.isSafeInteger(p[0]) && p[0] > 0) put(points, p[0], pct);
      }
      out[src][win] = points;
    }
  }
  return out;
}

// 记下一次读数。at 是读到它的时间（不是收到的时间），所以断网后补发的旧读数会算进它自己那一天。
export function recordTrend(trend, source, rl, at, now = Date.now()) {
  if (!TREND_SOURCES.includes(source) || !(at > now - KEEP_MS)) return;
  for (const win of TREND_WINDOWS) {
    const w = rl?.[win];
    const pct = cleanPct(w?.used_percentage);
    if (pct === null) continue;
    // 读数里的窗口在读到之前就已经重置：这是闲置会话反复上报的上一个窗口的数，不能算到今天头上
    const resetsAt = toMs(w.resets_at);
    if (resetsAt && resetsAt < at - RESET_SLACK_MS) continue;
    if (put(trend[source][win], Math.floor(at / SLOT_MS), pct)) thin(trend[source][win]);
  }
}

// 清掉过期的点，以及明显晚于现在的点（文件被改坏时才有，不清会一直留着）。返回有没有清掉东西。没有新推送时也要定时调用
export function pruneTrend(trend, now = Date.now()) {
  const oldest = Math.floor((now - KEEP_MS) / SLOT_MS);
  const newest = now > CLOCK_SANE ? Math.floor((now + FUTURE_SLACK_MS) / SLOT_MS) : Infinity;
  let changed = false;
  for (const src of TREND_SOURCES) for (const win of TREND_WINDOWS) {
    const kept = trend[src][win].filter(p => p[0] >= oldest && p[0] <= newest);
    if (kept.length !== trend[src][win].length) { trend[src][win] = kept; changed = true; }
  }
  return changed;
}

// 返回 时间戳 -> 'YYYY-MM-DD' 的函数；时区名不认识时抛 RangeError
function localDate(tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit' });
  return ms => {
    const p = Object.fromEntries(f.formatToParts(ms).map(x => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  };
}

// 只读接口的返回：固定 30 天，从旧到新，最后一天是对方时区的今天；没有记录的是 null，不是 0
export function trendByDay(trend, tz, now = Date.now()) {
  const dateOf = localDate(tz);
  const today = dateOf(now);
  const days = Array.from({ length: TREND_DAYS }, (_, i) => {
    const day = { date: new Date(Date.parse(today) - (TREND_DAYS - 1 - i) * DAY).toISOString().slice(0, 10) };
    for (const src of TREND_SOURCES) day[src] = { five_hour: null, seven_day: null };
    return day;
  });
  const byDate = new Map(days.map(d => [d.date, d]));
  for (const src of TREND_SOURCES) for (const win of TREND_WINDOWS) {
    for (const [slot, pct] of trend[src][win]) {
      const cell = byDate.get(dateOf(slot * SLOT_MS))?.[src];
      if (cell && (cell[win] === null || pct > cell[win])) cell[win] = pct;
    }
  }
  return { tz, today, days };
}
