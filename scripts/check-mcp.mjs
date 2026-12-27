#!/usr/bin/env node
// harness-bridge · MCP 本机隔离自检（面向 Windows；零依赖，只用 Node 内置模块）
//
// 用法：在便携包根目录或项目根目录运行
//     node scripts/check-mcp.mjs
//
// 流程：
//   1. 按本脚本所在位置找到 ../lib/cli.js；
//   2. 在系统临时目录新建互不包含的 root 与 state（另建隔离的 home、tmp）；
//   3. 用 process.execPath + [cli, 'mcp', '--root', root, '--state', state] 启动服务：
//      windowsHide、shell:false，只传最小环境变量（不继承本机 PATH、令牌或账号配置）；
//   4. 在 stdio 上用换行分隔的 JSON-RPC 按 MCP 2025-06-18 握手，再依次验证：
//      tools/list 共 11 个工具 → bridge_health（入参 {}，响应须含 target:'acp' 与 simulation:true，
//      否则不再提交任务，以免触发真实推理）→ bridge_submit 返回 queued 与 id
//      → 同一 requestId 再次提交返回同一任务（不重复执行）
//      → bridge_wait 用返回的 cursor 推进，直到 job.state 为 completed；
//   5. 关闭服务 stdin，结束自己启动的进程（必要时连同其子进程树），删除临时目录。
//   全程有总时长上限。输出只含步骤结论、简短原因与恢复建议，不打印本机路径、提交内容或配对码。
//
// 退出码：0 全部通过；1 未通过；2 自检程序自身异常；130 被中断。

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── 约定 ────────────────────────────────────────────────────────────
const PROTOCOL_VERSION = '2025-06-18';
const EXPECTED_TOOL_COUNT = 11;
const REQUIRED_TOOLS = ['bridge_health', 'bridge_submit', 'bridge_wait'];
const HEALTH_ARGS = {}; // 入参必须是空对象（服务端不接受未声明字段）
const HEALTH_EXPECT = { target: 'acp', simulation: true }; // 必须校验的响应字段
const SUBMIT_ARGS = { requestId: 'check-1', text: '仅本机隔离自检' };
const WAIT_TIMEOUT_MS = 2000;

// ── 时限（毫秒） ────────────────────────────────────────────────────
const TOTAL_BUDGET_MS = 40000; // 检查阶段总上限；收尾另有上限（约 10 秒）
const T_INIT = 15000;
const T_LIST = 8000;
const T_HEALTH = 10000;
const T_SUBMIT = 8000;
const T_WAIT_PHASE = 20000;
const T_WAIT_SLACK = 4000; // 单次 bridge_wait 在 timeoutMs 之外允许的余量
const T_EXIT_GRACE = 2500; // 关闭 stdin 后等服务自行退出
const T_KILL_WAIT = 2500;
const MAX_WAIT_POLLS = 200;
const STDERR_KEEP = 32 * 1024;
const MAX_LINE = 16 * 1024 * 1024;

const FAILED_STATES = new Set(['failed', 'failure', 'error', 'errored', 'cancelled', 'canceled', 'aborted',
  'rejected', 'timeout', 'timed_out', 'expired', 'killed', 'interrupted']);
const DEDUPE_FLAGS = ['duplicate', 'deduplicated', 'deduped', 'existing', 'reused', 'idempotent', 'replayed'];

const IS_WIN = process.platform === 'win32';
const SYSTEM_ROOT = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(SCRIPT_DIR, '..', 'lib', 'cli.js');

const STEPS = [
  { key: 'locate', short: '定位入口', title: '定位程序入口 lib/cli.js',
    hint: '请在便携包根目录或项目根目录运行 node scripts/check-mcp.mjs；仍找不到说明包不完整，请重新完整解压（scripts 与 lib 需在同一层）。' },
  { key: 'sandbox', short: '隔离目录', title: '建立隔离临时目录',
    hint: '系统临时目录不可写或磁盘已满：清理磁盘空间，或确认安全软件未拦截临时目录后重试。' },
  { key: 'spawn', short: '启动服务', title: '启动 MCP 服务子进程',
    hint: '无法启动 Node 子进程：确认 node.exe 完整可用（建议 24.x），并检查安全软件是否拦截。' },
  { key: 'init', short: '初始化握手', title: `MCP 初始化握手（${PROTOCOL_VERSION}）`,
    hint: '服务未按 MCP 标准完成初始化：删除旧目录、完整解压同一版本的包后重试。' },
  { key: 'list', short: '工具列表', title: `获取工具列表（应为 ${EXPECTED_TOOL_COUNT} 个）`,
    hint: '工具与本版本不符，可能新旧文件混用：删除旧目录后完整解压同一版本的包。' },
  { key: 'health', short: '健康检查', title: '健康检查 bridge_health（acp，模拟）',
    hint: '模拟模式健康检查未通过：重试一次；仍失败请保留本输出联系维护者（本检查不依赖账号与网络）。' },
  { key: 'submit', short: '提交任务', title: '提交任务 bridge_submit',
    hint: '提交未按约定返回 queued 与 id：确认使用同一版本的完整包（本检查使用全新隔离状态，与已有数据无关）。' },
  { key: 'dedupe', short: '重复提交去重', title: '重复提交去重（同一 requestId）',
    hint: '同一 requestId 没有返回同一任务（幂等失效，可能重复执行）：请升级到修复版本或联系维护者。' },
  { key: 'wait', short: '等待完成', title: '等待完成 bridge_wait（按 cursor 推进）',
    hint: '任务未推进到 completed：关闭占用资源的程序后重试；仍失败请保留本输出联系维护者。' },
];

