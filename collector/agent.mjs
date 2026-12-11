#!/usr/bin/env node
// AI 看板采集器：装在你的电脑上，把 Claude Code / Gemini CLI 的进度和用量推到你的服务器。
// 零依赖，Node 18+。用法：
//   node agent.mjs setup [--gemini]     写入 Claude Code（和 Gemini CLI）的 hooks 配置
//   node agent.mjs test                 测试与服务器的连接
//   node agent.mjs usage [--watch]      统计用量并推送（--watch 每分钟一次）
//   node agent.mjs hook claude|gemini   由 hooks 调用，不需要手动运行
//   node agent.mjs statusline           由 Claude Code 状态栏调用，顺便上报官方额度
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const HOME = os.homedir();
const CONFIG_FILE = path.join(HOME, '.ai-dashboard.json');
const CACHE_FILE = path.join(HOME, '.ai-dashboard-cache.json');
const STAMP_DIR = path.join(os.tmpdir(), 'ai-dashboard');
const KEEP_MS = 8 * 24 * 3600 * 1000;

function loadConfig() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { }
  return {
    server: (process.env.AID_SERVER || cfg.server || '').replace(/\/+$/, ''),
    token: process.env.AID_TOKEN || cfg.token || '',
    device: process.env.AID_DEVICE || cfg.device || os.hostname(),
    claudeDir: cfg.claudeDir || path.join(HOME, '.claude'),
    geminiDir: cfg.geminiDir || path.join(HOME, '.gemini'),
  };
}
const CFG = loadConfig();

async function post(route, body, timeoutMs = 2500) {
  if (!CFG.server || !CFG.token) throw new Error(`未配置服务器，请先编辑 ${CONFIG_FILE}`);
  const res = await fetch(`${CFG.server}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CFG.token}` },
    body: JSON.stringify({ device: CFG.device, ...body }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`服务器返回 ${res.status}`);
}

function readStdin() {
  return new Promise(resolve => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => { data += c; });
    process.stdin.on('end', () => resolve(data));
    setTimeout(() => resolve(data), 1500);
  });
}
const parse = s => { try { return JSON.parse(s); } catch { return {}; } };

// 节流：同一个 key 在 ms 毫秒内只执行一次（跨进程，用时间戳文件）
function throttled(key, ms) {
  try {
    fs.mkdirSync(STAMP_DIR, { recursive: true });
    const f = path.join(STAMP_DIR, key.replace(/[^\w.-]/g, '_'));
    const last = fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0;
    if (Date.now() - last < ms) return true;
    fs.writeFileSync(f, '');
    return false;
  } catch { return false; }
}

function spawnUsageScan() {
  const child = spawn(process.execPath, [SELF, 'usage'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

// ---------- hook ----------
async function runHook(source) {
  const input = parse(await readStdin());
  const event = input.hook_event_name || input.event || 'event';
  try {
    await post('/api/event', {
      source,
      event,
      session_id: input.session_id,
      cwd: input.cwd,
      tool: input.tool_name,
      message: input.message,
    }, 1500);
  } catch { /* 永远不要因为看板影响正常工作 */ }
  const endOfTurn = ['Stop', 'AfterAgent', 'SessionEnd'].includes(event);
  if (endOfTurn ? !throttled('usage-end', 10_000) : !throttled('usage', 60_000)) spawnUsageScan();
}

// ---------- statusline ----------
async function runStatusline() {
  const input = parse(await readStdin());
  const model = input.model?.display_name || input.model?.id || 'Claude';
  const ctx = input.context_window;
  let ctxPct = ctx?.used_percentage;
  if (ctxPct == null && ctx?.current_usage && ctx?.context_window_size) {
    const u = ctx.current_usage;
    const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    ctxPct = (used / ctx.context_window_size) * 100;
  }
  const rl = input.rate_limits; // 新版 Claude Code 对订阅用户提供（若有）
  const parts = [model];
  if (ctxPct != null) parts.push(`上下文 ${Math.round(ctxPct)}%`);
  if (rl?.five_hour?.used_percentage != null) parts.push(`5h ${Math.round(rl.five_hour.used_percentage)}%`);
  if (rl?.seven_day?.used_percentage != null) parts.push(`7d ${Math.round(rl.seven_day.used_percentage)}%`);
  process.stdout.write(parts.join(' · '));

  if (!throttled(`sl-${input.session_id || 'x'}`, 15_000)) {
    try {
      await post('/api/limits', {
        source: 'claude', session_id: input.session_id, model,
        context_pct: ctxPct, limits: rl ? { rate_limits: rl } : {},
      }, 1500);
    } catch { }
  }
}

// ---------- 用量统计 ----------
function walk(dir, filter, out = [], depth = 0) {
  if (depth > 6) return out;
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of list) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) walk(p, filter, out, depth + 1);
    else if (filter(p)) out.push(p);
  }
  return out;
}

