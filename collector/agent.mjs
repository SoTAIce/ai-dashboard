#!/usr/bin/env node
// AI 看板采集器：装在你的电脑上，把 Claude Code / Antigravity 桌面端的进度和用量推到你的服务器。
// 零依赖，Node 18+。用法：
//   node agent.mjs setup                写入 Claude Code 和 Antigravity 的 hooks 与状态栏配置
//   node agent.mjs autostart            开机自动运行后台采集（Antigravity 额度、用量统计需要它）
//   node agent.mjs doctor               一键诊断：配置、连接、hooks、额度
//   node agent.mjs watch                前台运行后台采集（每分钟一次），用于调试
//   node agent.mjs claude               查看 Claude 额度读取的过程和原始结果
//   node agent.mjs antigravity          查看 Antigravity 额度读取的原始结果
//   node agent.mjs hook|statusline|flush|usage   由 hooks / 其他命令调用，不需要手动运行
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import tls from 'node:tls';
import crypto from 'node:crypto';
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
const CLAUDE_STATE_FILE = path.join(DATA_DIR, 'claude-limits-state.json');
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
    claudeProxy: cfg.claudeProxy || '',
    claudeLimitsIntervalMin: Number(cfg.claudeLimitsIntervalMin) || 0,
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
  if (!res.ok) throw Object.assign(new Error(`服务器返回 ${res.status}`), { status: res.status });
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
  // 按字节算：服务器按字节限制（512KB），中文一个字 3 字节，按字符数算会超限
  const bytes = x => Buffer.byteLength(JSON.stringify(x));
  const batches = []; let cur = [], size = 0;
  for (const it of items) {
    let len = bytes(it);
    if (len > 300_000) { delete it.messages; len = bytes(it); }
    if (cur.length && size + len > 380_000) { batches.push(cur); cur = []; size = 0; }
    cur.push(it); size += len;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

// 发一批。服务器拒收（太大、格式问题）时，去掉对话记录再试一次；还不行就丢掉这一批并记日志，
// 绝不能让一批坏数据卡住整个队列，否则之后的事件（包括批准提醒）全都发不出去。
// 网络不通时原样抛出，留到下次重试。
async function sendBatch(batch) {
  const send = items => post('/api/batch', { sentAt: Date.now(), items }, 20000);
  try { return await send(batch); }
  catch (err) {
    const rejected = err.status >= 400 && err.status < 500 && err.status !== 401;
    const hasMsgs = batch.some(it => it.messages);
    // 旧版服务器遇到超大请求会直接断开（看起来像网络错误），所以带对话记录的一批也试一次精简版
    if (!rejected && !hasMsgs) throw err;
    const slim = batch.map(({ messages, ...rest }) => rest);
    try { return await send(slim); }
    catch (err2) {
      if (err2.status >= 400 && err2.status < 500 && err2.status !== 401) {
        log(`服务器拒收一批 ${batch.length} 条事件（${err2.message}），已跳过`);
        return;
      }
      throw err2;
    }
  }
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
          await sendBatch(batches[i]);
          // 已发出的部分去掉，失败时只重发剩下的
          fs.writeFileSync(SENDING, batches.slice(i + 1).flat().map(x => JSON.stringify(x) + '\n').join(''));
        }
        fs.unlinkSync(SENDING);
      } catch (err) {
        log(`发送失败，稍后重试：${err.message}`);
        break; // 网络不通：留着 sending.jsonl，下次 hook 或后台采集时再发
      }
      await new Promise(r => setTimeout(r, 300)); // 稍等，把这期间新来的事件一起发
    }
  } finally {
    try { fs.unlinkSync(LOCK); } catch { }
  }
}

