#!/usr/bin/env node
// AI 看板采集器：装在你的电脑上，把 Claude Code / Antigravity 桌面端的进度和用量推到你的服务器。
// 零依赖，Node 18+。用法：
//   node agent.mjs setup                写入 Claude Code 和 Antigravity 的 hooks 配置
//   node agent.mjs test                 测试与服务器的连接
//   node agent.mjs usage [--watch]      统计用量并推送（--watch 每分钟一次）
//   node agent.mjs hook claude|agy      由 hooks 调用，不需要手动运行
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
    agyDir: cfg.agyDir || path.join(HOME, '.gemini', 'antigravity'),
    agyConfigDir: cfg.agyConfigDir || path.join(HOME, '.gemini', 'config'),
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

function extractUserText(raw) {
  const s = String(raw || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m ? m[1] : s).trim();
}

function readTranscriptTail(file, isAgy, limit = 20) {
  try {
    if (!file || !fs.existsSync(file)) return [];
    const st = fs.statSync(file);
    const maxBytes = 256 * 1024;
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    let lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // 跳过可能截断的首行
    const out = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      const o = parse(line);
      if (isAgy) {
        if (o.type === 'USER_INPUT') {
          const text = extractUserText(o.content).slice(0, 1200);
          if (text) out.push({ role: 'user', t: Date.parse(o.created_at) || st.mtimeMs, text });
        } else if (o.type === 'PLANNER_RESPONSE') {
          const thinking = typeof o.thinking === 'string' ? o.thinking.trim().slice(0, 2000) : '';
          const text = typeof o.content === 'string' ? o.content.trim().slice(0, 2000) : '';
          const tools = Array.isArray(o.tool_calls) ? o.tool_calls.map(c => c?.name).filter(Boolean).slice(0, 8) : [];
          if (thinking || text || tools.length) {
            out.push({ role: 'assistant', t: Date.parse(o.created_at) || st.mtimeMs, model: o.model, thinking, text, tools });
          }
        }
      } else {
        if (o.type === 'user' && o.message?.content) {
          const c = o.message.content;
          const text = (typeof c === 'string' ? c : Array.isArray(c)
            ? c.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n') : '').trim().slice(0, 1200);
          if (text) out.push({ role: 'user', t: Date.parse(o.timestamp) || st.mtimeMs, text });
        } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
          const blocks = o.message.content;
          const thinking = blocks.filter(b => b?.type === 'thinking' && b.thinking).map(b => b.thinking).join('\n').trim().slice(0, 2000);
          const text = blocks.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n').trim().slice(0, 2000);
          const tools = blocks.filter(b => b?.type === 'tool_use' && b.name).map(b => b.name).slice(0, 8);
          if (thinking || text || tools.length) {
            out.push({ role: 'assistant', t: Date.parse(o.timestamp) || st.mtimeMs, model: o.message.model, thinking, text, tools });
          }
        }
      }
    }
    return out.slice(-limit);
  } catch { return []; }
}

function describeTool(name, args) {
  if (!name) return '';
  const a = args && typeof args === 'object' ? args : {};
  const base = p => (typeof p === 'string' ? p.split(/[\\/]/).filter(Boolean).pop() : '');
  const short = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 42);
  const f = base(a.Path || a.file_path || a.path || a.TargetFile || a.AbsolutePath);
  const cmd = short(a.CommandLine || a.command);
  const q = short(a.query || a.Query || a.pattern || a.Pattern);
  const n = name.toLowerCase();
  if (n.includes('edit') || n.includes('write') || n.includes('replace')) return f ? `修改 ${f}` : `编辑文件 (${name})`;
  if (n.includes('read') || n.includes('view')) return f ? `阅读 ${f}` : `读取文件 (${name})`;
  if (n.includes('command') || n === 'bash' || n.includes('shell')) return cmd ? `运行 ${cmd}` : `执行命令`;
  if (n.includes('search') || n.includes('grep') || n.includes('find')) return q ? `搜索 ${q}` : `检索内容`;
  return f ? `${name} · ${f}` : name;
}