const HINTS = {
  initExit: '服务启动后很快退出：多为包内文件缺失/损坏或 Node 版本不符（需 24.x）。请完整重新解压同一版本的包后重试。',
  initTimeout: '服务未在限定时间内响应：可能被安全软件扫描拦截或系统繁忙。稍后重试；反复出现可将包目录加入安全软件信任。',
  childGone: '服务进程中途退出：重试一次；仍失败请保留本输出联系维护者。',
  protocol: '服务端未兼容旧版 MCP 2025-06-18 客户端：请换用包含该兼容的新版本。',
  notSimulated: '服务未确认处于 acp 模拟模式，为避免真实推理已停止后续步骤：确认包版本一致后重试；仍失败请保留本输出联系维护者。',
  budget: '自检超过总时长上限：关闭占用资源的程序后重试；仍失败请保留本输出联系维护者。',
  interrupted: '自检已中断，可直接重新运行。',
};

// ── 运行状态 ────────────────────────────────────────────────────────
const S = {
  base: null, baseReal: null, dirs: null, env: null,
  child: null, rpc: null, exitInfo: null, stderrTail: '',
  removed: false, tools: new Map(), jobId: undefined,
  notes: [], sanitize: (s) => String(s),
};

// ── 输出 ────────────────────────────────────────────────────────────
const out = process.stdout;
out.on('error', () => {});
const COLOR = Boolean(out.isTTY && !('NO_COLOR' in process.env)
  && typeof out.hasColors === 'function' && out.hasColors());
const paint = (code, s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const C = {
  ok: (s) => paint('32', s), bad: (s) => paint('31', s), warn: (s) => paint('33', s),
  dim: (s) => paint('90', s), b: (s) => paint('1', s),
};
const put = (s) => { try { out.write(s); } catch { /* 输出端已关闭 */ } };
const say = (s = '') => put(`${s}\n`);

// ── 错误类型 ────────────────────────────────────────────────────────
class StepFail extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.hint = opts.hint;
    this.clue = opts.clue;
    this.fatal = opts.fatal !== false;
  }
}
class RpcError extends Error {
  constructor(error, method) {
    super(isObj(error) && typeof error.message === 'string' ? error.message : '');
    this.code = isObj(error) ? error.code : undefined;
    this.method = method;
  }
}
class RequestTimeout extends Error {
  constructor(method, ms) { super(`${method} timeout`); this.method = method; this.ms = ms; }
}
class ChildGone extends Error { constructor() { super('server process gone'); } }
class Abort extends Error { constructor(kind) { super(kind); this.kind = kind; } }