// 用户消息里混着 Claude Code / Antigravity 自动插入的内容（系统提醒、本地命令输出、斜杠命令的包装标签……），
// 这些不是你说的话，显示前要清理掉。斜杠命令还原成「/命令 参数」。
function extractUserText(raw) {
  let s = String(raw || '');
  const req = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (req) s = req[1];
  const cmd = s.match(/<command-name>\s*([\s\S]*?)\s*<\/command-name>/);
  if (cmd) {
    const args = s.match(/<command-args>\s*([\s\S]*?)\s*<\/command-args>/)?.[1] || '';
    s = `${cmd[1].startsWith('/') ? '' : '/'}${cmd[1]}${args ? ' ' + args : ''}`;
  }
  return s
    .replace(/<(system-reminder|local-command-stdout|local-command-stderr|local-command-caveat|command-stdout|command-stderr|command-message|task-notification|user-prompt-submit-hook|bash-stdout|bash-stderr)\b[^>]*>[\s\S]*?<\/\1>/g, '')
    .replace(/<\/?(pasted_content|bash-input)\b[^>]*>/g, '') // 只去掉标签，保留里面的内容
    .replace(/^Caveat: The messages below were generated by the user while running local commands[^\n]*\n?/m, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 中断、取消这类不是你打的字，单独显示成一条事件
const INTERRUPT_RE = /^\[Request interrupted by user[^\]]*\]$/;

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
          const tools = Array.isArray(o.tool_calls) ? o.tool_calls.filter(c => c?.name).map(c => describeTool(c.name, c.args || c.arguments)).slice(0, 8) : [];
          if (thinking || text || tools.length) {
            out.push({ role: 'assistant', t: Date.parse(o.created_at) || st.mtimeMs, model: o.model, thinking, text, tools });
          }
        }
      } else {
        if (o.type === 'user' && o.message?.content && !o.isMeta && !o.isCompactSummary) {
          // isMeta：Claude Code 自己生成、并非你发的消息（技能说明、命令展开等）
          const c = o.message.content;
          const raw = (typeof c === 'string' ? c : Array.isArray(c)
            ? c.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n') : '').trim();
          const t = Date.parse(o.timestamp) || st.mtimeMs;
          if (INTERRUPT_RE.test(raw)) { out.push({ role: 'event', t, text: '你中断了这一轮' }); continue; }
          const text = extractUserText(raw).slice(0, 1200);
          if (text) out.push({ role: 'user', t, text });
        } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
          const blocks = o.message.content;
          const thinking = blocks.filter(b => b?.type === 'thinking' && b.thinking).map(b => b.thinking).join('\n').trim().slice(0, 2000);
          const text = blocks.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n').trim().slice(0, 2000);
          const tools = blocks.filter(b => b?.type === 'tool_use' && b.name).map(b => describeTool(b.name, b.input)).slice(0, 8);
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
  const host = u => { try { return new URL(u).host; } catch { return ''; } };
  if (n === 'task' || n === 'agent') return `派出子任务${a.description ? ' · ' + short(a.description) : ''}`;
  if (n === 'todowrite') return '更新待办清单';
  if (n === 'askuserquestion' || n === 'ask_question') {
    // 把问题和选项带上，手机上看一眼就知道 AI 在问什么
    const q = Array.isArray(a.questions) ? a.questions[0] : a;
    const text = String(q?.question || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const opts = Array.isArray(q?.options) ? q.options.map(o => String(o?.label ?? o).trim()).filter(Boolean).slice(0, 4) : [];
    return text ? `向你提问：${text}${opts.length ? '（' + opts.join(' / ') + '）' : ''}` : '向你提问';
  }
  if (n === 'websearch') return a.query ? `上网搜索 ${short(a.query)}` : '上网搜索';
  if (n === 'webfetch') return host(a.url) ? `打开网页 ${host(a.url)}` : '打开网页';
  if (n === 'skill') return a.skill ? `使用技能 ${short(a.skill)}` : '使用技能';
  if (n.includes('edit') || n.includes('write') || n.includes('replace')) return f ? `修改 ${f}` : `编辑文件 (${name})`;
  if (n.includes('read') || n.includes('view')) return f ? `阅读 ${f}` : `读取文件 (${name})`;
  if (n.includes('command') || n === 'bash' || n.includes('shell')) return cmd ? `运行 ${cmd}` : `执行命令`;
  if (n.includes('search') || n.includes('grep') || n.includes('find')) return q ? `搜索 ${q}` : `检索内容`;
  return f ? `${name} · ${f}` : name;
}

// ---------- 和 Tengen 分工 ----------
// Tengen 开着「手机看板」时，它启动的对话由它自己上报（帮手的事也归到负责人那张卡片）。
// hook 再报一次就会变成两张卡片、响两次，所以这里跳过；用量和额度仍由采集器负责。
// Tengen 把看板地址写在它数据目录的 dashboard.json 里（没有口令），停止推送或退出时会删掉。
function tengenReports(isAgy) {
  const dir = process.env.TENGEN_HOME;
  if (!dir || process.env.TENGEN_AGENT !== (isAgy ? 'antigravity' : 'claude')) return false;
  let to;
  try { to = JSON.parse(fs.readFileSync(path.join(dir, 'dashboard.json'), 'utf8')).server; } catch { return false; }
  return typeof to === 'string' && to.replace(/\/+$/, '') === CFG.server; // 推给别的看板就不算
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
  const needsApproval = isAgy && event === 'PreToolUse' && (
    toolName === 'ask_question' ||
    (toolName === 'run_command' && toolArgs?.BypassSandbox === true)
  );
  const rawPrompt = input.lastUserInput || input.prompt || '';
  const prompt = rawPrompt ? extractUserText(rawPrompt).replace(/\s+/g, ' ').slice(0, 80) : undefined;
  const lastReply = messages?.slice().reverse().find(m => m.role === 'assistant' && m.text)?.text;
  if (!tengenReports(isAgy)) try {
    enqueue({
      kind: 'event',
      source: isAgy ? 'gemini' : source,
      event,
      session_id: sid,
      cwd: input.cwd || input.workspacePaths?.[0],
      tool: toolName,
      action: describeTool(toolName, toolArgs),
      needs_approval: needsApproval || undefined,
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

// ---------- Antigravity 额度（调用官方 agy CLI：`agy usage --json`） ----------
function run(cmd, args, timeout = 30000) {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ out: err ? '' : String(stdout), err, stderr: String(stderr || '') }));
  });
}

// ---------- 数据来源出错：分类成看板上照着做就能修好的提示 ----------
// 以前这些错误只写进本地 agent.log，电脑照常上报，看板不报警，额度数字却悄悄停住了。
class SourceError extends Error {
  constructor(code, hint, detail) {
    super(detail ? `${hint}（${detail}）` : hint);
    this.code = code; this.hint = hint;
  }
}
const SOURCE_STATUS = path.join(DATA_DIR, 'source-status.json');
function readSourceStatus() {
  return parse(fs.existsSync(SOURCE_STATUS) ? fs.readFileSync(SOURCE_STATUS, 'utf8') : '{}') || {};
}
// 记下每个来源最后一次成功的时间；出错时连同它一起上报，看板据此说明数字停在什么时候
function markSource(source, err) {
  const all = readSourceStatus();
  const prev = all[source] || {};
  all[source] = err
    ? { okAt: prev.okAt || null, errorAt: Date.now(), code: err.code || 'error', hint: err.hint || err.message }
    : { okAt: Date.now() };
  try { fs.writeFileSync(SOURCE_STATUS, JSON.stringify(all)); } catch { }
  return all[source];
}
async function reportSourceError(source, label, err) {
  log(`${label} 额度读取失败：${err.message}`);
  const st = markSource(source, err);
  try {
    await post('/api/limits', {
      source, sentAt: Date.now(),
      error: { code: st.code, hint: String(st.hint).slice(0, 160), lastOkAt: st.okAt },
    });
  } catch (e) { log(`上报 ${label} 读取错误失败：${e.message}`); }
}

async function fetchAntigravity(debug) {
  const bin = CFG.antigravity.bin || (process.platform === 'win32' ? 'agy.exe' : 'agy');
  const { out, err, stderr } = await run(bin, ['usage', '--json'], 30000);
  if (debug) console.log('agy usage --json 原始返回：\n' + (out || `(空，请确认 agy 在 PATH 中且已登录)${stderr ? '\n' + stderr : ''}`));
  if (err?.code === 'ENOENT') throw new SourceError('agy_missing', `找不到 ${bin} 命令，装好 Antigravity 命令行或在配置里填 antigravity.bin`);
  if (err?.killed) throw new SourceError('agy_timeout', 'agy usage 30 秒没响应，打开一下 Antigravity 再看');
  if (err) {
    const why = (stderr || err.message).replace(/\s+/g, ' ').trim().slice(0, 80);
    if (/log ?in|sign ?in|auth|登录|unauthori[sz]ed|401/i.test(why)) throw new SourceError('agy_login', 'Antigravity 没登录，打开 Antigravity 登录一下', why);
    throw new SourceError('agy_failed', 'agy usage 运行出错，打开一下 Antigravity；还不行就运行 node agent.mjs antigravity 查看', why);
  }
  const json = parse(out);
  const groups = json?.command?.data?.groups;
  if (!Array.isArray(groups) || !groups.length) {
    throw new SourceError('agy_format', '接口没返回额度，可能 agy 版本变了，运行 node agent.mjs antigravity 查看');
  }
  const items = [];
  for (const g of groups) {
    for (const b of g.buckets || []) {
      const frac = b.remaining_fraction ?? 0;
      const usedPct = Math.round(Math.max(0, Math.min(100, (1 - Number(frac)) * 100)) * 10) / 10;
      const resetsAt = b.reset_time ? Date.parse(b.reset_time) || null : null;
      const windowKind = b.window === '5h' ? '5h' : 'weekly';
      items.push({
        id: b.id,
        label: g.name || b.name || 'Antigravity',
        window: windowKind,
        usedPct,
        resetsAt,
      });
    }
  }
  if (!items.length) throw new SourceError('agy_format', '接口没返回额度，可能 agy 版本变了，运行 node agent.mjs antigravity 查看');
  items.sort((a, b) => (a.window === b.window ? b.usedPct - a.usedPct : a.window === '5h' ? -1 : 1));
  return { items };
}

// 换成和 Claude 状态栏一样的格式，手机端直接显示；多组模型时优先显示 Gemini 组（或最紧张的那组）
function toRateLimits(items) {
  const pick = w => items.filter(i => i.window === w).sort((a, b) => {
    const ag = /gemini/i.test(a.label) ? 1 : 0, bg = /gemini/i.test(b.label) ? 1 : 0;
    return bg - ag || b.usedPct - a.usedPct;
  })[0];
  const conv = i => i && { used_percentage: i.usedPct, resets_at: i.resetsAt ? Math.round(i.resetsAt / 1000) : null, label: i.label };
  const rl = {};
  if (pick('5h')) rl.five_hour = conv(pick('5h'));
  if (pick('weekly')) rl.seven_day = conv(pick('weekly'));
  return rl;
}

async function collectAntigravity() {
  if (CFG.antigravity.enabled === false) return null; // 不用 Antigravity 的电脑可在配置里关掉，免得一直报错
  let r;
  try { r = await fetchAntigravity(false); }
  catch (err) { await reportSourceError('gemini', 'Antigravity', err); return null; }
  markSource('gemini');
  try { await post('/api/limits', { source: 'gemini', limits: { rate_limits: toRateLimits(r.items) }, items: r.items, plan: r.plan }); }
  catch (err) { log(`Antigravity 额度上报失败：${err.message}`); }
  return r;
}

// ---------- Claude 额度（官方 OAuth 用量接口，仅 watch 模式低频轮询，遇 429 自动退避） ----------
// 令牌先找 Claude Code 命令行登录的 ~/.claude/.credentials.json；没有的话（只用桌面版的电脑）
// 再读 Claude 桌面版自己的加密令牌缓存：config.json 里的 oauth:tokenCacheV2 用 AES-256-GCM 加密，
// 密钥在同目录 Local State 里、外面再包一层 Windows DPAPI。全程只读，令牌不落盘、不上传。
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_LIMITS_INTERVAL_MS = Math.max(5, CFG.claudeLimitsIntervalMin || 10) * 60 * 1000;
const CLAUDE_BACKOFF_BASE_MS = 10 * 60 * 1000;
const CLAUDE_BACKOFF_MAX_MS = 60 * 60 * 1000;
const desktopKeys = new Map(); // Local State 路径 -> 解开的 AES 密钥（只放内存）

function readClaudeState() {
  return parse(fs.existsSync(CLAUDE_STATE_FILE) ? fs.readFileSync(CLAUDE_STATE_FILE, 'utf8') : '{}') || {};
}
function writeClaudeState(patch) {
  const next = { ...readClaudeState(), ...patch };
  try { fs.writeFileSync(CLAUDE_STATE_FILE, JSON.stringify(next)); } catch { }
  return next;
}
function statuslineFreshWithin(ms) {
  const sl = parse(fs.existsSync(LAST_SL) ? fs.readFileSync(LAST_SL, 'utf8') : '{}');
  return !!(sl?.rate_limits && Object.keys(sl.rate_limits).length && sl.rate_limits_at && Date.now() - sl.rate_limits_at < ms);
}
function parseRetryAfterMs(val) {
  if (!val) return 0;
  const s = String(val).trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const ts = Date.parse(s);
  return Number.isFinite(ts) ? Math.max(0, ts - Date.now()) : 0;
}

function claudeCliToken() {
  const file = path.join(CFG.claudeDir, '.credentials.json');
  const oauth = parse(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}')?.claudeAiOauth;
  const token = String(oauth?.accessToken || '').trim();
  return token ? { token, expiresAt: Number(oauth.expiresAt) || null, from: '命令行登录' } : null;
}

function claudeDesktopDirs() {
  if (process.platform !== 'win32') return [];
  const local = process.env.LOCALAPPDATA, roaming = process.env.APPDATA;
  const sub = (root, prefix) => {
    try {
      return fs.readdirSync(root, { withFileTypes: true })
        .filter(d => d.isDirectory() && d.name.startsWith(prefix))
        .map(d => path.join(root, d.name))
        .sort((a, b) => Number(!a.endsWith('pzs8sxrjxfjjc')) - Number(!b.endsWith('pzs8sxrjxfjjc')));
    } catch { return []; }
  };
  return [
    ...(local ? sub(path.join(local, 'Claude-Data'), 'claude_') : []),
    ...(roaming ? [path.join(roaming, 'Claude')] : []),
    ...(local ? sub(path.join(local, 'Packages'), 'Claude_').map(p => path.join(p, 'LocalCache', 'Roaming', 'Claude')) : []),
  ];
}

// 用 PowerShell 调 DPAPI 解开密钥；数据走标准输入，不出现在命令行里
function dpapiUnprotect(buf) {
  return new Promise(resolve => {
    const script = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); " +
      "[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')))";
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => resolve(null));
    child.on('close', code => resolve(code === 0 && out ? Buffer.from(out.trim(), 'base64') : null));
    child.stdin.on('error', () => {});
    child.stdin.end(buf.toString('base64'));
  });
}

