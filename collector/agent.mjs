#!/usr/bin/env node
// AI 看板采集器：装在你的电脑上，把 Claude Code / Antigravity 桌面端的进度和用量推到你的服务器。
// 零依赖，Node 18+。用法：
//   node agent.mjs setup                写入 Claude Code 和 Antigravity 的 hooks 与状态栏配置
//   node agent.mjs autostart            开机自动运行后台采集（Antigravity 额度、用量统计需要它）
//   node agent.mjs doctor               一键诊断：配置、连接、hooks、额度
//   node agent.mjs watch                前台运行后台采集（每分钟一次），用于调试
//   node agent.mjs antigravity          查看 Antigravity 额度读取的原始结果
//   node agent.mjs hook|statusline|flush|usage   由 hooks / 其他命令调用，不需要手动运行
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const HOME = os.homedir();
const CONFIG_FILE = path.join(HOME, '.ai-dashboard.json');
const CACHE_FILE = path.join(HOME, '.ai-dashboard-cache.json');
const STAMP_DIR = path.join(os.tmpdir(), 'ai-dashboard');
const DATA_DIR = path.join(HOME, '.ai-dashboard');
const QUEUE = path.join(DATA_DIR, 'queue.jsonl');
const SENDING = path.join(DATA_DIR, 'sending.jsonl');
const LOCK = path.join(DATA_DIR, 'flush.lock');
const LAST_SL = path.join(DATA_DIR, 'last-statusline.json');
const LOG = path.join(DATA_DIR, 'agent.log');
const BEAT = path.join(DATA_DIR, 'watch.heartbeat');
const KEEP_MS = 8 * 24 * 3600 * 1000;
fs.mkdirSync(DATA_DIR, { recursive: true });

