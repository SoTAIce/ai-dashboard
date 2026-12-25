// 额度历史：给看板估算「照这个速度多久用完」用。
// 每个来源、每个窗口（five_hour / seven_day）只留最近一段的 [时间, 已用%] 样本，体积很小，随 state 一起存盘。
// 窗口重置（resets_at 换了，或已用百分比明显往回掉）时清空重来。

export const HISTORY_RULES = {
  five_hour: { keepMs: 2 * 3600_000, gapMs: 60_000 },        // 留 2 小时，最密 1 分钟一个
  seven_day: { keepMs: 24 * 3600_000, gapMs: 10 * 60_000 }, // 留 24 小时，最密 10 分钟一个
};
const RESET_TOLERANCE_MS = 10 * 60_000; // 状态栏和官方接口给的重置时间可能差几秒到几分钟
const DROP_TOLERANCE = 2;               // 两个来源的百分比精度不同，掉 2 个点以内不算重置

export const toMs = v => (typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v) || null);

// prev：上一次的 history 对象（可能为空）；rl：这次合并后的 rate_limits；now：服务器时间
export function updateHistory(prev, rl, now = Date.now()) {
  const out = {};
  for (const [win, rule] of Object.entries(HISTORY_RULES)) {
    const w = rl?.[win];
    const pct = Number(w?.used_percentage);
    const old = prev?.[win];
    if (!w || !Number.isFinite(pct)) { if (old) out[win] = old; continue; }
    const resetsAt = toMs(w.resets_at);
    let samples = Array.isArray(old?.samples) ? old.samples.filter(s => now - s[0] <= rule.keepMs) : [];
    const last = samples[samples.length - 1];
    const resetMoved = resetsAt && old?.resetsAt && Math.abs(resetsAt - old.resetsAt) > RESET_TOLERANCE_MS;
    if (resetMoved || (last && pct < last[1] - DROP_TOLERANCE)) samples = [];
    const tail = samples[samples.length - 1];
    // 最后一个样本离前一个还不到间隔时，只把它更新成最新值；够间隔了才另起一个
    if (tail && samples.length >= 2 && tail[0] - samples[samples.length - 2][0] < rule.gapMs) samples[samples.length - 1] = [now, pct];
    else if (tail && now - tail[0] < 1000) samples[samples.length - 1] = [now, pct];
    else samples.push([now, pct]);
    out[win] = { resetsAt: resetsAt || old?.resetsAt || null, samples };
  }
  return out;
}