// ── 小工具 ──────────────────────────────────────────────────────────
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (cp) => Boolean(cp) && cp.exitCode === null && cp.signalCode === null;
const sameValue = (a, b) => { try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; } };
const word = (s, max = 32) => (typeof s === 'string' && s.length <= max && /^[\w.:-]+$/.test(s) ? s : S.sanitize(String(s), max));
function contains(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// ── 脱敏：不输出本机路径、提交内容、配对码/令牌 ─────────────────────
const RE_ANSI = /\x1b\[[0-?]*[ -\/]*[@-~]/g;
const RE_FILE_URL = /file:\/\/[^\s"'<>`]*/gi;
const RE_DRIVE_PATH = /(?:\\\\[?.]\\)?\b[A-Za-z]:[\\\/][^\s"'<>|*?`]*/g;
const RE_UNC_PATH = /\\\\[^\s"'<>|*?`\\]+\\[^\s"'<>|*?`]*/g;
const RE_POSIX_PATH = /(^|[\s"'`(=:,\[])\/(?:[^\s"'<>`\/]+\/)+[^\s"'<>`]*/g;
const RE_TILDE_PATH = /(^|[\s"'`(=:,\[])~[\\\/][^\s"'<>`]*/g;
const RE_PATH_TAIL = /<路径>(?: [^\s"'<>|*?`\\\/]+[\\\/][^\s"'<>|*?`]*)+/g;
const RE_KEY_LOOSE = /\b(pair(?:ing)?[\s_-]*(?:code|token|secret|key)|bearer)\b(\s*[:=]?\s*)("?)[^\s"',;)]+/gi;
const RE_KEY_STRICT = /\b(token|secret|password|passwd|api[_-]?key|authorization|code)\b(\s*[:=]\s*)("?)[^\s"',;)]+/gi;
const RE_KEY_ZH = /(配对码|配对|验证码|令牌|密钥|口令|密码)(\s*[:：=]?\s*)("?)[^\s"'，,；;）)]+/g;
const RE_TOKEN = /\b(?=[A-Za-z0-9+\/_=-]*\d)(?=[A-Za-z0-9+\/_=-]*[A-Za-z])[A-Za-z0-9+\/_=-]{20,}/g;
const RE_GROUP_CODE = /\b(?=[A-Z0-9-]*\d)[A-Z0-9]{3,6}(?:-[A-Z0-9]{3,6})+\b/g;
const RE_LONG_DIGITS = /\d{4,}/g;
const RE_SPLIT_DIGITS = /\b\d{3}[-\s]\d{3}\b/g;
const RE_CTRL = /[\u0000-\u001f\u007f]+/g;

function secretStrings() {
  const list = [SUBMIT_ARGS.text, CLI_PATH, path.dirname(CLI_PATH), path.resolve(SCRIPT_DIR, '..'), SCRIPT_DIR,
    process.execPath, path.dirname(process.execPath)];
  const safe = (fn) => { try { const v = fn(); if (v) list.push(v); } catch { /* 忽略 */ } };
  safe(() => process.cwd());
  safe(() => os.homedir());
  safe(() => os.tmpdir());
  safe(() => os.userInfo().username);
  safe(() => os.hostname());
  for (const k of ['USERNAME', 'USER', 'COMPUTERNAME', 'USERDOMAIN', 'USERPROFILE', 'HOMEPATH', 'APPDATA',
    'LOCALAPPDATA', 'OneDrive', 'TEMP', 'TMP']) {
    if (process.env[k]) list.push(process.env[k]);
  }
  if (S.base) list.push(S.base);
  if (S.baseReal) list.push(S.baseReal);
  if (S.dirs) list.push(...Object.values(S.dirs));
  return list;
}

function buildSanitizer(secrets) {
  const needles = new Set();
  for (const s of secrets) {
    if (typeof s !== 'string' || s.length < 3 || /^(?:[A-Za-z]:)?[\\\/]*$/.test(s)) continue;
    const fwd = s.replace(/\\/g, '/');
    for (const v of [s, fwd, s.replace(/\//g, '\\'), s.replace(/\\/g, '\\\\')]) needles.add(v);
    try { needles.add(encodeURI(fwd)); } catch { /* 忽略 */ }
  }
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sorted = [...needles].sort((a, b) => b.length - a.length).map(esc);
  const secretRe = sorted.length ? new RegExp(sorted.join('|'), 'gi') : null;
  return (input, max = 140) => {
    let t;
    if (typeof input === 'string') t = input;
    else { try { t = JSON.stringify(input); } catch { t = String(input); } }
    if (!t) return '';
    t = t.replace(RE_ANSI, '');
    if (secretRe) t = t.replace(secretRe, '<已隐藏>');
    t = t.replace(RE_FILE_URL, '<路径>')
      .replace(RE_DRIVE_PATH, '<路径>')
      .replace(RE_UNC_PATH, '<路径>')
      .replace(RE_POSIX_PATH, '$1<路径>')
      .replace(RE_TILDE_PATH, '$1<路径>')
      .replace(RE_PATH_TAIL, '<路径>')
      .replace(RE_KEY_LOOSE, '$1$2$3<已隐藏>')
      .replace(RE_KEY_STRICT, '$1$2$3<已隐藏>')
      .replace(RE_KEY_ZH, '$1$2$3<已隐藏>')
      .replace(RE_TOKEN, '<已隐藏>')
      .replace(RE_GROUP_CODE, '<已隐藏>')
      .replace(RE_LONG_DIGITS, '<数字>')
      .replace(RE_SPLIT_DIGITS, '<数字>')
      .replace(RE_CTRL, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };
}

// ── 中断与总时限 ────────────────────────────────────────────────────
let abortReject = null;
const abortSignal = new Promise((_, reject) => { abortReject = reject; });
abortSignal.catch(() => {});
let abortKind = null;
function abort(kind) {
  if (abortKind) return;
  abortKind = kind;
  abortReject(new Abort(kind));
}
const guard = (p) => Promise.race([p, abortSignal]);
let deadline = Date.now() + TOTAL_BUDGET_MS;
const within = (ms) => Math.max(1, Math.min(ms, deadline - Date.now()));

// ── stdio JSON-RPC 客户端（每行一条消息） ───────────────────────────
class RpcClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.closedWith = null;
    this.orphanError = null;
    this.stats = { noise: 0, badVersion: 0, unmatched: 0 };
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this.onData(chunk));
      child.stdout.on('end', () => this.close(new ChildGone()));
      child.stdout.on('error', () => {});
    }
    if (child.stdin) child.stdin.on('error', () => {});
  }

  onData(chunk) {
    this.buffer += chunk;
    let nl = this.buffer.indexOf('\n');
    while (nl !== -1) {
      const raw = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this.onLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
      nl = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > MAX_LINE) { this.buffer = ''; this.stats.noise += 1; }
  }

  onLine(text) {
    if (!text.trim()) return;
    let msg;
    try { msg = JSON.parse(text); } catch { this.stats.noise += 1; return; }
    for (const m of Array.isArray(msg) ? msg : [msg]) this.dispatch(m);
  }

  dispatch(m) {
    if (!isObj(m)) { this.stats.noise += 1; return; }
    if (m.jsonrpc !== '2.0') this.stats.badVersion += 1;
    const hasId = m.id !== undefined && m.id !== null;
    if (typeof m.method === 'string') {
      if (!hasId) return; // 服务端通知：忽略
      if (m.method === 'ping') this.send({ jsonrpc: '2.0', id: m.id, result: {} });
      else this.send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    const entry = hasId ? this.pending.get(String(m.id)) : undefined;
    if (!entry) {
      this.stats.unmatched += 1;
      if (isObj(m.error)) this.orphanError = m.error;
      return;
    }
    this.pending.delete(String(m.id));
    clearTimeout(entry.timer);
    if (m.error !== undefined) entry.reject(new RpcError(m.error, entry.method));
    else entry.resolve(m.result);
  }

  request(method, params, timeoutMs, label = method) {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = this.nextId++;
    const key = String(id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new RequestTimeout(label, timeoutMs));
      }, timeoutMs);
      this.pending.set(key, { resolve, reject, timer, method: label });
      const msg = { jsonrpc: '2.0', id, method };
      if (params !== undefined) msg.params = params;
      if (!this.send(msg)) {
        clearTimeout(timer);
        this.pending.delete(key);
        reject(this.closedWith || new ChildGone());
      }
    });
  }

  notify(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    this.send(msg);
  }

  send(msg) {
    const sink = this.child.stdin;
    if (this.closedWith || !sink || sink.destroyed || sink.writableEnded) return false;
    try { sink.write(`${JSON.stringify(msg)}\n`); return true; } catch { return false; }
  }

  close(reason) {
    if (!this.closedWith) this.closedWith = reason;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(this.closedWith); }
    this.pending.clear();
  }
}

// ── 工具调用与结果解读 ──────────────────────────────────────────────
async function callTool(name, args, ms) {
  const res = await guard(S.rpc.request('tools/call', { name, arguments: args }, within(ms), name));
  if (!isObj(res)) throw new StepFail(`${name} 的 result 不是对象`);
  const first = Array.isArray(res.content) ? res.content[0] : undefined;
  const text = isObj(first) && typeof first.text === 'string' ? first.text : null;
  if (res.isError === true) {
    let msg = text || '';
    try { msg = rawMessage(JSON.parse(msg)) || msg; } catch { /* 非 JSON 错误文本 */ }
    const shown = msg ? S.sanitize(msg) : '';
    throw new StepFail(`${name} 返回 isError${shown ? `：${shown}` : ''}`);
  }
  if (text === null) throw new StepFail(`${name} 的返回中缺少 content[0].text`);
  if (first.type !== 'text') throw new StepFail(`${name} 的 content[0].type 不是 "text"`);
  try { return JSON.parse(text); } catch { throw new StepFail(`${name} 的 content[0].text 不是合法 JSON`); }
}

function rawMessage(d) {
  if (typeof d === 'string') return d;
  if (!isObj(d)) return '';
  for (const k of ['error', 'message', 'reason', 'detail']) {
    const v = d[k];
    if (typeof v === 'string' && v) return v;
    if (isObj(v) && typeof v.message === 'string' && v.message) return v.message;
  }
  return '';
}
function messageOf(d) {
  const m = rawMessage(d);
  const s = m ? S.sanitize(m) : '';
  return s ? `：${s}` : '';
}
function describeValue(v) {
  if (v === undefined) return '缺失';
  if (v === null || typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (typeof v === 'string') return `"${word(v, 24)}"`;
  return Array.isArray(v) ? '数组' : '对象';
}
function stateOf(d) {
  if (!isObj(d)) return '';
  const s = [d.state, d.status, isObj(d.job) ? d.job.state : undefined].find((v) => typeof v === 'string');
  return s ? `（返回状态：${word(s)}）` : '';
}
function jobIdOf(d) {
  if (!isObj(d)) return undefined;
  for (const v of [d.id, isObj(d.job) ? d.job.id : undefined, d.jobId]) {
    if ((typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v))) return v;
  }
  return undefined;
}
function isQueued(d) {
  if (!isObj(d)) return false;
  if (d.queued === true) return true;
  const job = isObj(d.job) ? d.job : {};
  return [d.state, d.status, job.state, job.status].some((s) => typeof s === 'string' && s.toLowerCase() === 'queued');
}
function reportsFailure(d) {
  if (d === false) return true;
  if (!isObj(d)) return false;
  if (d.ok === false || d.success === false || d.healthy === false) return true;
  if (typeof d.status === 'string' && /^(error|fail(ed|ure)?|unhealthy|down|unavailable)$/i.test(d.status)) return true;
  return Boolean(d.error) && d.ok !== true && d.healthy !== true;
}
// bridge_wait 第一次调用的 after：优先依据工具声明的 inputSchema，否则按约定从 0 开始。
function initialAfter(tool) {
  const schema = isObj(tool) && isObj(tool.inputSchema) ? tool.inputSchema : null;
  const p = schema && isObj(schema.properties) ? schema.properties.after : undefined;
  if (!isObj(p)) return 0;
  if (p.default !== undefined) return p.default;
  const types = [].concat(p.type === undefined ? [] : p.type);
  if (types.includes('integer') || types.includes('number')) {
    return typeof p.minimum === 'number' && p.minimum > 0 ? p.minimum : 0;
  }
  if (types.includes('string')) {
    return Array.isArray(schema.required) && schema.required.includes('after') ? '' : undefined;
  }
  return 0;
}

// ── 子进程环境与清理 ────────────────────────────────────────────────
function buildChildEnv(d) {
  if (!IS_WIN) return { PATH: '/usr/bin:/bin', HOME: d.home, TMPDIR: d.tmp, NO_COLOR: '1' };
  const drive = path.parse(d.home).root.replace(/[\\\/]+$/, '');
  // 显式给出 PATH/TEMP/USERPROFILE/HOMEDRIVE/HOMEPATH 等，避免被系统自动从本机环境补齐为真实值。
  return {
    SystemRoot: SYSTEM_ROOT,
    windir: SYSTEM_ROOT,
    PATH: `${path.join(SYSTEM_ROOT, 'System32')};${SYSTEM_ROOT}`,
    TEMP: d.tmp,
    TMP: d.tmp,
    USERPROFILE: d.home,
    HOME: d.home,
    HOMEDRIVE: drive,
    HOMEPATH: d.home.slice(drive.length) || '\\',
    APPDATA: path.join(d.home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(d.home, 'AppData', 'Local'),
    NO_COLOR: '1',
  };
}

function killTree(cp) {
  if (!cp || !cp.pid) return;
  if (IS_WIN) {
    try {
      spawnSync(path.join(SYSTEM_ROOT, 'System32', 'taskkill.exe'), ['/PID', String(cp.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true, shell: false, timeout: 4000,
        env: { SystemRoot: SYSTEM_ROOT, windir: SYSTEM_ROOT },
      });
    } catch { /* 交给后面的 kill 兜底 */ }
  } else {
    try { cp.kill('SIGTERM'); } catch { /* 已退出 */ }
  }
}

function waitExit(cp, ms) {
  if (!alive(cp)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { cp.removeListener('exit', onExit); resolve(!alive(cp)); }, ms);
    cp.once('exit', onExit);
  });
}

async function shutdownAndClean() {
  const r = { hadChild: Boolean(S.child), forced: false, stillAlive: false, leftover: null };
  const cp = S.child;
  if (cp) {
    if (alive(cp)) {
      try { if (cp.stdin) cp.stdin.end(); } catch { /* 已关闭 */ }
      if (!(await waitExit(cp, T_EXIT_GRACE))) {
        r.forced = true;
        killTree(cp);
        if (!(await waitExit(cp, T_KILL_WAIT))) {
          try { cp.kill('SIGKILL'); } catch { /* 已退出 */ }
          r.stillAlive = !(await waitExit(cp, 1000));
        }
      }
    }
    if (S.rpc) S.rpc.close(new ChildGone());
    for (const s of [cp.stdin, cp.stdout, cp.stderr]) { try { if (s) s.destroy(); } catch { /* 忽略 */ } }
  }
  if (S.base && !S.removed) {
    try { fs.rmSync(S.base, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); } catch { /* 下面检查 */ }
    S.removed = !fs.existsSync(S.base);
    if (!S.removed) r.leftover = path.basename(S.base);
  }
  return r;
}

// 进程意外退出时的同步兜底：结束子进程树、删除临时目录。
function emergencyCleanup() {
  try {
    if (alive(S.child)) { killTree(S.child); try { S.child.kill('SIGKILL'); } catch { /* 已退出 */ } }
  } catch { /* 忽略 */ }
  try {
    if (S.base && !S.removed) {
      fs.rmSync(S.base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      S.removed = !fs.existsSync(S.base);
    }
  } catch { /* 忽略 */ }
}

// ── 各步骤 ──────────────────────────────────────────────────────────
const STEP_FNS = {
  async locate() {
    let st = null;
    try { st = fs.statSync(CLI_PATH); } catch { /* 下面报告 */ }
    if (!st || !st.isFile()) throw new StepFail('按脚本位置在上一级目录中找不到 lib/cli.js');
    if (Number.parseInt(process.versions.node, 10) < 24) {
      S.notes.push(`当前 Node v${process.versions.node} 低于推荐的 24.x；若有步骤失败，请先换用 Node 24 再试`);
    }
    return null;
  },

  async sandbox() {
    let base;
    try { base = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-mcp-check-')); } catch (e) {
      throw new StepFail(`无法在系统临时目录创建文件夹（${(e && e.code) || '未知错误'}）`);
    }
    S.base = base;
    try { base = fs.realpathSync.native(base); } catch { /* 保留原路径 */ }
    S.baseReal = base;
    const d = {
      root: path.join(base, 'root'), state: path.join(base, 'state'),
      home: path.join(base, 'home'), tmp: path.join(base, 'tmp'),
    };
    try {
      for (const p of [d.root, d.state, d.tmp, path.join(d.home, 'AppData', 'Roaming'),
        path.join(d.home, 'AppData', 'Local')]) fs.mkdirSync(p, { recursive: true });
    } catch (e) {
      throw new StepFail(`无法创建隔离子目录（${(e && e.code) || '未知错误'}）`);
    }
    if (contains(d.root, d.state) || contains(d.state, d.root)) throw new StepFail('root 与 state 存在包含关系');
    S.dirs = d;
    S.env = buildChildEnv(d);
    S.sanitize = buildSanitizer(secretStrings());
    return 'root 与 state 互不包含';
  },

  async spawn() {
    const d = S.dirs;
    let child;
    try {
      child = spawn(process.execPath, [CLI_PATH, 'mcp', '--root', d.root, '--state', d.state], {
        cwd: d.root, env: S.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
      });
    } catch (e) {
      throw new StepFail(`无法创建子进程（${(e && e.code) || '未知错误'}）`);
    }
    S.child = child;
    child.on('error', () => { /* 由下方的一次性监听与退出信息处理 */ });
    child.on('exit', (code, signal) => {
      S.exitInfo = { code, signal };
      // 留一点时间读完管道里剩余的响应，再判定为“服务已退出”。
      const t = setTimeout(() => { if (S.rpc) S.rpc.close(new ChildGone()); }, 300);
      t.unref();
    });
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { S.stderrTail = (S.stderrTail + c).slice(-STDERR_KEEP); });
      child.stderr.on('error', () => {});
    }
    S.rpc = new RpcClient(child);
    await guard(new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (e) => reject(new StepFail(`无法启动子进程（${(e && e.code) || '未知错误'}）`)));
    }));
    return `仅传入 ${Object.keys(S.env).length} 项必要环境变量，窗口隐藏`;
  },

  async init() {
    const res = await guard(S.rpc.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'harness-bridge-check-mcp', version: '1.0.0' },
    }, within(T_INIT)));
    if (!isObj(res)) throw new StepFail('initialize 的 result 不是对象');
    if (res.protocolVersion !== PROTOCOL_VERSION) {
      throw new StepFail(`服务端协商的协议版本为「${word(String(res.protocolVersion))}」，未接受 ${PROTOCOL_VERSION}`,
        { hint: HINTS.protocol });
    }
    if (!isObj(res.capabilities) || res.capabilities.tools === undefined) {
      S.notes.push('初始化结果未声明 capabilities.tools，严格的 MCP 客户端可能不会调用工具');
    }
    S.rpc.notify('notifications/initialized');
    const info = isObj(res.serverInfo) ? res.serverInfo : {};
    const name = typeof info.name === 'string' && /^[\w@.\/ -]{1,60}$/.test(info.name)
      && !/^[\\\/]|:[\\\/]/.test(info.name) ? info.name : '';
    const ver = typeof info.version === 'string' && /^[\w.+-]{1,32}$/.test(info.version) ? info.version : '';
    return name ? `服务端 ${name}${ver ? ` ${ver}` : ''}` : null;
  },

  async list() {
    const tools = [];
    let cursor;
    let pages = 0;
    do {
      const res = await guard(S.rpc.request('tools/list', cursor === undefined ? {} : { cursor }, within(T_LIST)));
      if (!isObj(res) || !Array.isArray(res.tools)) throw new StepFail('tools/list 的返回中缺少 tools 数组');
      tools.push(...res.tools);
      cursor = typeof res.nextCursor === 'string' && res.nextCursor !== '' ? res.nextCursor : undefined;
      pages += 1;
    } while (cursor !== undefined && pages < 20);
    if (cursor !== undefined) throw new StepFail('tools/list 分页超过 20 页仍未结束');
    S.tools.clear();
    for (const t of tools) if (isObj(t) && typeof t.name === 'string' && t.name) S.tools.set(t.name, t);
    const names = [...S.tools.keys()].slice(0, 20).map((n) => word(n, 64)).join('、');
    const missing = REQUIRED_TOOLS.filter((n) => !S.tools.has(n));
    if (missing.length) {
      throw new StepFail(`缺少必需工具 ${missing.join('、')}（共返回 ${tools.length} 个）`,
        { clue: names ? `实际工具：${names}` : null });
    }
    if (S.tools.size !== tools.length) {
      throw new StepFail(`工具名称重复或缺失（返回 ${tools.length} 项，有效且不重复的 ${S.tools.size} 个）`, { fatal: false });
    }
    if (tools.length !== EXPECTED_TOOL_COUNT) {
      throw new StepFail(`工具数量为 ${tools.length}，应为 ${EXPECTED_TOOL_COUNT}`, { fatal: false, clue: `实际工具：${names}` });
    }
    return `共 ${tools.length} 个`;
  },

  async health() {
    const data = await callTool('bridge_health', HEALTH_ARGS, T_HEALTH);
    if (!isObj(data)) throw new StepFail('bridge_health 返回的 JSON 不是对象');
    if (reportsFailure(data)) throw new StepFail(`健康检查报告异常${messageOf(data)}`);
    const wrong = Object.entries(HEALTH_EXPECT).filter(([k, v]) => data[k] !== v)
      .map(([k, v]) => `${k} 应为 ${JSON.stringify(v)}（实际：${describeValue(data[k])}）`);
    if (wrong.length) throw new StepFail(`响应字段不符：${wrong.join('；')}`, { hint: HINTS.notSimulated });
    return 'target=acp，simulation=true';
  },

  async submit() {
    const data = await callTool('bridge_submit', SUBMIT_ARGS, T_SUBMIT);
    const id = jobIdOf(data);
    if (id === undefined) throw new StepFail(`返回中缺少任务 id${messageOf(data)}`);
    if (!isQueued(data)) throw new StepFail(`返回中未表明已排队（queued）${stateOf(data)}`);
    S.jobId = id;
    return '已排队并取得任务 id';
  },

  async dedupe() {
    let data;
    try {
      data = await callTool('bridge_submit', SUBMIT_ARGS, T_SUBMIT);
    } catch (e) {
      if (e instanceof StepFail) e.fatal = false; // 语义问题不妨碍继续观察任务能否完成
      throw e;
    }
    const id = jobIdOf(data);
    if (id === undefined) throw new StepFail(`再次提交的返回中缺少任务 id${messageOf(data)}`, { fatal: false });
    if (String(id) !== String(S.jobId)) {
      throw new StepFail('再次提交得到了另一个任务 id：同一请求被当作新任务，会重复执行', { fatal: false });
    }
    const flagged = isObj(data) && (DEDUPE_FLAGS.some((k) => data[k] === true) || data.queued === false);
    return flagged ? '返回同一任务（服务端标记为重复请求），未重复执行' : '返回同一任务 id，未新建任务';
  },

  async wait() {
    let after = initialAfter(S.tools.get('bridge_wait'));
    const phaseEnd = Math.min(deadline, Date.now() + T_WAIT_PHASE);
    let polls = 0;
    let moves = 0;
    let last = '未知';
    for (;;) {
      const left = phaseEnd - Date.now();
      if (left <= 0) throw new StepFail(`${Math.round(T_WAIT_PHASE / 1000)} 秒内未到达 completed（最后状态：${last}）`);
      if (polls >= MAX_WAIT_POLLS) throw new StepFail(`轮询 ${polls} 次仍未到达 completed（最后状态：${last}）`);
      const args = { id: S.jobId };
      if (after !== undefined) args.after = after;
      args.timeoutMs = WAIT_TIMEOUT_MS;
      const started = Date.now();
      // 单次等待不按剩余阶段时间截短（否则会把服务端正常的 2 秒长轮询误判为超时），只受总时限约束。
      const data = await callTool('bridge_wait', args, WAIT_TIMEOUT_MS + T_WAIT_SLACK);
      polls += 1;
      const job = isObj(data) && isObj(data.job) ? data.job : null;
      if (!job || typeof job.state !== 'string') throw new StepFail(`bridge_wait 的返回中缺少 job.state${messageOf(data)}`);
      if (job.id !== undefined && job.id !== null && String(job.id) !== String(S.jobId)) {
        throw new StepFail('bridge_wait 返回的任务与提交的任务 id 不一致');
      }
      last = word(job.state);
      const hasCursor = data.cursor !== undefined && data.cursor !== null;
      let moved = false;
      if (hasCursor) {
        moved = !sameValue(data.cursor, after);
        if (moved) moves += 1;
        after = data.cursor;
      }
      if (job.state === 'completed') return `completed（轮询 ${polls} 次，cursor 推进 ${moves} 次）`;
      if (FAILED_STATES.has(job.state.toLowerCase())) throw new StepFail(`任务进入终止状态「${last}」${messageOf(job)}`);
      if (!hasCursor) throw new StepFail('bridge_wait 未返回 cursor，无法继续推进');
      if (!moved && Date.now() - started < 200) await guard(sleep(200)); // 防止服务端不阻塞时空转
    }
  },
};

// ── 失败解读 ────────────────────────────────────────────────────────
function describeExit(info) {
  if (!info) return '原因未知';
  if (info.signal) return `被信号 ${info.signal} 结束`;
  const c = info.code;
  if (typeof c !== 'number') return '退出码未知';
  if (c < 0 || c > 0x7fffffff) return `退出码 0x${(c >>> 0).toString(16).toUpperCase()}`;
  return `退出码 ${c}`;
}

function stderrClue() {
  const lines = S.stderrTail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const pick = lines.find((l) => /\b(?:[A-Z][A-Za-z]*Error|ERR_[A-Z0-9_]+|E[A-Z]{3,})\b|Cannot find|not found|denied|错误|失败|异常/.test(l))
    || lines[lines.length - 1];
  const s = S.sanitize(pick, 160);
  return s ? `服务输出：${s}` : null;
}

async function describeFailure(def, err) {
  let reason;
  let hint = def.hint;
  let clue = null;
  let fatal = true;
  if (err instanceof Abort) {
    if (err.kind === 'interrupted') { reason = '已被中断'; hint = HINTS.interrupted; } else {
      reason = `超过自检总时长上限（${TOTAL_BUDGET_MS / 1000} 秒）`;
      hint = HINTS.budget;
    }
  } else if (err instanceof StepFail) {
    reason = err.message;
    if (err.hint) hint = err.hint;
    if (err.clue) clue = err.clue;
    fatal = err.fatal;
  } else if (err instanceof ChildGone || err instanceof RequestTimeout) {
    if (err instanceof ChildGone && alive(S.child)) await waitExit(S.child, 500);
    if (S.exitInfo || err instanceof ChildGone) {
      reason = `服务进程已退出（${describeExit(S.exitInfo)}）`;
      hint = def.key === 'init' || def.key === 'spawn' ? HINTS.initExit : HINTS.childGone;
      clue = stderrClue();
    } else {
      reason = `等待 ${err.method} 响应超时（${Math.round(err.ms / 100) / 10} 秒）`;
      if (def.key === 'init') { hint = HINTS.initTimeout; clue = stderrClue(); }
      const orphan = S.rpc && S.rpc.orphanError;
      if (orphan) clue = `服务端返回了无法对应请求的错误：${S.sanitize(orphan.message || '')}`;
    }
  } else if (err instanceof RpcError) {
    const code = Number.isInteger(err.code) ? ` ${err.code}` : '';
    const msg = err.message ? `：${S.sanitize(err.message)}` : '';
    reason = `${err.method} 返回 JSON-RPC 错误${code}${msg}`;
    if (def.key === 'init') hint = HINTS.protocol;
  } else {
    reason = `自检程序遇到意外错误：${S.sanitize(err && err.message ? err.message : String(err))}`;
  }
  return { reason, hint, clue, fatal };
}

// ── 主流程 ──────────────────────────────────────────────────────────
async function runStep(def, index) {
  put(`[${index + 1}/${STEPS.length}] ${def.title} …… `);
  try {
    if (abortKind) throw new Abort(abortKind);
    const detail = await STEP_FNS[def.key]();
    say(C.ok('通过') + (detail ? C.dim(` · ${detail}`) : ''));
    return { status: 'pass' };
  } catch (err) {
    const f = await describeFailure(def, err);
    say(C.bad(err instanceof Abort && err.kind === 'interrupted' ? '中断' : '失败'));
    say(`      原因：${f.reason}`);
    if (f.clue) say(C.dim(`      线索：${f.clue}`));
    say(`      建议：${f.hint}`);
    return { status: 'fail', fatal: f.fatal };
  }
}

function printHelp() {
  say('harness-bridge · MCP 本机隔离自检');
  say('用法：在便携包根目录或项目根目录运行  node scripts/check-mcp.mjs');
  say('说明：在系统临时目录建立互不包含的 root/state，以最小环境变量启动 lib/cli.js 的 MCP 服务（模拟模式），');
  say('      依次检查握手、工具列表、健康检查、提交与去重、等待完成；结束后清理子进程与临时文件。');
  say('退出码：0 通过；1 未通过；2 自检程序异常；130 被中断。');
}

async function main() {
  if (process.argv.slice(2).some((a) => a === '-h' || a === '--help' || a === '/?')) { printHelp(); return 0; }
  const t0 = Date.now();
  deadline = t0 + TOTAL_BUDGET_MS;
  const budgetTimer = setTimeout(() => abort('budget'), TOTAL_BUDGET_MS);
  S.sanitize = buildSanitizer(secretStrings());

  say(C.b('harness-bridge · MCP 本机隔离自检'));
  say(C.dim('独立临时目录 + 最小环境变量 + 模拟模式：不读取真实账号、不做真实推理，结束后自动清理。'));
  say(C.dim(`Node v${process.versions.node} · ${process.platform} ${process.arch}`));
  say('');

  const results = [];
  for (let i = 0; i < STEPS.length; i += 1) {
    const r = await runStep(STEPS[i], i);
    results.push(r);
    if (r.status === 'fail' && r.fatal) {
      for (let j = i + 1; j < STEPS.length; j += 1) say(C.dim(`[${j + 1}/${STEPS.length}] ${STEPS[j].title} …… 未执行`));
      break;
    }
  }
  clearTimeout(budgetTimer);

  const cleanup = await shutdownAndClean();
  say('');
  const parts = [];
  if (!cleanup.hadChild) parts.push('未启动服务进程');
  else if (cleanup.stillAlive) parts.push(C.warn(`服务进程未能结束（PID ${S.child.pid}），请在任务管理器中结束该 node.exe`));
  else if (cleanup.forced) parts.push(C.warn(`服务在关闭 stdin 后 ${T_EXIT_GRACE / 1000} 秒内未自行退出，已强制结束其进程树`));
  else parts.push('已关闭服务 stdin，服务进程已退出');
  if (cleanup.leftover) parts.push(C.warn(`临时目录未能完全删除（系统临时目录下的 ${cleanup.leftover}），可稍后手动删除`));
  else if (S.base) parts.push('临时目录已删除');
  say(`收尾：${parts.join('；')}。`);

  const st = S.rpc ? S.rpc.stats : null;
  if (st && st.noise) S.notes.push(`服务 stdout 出现 ${st.noise} 行非 JSON-RPC 内容（MCP 要求 stdout 只输出协议消息，严格客户端可能报错）`);
  if (st && st.badVersion) S.notes.push(`有 ${st.badVersion} 条消息缺少 "jsonrpc": "2.0"`);
  if (st && st.unmatched) S.notes.push(`收到 ${st.unmatched} 条无法对应请求的响应`);
  for (const n of S.notes) say(C.warn(`提示：${n}`));

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const failed = [];
  results.forEach((r, i) => { if (r.status === 'fail') failed.push(i); });
  if (abortKind === 'interrupted') {
    say(C.warn(C.b('结论：已中断，未完成全部检查。')) + C.dim(`（用时 ${secs} 秒）`));
    return 130;
  }
  if (!failed.length && results.length === STEPS.length) {
    say(C.ok(C.b(`结论：全部 ${STEPS.length} 步通过。`)) + C.dim(`（用时 ${secs} 秒）`));
    return 0;
  }
  const first = failed.length ? failed[0] : results.length;
  say(C.bad(C.b(`结论：未通过，卡在第 ${first + 1} 步「${STEPS[Math.min(first, STEPS.length - 1)].short}」。`)) + C.dim(`（用时 ${secs} 秒）`));
  if (failed.length > 1) say(`      另有未通过：${failed.slice(1).map((i) => `第 ${i + 1} 步「${STEPS[i].short}」`).join('、')}。`);
  say('      按上方「建议」处理后，重新运行：node scripts/check-mcp.mjs');
  return 1;
}

function finish(code) {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 1500).unref(); // 万一仍有句柄未释放，限时退出
}

function fatalInternal(err) {
  try { say(''); say(C.bad(`自检程序内部异常：${S.sanitize(err && err.message ? err.message : String(err))}`)); } catch { /* 忽略 */ }
  emergencyCleanup();
  process.exit(2);
}

let signalCount = 0;
function onSignal() {
  signalCount += 1;
  if (signalCount === 1) { abort('interrupted'); return; }
  emergencyCleanup();
  process.exit(130);
}
for (const sig of ['SIGINT', 'SIGBREAK', 'SIGHUP', 'SIGTERM']) {
  try { process.on(sig, onSignal); } catch { /* 平台不支持该信号 */ }
}
process.on('exit', emergencyCleanup);
process.on('uncaughtException', fatalInternal);
process.on('unhandledRejection', fatalInternal);

main().then(finish, (err) => {
  try { say(C.bad(`自检程序内部异常：${S.sanitize(err && err.message ? err.message : String(err))}`)); } catch { /* 忽略 */ }
  shutdownAndClean().catch(() => {}).finally(() => finish(2));
});