function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { return { v: 1, files: {} }; }
}

// 条目格式：[时间戳ms, 模型, 输入, 输出, 缓存写入, 缓存读取, 去重id]
function scanClaude(cache) {
  const root = path.join(CFG.claudeDir, 'projects');
  const cutoff = Date.now() - KEEP_MS;
  const files = walk(root, p => p.endsWith('.jsonl'));
  for (const f of files) {
    let st; try { st = fs.statSync(f); } catch { continue; }
    if (st.mtimeMs < cutoff) { delete cache.files[f]; continue; }
    let c = cache.files[f];
    if (!c || st.size < c.offset) c = cache.files[f] = { offset: 0, entries: [] };
    if (st.size === c.offset) continue;
    const fd = fs.openSync(f, 'r');
    const buf = Buffer.alloc(st.size - c.offset);
    fs.readSync(fd, buf, 0, buf.length, c.offset);
    fs.closeSync(fd);
    const lastNl = buf.lastIndexOf(10);
    if (lastNl < 0) continue;
    c.offset += lastNl + 1;
    for (const line of buf.subarray(0, lastNl).toString('utf8').split('\n')) {
      if (!line.includes('"usage"')) continue;
      const o = parse(line);
      const u = o?.message?.usage;
      if (o.type !== 'assistant' || !u) continue;
      const ts = Date.parse(o.timestamp);
      if (!ts || ts < cutoff) continue;
      c.entries.push([ts, o.message.model || '?', u.input_tokens || 0, u.output_tokens || 0,
        u.cache_creation_input_tokens || 0, u.cache_read_input_tokens || 0,
        `${o.message.id || ''}:${o.requestId || ''}`]);
    }
  }
  return collect(cache, f => f.startsWith(root));
}

// Gemini CLI 会把会话存成 JSON（~/.gemini/tmp/<项目>/chats/*.json），里面的消息带 tokens 字段。
// 不同版本格式略有差异，这里按字段名宽松匹配。
function scanGemini(cache) {
  const root = path.join(CFG.geminiDir, 'tmp');
  const cutoff = Date.now() - KEEP_MS;
  const files = walk(root, p => /[\\/]chats[\\/].+\.json$/.test(p));
  for (const f of files) {
    let st; try { st = fs.statSync(f); } catch { continue; }
    if (st.mtimeMs < cutoff) { delete cache.files[f]; continue; }
    const c = cache.files[f];
    if (c && c.mtime === st.mtimeMs) continue;
    const entries = [];
    const visit = (o, sid) => {
      if (Array.isArray(o)) { o.forEach(x => visit(x, sid)); return; }
      if (!o || typeof o !== 'object') return;
      const t = o.tokens;
      if (t && typeof t === 'object' && (t.input != null || t.output != null)) {
        const ts = Date.parse(o.timestamp) || st.mtimeMs;
        if (ts >= cutoff) {
          entries.push([ts, o.model || '?', t.input || 0, (t.output || 0) + (t.thoughts || 0), 0, t.cached || 0,
            `${sid}:${o.id || ts}`]);
        }
        return;
      }
      for (const v of Object.values(o)) if (v && typeof v === 'object') visit(v, o.sessionId || sid);
    };
    visit(parse(fs.readFileSync(f, 'utf8')), path.basename(f));
    cache.files[f] = { mtime: st.mtimeMs, entries };
  }
  return collect(cache, f => f.startsWith(root));
}

