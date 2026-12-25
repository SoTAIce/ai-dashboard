'use strict';
// 额度走势的纯计算部分，不碰页面。浏览器里挂到 window.AidTrend，node:test 里直接 require。
// 输入都是 /api/quota-trend 的返回：{ tz, today, days: [{ date, claude: { five_hour, seven_day }, codex, gemini }] }
// 没有记录是 null。图和 CSV 都从同一份数据算，数值才会一致。
(function (root) {
  const WINDOWS = ['five_hour', 'seven_day'];
  const MIN_DAYS = 7;          // 刚开始记录时只画最近 7 天，柱子才不会细得看不见
  const NEAR = 80, FULL = 95;  // 和卡片上「接近上限 / 即将用完」的门槛一致

  const has = c => !!c && WINDOWS.some(w => c[w] != null);
  const peak = c => (has(c) ? Math.max(...WINDOWS.map(w => c[w] ?? -1)) : null);
  const levelOf = pct => (pct == null ? '' : pct >= FULL ? 'crit' : pct >= NEAR ? 'warn' : '');
  const short = date => { const [, m, d] = date.split('-'); return `${Number(m)}/${Number(d)}`; };

  const hasData = (data, source) => !!data?.days?.some(d => has(d[source]));
  // 第一次有记录的日期，一条都没有时返回 null
  const firstDate = (data, sources) => data?.days?.find(d => sources.some(s => has(d[s])))?.date ?? null;

  // 图上要画的那几天：从第一次有记录算起，至少 7 天，最多全部 30 天
  function visibleDays(data, sources) {
    const i = data.days.findIndex(d => sources.some(s => has(d[s])));
    return data.days.slice(-Math.max(MIN_DAYS, i < 0 ? 0 : data.days.length - i));
  }

  // 一个来源的概况：最近有记录的一天、30 天里最高的一天
  function summary(data, source) {
    const days = data.days.filter(d => has(d[source]));
    if (!days.length) return null;
    const last = days[days.length - 1];
    const top = days.reduce((a, d) => (peak(d[source]) >= peak(a[source]) ? d : a)); // 并列时取最近的
    const pct = peak(top[source]);
    return {
      last: { date: last.date, isToday: last.date === data.today, ...last[source] },
      top: { date: top.date, pct, win: WINDOWS.find(w => top[source][w] === pct) },
    };
  }

  // CSV：UTF-8 带 BOM + CRLF，Excel 双击打开中文不乱码。从第一次有记录那天到今天，没有记录的格子留空
  function toCsv(data, sources, names) {
    const first = firstDate(data, sources);
    const WIN = { five_hour: '5 小时', seven_day: '7 天' };
    const rows = [['日期', ...sources.flatMap(s => WINDOWS.map(w => `${names[s]} ${WIN[w]}额度最高（%）`))]];
    for (const d of data.days) if (first && d.date >= first) rows.push([d.date, ...sources.flatMap(s => WINDOWS.map(w => d[s]?.[w] ?? ''))]);
    return '\uFEFF' + rows.map(r => r.join(',')).join('\r\n') + '\r\n';
  }

  // 折线遇到没有记录的日子要断开：返回连续的几段，每段是 [第几天, 百分比] 的数组
  function segments(days, source, win) {
    const out = [];
    let run = null;
    days.forEach((d, i) => {
      const v = d[source]?.[win];
      if (v == null) { run = null; return; }
      if (!run) out.push(run = []);
      run.push([i, v]);
    });
    return out;
  }

  // 读取失败的原因，说给人听
  function failText(status) {
    if (status === 401) return '查看口令不对';
    if (status === 404) return '服务器还是旧版本，请更新 server/ 并重启';
    if (status === 400) return '服务器不认识这台设备的时区';
    return status ? `服务器出错（${status}）` : '连不上服务器';
  }

  const api = { WINDOWS, NEAR, FULL, has, peak, levelOf, short, hasData, firstDate, visibleDays, summary, toCsv, segments, failText };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AidTrend = api;
})(typeof window !== 'undefined' ? window : globalThis);