async function desktopKey(dir) {
  const file = path.join(dir, 'Local State');
  if (desktopKeys.has(file)) return desktopKeys.get(file);
  const enc = parse(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}')?.os_crypt?.encrypted_key;
  const wrapped = enc ? Buffer.from(enc, 'base64') : null;
  if (!wrapped || wrapped.subarray(0, 5).toString() !== 'DPAPI') return null;
  const key = await dpapiUnprotect(wrapped.subarray(5));
  if (key?.length !== 32) return null;
  desktopKeys.set(file, key);
  return key;
}

function decryptV10(value, key) {
  try {
    const blob = Buffer.from(value, 'base64');
    if (blob.subarray(0, 3).toString() !== 'v10' || blob.length < 3 + 12 + 16) return null;
    const nonce = blob.subarray(3, 15), tag = blob.subarray(blob.length - 16), body = blob.subarray(15, blob.length - 16);
    const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString('utf8');
  } catch { return null; }
}

// 缓存里可能有多个令牌：优先同时有 user:inference 和 user:profile 权限的，其次只有 inference 的，再按过期时间
function pickDesktopToken(plain) {
  let best = null;
  for (const [k, v] of Object.entries(parse(plain) || {})) {
    const token = String(v?.token || '').trim();
    if (!token) continue;
    const words = k.split(/\s+/), first = words[0] || '';
    const colons = [...first.matchAll(/:/g)].map(m => m.index);
    const scopes = [colons.length >= 2 ? first.slice(colons[colons.length - 2] + 1) : '', ...words.slice(1)];
    const inf = scopes.includes('user:inference'), prof = scopes.includes('user:profile');
    const rank = [inf && prof ? 1 : 0, inf ? 1 : 0, Number(v.expiresAt) || 0];
    const better = !best || rank[0] - best.rank[0] || rank[1] - best.rank[1] || rank[2] - best.rank[2];
    if (better === true || better > 0) best = { rank, token, expiresAt: Number(v.expiresAt) || null };
  }
  return best;
}