function collect(cache, match) {
  const seen = new Set(); const all = [];
  for (const [f, c] of Object.entries(cache.files)) {
    if (!match(f)) continue;
    for (const e of c.entries) {
      if (seen.has(e[6])) continue;
      seen.add(e[6]); all.push(e);
    }
  }
  return all.sort((a, b) => a[0] - b[0]);
}

// 计入额度的 token：输入 + 输出 + 缓存写入；缓存读取单独显示
const cost = e => e[2] + e[3] + e[4];

function summarize(entries) {
  const now = Date.now();
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
  const win = since => {
    const r = { tokens: 0, input: 0, output: 0, cacheRead: 0, msgs: 0 };
    for (const e of entries) if (e[0] >= since) {
      r.tokens += cost(e); r.input += e[2] + e[4]; r.output += e[3]; r.cacheRead += e[5]; r.msgs += 1;
    }
    return r;
  };
  // 5 小时窗口：从窗口里第一条消息所在整点开始算 5 小时（与订阅额度窗口的算法近似）
  let block = null;
  for (const e of entries) {
    if (!block || e[0] >= block.end) {
      const s = new Date(e[0]); s.setMinutes(0, 0, 0);
      block = { start: s.getTime(), end: s.getTime() + 5 * 3600e3, tokens: 0, msgs: 0 };
    }
    block.tokens += cost(e); block.msgs += 1;
  }
  if (block && block.end <= now) block = null;

  const hourStart = new Date(); hourStart.setMinutes(0, 0, 0);
  const firstHour = hourStart.getTime() - 23 * 3600e3;
  const hourly = Array.from({ length: 24 }, (_, i) => ({ t: firstHour + i * 3600e3, tokens: 0 }));
  for (const e of entries) {
    const i = Math.floor((e[0] - firstHour) / 3600e3);
    if (i >= 0 && i < 24) hourly[i].tokens += cost(e);
  }
  const daily = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(startOfDay); d.setDate(d.getDate() - (6 - i));
    return { t: d.getTime(), tokens: 0 };
  });
  for (const e of entries) {
    for (let i = 6; i >= 0; i--) if (e[0] >= daily[i].t) { daily[i].tokens += cost(e); break; }
  }
  const models = {};
  for (const e of entries) if (e[0] >= startOfDay.getTime()) {
    const m = models[e[1]] ||= { model: e[1], tokens: 0, msgs: 0 };
    m.tokens += cost(e); m.msgs += 1;
  }
  return {
    updatedAt: now,
    lastActivity: entries.length ? entries[entries.length - 1][0] : null,
    windows: { h5: win(now - 5 * 3600e3), today: win(startOfDay.getTime()), d7: win(now - 7 * 24 * 3600e3) },
    block, hourly, daily,
    models: Object.values(models).sort((a, b) => b.tokens - a.tokens).slice(0, 6),
  };
}

async function runUsage(watch) {
  const once = async () => {
    const cache = loadCache();
    const claude = summarize(scanClaude(cache));
    const gemini = summarize(scanGemini(cache));
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
    const results = [];
    for (const [source, summary] of [['claude', claude], ['gemini', gemini]]) {
      try { await post('/api/usage', { source, summary }, 5000); results.push(`${source} ✓`); }
      catch (err) { results.push(`${source} ✗ ${err.message}`); }
    }
    if (process.stdout.isTTY || watch) {
      console.log(`[${new Date().toLocaleTimeString()}] Claude 今日 ${claude.windows.today.tokens.toLocaleString()} tokens，` +
        `Gemini 今日 ${gemini.windows.today.tokens.toLocaleString()} tokens —— ${results.join('，')}`);
    }
  };
  await once();
  if (watch) setInterval(() => once().catch(e => console.error(e.message)), 60_000);
}