function readConfig() { try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; } }
function loadConfig() {
  const cfg = readConfig();
  return {
    chainStatusline: cfg.chainStatusline || '',
    antigravity: cfg.antigravity || {},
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

const fwd = p => p.replace(/\\/g, '/'); // Windows 下 hooks 命令里的反斜杠会被吃掉，统一用正斜杠
function log(msg) {
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 512 * 1024) fs.renameSync(LOG, LOG + '.old');
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch { }
}

async function post(route, body, timeoutMs = 10000) {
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
    // 保底计时器要 unref 并在读完时清掉，否则每次 hook 进程都要白等 1.5 秒才退出，拖慢 Claude Code / Antigravity
    const timer = setTimeout(() => resolve(data), 1500);
    timer.unref();
    process.stdin.on('end', () => { clearTimeout(timer); resolve(data); });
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

function spawnSelf(...args) {
  const child = spawn(process.execPath, [SELF, ...args], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}
const spawnUsageScan = () => spawnSelf('usage');

// ---------- 本地队列：hook 只写文件、立刻返回；后台进程按顺序发送，失败自动重试 ----------
function enqueue(item) {
  fs.appendFileSync(QUEUE, JSON.stringify({ ts: Date.now(), ...item }) + '\n');
  spawnSelf('flush');
}

function takeLock() {
  try { fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' }); return true; }
  catch {
    try { if (Date.now() - fs.statSync(LOCK).mtimeMs > 60_000) { fs.unlinkSync(LOCK); return takeLock(); } } catch { }
    return false;
  }
}

// 同一会话只保留最后一条事件里的对话记录（它最全），再按大小分包，避免超过服务器 512KB 上限
function packBatches(items) {
  const lastWithMsgs = new Map();
  items.forEach((it, i) => { if (it.messages) lastWithMsgs.set(`${it.source}:${it.session_id}`, i); });
  items.forEach((it, i) => { if (it.messages && lastWithMsgs.get(`${it.source}:${it.session_id}`) !== i) delete it.messages; });
  const batches = []; let cur = [], size = 0;
  for (const it of items) {
    let len = JSON.stringify(it).length;
    if (len > 400_000) { delete it.messages; len = JSON.stringify(it).length; }
    if (cur.length && size + len > 300_000) { batches.push(cur); cur = []; size = 0; }
    cur.push(it); size += len;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

async function flush() {
  if (!takeLock()) return;
  try {
    for (let round = 0; round < 6; round++) {
      if (!fs.existsSync(SENDING)) {
        if (!fs.existsSync(QUEUE)) break;
        fs.renameSync(QUEUE, SENDING);
      }
      const cutoff = Date.now() - 24 * 3600e3;
      const items = fs.readFileSync(SENDING, 'utf8').split('\n').filter(Boolean).map(parse).filter(i => i.ts > cutoff);
      try {
        const batches = packBatches(items);
        for (let i = 0; i < batches.length; i++) {
          await post('/api/batch', { sentAt: Date.now(), items: batches[i] }, 20000);
          // 已发出的部分去掉，失败时只重发剩下的
          fs.writeFileSync(SENDING, batches.slice(i + 1).flat().map(x => JSON.stringify(x) + '\n').join(''));
        }
        fs.unlinkSync(SENDING);
      } catch (err) {
        log(`发送失败，稍后重试：${err.message}`);
        break; // 留着 sending.jsonl，下次 hook 或后台采集时再发
      }
      await new Promise(r => setTimeout(r, 300)); // 稍等，把这期间新来的事件一起发
    }
  } finally {
    try { fs.unlinkSync(LOCK); } catch { }
  }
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
    enqueue({
      kind: 'event',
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
      notification_type: input.notification_type,
      messages: messages?.length ? messages : undefined,
    });
  } catch (err) { log(`hook 写入失败：${err.message}`); } // 永远不要因为看板影响正常工作
  const endOfTurn = ['Stop', 'AfterAgent', 'SessionEnd'].includes(event);
  if (endOfTurn ? !throttled('usage-end', 10_000) : !throttled('usage', 60_000)) spawnUsageScan();
  if (isAgy) process.stdout.write('{}\n');
}

// ---------- statusline ----------
function runChained(cmd, stdin) {
  return new Promise(resolve => {
    const child = spawn(cmd, { shell: true, windowsHide: true });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(out));
    setTimeout(() => { child.kill(); resolve(out); }, 4000);
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

async function runStatusline() {
  const raw = await readStdin();
  const input = parse(raw);
  const model = input.model?.display_name || input.model?.id || 'Claude';
  const ctx = input.context_window;
  let ctxPct = ctx?.used_percentage;
  if (ctxPct == null && ctx?.current_usage && ctx?.context_window_size) {
    const u = ctx.current_usage;
    const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    ctxPct = (used / ctx.context_window_size) * 100;
  }
  // 官方额度：只有 Pro/Max 订阅、且会话收到第一条回复后才有；resets_at 是 Unix 秒
  const rl = input.rate_limits;
  try { // 记下最近一次的字段名，以及最近一次真正拿到的额度，给 doctor 诊断用
    const prev = parse(fs.existsSync(LAST_SL) ? fs.readFileSync(LAST_SL, 'utf8') : '{}');
    fs.writeFileSync(LAST_SL, JSON.stringify({
      at: Date.now(), version: input.version || prev.version, keys: Object.keys(input),
      rate_limits: rl || prev.rate_limits || null, rate_limits_at: rl ? Date.now() : prev.rate_limits_at,
    }));
  } catch { }
  if (rl || !throttled(`sl-${input.session_id || 'x'}`, 10_000)) {
    try {
      enqueue({ kind: 'limits', source: 'claude', session_id: input.session_id, model, context_pct: ctxPct, limits: rl ? { rate_limits: rl } : {} });
    } catch { }
  }
  if (CFG.chainStatusline) { // 接上用户原来的状态栏，显示内容不变
    process.stdout.write(await runChained(CFG.chainStatusline, raw));
    return;
  }
  const parts = [model];
  if (ctxPct != null) parts.push(`上下文 ${Math.round(ctxPct)}%`);
  if (rl?.five_hour?.used_percentage != null) parts.push(`5h ${Math.round(rl.five_hour.used_percentage)}%`);
  if (rl?.seven_day?.used_percentage != null) parts.push(`7d ${Math.round(rl.seven_day.used_percentage)}%`);
  process.stdout.write(parts.join(' · '));
}

// ---------- Antigravity 额度（读取本机 Antigravity 语言服务，非官方接口，版本更新后可能失效） ----------
function run(cmd, args, timeout = 6000) {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

async function findAntigravityProcesses() {
  let procs = [];
  if (process.platform === 'win32') {
    const out = await run('powershell.exe', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'language_server|antigravity|agy' } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"], 15000);
    const j = parse(out);
    procs = (Array.isArray(j) ? j : j && j.ProcessId ? [j] : []).map(p => ({ pid: p.ProcessId, cmd: p.CommandLine || '' }));
  } else {
    const out = await run('ps', ['-axww', '-o', 'pid=,command=']);
    procs = out.split('\n').map(l => l.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean).map(m => ({ pid: Number(m[1]), cmd: m[2] }));
  }
  return procs.filter(p => p.pid !== process.pid && !p.cmd.includes('agent.mjs') &&
    /language_server|antigravity|(^|[\\/\s])agy(\.exe)?(\s|$)/i.test(p.cmd));
}

async function listeningPorts(pid) {
  const ports = new Set();
  if (process.platform === 'win32') {
    const out = await run('netstat', ['-ano', '-p', 'tcp']);
    for (const line of out.split('\n')) {
      const m = line.trim().split(/\s+/);
      if (m[3] === 'LISTENING' && Number(m[4]) === pid && /^(127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+$/.test(m[1])) ports.add(Number(m[1].split(':').pop()));
    }
  } else {
    const out = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', String(pid)]);
    for (const m of out.matchAll(/(?:127\.0\.0\.1|localhost|\*|\[::1\]):(\d+)\s+\(LISTEN\)/g)) ports.add(Number(m[1]));
    if (!ports.size) {
      const ss = await run('ss', ['-tlnpH']);
      for (const line of ss.split('\n')) if (line.includes(`pid=${pid},`)) {
        const m = line.match(/(?:127\.0\.0\.1|\*|0\.0\.0\.0|\[::1\]):(\d+)/); if (m) ports.add(Number(m[1]));
      }
    }
  }
  return [...ports];
}

// 只连本机回环地址：Antigravity 本地服务用自签名证书，因此仅对 127.0.0.1 跳过证书校验
function localRequest(proto, port, pathName, csrf) {
  return new Promise(resolve => {
    const body = JSON.stringify({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } });
    const req = (proto === 'https' ? https : http).request({
      host: '127.0.0.1', port, path: pathName, method: 'POST', timeout: 2500, rejectUnauthorized: false,
      headers: {
        'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'Content-Length': Buffer.byteLength(body),
        ...(csrf ? { 'X-Codeium-Csrf-Token': csrf } : {}),
      },
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end(body);
  });
}

const AGY_RPCS = [
  '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
  '/exa.language_server_pb.LanguageServerService/GetUserStatus',
];

async function fetchAntigravity(debug) {
  const targets = [];
  if (CFG.antigravity.port) targets.push({ pid: 'config', csrf: CFG.antigravity.csrfToken, ports: [Number(CFG.antigravity.port)] });
  const procs = await findAntigravityProcesses();
  for (const p of procs) {
    const csrf = p.cmd.match(/--csrf[_-]token[=\s]+"?([^\s"]+)/i)?.[1];
    const argPorts = [...p.cmd.matchAll(/--[\w-]*port[=\s]+(\d{2,5})/gi)].map(m => Number(m[1]));
    targets.push({ pid: p.pid, csrf, ports: [...new Set([...argPorts, ...(await listeningPorts(p.pid))])], cmd: p.cmd.slice(0, 160) });
  }
  if (debug) console.log('找到的 Antigravity 进程：', procs.length ? targets : '无（Antigravity 没在运行？）');
  for (const t of targets) for (const port of t.ports) for (const proto of ['https', 'http']) for (const rpc of AGY_RPCS) {
    const r = await localRequest(proto, port, rpc, t.csrf);
    if (!r) break; // 这个端口/协议不通，换下一个
    if (debug) console.log(`${proto}://127.0.0.1:${port} ${rpc.split('/').pop()} → ${r.status}`);
    if (r.status !== 200) continue;
    const json = parse(r.data);
    if (debug) console.log('原始返回（前 3000 字）：\n' + r.data.slice(0, 3000));
    const items = parseQuota(json);
    if (items.length) return { items, plan: json?.userStatus?.planStatus?.planInfo?.planName };
  }
  return null;
}

// 宽松解析：不同版本字段不同，找出所有「剩余比例 + 重置时间」
function parseQuota(json) {
  const found = [];
  const labelOf = o => o && (o.displayName || o.label || o.modelName || o.name || o.bucketId || o.id);
  const visit = (o, labels) => {
    if (Array.isArray(o)) { o.forEach(x => visit(x, labels)); return; }
    if (!o || typeof o !== 'object') return;
    const here = labelOf(o) ? [...labels, String(labelOf(o))] : labels;
    const q = o.quotaInfo || o;
    const rem = q.remaining;
    let frac = q.remainingFraction ?? rem?.remainingFraction ?? (rem?.case === 'remainingFraction' ? rem.value : undefined);
    if (q.resetTime && (frac != null || 'remaining' in q || o.quotaInfo || 'bucketId' in o)) {
      if (frac == null) frac = 0; // proto3 JSON 省略 0，即已用完
      const resetsAt = Date.parse(q.resetTime) || null;
      const tag = here.join(' ').toLowerCase();
      const windowKind = /week/.test(tag) ? 'weekly' : /5h|five/.test(tag) ? '5h'
        : resetsAt && resetsAt - Date.now() > 5.5 * 3600e3 ? 'weekly' : '5h';
      found.push({ labels: here, usedPct: Math.max(0, Math.min(100, (1 - Number(frac)) * 100)), resetsAt, window: windowKind });
      return;
    }
    for (const v of Object.values(o)) if (v && typeof v === 'object') visit(v, here);
  };
  visit(json, []);
  const merged = new Map(); // 同一额度桶下的多个模型合并
  for (const f of found) {
    const key = `${f.window}|${Math.round(f.usedPct)}|${f.resetsAt}`;
    const name = f.labels[f.labels.length - 1] || '模型';
    const group = f.labels.length > 1 ? f.labels[f.labels.length - 2] : '';
    const m = merged.get(key);
    if (m) { if (!m.models.includes(name)) m.models.push(name); }
    else merged.set(key, { group, models: [name], usedPct: f.usedPct, resetsAt: f.resetsAt, window: f.window });
  }
  return [...merged.values()].map(m => ({
    label: m.group && !/bucket|quota/i.test(m.group) ? m.group : m.models.slice(0, 2).join(' / ') + (m.models.length > 2 ? ` 等 ${m.models.length} 个` : ''),
    window: m.window, usedPct: Math.round(m.usedPct * 10) / 10, resetsAt: m.resetsAt,
  })).sort((a, b) => (a.window === b.window ? b.usedPct - a.usedPct : a.window === '5h' ? -1 : 1));
}

// 换成和 Claude 状态栏一样的格式，手机端直接显示；多组模型时取最紧张（用得最多）的那组
function toRateLimits(items) {
  const pick = w => items.filter(i => i.window === w).sort((a, b) => b.usedPct - a.usedPct)[0];
  const conv = i => i && { used_percentage: i.usedPct, resets_at: i.resetsAt ? Math.round(i.resetsAt / 1000) : null, label: i.label };
  const rl = {};
  if (pick('5h')) rl.five_hour = conv(pick('5h'));
  if (pick('weekly')) rl.seven_day = conv(pick('weekly'));
  return rl;
}

async function collectAntigravity() {
  try {
    const r = await fetchAntigravity(false);
    if (r) await post('/api/limits', { source: 'gemini', limits: { rate_limits: toRateLimits(r.items) }, items: r.items, plan: r.plan });
    return r;
  } catch (err) { log(`Antigravity 额度读取失败：${err.message}`); return null; }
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

async function collectUsage() {
  const cache = loadCache();
  const claude = summarize(scanClaude(cache));
  const agy = summarize(scanAntigravity(cache));
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
  const results = [];
  for (const [source, label, summary] of [['claude', 'claude', claude], ['gemini', 'antigravity', agy]]) {
    try { await post('/api/usage', { source, summary }); results.push(`${label} ✓`); }
    catch (err) { results.push(`${label} ✗ ${err.message}`); }
  }
  return { claude, agy, results };
}

// 后台采集：补发积压事件 + 统计用量 + 读 Antigravity 额度。watch 模式每分钟一次
async function runUsage(watch, quiet) {
  const once = async () => {
    await flush().catch(() => {});
    const u = await collectUsage().catch(err => ({ results: [err.message] }));
    const ag = await collectAntigravity();
    const line = `用量 ${u.results.join('，')}；Antigravity 额度 ${ag ? `✓ ${ag.items.length} 项` : '未读到'}`;
    if (watch) try { fs.writeFileSync(BEAT, line); } catch { }
    if (!quiet && (process.stdout.isTTY || watch)) console.log(`[${new Date().toLocaleTimeString()}] ${line}`);
  };
  await once();
  if (watch) setInterval(() => once().catch(e => log(e.message)), 60_000);
}

// ---------- setup ----------
const hookCommand = sub => `"${fwd(process.execPath)}" "${fwd(SELF)}" ${sub}`;
const isOurs = h => String(h?.command || '').includes('agent.mjs');

function readJsonBackup(file) {
  if (!fs.existsSync(file)) { fs.mkdirSync(path.dirname(file), { recursive: true }); return {}; }
  fs.copyFileSync(file, `${file}.bak-${Date.now()}`);
  return parse(fs.readFileSync(file, 'utf8'));
}

// 先删掉旧版本写入的条目（旧版用反斜杠路径，Windows 上可能不运行），再写新的
function addHooks(settings, events, command, toolEvents) {
  settings.hooks ||= {};
  for (const ev of Object.keys(settings.hooks)) {
    settings.hooks[ev] = (settings.hooks[ev] || []).map(g => ({ ...g, hooks: (g.hooks || []).filter(h => !isOurs(h)) })).filter(g => g.hooks.length);
    if (!settings.hooks[ev].length) delete settings.hooks[ev];
  }
  for (const ev of events) {
    const group = { hooks: [{ type: 'command', command, timeout: 5 }] };
    if (toolEvents.includes(ev)) group.matcher = '*';
    (settings.hooks[ev] ||= []).push(group);
  }
  return settings;
}

function runSetup() {
  if (!fs.existsSync(CONFIG_FILE)) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({
      server: 'https://你的域名', token: '服务器 .env 里的 INGEST_TOKEN', device: os.hostname(),
    }, null, 2));
    console.log(`已创建 ${CONFIG_FILE}，请填入服务器地址和 INGEST_TOKEN。`);
  }

  const claudeFile = path.join(CFG.claudeDir, 'settings.json');
  const cs = addHooks(readJsonBackup(claudeFile),
    ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure', 'Interrupt', 'SessionEnd'],
    hookCommand('hook claude'), ['PreToolUse', 'PostToolUse', 'PermissionRequest']);
  const existing = String(cs.statusLine?.command || '');
  if (existing && !existing.includes('agent.mjs')) {
    const cfg = readConfig();
    cfg.chainStatusline = existing;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
    console.log(`检测到你原来的状态栏，已接上：显示内容不变，同时读取额度（原命令存在 ${CONFIG_FILE} 的 chainStatusline）。`);
  }
  // refreshInterval：Claude Code 闲着时也每 60 秒刷新一次，额度和倒计时才不会停住
  cs.statusLine = { type: 'command', command: hookCommand('statusline'), refreshInterval: 60 };
  fs.writeFileSync(claudeFile, JSON.stringify(cs, null, 2));
  console.log(`已写入 Claude Code hooks 和状态栏：${claudeFile}（原文件已备份）`);

  const agyFile = path.join(CFG.agyConfigDir, 'hooks.json');
  const ah = readJsonBackup(agyFile);
  const h = { type: 'command', command: hookCommand('hook agy'), timeout: 5 };
  ah['ai-dashboard'] = {
    SessionStart: [h],
    PreInvocation: [h],
    PostToolUse: [{ matcher: '*', hooks: [h] }],
    Stop: [h],
  };
  fs.writeFileSync(agyFile, JSON.stringify(ah, null, 2));
  console.log(`已写入 Antigravity 全局 hooks：${agyFile}`);
  console.log('\n下一步：\n  1. 重启所有正在运行的 Claude Code 和 Antigravity\n  2. node agent.mjs autostart   （后台采集：Antigravity 额度、用量、补发事件）\n  3. node agent.mjs doctor      （逐项检查）');
}

// ---------- 开机自启 ----------
async function runAutostart(remove) {
  const node = process.execPath;
  if (process.platform === 'win32') {
    const file = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'ai-dashboard-agent.vbs');
    if (remove) { fs.rmSync(file, { force: true }); console.log('已取消开机自启（重启电脑后完全停止）。'); return; }
    const q = s => `""${s}""`; // VBS 字符串里的双引号要写成两个
    fs.writeFileSync(file, `CreateObject("WScript.Shell").Run "${q(node)} ${q(SELF)} watch --quiet", 0, False\r\n`);
    spawn('wscript.exe', [file], { detached: true, stdio: 'ignore' }).unref();
    console.log(`已设置开机自启并立即在后台启动（无窗口）：${file}`);
  } else if (process.platform === 'darwin') {
    const file = path.join(HOME, 'Library', 'LaunchAgents', 'com.ai-dashboard.agent.plist');
    await run('launchctl', ['unload', file]);
    if (remove) { fs.rmSync(file, { force: true }); console.log('已取消开机自启。'); return; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.ai-dashboard.agent</string>
  <key>ProgramArguments</key><array><string>${node}</string><string>${SELF}</string><string>watch</string><string>--quiet</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>${path.join(DATA_DIR, 'launchd.err')}</string>
</dict></plist>\n`);
    await run('launchctl', ['load', file]);
    console.log(`已设置开机自启并立即启动：${file}`);
  } else {
    const file = path.join(HOME, '.config', 'systemd', 'user', 'ai-dashboard-agent.service');
    if (remove) { await run('systemctl', ['--user', 'disable', '--now', 'ai-dashboard-agent']); fs.rmSync(file, { force: true }); console.log('已取消开机自启。'); return; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `[Unit]\nDescription=AI Dashboard agent\n\n[Service]\nExecStart=${node} ${SELF} watch --quiet\nRestart=always\n\n[Install]\nWantedBy=default.target\n`);
    await run('systemctl', ['--user', 'daemon-reload']);
    await run('systemctl', ['--user', 'enable', '--now', 'ai-dashboard-agent']);
    console.log(`已设置开机自启并立即启动：${file}`);
  }
}

// ---------- 诊断 ----------
async function runDoctor() {
  const ok = m => console.log('  ✓ ' + m), bad = m => console.log('  ✗ ' + m), info = m => console.log('  · ' + m);
  console.log(`系统 ${process.platform}，Node ${process.version}，设备名 ${CFG.device}`);
  console.log('\n[1] 服务器连接');
  if (!CFG.server || CFG.server.includes('你的域名')) bad(`没填服务器地址：${CONFIG_FILE}`);
  else {
    try { const r = await fetch(`${CFG.server}/api/health`, { signal: AbortSignal.timeout(10000) }); r.ok ? ok(`${CFG.server} 可以访问`) : bad(`${CFG.server}/api/health 返回 ${r.status}`); }
    catch (err) { bad(`连不上 ${CFG.server}：${err.message}`); }
    try { await post('/api/batch', { sentAt: Date.now(), items: [] }); ok('INGEST_TOKEN 正确，服务器已是新版'); }
    catch (err) { bad(`推送失败：${err.message}（401 = token 不对；404 = 服务器还是旧版，请更新 server.mjs 并重启）`); }
  }
  console.log('\n[2] 待发送的事件');
  const pending = [QUEUE, SENDING].filter(f => fs.existsSync(f)).reduce((n, f) => n + fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length, 0);
  pending ? bad(`还有 ${pending} 条没发出去，原因见 ${LOG}`) : ok('没有积压');

  console.log('\n[3] Claude Code 配置');
  const claudeFile = path.join(CFG.claudeDir, 'settings.json');
  const cs = parse(fs.existsSync(claudeFile) ? fs.readFileSync(claudeFile, 'utf8') : '{}');
  const ours = Object.entries(cs.hooks || {}).filter(([, gs]) => gs.some(g => (g.hooks || []).some(isOurs)));
  ours.length ? ok(`hooks 已配置：${ours.map(([k]) => k).join(', ')}`) : bad('没有找到 hooks，请运行 node agent.mjs setup');
  const cmds = ours.flatMap(([, gs]) => gs.flatMap(g => (g.hooks || []).filter(isOurs).map(h => h.command)));
  if (cmds.some(c => c.includes('\\'))) bad('hooks 命令里有反斜杠路径，Windows 上可能不运行：请重新运行 setup');
  isOurs(cs.statusLine) ? ok(`状态栏已接入（每 ${cs.statusLine.refreshInterval || '?'} 秒刷新）${CFG.chainStatusline ? '，并接上了你原来的状态栏' : ''}`)
    : bad('状态栏没有接入，拿不到官方 5h / 7d 额度：请运行 setup');

  console.log('\n[4] Claude 额度（来自状态栏）');
  if (!fs.existsSync(LAST_SL)) bad('状态栏还没运行过：重启 Claude Code 并发一条消息');
  else {
    const sl = parse(fs.readFileSync(LAST_SL, 'utf8'));
    info(`最近一次 ${new Date(sl.at).toLocaleString()}，Claude Code ${sl.version || '版本未知'}`);
    if (sl.rate_limits && Object.keys(sl.rate_limits).length) {
      info(`最近一次拿到额度：${new Date(sl.rate_limits_at || sl.at).toLocaleString()}`);
      for (const [k, v] of Object.entries(sl.rate_limits)) if (v?.used_percentage != null) ok(`${k}: 已用 ${v.used_percentage}%，${v.resets_at ? new Date(v.resets_at * 1000).toLocaleString() + ' 重置' : ''}`);
    } else bad('状态栏数据里没有 rate_limits：只有 Pro/Max 订阅、且会话收到第一条回复后才有');
  }

  console.log('\n[5] Antigravity');
  const agyFile = path.join(CFG.agyConfigDir, 'hooks.json');
  const ah = parse(fs.existsSync(agyFile) ? fs.readFileSync(agyFile, 'utf8') : '{}');
  const agyCmds = Object.values(ah['ai-dashboard'] || {}).flat().flatMap(g => g.hooks ? g.hooks : [g]).map(h => String(h.command || ''));
  agyCmds.some(c => c.includes('agent.mjs')) ? ok(`hooks 已配置：${agyFile}`) : bad('没有找到 Antigravity hooks：请运行 setup');
  if (agyCmds.some(c => c.includes('\\'))) bad('Antigravity hooks 命令里有反斜杠路径：请重新运行 setup');
  const r = await fetchAntigravity(false);
  if (r) for (const it of r.items) ok(`额度 ${it.label}（${it.window === 'weekly' ? '每周' : '5 小时'}）已用 ${it.usedPct}%，${it.resetsAt ? new Date(it.resetsAt).toLocaleString() + ' 重置' : ''}`);
  else bad('没读到额度：请先打开 Antigravity；仍不行就运行 node agent.mjs antigravity，把输出发给开发者');

  console.log('\n[6] 后台采集');
  const age = fs.existsSync(BEAT) ? Date.now() - fs.statSync(BEAT).mtimeMs : Infinity;
  age < 3 * 60e3 ? ok(`在运行：${fs.readFileSync(BEAT, 'utf8')}`) : bad('没在运行：请运行 node agent.mjs autostart');
}

const [cmd, arg] = process.argv.slice(2);
const commands = {
  hook: () => runHook(arg === 'agy' || arg === 'gemini' ? 'agy' : 'claude'),
  statusline: runStatusline,
  flush,
  usage: () => runUsage(arg === '--watch'),
  watch: () => runUsage(true, arg === '--quiet'),
  antigravity: async () => {
    const r = await fetchAntigravity(true);
    console.log('\n解析结果：', r ? JSON.stringify({ ...r, rate_limits: toRateLimits(r.items) }, null, 2) : '没有读到额度');
  },
  setup: runSetup,
  autostart: () => runAutostart(arg === '--remove'),
  doctor: runDoctor,
  test: runDoctor,
};
if (!commands[cmd]) {
  console.log(fs.readFileSync(SELF, 'utf8').split('\n').slice(1, 10).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
} else {
  Promise.resolve(commands[cmd]()).catch(err => {
    log(`${cmd} 出错：${err.message}`);
    if (cmd === 'hook' || cmd === 'statusline' || cmd === 'flush') process.exit(0);
    console.error('出错：', err.message); process.exit(1);
  });
}