async function claudeDesktopTokens() {
  const out = [];
  for (const dir of claudeDesktopDirs()) {
    const file = path.join(dir, 'config.json');
    const conf = parse(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}');
    const caches = ['oauth:tokenCacheV2', 'oauth:tokenCache'].map(k => conf?.[k]).filter(v => typeof v === 'string' && v);
    if (!caches.length) continue;
    const key = await desktopKey(dir);
    if (!key) continue;
    for (const c of caches) {
      const t = pickDesktopToken(decryptV10(c, key) || '');
      if (t) { out.push({ token: t.token, expiresAt: t.expiresAt, from: `桌面版 ${path.basename(dir)}` }); break; }
    }
  }
  return out;
}

function resolveClaudeProxy() {
  if (CFG.claudeProxy) return CFG.claudeProxy;
  if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY) return process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
  try {
    const cs = parse(fs.readFileSync(path.join(CFG.claudeDir, 'settings.json'), 'utf8'));
    if (cs?.env?.HTTPS_PROXY || cs?.env?.HTTP_PROXY) return cs.env.HTTPS_PROXY || cs.env.HTTP_PROXY;
  } catch { }
  return 'http://127.0.0.1:7897';
}

// 强制经本机 HTTP 代理建立 CONNECT 隧道请求 Anthropic，代理未开/失败时直接中止，绝不降级直连
function httpsGetViaProxy(urlStr, headers, proxyUrl, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!proxyUrl) return reject(new SourceError('proxy', '没配置本地代理，已拒绝直连 Anthropic'));
    const target = new URL(urlStr);
    const proxy = new URL(proxyUrl);
    const targetPort = Number(target.port) || 443;
    const proxyPort = Number(proxy.port) || 80;
    let done = false;
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); err ? reject(err) : resolve(val); };
    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: { Host: `${target.hostname}:${targetPort}` },
    });
    const proxyErr = detail => new SourceError('proxy', `本地代理 ${proxy.hostname}:${proxyPort} 连不上，打开代理软件后会自动恢复`, detail);
    const timer = setTimeout(() => { connectReq.destroy(); finish(proxyErr('超时，已拒绝直连')); }, timeoutMs);
    connectReq.on('connect', (res, socket) => {
      // 隧道连接被重置时不能抛成未处理的 error，否则整个后台采集进程会崩掉
      socket.on('error', err => finish(new SourceError('network', '连不上 Anthropic 用量接口，检查一下代理线路', err.message)));
      if (res.statusCode !== 200) {
        socket.destroy();
        return finish(proxyErr(`代理拒绝隧道 HTTP ${res.statusCode}，已中止直连`));
      }
      const req = https.request({
        hostname: target.hostname,
        port: targetPort,
        path: target.pathname + target.search,
        method: 'GET',
        headers,
        agent: false,
        createConnection: () => tls.connect({ socket, servername: target.hostname }),
      }, resp => {
        const chunks = [];
        resp.on('data', c => chunks.push(c));
        resp.on('end', () => finish(null, { status: resp.statusCode || 0, headers: resp.headers || {}, body: Buffer.concat(chunks).toString('utf8') }));
        resp.on('error', err => finish(err));
      });
      req.on('error', err => finish(new SourceError('network', '连不上 Anthropic 用量接口，检查一下代理线路', err.message)));
      req.end();
    });
    connectReq.on('error', err => finish(proxyErr(`未启动或不可达，已拒绝直连：${err.message}`)));
    connectReq.end();
  });
}