// ---------- setup ----------
function addHooks(file, events, command, toolEvents) {
  let settings = {};
  if (fs.existsSync(file)) {
    settings = parse(fs.readFileSync(file, 'utf8'));
    fs.copyFileSync(file, `${file}.bak-${Date.now()}`);
  } else fs.mkdirSync(path.dirname(file), { recursive: true });
  settings.hooks ||= {};
  for (const ev of events) {
    const list = settings.hooks[ev] ||= [];
    const exists = list.some(g => (g.hooks || []).some(h => (h.command || '').includes('agent.mjs')));
    if (exists) continue;
    const group = { hooks: [{ type: 'command', command, timeout: 5 }] };
    if (toolEvents.includes(ev)) group.matcher = '*';
    list.push(group);
  }
  return settings;
}

function runSetup(withGemini) {
  const node = JSON.stringify(process.execPath);
  const me = JSON.stringify(SELF);
  if (!fs.existsSync(CONFIG_FILE)) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({
      server: 'https://你的域名', token: '服务器 .env 里的 INGEST_TOKEN', device: os.hostname(),
    }, null, 2));
    console.log(`已创建 ${CONFIG_FILE}，请填入服务器地址和 INGEST_TOKEN。`);
  }

  const claudeFile = path.join(CFG.claudeDir, 'settings.json');
  const cs = addHooks(claudeFile,
    ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd'],
    `${node} ${me} hook claude`, ['PreToolUse', 'PostToolUse']);
  if (!cs.statusLine) {
    cs.statusLine = { type: 'command', command: `${node} ${me} statusline` };
    console.log('已设置 Claude Code 状态栏（用于读取官方 5 小时 / 7 天额度百分比）。');
  } else if (!String(cs.statusLine.command || '').includes('agent.mjs')) {
    console.log('提示：你已有自定义状态栏，未覆盖。若想在看板显示官方额度百分比，需要把状态栏改成本脚本的 statusline。');
  }
  fs.writeFileSync(claudeFile, JSON.stringify(cs, null, 2));
  console.log(`已写入 Claude Code hooks：${claudeFile}（原文件已备份）`);

  if (withGemini) {
    const geminiFile = path.join(CFG.geminiDir, 'settings.json');
    const gs = addHooks(geminiFile,
      ['SessionStart', 'BeforeAgent', 'AfterAgent', 'BeforeTool', 'AfterTool', 'Notification', 'SessionEnd'],
      `${node} ${me} hook gemini`, ['BeforeTool', 'AfterTool']);
    fs.writeFileSync(geminiFile, JSON.stringify(gs, null, 2));
    console.log(`已写入 Gemini CLI hooks：${geminiFile}（原文件已备份）。需要 Gemini CLI 支持 hooks 的版本。`);
  }
  console.log('完成。重启 Claude Code / Gemini CLI 后生效。运行 `node agent.mjs test` 测试连接。');
}

async function runTest() {
  console.log(`服务器：${CFG.server || '(未配置)'}  设备名：${CFG.device}`);
  await post('/api/event', { source: 'claude', event: 'Notification', session_id: 'connection-test',
    cwd: path.join(HOME, '看板连接测试'), message: '来自采集器的测试消息' }, 5000);
  console.log('连接成功，手机看板的「进度」页应出现一条测试会话。');
  await runUsage(false);
}

const [cmd, arg] = process.argv.slice(2);
const commands = {
  hook: () => runHook(arg === 'gemini' ? 'gemini' : 'claude'),
  statusline: runStatusline,
  usage: () => runUsage(arg === '--watch'),
  setup: () => runSetup(arg === '--gemini'),
  test: runTest,
};
if (!commands[cmd]) {
  console.log(fs.readFileSync(SELF, 'utf8').split('\n').slice(1, 9).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
} else {
  Promise.resolve(commands[cmd]()).catch(err => {
    if (cmd === 'hook' || cmd === 'statusline') process.exit(0);
    console.error('出错：', err.message); process.exit(1);
  });
}