// ---------- hook ----------
async function runHook(source) {
  const input = parse(await readStdin());
  const isAgy = source === 'agy';
  const event = input.hookEventName || input.hook_event_name || input.event || 'event';
  const sid = input.conversationId || input.session_id;
  const tPath = isAgy
    ? (input.transcriptPath || (sid ? path.join(CFG.agyDir, 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl') : ''))
    : (input.transcript_path || '');
  const messages = tPath ? readTranscriptTail(tPath, isAgy, 20) : undefined;
  const toolName = input.toolCall?.name || input.tool_name;
  const toolArgs = input.toolCall?.args || input.tool_input;
  const rawPrompt = input.lastUserInput || input.prompt || '';
  const prompt = rawPrompt ? extractUserText(rawPrompt).replace(/\s+/g, ' ').slice(0, 80) : undefined;
  const lastReply = messages?.slice().reverse().find(m => m.role === 'assistant' && m.text)?.text;
  try {
    await post('/api/event', {
      source: isAgy ? 'gemini' : source,
      event,
      session_id: sid,
      cwd: input.cwd || input.workspacePaths?.[0],
      tool: toolName,
      action: describeTool(toolName, toolArgs),
      prompt,
      reply: lastReply ? lastReply.replace(/\s+/g, ' ').slice(0, 120) : undefined,
      model: input.modelName || input.model,
      message: input.message,
      messages: messages?.length ? messages : undefined,
    }, 2000);
  } catch { /* 永远不要因为看板影响正常工作 */ }
  const endOfTurn = ['Stop', 'AfterAgent', 'SessionEnd'].includes(event);
  if (endOfTurn ? !throttled('usage-end', 10_000) : !throttled('usage', 60_000)) spawnUsageScan();
  if (isAgy) process.stdout.write('{}\n');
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

// Antigravity 桌面端会话日志：~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl
function scanAntigravity(cache) {
  const root = path.join(CFG.agyDir, 'brain');
  const cutoff = Date.now() - KEEP_MS;
  const files = walk(root, p => /[\\/]\.system_generated[\\/]logs[\\/]transcript\.jsonl$/.test(p));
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
    const convId = path.relative(root, f).split(/[\\/]/)[0] || path.basename(f);
    for (const line of buf.subarray(0, lastNl).toString('utf8').split('\n')) {
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      const o = parse(line);
      if (o.type !== 'PLANNER_RESPONSE') continue;
      const ts = Date.parse(o.created_at);
      if (!ts || ts < cutoff) continue;
      const inp = o.input_tokens || 0, out = o.output_tokens || 0, cacheRead = o.cache_read_tokens || 0;
      if (!inp && !out && !cacheRead) continue;
      c.entries.push([ts, o.model || '?', inp, out, 0, cacheRead, `${convId}:${o.step_index ?? ts}`]);
    }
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
    const agy = summarize(scanAntigravity(cache));
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
    const results = [];
    for (const [source, label, summary] of [['claude', 'claude', claude], ['gemini', 'antigravity', agy]]) {
      try { await post('/api/usage', { source, summary }, 5000); results.push(`${label} ✓`); }
      catch (err) { results.push(`${label} ✗ ${err.message}`); }
    }
    if (process.stdout.isTTY || watch) {
      console.log(`[${new Date().toLocaleTimeString()}] Claude 今日 ${claude.windows.today.tokens.toLocaleString()} tokens，` +
        `Antigravity 今日 ${agy.windows.today.tokens.toLocaleString()} tokens —— ${results.join('，')}`);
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

function runSetup() {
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

  const agyFile = path.join(CFG.agyConfigDir, 'hooks.json');
  let ah = {};
  if (fs.existsSync(agyFile)) {
    ah = parse(fs.readFileSync(agyFile, 'utf8'));
    fs.copyFileSync(agyFile, `${agyFile}.bak-${Date.now()}`);
  } else fs.mkdirSync(path.dirname(agyFile), { recursive: true });
  const agyCmd = `${node} ${me} hook agy`;
  const h = { type: 'command', command: agyCmd, timeout: 5 };
  ah['ai-dashboard'] = {
    SessionStart: [h],
    PreInvocation: [h],
    PostToolUse: [{ matcher: '*', hooks: [h] }],
    Stop: [h],
  };
  fs.writeFileSync(agyFile, JSON.stringify(ah, null, 2));
  console.log(`已写入 Antigravity 全局 hooks：${agyFile}`);
  console.log('完成。重启 Claude Code / Antigravity 后生效。运行 `node agent.mjs test` 测试连接。');
}

async function runTest() {
  console.log(`服务器：${CFG.server || '(未配置)'}  设备名：${CFG.device}`);
  const r = await fetch(`${CFG.server}/api/health`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`健康检查失败：${r.status}`);
  console.log('连接成功，正在同步当前用量...');
  await runUsage(false);
}

const [cmd, arg] = process.argv.slice(2);
const commands = {
  hook: () => runHook(arg === 'agy' || arg === 'gemini' ? 'agy' : 'claude'),
  statusline: runStatusline,
  usage: () => runUsage(arg === '--watch'),
  setup: runSetup,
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