async function fetchClaudeLimits(debug) {
  const proxyUrl = resolveClaudeProxy();
  const fresh = t => !t.expiresAt || t.expiresAt > Date.now() + 60_000;
  const all = [claudeCliToken(), ...(await claudeDesktopTokens())].filter(Boolean);
  const tokens = all.filter(fresh).filter((t, i, a) => a.findIndex(x => x.token === t.token) === i);
  if (debug) console.log(`强制代理：${proxyUrl}\n找到 ${all.length} 个令牌，未过期 ${tokens.length} 个：${tokens.map(t => t.from).join('、') || '无'}`);
  if (!tokens.length) {
    throw all.length
      ? new SourceError('token_expired', '令牌已过期，打开一下 Claude 桌面版或 Claude Code 让它续期')
      : new SourceError('no_token', '没找到登录令牌，在这台电脑上登录 Claude Code 或 Claude 桌面版');
  }
  let last = '';
  for (const t of tokens) {
    const res = await httpsGetViaProxy(CLAUDE_USAGE_URL, {
      Authorization: `Bearer ${t.token}`,
      'anthropic-beta': 'oauth-2025-04-20',
    }, proxyUrl, 15000);
    if (res.status === 401 || res.status === 403) { last = `${t.from} 的令牌被拒绝（${res.status}）`; continue; }
    if (res.status === 429) {
      const retryAfterHeader = res.headers?.['retry-after'];
      if (debug) console.log(`HTTP 429，Retry-After: ${retryAfterHeader || '无'}\n${res.body.slice(0, 300)}`);
      const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
      const prev = readClaudeState();
      const streak = (Number(prev.streak) || 0) + 1;
      const expMs = Math.min(CLAUDE_BACKOFF_MAX_MS, CLAUDE_BACKOFF_BASE_MS * (2 ** (streak - 1)));
      const waitMs = Math.min(6 * 3600 * 1000, Math.max(retryAfterMs, expMs));
      const waitMin = Math.max(1, Math.ceil(waitMs / 60_000));
      writeClaudeState({ lastAttemptAt: Date.now(), nextAllowedAt: Date.now() + waitMs, streak });
      throw new SourceError('rate_limited', `用量接口限流（429），将冷却 ${waitMin} 分钟后自动重试`);
    }
    if (res.status < 200 || res.status >= 300) throw new SourceError('http', `用量接口返回 ${res.status}，稍后自动重试`);
    const json = parse(res.body);
    if (debug) console.log('用量接口原始返回：\n' + JSON.stringify(json, null, 2));
    // utilization 是已用百分比；换成和状态栏 rate_limits 一样的格式（resets_at 用 Unix 秒）
    const conv = b => b && b.utilization != null
      ? { used_percentage: Number(b.utilization_precise ?? b.utilization), resets_at: b.resets_at ? Math.round(Date.parse(b.resets_at) / 1000) || null : null } : null;
    const rl = {};
    if (conv(json.five_hour)) rl.five_hour = conv(json.five_hour);
    if (conv(json.seven_day)) rl.seven_day = conv(json.seven_day);
    if (!Object.keys(rl).length) throw new SourceError('bad_response', '用量接口没返回 5h / 7d 额度，运行 node agent.mjs claude 查看');
    writeClaudeState({ lastAttemptAt: Date.now(), lastOkAt: Date.now(), nextAllowedAt: 0, streak: 0 });
    return { rate_limits: rl, from: t.from };
  }
  throw new SourceError('token_rejected', '令牌被拒绝，重新登录一下 Claude 桌面版或 Claude Code', last);
}

async function collectClaudeLimits() {
  let r;
  try { r = await fetchClaudeLimits(false); }
  catch (err) { await reportSourceError('claude', 'Claude', err); return null; }
  markSource('claude');
  try { await post('/api/limits', { source: 'claude', limits: { rate_limits: r.rate_limits } }); }
  catch (err) { log(`Claude 额度上报失败：${err.message}`); }
  return r;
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

// 后台采集：补发积压事件 + 统计用量 + 读 Antigravity 额度。
// 仅 watch 模式才轮询 Claude 官方 OAuth 额度接口（默认每 10 分钟一次，跨进程持久化节流 + 429 指数退避）；
// hook 触发的短命 `agent.mjs usage` 绝不打 Anthropic 接口，避免高频触发 429 或在未启动 start-watch 时外联。
async function runUsage(watch, quiet) {
  const once = async () => {
    await flush().catch(() => {});
    const u = await collectUsage().catch(err => ({ results: [err.message] }));
    let clLabel = '';
    if (watch) {
      const now = Date.now();
      const st = readClaudeState();
      if (statuslineFreshWithin(5 * 60 * 1000)) {
        clLabel = '✓(状态栏)';
      } else if (st.nextAllowedAt && now < st.nextAllowedAt) {
        const leftMin = Math.max(1, Math.ceil((st.nextAllowedAt - now) / 60_000));
        clLabel = `冷却中(剩${leftMin}分)`;
      } else if ((st.lastAttemptAt && now - st.lastAttemptAt < CLAUDE_LIMITS_INTERVAL_MS) || throttled('claude-limits', 30_000)) {
        clLabel = st.lastOkAt && !st.streak ? '✓(缓存)' : '等待重试';
      } else {
        writeClaudeState({ lastAttemptAt: now });
        const cl = await collectClaudeLimits();
        if (cl) {
          clLabel = '✓';
        } else {
          const after = readClaudeState();
          if (after.nextAllowedAt && Date.now() < after.nextAllowedAt) {
            const leftMin = Math.max(1, Math.ceil((after.nextAllowedAt - Date.now()) / 60_000));
            clLabel = `限流429(冷却${leftMin}分)`;
          } else {
            clLabel = '未读到';
          }
        }
      }
    }
    let agLabel = '跳过（未到间隔）';
    if (!throttled('agy-limits', 55_000)) {
      const ag = await collectAntigravity();
      agLabel = ag ? `✓ ${ag.items.length} 项` : '未读到';
    }
    const parts = [`用量 ${u.results.join('，')}`];
    if (watch) parts.push(`Claude 额度 ${clLabel}`);
    parts.push(`Antigravity 额度 ${agLabel}`);
    const line = parts.join('；');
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
    PreToolUse: [{ matcher: 'ask_question|run_command', hooks: [h] }],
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

  console.log(`\n[4] Claude 额度（官方用量接口，仅 watch 模式每 ${Math.round(CLAUDE_LIMITS_INTERVAL_MS / 60_000)} 分钟读一次）`);
  const clState = readClaudeState();
  if (clState.nextAllowedAt && Date.now() < clState.nextAllowedAt) {
    const leftMin = Math.max(1, Math.ceil((clState.nextAllowedAt - Date.now()) / 60_000));
    info(`限流冷却中（剩 ${leftMin} 分钟），跳过本次请求以免继续触发 429；强制测试可运行 node agent.mjs claude`);
  } else {
    try {
      const r = await fetchClaudeLimits(false);
      for (const [k, v] of Object.entries(r.rate_limits)) ok(`${k}: 已用 ${v.used_percentage}%，${v.resets_at ? new Date(v.resets_at * 1000).toLocaleString() + ' 重置' : ''}（令牌来自${r.from}）`);
    } catch (err) { bad(`${err.message}；运行 node agent.mjs claude 看详细过程`); }
  }

  console.log('\n[4b] Claude 额度（来自状态栏，备用）');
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
  try {
    const r = await fetchAntigravity(false);
    for (const it of r.items) ok(`额度 ${it.label}（${it.window === 'weekly' ? '每周' : '5 小时'}）已用 ${it.usedPct}%，${it.resetsAt ? new Date(it.resetsAt).toLocaleString() + ' 重置' : ''}`);
  } catch (err) { bad(`没读到额度：${err.message}`); }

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
  claude: async () => {
    const r = await fetchClaudeLimits(true);
    console.log('\n解析结果：', JSON.stringify(r.rate_limits, null, 2));
  },
  antigravity: async () => {
    try {
      const r = await fetchAntigravity(true);
      console.log('\n解析结果：', JSON.stringify({ ...r, rate_limits: toRateLimits(r.items) }, null, 2));
    } catch (err) { console.log(`\n没有读到额度：${err.message}`); }
  },
  setup: runSetup,
  autostart: () => runAutostart(arg === '--remove'),
  doctor: runDoctor,
  test: runDoctor,
};
if (!commands[cmd]) {
  console.log(fs.readFileSync(SELF, 'utf8').split('\n').slice(1, 11).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
} else {
  Promise.resolve(commands[cmd]()).catch(err => {
    log(`${cmd} 出错：${err.message}`);
    if (cmd === 'hook' || cmd === 'statusline' || cmd === 'flush') process.exit(0);
    console.error('出错：', err.message); process.exit(1);
  });
}
