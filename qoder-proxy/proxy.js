// Qoder IDE local chaining proxy.
//   client -> 127.0.0.1:8788 (this) -> 127.0.0.1:9940 (account-switcher proxy) -> qoder.sh
//
// For MITM_HOSTS it terminates TLS with the local leaf cert, logs request
// method/path/headers/body, then re-originates the request through the
// upstream proxy. Everything else is tunnelled raw, so the account switcher
// keeps working untouched.
const http = require('http');
const https = require('https');
const net = require('net');
const { StringDecoder } = require('string_decoder');
const { randomUUID } = require('crypto');
const tls = require('tls');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const Q = require('../scripts/qoder-paths');

// Port precedence: env > config.json proxyPort > 8788
// NOTE: uses __dirname directly because CONFIG_PATH is declared further down
// and would be in the temporal dead zone at module init time.
function resolvePort() {
  if (process.env.PROXY_PORT) return Number(process.env.PROXY_PORT);
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
    if (cfg.proxyPort) return Number(cfg.proxyPort);
  } catch { /* ignore */ }
  return 8788;
}
const PORT = resolvePort();
// Optional chaining proxy (e.g. the account switcher on 9940).
// Precedence: env UPSTREAM_PROXY > config.json upstreamProxy.
// config 值语义（跨设备通用，零配置迁移）：
//   "" / "auto" / 缺省 → 自动探测本地 Clash 系端口（7897/7890/7891/1080）：
//                        开着 Clash 就走 Clash，没开直连；Clash 中途被关会在
//                        请求失败时立即降级直连（60s 冷却后再重新探测）。
//   "direct"            → 强制直连，不探测。
//   "host:port"         → 固定走指定代理（原语义）。
const UPSTREAM_PROXY_RAW = (() => {
  let raw = process.env.UPSTREAM_PROXY;
  if (!raw) {
    try { raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')).upstreamProxy; } catch { /* ignore */ }
  }
  return String(raw == null ? '' : raw).trim();
})();
const UPSTREAM_PROXY_FIXED = (() => {
  const raw = UPSTREAM_PROXY_RAW;
  if (!raw || raw === 'auto' || raw === 'direct') return null;
  const [h, p] = raw.split(':');
  return { host: h || '127.0.0.1', port: Number(p || 80) };
})();
const UPSTREAM_PROXY_FORCED_DIRECT = UPSTREAM_PROXY_RAW === 'direct';
// —— 出站通道探测（对齐 8787 的 TLS 可达性口径）——
// auto 模式候选：env HTTP(S)_PROXY > 本地 Clash 端口扫描。只扫端口会漏判
// "Clash 进程活着但上游节点坏"，所以每 30s 真实对上游做 TLS 握手验证：
// 代理不通而直连通 → 降级直连；代理恢复（env 显式代理立即切，本地扫描需连续 2 次）切回。
const UPSTREAM_PROBE_HOST = 'opencode.ai';
function parseProxyUrl(raw) {
  if (!raw) return null;
  try {
    const u = new URL(String(raw).trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return { host: u.hostname, port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)) };
  } catch { return null; }
}
function hostInNoProxy(host) {
  const raw = process.env.NO_PROXY || process.env.no_proxy || '';
  if (!raw) return false;
  for (const part of raw.split(',')) {
    const e = part.trim().toLowerCase();
    if (!e) continue;
    if (e === '*') return true;
    if (e.includes('/') || e.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(e)) continue;
    const d = e.replace(/^\./, '');
    if (host === d || host.endsWith('.' + d)) return true;
  }
  return false;
}
const ENV_PROXY = hostInNoProxy(UPSTREAM_PROBE_HOST) ? null : parseProxyUrl(
  process.env.HTTPS_PROXY || process.env.https_proxy ||
  process.env.HTTP_PROXY || process.env.http_proxy
);
const PROXY_SOURCE = ENV_PROXY ? 'env' : 'local';

// 动态出站代理：fixed 恒定；auto 模式下由 TLS 探测刷新
let UPSTREAM_PROXY = UPSTREAM_PROXY_FIXED;
let proxyCooldownUntil = 0;
const CLASH_PROBE_PORTS = [7897, 7890, 7891, 1080];
let probingOutbound = false;
let proxyOkStreak = 0;
let firstOutboundProbe = true;

function probeLocalPort() {
  return new Promise((resolve) => {
    let i = 0;
    const next = () => {
      if (i >= CLASH_PROBE_PORTS.length) return resolve(null);
      const port = CLASH_PROBE_PORTS[i++];
      const s = net.connect({ host: '127.0.0.1', port });
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        s.destroy();
        if (ok) resolve({ host: '127.0.0.1', port }); else next();
      };
      s.once('connect', () => finish(true));
      s.once('error', () => finish(false));
      const t = setTimeout(() => finish(false), 600);
      if (t.unref) t.unref();
    };
    next();
  });
}
// 到上游 443 的 TLS 握手（不发 HTTP），能建立即链路真的通。
// throughProxy 为空则直连；Clash 节点坏时 CONNECT/握手会失败或超时。
function tlsReachable(throughProxy, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    let connectReq = null;
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (timer.unref) timer.unref();
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (sock) sock.destroy(); } catch { /* ignore */ }
      try { if (connectReq) connectReq.destroy(); } catch { /* ignore */ }
      resolve(ok);
    }
    if (!throughProxy) {
      sock = tls.connect({ host: UPSTREAM_PROBE_HOST, port: 443, servername: UPSTREAM_PROBE_HOST, rejectUnauthorized: false }, () => finish(true));
      sock.once('error', () => finish(false));
      return;
    }
    const target = `${UPSTREAM_PROBE_HOST}:443`;
    connectReq = http.request({
      host: throughProxy.host, port: throughProxy.port, method: 'CONNECT', path: target,
      headers: { Host: target },
    });
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); finish(false); return; }
      sock = tls.connect({ socket, servername: UPSTREAM_PROBE_HOST, rejectUnauthorized: false }, () => finish(true));
      sock.once('error', () => finish(false));
    });
    connectReq.on('error', () => finish(false));
    connectReq.end();
  });
}
async function refreshOutboundProxy() {
  if (UPSTREAM_PROXY_FIXED || UPSTREAM_PROXY_FORCED_DIRECT) return;
  if (probingOutbound || Date.now() < proxyCooldownUntil) return;
  probingOutbound = true;
  try {
    const found = ENV_PROXY || await probeLocalPort();
    const [proxyOk, directOk] = await Promise.all([
      found ? tlsReachable(found) : Promise.resolve(false),
      tlsReachable(null),
    ]);
    if (proxyOk) proxyOkStreak++; else proxyOkStreak = 0;

    const prev = UPSTREAM_PROXY ? `${UPSTREAM_PROXY.host}:${UPSTREAM_PROXY.port}` : 'direct';
    let next = UPSTREAM_PROXY;
    if (UPSTREAM_PROXY) {
      // 走代理：候选可达就跟地址变化；出口不可达而直连通 → 降级
      if (found && proxyOk) {
        if (found.host !== UPSTREAM_PROXY.host || found.port !== UPSTREAM_PROXY.port) next = found;
      } else if (directOk) {
        next = null;
      }
    } else if (found && proxyOk && (firstOutboundProbe || PROXY_SOURCE === 'env' || proxyOkStreak >= 2)) {
      // 走直连：env 显式代理可直接切；本地扫描的代理连续 2 次可达才切回，防抖动
      next = found;
    }
    UPSTREAM_PROXY = next;
    const now = next ? `${next.host}:${next.port}` : 'direct';
    firstOutboundProbe = false;
    log({ kind: 'outbound-probe', source: PROXY_SOURCE, candidate: found ? `${found.host}:${found.port}` : null, proxyOk, directOk, chosen: now });
    if (prev !== now) {
      log({ kind: 'outbound-proxy', from: prev, to: now });
      clearIdleSockets();
    } else if (!proxyOk && !directOk) {
      log({ kind: 'outbound-probe-both-down', chosen: now });
    }
  } catch (e) {
    log({ kind: 'outbound-probe-error', message: String((e && e.message) || e) });
  } finally {
    probingOutbound = false;
  }
}
refreshOutboundProxy();
setInterval(refreshOutboundProxy, 30000).unref();
// 清 agent 的空闲 keep-alive 连接：切换通道后旧连接属于旧通道，留着会继续失败
function clearIdleSockets() {
  const free = agent.freeSockets || {};
  for (const name of Object.keys(free)) {
    for (const s of free[name]) { try { s.destroy(); } catch { /* ignore */ } }
    delete free[name];
  }
}
// 代理失联时调用：立即降级直连 + 60s 冷却，避免探测在抖动期间来回切换
function dropOutboundProxy(reason) {
  if (!UPSTREAM_PROXY) return;
  log({ kind: 'outbound-proxy-down', host: UPSTREAM_PROXY.host, port: UPSTREAM_PROXY.port, reason });
  proxyCooldownUntil = Date.now() + 60000;
  UPSTREAM_PROXY = null;
  proxyOkStreak = 0;
  clearIdleSockets();
}
const MITM_HOSTS = new Set(
  (process.env.MITM_HOSTS || 'api3.qoder.sh,center.qoder.sh,openapi.qoder.sh,api2.qoder.sh,api1.qoder.sh,gateway.qoder.com.cn,openapi.qoder.com.cn')
    .split(',').map((s) => s.trim()).filter(Boolean)
);
// CN 版后端域名与国际版不同（Desktop 隧道转发的目标不是 api3 的 GA IP），
// config.json 的 mitmHosts 数组可与默认名单合并；热更新：每次 CONNECT 都读最新配置。
function mitmHostsNow() {
  const set = new Set(MITM_HOSTS);
  try {
    const extra = loadConfig().mitmHosts;
    if (Array.isArray(extra)) for (const h of extra) if (h) set.add(String(h).toLowerCase());
  } catch { /* ignore */ }
  return set;
}

// 本机静默应答的主机：MITM 后直接回 204，不连上游、不发遥测。
// 背景：Qoder（VS Code 系）会访问 default.exp-tas.com；本机 DNS 把它拦成 0.0.0.0，
// 连接被瞬拒后它会无退避地重试（实测 ~1800 次 CONNECT/秒，日志和 CPU 双双打满）。
// 给它一个"成功"的空响应，既保持屏蔽，又止住重试风暴。
// config.json 的 sinkHosts 数组可追加其它需要同样处理的域名。
const SINK_HOSTS = new Set(['default.exp-tas.com']);
function sinkHostsNow() {
  const set = new Set(SINK_HOSTS);
  try {
    const extra = loadConfig().sinkHosts;
    if (Array.isArray(extra)) for (const h of extra) if (h) set.add(String(h).toLowerCase());
  } catch { /* ignore */ }
  return set;
}
const DIR = __dirname;
const LOG = path.join(DIR, 'proxy.log');
const BODY_DIR = path.join(DIR, 'bodies');
fs.mkdirSync(BODY_DIR, { recursive: true });

// 请求/响应正文快照已不再落盘（每条对话写 raw+decoded+SSE 三个文件，实测积到 51MB）。
// 保留下面的定期清理，把历史遗留的快照按 TTL 和总大小逐步回收。
const BODY_TTL_MS = 24 * 60 * 60 * 1000;
// 总量兜底：TTL 只在启动后清一次的话长期运行照样无限涨（实测两天 271MB），
// 所以除 TTL 外再给目录一个总大小上限，超了从最旧开始删。
const BODY_MAX_BYTES = 50 * 1024 * 1024;
const BODY_PRUNE_INTERVAL_MS = 30 * 60 * 1000;

function pruneBodies() {
  let removed = 0;
  let bytes = 0;
  try {
    const now = Date.now();
    const kept = [];
    for (const f of fs.readdirSync(BODY_DIR)) {
      const fp = path.join(BODY_DIR, f);
      try {
        const st = fs.statSync(fp);
        if (!st.isFile()) continue;
        if (now - st.mtimeMs > BODY_TTL_MS) {
          bytes += st.size;
          fs.unlinkSync(fp);
          removed++;
        } else {
          kept.push({ fp, mtime: st.mtimeMs, size: st.size });
        }
      } catch { /* 跳过正在写的文件 */ }
    }
    let total = kept.reduce((a, x) => a + x.size, 0);
    if (total > BODY_MAX_BYTES) {
      kept.sort((a, b) => a.mtime - b.mtime);
      for (const x of kept) {
        if (total <= BODY_MAX_BYTES) break;
        try { fs.unlinkSync(x.fp); total -= x.size; bytes += x.size; removed++; } catch { /* 正在被写 */ }
      }
    }
  } catch { /* 目录不存在就算了 */ }
  if (removed) log({ kind: 'bodies-pruned', removed, mb: Math.round(bytes / 1048576) });
  return removed;
}
// 启动后 5 秒先清一次，之后每 30 分钟再清，长期运行也不会无限增长
setTimeout(pruneBodies, 5000);
setInterval(pruneBodies, BODY_PRUNE_INTERVAL_MS).unref();

// 证书：新克隆的仓库里没有私钥，缺了就现场生成一套（见 certs.js）
const certStatus = require('./certs').ensureCerts(DIR);
if (!certStatus.ok) {
  console.error('\n[proxy] ' + certStatus.error + '\n');
  process.exit(1);
}
if (certStatus.created) {
  console.log('certificates generated: ' + path.join(DIR, 'ca.crt'));
  console.log('  → 首次使用要让系统信任这张 CA，否则 Qoder 会因证书校验失败连不上本代理。');
  console.log('     在控制台「维护 → 环境状态」点「信任证书」即可（系统弹窗里确认一次）。');
  if (process.platform === 'darwin') {
    console.log('     等价的命令行：security add-trusted-cert -r trustRoot -p ssl -k ~/Library/Keychains/login.keychain-db "' + path.join(DIR, 'ca.crt') + '"');
  } else {
    console.log('     等价的命令行：certutil -user -addstore Root "' + path.join(DIR, 'ca.crt') + '"');
  }
}

const key = fs.readFileSync(path.join(DIR, 'leaf.key'));
const cert = fs.readFileSync(path.join(DIR, 'leaf.crt'));
const secureContext = tls.createSecureContext({ key, cert });

const CONFIG_PATH = path.join(DIR, 'config.json');
let CONFIG = { upstream: {}, serveCustomModels: false, customSourceValues: [] };
// RepoWiki 生成是否用自定义模型。config.json 里 serveWiki:false 可关掉
// （目录生成阶段会失败并重试，关掉可避免白耗上游额度）。
function cfgServeWiki() {
  try { return loadConfig().serveWiki !== false; } catch { return true; }
}

// 读配置。admin.js 里那份失败返回空 upstream；这里刻意回落到启动快照，
// 保证配置文件一时读不到时代理也不会断路（详见 admin.js 同名函数的注释）。
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return CONFIG; }
}
CONFIG = loadConfig();

// ---- 模型记录读取（/state 用，供 IDE 轮询热同步能力字段）----
// sqlite 记录是唯一真相（sync-model.js / 控制台写入）。mtime 缓存：
// IDE 每 3s 轮询一次 /state，库文件没变就零开销，变了才 spawnSync 一次。
let _recCache = { mtimeMs: -1, value: null };
function stateDbPath() {
  const cfg = loadConfig();
  const root = (cfg && cfg.ideRoot && Q.looksLikeIdeRoot(cfg.ideRoot))
    ? cfg.ideRoot
    : (Q.IS_MAC ? '/Applications/Qoder CN IDE.app' : 'D:\\Qoder IDE');
  const app = Q.appDirOf(root);
  if (!app) return '';
  return path.join(Q.userDataDir(app), 'User', 'globalStorage', 'state.vscdb');
}
function readModelRecord() {
  const db = stateDbPath();
  if (!db) return null;
  let mtimeMs = -1;
  try { mtimeMs = fs.statSync(db).mtimeMs; } catch { return null; }
  if (mtimeMs === _recCache.mtimeMs) return _recCache.value;
  let value = null;
  try {
    const r = spawnSync(process.env.SQLITE3 || 'sqlite3',
      [db, "SELECT value FROM ItemTable WHERE key='aicoding.customModels';"],
      { encoding: 'utf8', timeout: 8000 });
    const v = (r.stdout || '').trim();
    const a = v ? JSON.parse(v) : null;
    if (Array.isArray(a)) value = a;
  } catch { /* 记录缺失/损坏时返回 null，轮询侧照常工作 */ }
  // 失败不缓存，锁解后自动重读
  if (value) _recCache = { mtimeMs, value };
  return value;
}

// Extra tool definitions injected when Qoder's own tool list is missing them
// (Qoder only hands out read tools on planning turns). Reloaded on file change.
let EXTRA_TOOLS = null;
let EXTRA_TOOLS_MTIME = 0;
function loadExtraTools() {
  try {
    const p = path.join(DIR, 'tools-extra.json');
    const st = fs.statSync(p);
    if (!EXTRA_TOOLS || st.mtimeMs !== EXTRA_TOOLS_MTIME) {
      const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
      EXTRA_TOOLS = Array.isArray(arr) ? arr : [];
      EXTRA_TOOLS_MTIME = st.mtimeMs;
    }
    return EXTRA_TOOLS;
  } catch { return []; }
}
// —— Read 工具描述防错绑（与 opencode-go-proxy.mjs 的 patchReadToolDesc 保持同构，改一处两边同步）——
// Qoder 的 Read 工具描述里 "For large PDFs ... you MUST provide the pages parameter"
// 一句会把模型"指定读取位置"时的字段选择错绑成 pages（12-07 IDE 链路、12-10
// Desktop 链路各发生过一次失败循环：上下文固定时模型反复以相同方式错绑）。
// 在描述末尾追加固定提示消除激活源；确定性文本保证提示词缓存前缀稳定。
// 本机制取代旧的 read-pages-stripped 错后摘除特例（那套已在流校验处删除）。
const READ_DESC_PATCH =
  'IMPORTANT: pages is ONLY valid for .pdf files. To read a specific line range of a text file, pass offset (starting line number) and limit — never pages.';
function patchReadToolDesc(tools) {
  if (!Array.isArray(tools)) return false;
  const t = tools.find((x) => x && x.function && x.function.name === 'Read');
  if (!t || typeof t.function.description !== 'string') return false;
  if (t.function.description.includes('pages is ONLY valid')) return false; // 幂等
  t.function.description += '\n\n' + READ_DESC_PATCH;
  return true;
}
const ALPHA = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!';
const ALPHA_MAP = {};
for (let i = 0; i < ALPHA.length; i++) ALPHA_MAP[ALPHA[i]] = i;

function zstdDecode(buf) {
  try { return zlib.zstdDecompressSync(buf); } catch { return null; }
}

// Qoder request body: zstd(qoder-codec(json)).
// The codec (reverse-engineered from Qoder.exe and confirmed against
// github.com/Zhengyuuuui/qoder2api/internal/cosy/encoding.go) is:
//   1) standard base64 of the JSON
//   2) rotate the base64 string: a = n/3, rearranged = std[n-a:] + std[a:n-a] + std[:a]
//   3) map each std alphabet char to the custom alphabet; '=' becomes '$'
// Missing step 2 is why the old decoder always started mid-JSON.
const CUSTOM_ALPHA = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!';
const STD_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const C2S = Object.create(null);      // custom -> std，解码用
for (let i = 0; i < 64; i++) C2S[CUSTOM_ALPHA[i]] = STD_ALPHA[i];
C2S.$ = '=';

// 注：编码方向（把明文转回 qoder 的混淆格式）当前不需要 —— 回给 Qoder 的
// 每个 chunk 都是明文 JSON 信封，不经过这套字母表。原来那个 qoderEncode()
// 从来没有被调用过，已删除；如需恢复，就是本函数的逆变换（同样做三段轮转 +
// 字母表替换，末位 '=' 对应 '$'）。
function qoderDecode(encoded) {
  let mapped = '';
  for (const ch of encoded) {
    if (ch === '$') { mapped += '='; continue; }
    const m = C2S[ch];
    if (m === undefined) throw new Error(`char outside custom alphabet at ${mapped.length}: ${JSON.stringify(ch)}`);
    mapped += m;
  }
  const n = mapped.length;
  const a = Math.floor(n / 3);
  const std = mapped.slice(n - a) + mapped.slice(a, n - a) + mapped.slice(0, a);
  return Buffer.from(std, 'base64');
}




// Legacy alignment guessing kept as a fallback for bodies that are not qoder-coded.
function quality(s) {
  if (!s) return { score: -1, printable: 0, roles: 0, keys: 0 };
  const printable = (s.match(/[\x20-\x7E\u4e00-\u9fff]/g) || []).length;
  const ratio = s.length ? printable / s.length : 0;
  const roles = (s.match(/"role"\s*:/g) || []).length;
  const keys = (s.match(/"(messages|model_config|task_id|agent_id|tools)"/g) || []).length;
  // JSON structure dominates; raw base64 text is 100% printable but contains no fields,
  // so printability is only a tie-breaker and a readability gate (see decodeQoderBody).
  const score = roles * 1e6 + keys * 1e5 + ratio * 1e3;
  return { score, printable: ratio, roles, keys };
}

function decodeWithAlphabet(text, map, skip) {
  const out = [];
  let acc = 0, bits = 0;
  for (const ch of text.slice(skip)) {
    const v = map[ch];
    if (v === undefined) continue;
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
  }
  return Buffer.from(out).toString('utf8');
}

function decodeQoderBody(buf) {
  const raw = zstdDecode(buf);
  // Primary path: the real qoder codec. Produces clean JSON for every request type,
  // including the large experts bodies the old heuristic could not decode.
  if (raw) {
    try {
      const s = qoderDecode(raw.toString('utf8')).toString('utf8');
      if (s && s.trimStart().startsWith('{')) {
        lastDecodeInfo = { how: 'qoder-codec', printable: 1, roles: 0, keys: 0 };
        return s;
      }
    } catch { /* fall through to the legacy heuristics */ }
  }
  const candidates = [];
  if (raw) {
    const text = raw.toString('utf8');
    for (const skip of [0, 1, 2, 3]) {
      candidates.push({ how: `custom-b64/skip${skip}`, s: decodeWithAlphabet(text, ALPHA_MAP, skip) });
    }
    // standard base64 fallback
    try {
      const std = Buffer.from(text.replace(/\s+/g, ''), 'base64').toString('utf8');
      candidates.push({ how: 'std-b64', s: std });
    } catch { /* ignore */ }
    candidates.push({ how: 'zstd-plain', s: text });
  }
  // some bodies may not be zstd at all
  try { candidates.push({ how: 'plain', s: buf.toString('utf8') }); } catch { /* ignore */ }

  const scored = candidates.map((c) => ({ ...c, q: quality(c.s) }));
  // Readability gate: mojibake can still contain a stray "role":, so only consider
  // candidates that are mostly text; fall back to all of them if none qualifies.
  const readable = scored.filter((c) => c.q.printable >= 0.6);
  const pool = readable.length ? readable : scored;
  const best = pool.reduce((a, b) => (!a || b.q.score > a.q.score ? b : a), null);
  if (!best) return null;
  lastDecodeInfo = { how: best.how, printable: Number(best.q.printable.toFixed(3)), roles: best.q.roles, keys: best.q.keys };
  return best.s;
}
let lastDecodeInfo = null;

// Pull a JSON value (object/array) that follows "key": out of the decoded text.
function extractJsonValue(text, key) {
  const m = new RegExp('"' + key + '"\\s*:\\s*([\\[{])').exec(text);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) { depth--; if (depth === 0) { try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

// Pull chat messages out of the decoded payload (best effort: the body can be a
// concatenation of JSON fragments).
// Qoder 的专家团/新会话把用户提问放在 chat_context.text 里，messages 里的 user 条目
// content 是空串。不回填的话上游只能收到一串空消息（模型会回 "What would you like help with?"）。
function fillExpertPrompt(messages, decodedText) {
  if (!messages || !messages.length || !decodedText) return;
  let body = null;
  try { body = JSON.parse(decodedText); } catch { /* ignore */ }
  const ctx = body && body.chat_context;
  const prompt = [];
  if (ctx && typeof ctx.text === 'string' && ctx.text.trim()) prompt.push(ctx.text.trim());
  if (ctx && typeof ctx.chatPrompt === 'string' && ctx.chatPrompt.trim()) prompt.push(ctx.chatPrompt.trim());
  const text = prompt.join('\n\n');
  if (text) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user' && !String(messages[i].content || '').trim()) {
        messages[i].content = text;
        break;
      }
    }
  }
  // 剩下的空消息没有信息量，发出去只会干扰模型。
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!String(messages[i].content || '').trim()) messages.splice(i, 1);
  }
}

function extractMessages(text) {
  const msgs = [];
  const start = text.indexOf('"messages"');
  if (start >= 0) {
    const arrStart = text.indexOf('[', start);
    if (arrStart >= 0) {
      let depth = 0, inStr = false, esc = false, end = -1;
      for (let i = arrStart; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '[' || ch === '{') depth++;
        else if (ch === ']' || ch === '}') { depth--; if (depth === 0 && ch === ']') { end = i; break; } }
      }
      if (end > arrStart) {
        try {
          const arr = JSON.parse(text.slice(arrStart, end + 1));
          for (const m of arr) {
            if (!m || typeof m !== 'object' || !m.role) continue;
            let content = '';
            const images = [];
            if (Array.isArray(m.contents)) {
              const texts = [];
              for (const c of m.contents) {
                if (!c || typeof c !== 'object') continue;
                if (c.type === 'text' && typeof c.text === 'string') texts.push(c.text);
                else if (c.type === 'image_url' && c.image_url) {
                  const u = typeof c.image_url === 'string' ? c.image_url : c.image_url.url;
                  if (u) images.push(u);
                } else if (c.type === 'input_image') {
                  const u = typeof c.image_url === 'string' ? c.image_url : (c.image_url && c.image_url.url);
                  if (u) images.push(u);
                } else if (c.type === 'image' && c.source) {
                  const u = c.source.url || (c.source.data ? `data:${c.source.media_type || 'image/png'};base64,${c.source.data}` : '');
                  if (u) images.push(u);
                }
              }
              content = texts.join('\n');
            }
            if (!content && typeof m.content === 'string') content = m.content;
            if (!content && typeof m.content === 'object' && m.content) content = JSON.stringify(m.content);
            const out = { role: m.role, content: content || '', images };
            // 多轮工具调用链不能断：assistant 的 tool_calls 与 tool 结果的
            // tool_call_id / name 必须保留，否则模型看到的是残缺对话
            // （wiki 目录生成就是靠这条链，丢了就 DIRECTORY_FAILED）。
            if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
              out.tool_calls = m.tool_calls.map((tc) => ({
                id: tc.id,
                type: tc.type || 'function',
                function: {
                  name: (tc.function && tc.function.name) || tc.name || '',
                  arguments: typeof (tc.function && tc.function.arguments) === 'string'
                    ? tc.function.arguments
                    : JSON.stringify((tc.function && tc.function.arguments) || {}),
                },
              })).filter((tc) => tc.function.name);
              if (!out.tool_calls.length) delete out.tool_calls;
            }
            if (m.role === 'tool') {
              if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
              if (m.name) out.name = m.name;
              if (m.tool_call_id == null && m.id) out.tool_call_id = m.id;
            }
            msgs.push(out);
          }
          if (msgs.length) return msgs;
        } catch { /* fall through to regex */ }
      }
    }
  }
  const re = /"role"\s*:\s*"(system|user|assistant)"\s*,\s*"content"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    let content;
    try { content = JSON.parse('"' + m[2] + '"'); } catch { content = m[2]; }
    msgs.push({ role: m[1], content });
  }
  return msgs;
}

// Normalise tool-call deltas so stricter clients (Qoder's parser) accept them:
// arguments must be a JSON string, and type must be "function".
/**
 * 把过大的 chunk 拆成小片再转发。
 *
 * 起因（实测）：让上游在一个 SSE data 里吐 8MB 内容时，Qoder 能收到并渲染，
 * 但随后的持久化环节直接失败：
 *   main.log  ENOSPC: no space left on device, write
 *   agent.log streaming -> error, trigger: chat_finish:Disk quota exceeded or disk is full
 * 明明磁盘还有几 GB 空闲，说明是"单条消息体量过大"触发了它内部的写入限制。
 * 真实上游是一小块一小块吐的，所以代理这边把超大 delta 切成 64KB 再转发，
 * 让下游看到的就是正常流式响应，既不影响正常场景，也不给异常上游留坑。
 */
const MAX_FORWARD_CHUNK = 64 * 1024;

function splitLargeChunk(obj) {
  const choice = obj && Array.isArray(obj.choices) ? obj.choices[0] : null;
  const delta = choice && choice.delta;
  if (!delta || typeof delta.content !== 'string' || delta.content.length <= MAX_FORWARD_CHUNK) {
    return [obj];
  }
  const text = delta.content;
  const out = [];
  for (let i = 0; i < text.length; i += MAX_FORWARD_CHUNK) {
    const piece = {
      id: obj.id, object: obj.object || 'chat.completion.chunk', created: obj.created, model: obj.model,
      choices: [{
        index: choice.index || 0,
        delta: { content: text.slice(i, i + MAX_FORWARD_CHUNK) },
        finish_reason: null,
      }],
    };
    out.push(piece);
  }
  // 原来的 finish_reason / tool_calls 等字段挂在最后一片上，避免丢失
  const last = out[out.length - 1];
  last.choices[0].finish_reason = choice.finish_reason || null;
  if (delta.tool_calls) last.choices[0].delta.tool_calls = delta.tool_calls;
  if (delta.role) out[0].choices[0].delta.role = delta.role;
  return out;
}

function normalizeChunk(obj) {  const choices = obj && obj.choices;
  if (!Array.isArray(choices)) return;
  for (const c of choices) {
    const calls = c && c.delta && c.delta.tool_calls;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      if (!call || typeof call !== 'object') continue;
      if (call.type == null) call.type = 'function';
      const fn = call.function;
      if (fn && typeof fn === 'object') {
        if (fn.arguments != null && typeof fn.arguments !== 'string') {
          try { fn.arguments = JSON.stringify(fn.arguments); } catch { fn.arguments = '{}'; }
        }
        if (fn.arguments == null) fn.arguments = '';
      }
    }
  }
}

function envelope(chunkObj) {
  const body = JSON.stringify(chunkObj);
  return 'data:' + JSON.stringify({
    headers: { 'Content-Type': ['application/json'] },
    body,
    statusCodeValue: 200,
    statusCode: 'OK',
  }) + '\n\n';
}

// Qoder 把图片放在 messages[].contents[] 里（{type:"image_url", image_url:{url}}），
// 与 chat_context.imageUrls 并存。上游要的是 OpenAI 的 content parts，这里做一次转换。
function applyMessageImages(messages) {
  if (!Array.isArray(messages)) return;
  for (const m of messages) {
    const images = Array.isArray(m.images) ? m.images.filter(Boolean) : [];
    delete m.images;
    if (!images.length) continue;
    const parts = [];
    for (const url of images) parts.push({ type: 'image_url', image_url: { url } });
    if (m.content) parts.push({ type: 'text', text: m.content });
    m.content = parts;
  }
}

// 上游错误四分类（语义参考 qoder2api internal/bridge/errors.go）：把上游的
// 无意义状态码翻译成客户端能看懂的原因，避免界面上只出现 llm_return_empty。
function mapUpstreamError(status, body) {
  let msg = '';
  try {
    const j = JSON.parse(body);
    msg = (j.error && (j.error.message || j.error.code || j.error.type)) || j.message || j.msg || '';
    if (typeof msg === 'object') msg = JSON.stringify(msg);
  } catch {
    msg = String(body || '').trim().slice(0, 300);
  }
  const low = String(body || '').toLowerCase();
  if (status === 401 || status === 403) return { code: 'auth_error', message: `上游鉴权失败 (${status}): ${msg}` };
  if (status === 429) return { code: 'rate_limited', message: `上游限流 (429): ${msg} — 稍后重试` };
  if (/content[_ -]?policy|moderation|inspect|sensitive|审核|违规/.test(low)) {
    return { code: 'content_policy_rejected', message: `上游内容审核拒绝: ${msg}` };
  }
  if (status >= 500) return { code: 'upstream_transient_error', message: `上游临时故障 (${status}): ${msg} — 可重试` };
  return { code: 'upstream_error', message: `上游返回 ${status}: ${msg}` };
}

/**
 * 把上游故障写成一条"助手消息"塞进流里。
 *
 * 起因：实测上游连不上 / 返回 500 时，Qoder 界面只显示用户那条消息，
 * 后面一片空白，既不报错也不结束——因为 Qoder 不认识 SSE 里自定义的
 * error.code（bundle 里搜不到 upstream_error / proxy_error 这些串）。
 * 与其猜它的错误 UI，不如合成一条普通的 assistant 文本，保证用户一定
 * 看得到发生了什么。
 */
function emitVisibleFailure(res, detail, advice) {
  const tail = advice || '请求没有送达模型。请检查上游网关是否在运行，或稍后重试。';
  const text = '⚠️ ' + String(detail || '').slice(0, 300) + '\n\n（' + tail + '）';
  const chunk = (delta, finish) => ({
    id: 'proxy-error', object: 'chat.completion.chunk', model: 'proxy',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  try {
    res.write(envelope(chunk({ role: 'assistant', content: '' }, null)));
    res.write(envelope(chunk({ content: text }, null)));
    res.write(envelope(chunk({}, 'stop')));
  } catch { /* 流已断就算了 */ }
}

// magpie 用 bearer token 的后缀认 agent：TokenFor(agent) = "magpie-" + agent。
// 只发通用 token "magpie" 时，它只能退回按 User-Agent 判定；而 Qoder 的 UA 是
// Go-http-client/1.1，magpie 把这类 HTTP 库排除在 agent 之外（libraries 表），
// 于是 usage 里记成 "Go-http-client"、界面上看不到 agent 名字。
// 带上 -qoder 后缀后，magpie 的 agentOf() 会直接认出是 qoder。
// 真正的第三方 key（sk-… 之类）不含 magpie 前缀，原样发送，不受影响。
function upstreamToken(key) {
  const k = String(key || '').trim();
  if (k === 'magpie') return 'magpie-qoder';
  if (k.startsWith('magpie-')) return k; // 已经指名了 agent，别覆盖
  return k;
}

// ---- OpenCode Go 支持 ------------------------------------------------
// OpenCode Go（opencode.ai/inference/go）硬性要求每个推理请求携带稳定的
// x-opencode-session 头（400 MissingSessionID），并建议客户端用专属 UA
// 而不是通用 HTTP 库名。代理层拿不到 Qoder 的会话概念，所以用进程级稳定 ID
// 折中：同一进程内所有请求共用一个 ID，只影响提示词缓存命中，不影响功能。
// 显式指定用环境变量 OPENCODE_SESSION_ID；否则固化到 .opencode-session-ide
// 文件，重启后 ID 不变，长对话缓存持续命中（与 8787 的 .opencode-session 同思路）。
const IDE_SESSION_FILE = path.join(__dirname, '.opencode-session-ide');
const OPENCODE_SESSION = process.env.OPENCODE_SESSION_ID
  || (() => {
    try {
      const saved = fs.readFileSync(IDE_SESSION_FILE, 'utf8').trim();
      if (/^ses_[A-Za-z0-9_-]{8,}$/.test(saved)) return saved;
    } catch { /* 首次运行没有文件 */ }
    const created = 'ses_qoder_byok_' + randomUUID();
    try { fs.writeFileSync(IDE_SESSION_FILE, created + '\n', { mode: 0o600 }); } catch { /* 目录只读时退回内存值 */ }
    return created;
  })();

function isOpenCodeUpstream(up) {
  try {
    const h = new URL(up.baseUrl).hostname;
    return h === 'opencode.ai' || h.endsWith('.opencode.ai');
  } catch { return false; }
}

// OpenCode 上游的附加请求头。放在默认头之后、通用 extraHeaders 之前合并，
// extraHeaders 里的显式配置仍可覆盖这里的一切。
// 独立设置（config.json 的 opencode 字段，Web 控制台「补丁与开关」页可改）：
//   enabled=false  关掉注入（opencode.ai 会报 400 MissingSessionID，仅排障用）
//   sessionId      非空则替代进程级默认 ID（想固定会话/提示词缓存命中时用）
//   userAgent      非空则替代默认 UA
// 三项都留空/缺省 = 与旧版行为完全一致。
function opencodeExtraHeaders(up, cfg) {
  if (!isOpenCodeUpstream(up)) return {};
  const oc = (cfg && cfg.opencode) || {};
  if (oc.enabled === false) return {};
  return {
    'x-opencode-session': String(oc.sessionId || '').trim() || OPENCODE_SESSION,
    'user-agent': String(oc.userAgent || '').trim() || 'qoder-byok-proxy/1.0 (opencode-go)',
  };
}
// -----------------------------------------------------------------------

// 按请求体 custom_model.model 分流到同名 profile；匹配不到回落 upstream。
// IDE 请求不带记录 id，但所选记录的 model 字段会进请求体（sync-model 写真名）。
function pickUpstreamFor(decodedText, cfg) {
  const base = (cfg && cfg.upstream) || CONFIG.upstream;
  const profiles = (cfg && cfg.profiles) || {};
  let selected = '';
  if (decodedText) {
    const cm = extractJsonValue(decodedText, 'custom_model');
    if (cm && typeof cm.model === 'string' && cm.model && cm.model !== 'local-model') selected = cm.model;
  }
  if (selected) {
    for (const [name, p] of Object.entries(profiles)) {
      if (p && p.model === selected && p.baseUrl && p.apiKey) return { up: p, route: name };
    }
  }
  return { up: base, route: selected ? `fallback(${selected})` : '' };
}

function serveCustomModel(req, res, decodedText, cfg, rawBody) {
  const routed = pickUpstreamFor(decodedText, cfg);
  const up = routed.up;
  if (/"session_type"\s*:\s*"wiki"/.test(decodedText || '')) {
    log({ kind: 'wiki-request', task: (/"task_id":"([^"]*)"/.exec(decodedText) || [])[1] || '', msgs: (decodedText.match(/"role":/g) || []).length });
  }
  const messages = extractMessages(decodedText || '');
  fillExpertPrompt(messages, decodedText);
  applyMessageImages(messages);
  log({ kind: 'custom-serve', url: req.url, messages: messages.length, decode: lastDecodeInfo, route: routed.route });
  if (!messages.length) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const err = { code: 'proxy_error', message: 'no messages decoded from request body' };
    res.write(envelope({ error: err }));
    res.end();
    return;
  }
  // 解码质量太差说明对齐错了：转发垃圾只会让上游报参数错误，不如明确失败。
  if (lastDecodeInfo && lastDecodeInfo.printable < 0.5) {
    log({ kind: 'decode-bad', decode: lastDecodeInfo, bytes: rawBody ? rawBody.length : 0 });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(envelope({ error: { code: 'proxy_error', message: `request body decode failed (printable=${lastDecodeInfo.printable}, via ${lastDecodeInfo.how})` } }));
    res.end();
    return;
  }
  // Qoder uploads attachments to its OSS and passes pre-signed URLs in chat_context.imageUrls.
  const imgMatch = /"imageUrls"\s*:\s*\[([^\]]*)\]/.exec(decodedText || '');
  const imageUrls = imgMatch
    ? [...imgMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/'))
    : [];
  if (imageUrls.length) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role !== 'user') continue;
      // content 可能已经是 parts 数组（图片来自 messages[].contents），此时直接追加。
      const parts = Array.isArray(messages[i].content)
        ? messages[i].content.slice()
        : [{ type: 'text', text: messages[i].content || '' }];
      const already = new Set(parts.filter((p) => p.type === 'image_url').map((p) => p.image_url && p.image_url.url));
      for (const u of imageUrls) {
        if (!already.has(u)) parts.push({ type: 'image_url', image_url: { url: u } });
      }
      messages[i].content = parts;
      break;
    }
  }

  const effortMatch = /"reasoning_effort"\s*:\s*"([^"]+)"/.exec(decodedText || '');
  const payloadObj = { model: up.model, messages, stream: true };

  // Forward the tool definitions Qoder ships with the request (OpenAI format).
  const tools = extractJsonValue(decodedText || '', 'tools');
  const forwarded = Array.isArray(tools) ? tools.slice() : [];
  // Qoder hides write/bash tools on read-only turns; the model still sees them in the
  // system prompt, so calls fail as "tool not available". Top up the list so the model
  // can actually invoke them. Configurable via injectTools (default on).
  // RepoWiki 自带 7 个检索工具（list_dir/read_file/grep_code/search_file/
  // search_codebase/recommend_file/search_symbol），且要求模型必须先用 search_codebase。
  // 注入 Write/Bash 等额外工具会干扰它，导致目录生成失败（DIRECTORY_FAILED）。
  const isWikiTaskLocal = /"session_type"\s*:\s*"wiki"/.test(decodedText || '');
  if (cfg.injectTools !== false && !isWikiTaskLocal) {
    const extras = loadExtraTools();
    const have = new Set(forwarded.map((t) => t && t.function && t.function.name));
    for (const t of extras) {
      if (t && t.function && !have.has(t.function.name)) forwarded.push(t);
    }
  }
  if (forwarded.length) {
    if (!cfg.opencode || cfg.opencode.patchReadDesc !== false) {
      if (patchReadToolDesc(forwarded)) log({ kind: 'read-desc-patched', tools: forwarded.length });
    }
    payloadObj.tools = forwarded;
  }
  const toolChoice = extractJsonValue(decodedText || '', 'tool_choice');
  if (toolChoice) payloadObj.tool_choice = toolChoice;

  const effort = (effortMatch && effortMatch[1]) || up.reasoningEffort;
  if (effort) payloadObj.reasoning_effort = effort;
  if (up.maxTokens) payloadObj.max_tokens = up.maxTokens;
  if (typeof up.temperature === 'number') payloadObj.temperature = up.temperature;
  if (typeof up.topP === 'number') payloadObj.top_p = up.topP;
  if (typeof up.parallelToolCalls === 'boolean') payloadObj.parallel_tool_calls = up.parallelToolCalls;
  if (up.extra && typeof up.extra === 'object') Object.assign(payloadObj, up.extra);

  const payload = JSON.stringify(payloadObj);
  const target = new URL(up.baseUrl.replace(/\/$/, '') + '/chat/completions');
  const transport = target.protocol === 'http:' ? http : https;
  // 直连上游偶发网络抖动（国内到 Cloudflare 的连接重置；实测 error.message 可能为空，
  // 形似 autoSelectFamily 汇总的 AggregateError，错误详情要看 e.errors）。瞬时错误且
  // 尚未收到响应头时自动重发，最多 3 次；一旦开始回传响应（流式）绝不重试，避免重复输出。
  const MAX_UPSTREAM_ATTEMPTS = 3;
  // 上游空闲超时：连接还 ESTABLISHED 但长时间收不到任何字节（上游 / Clash 隧道被静默掐断，
  // 没发 FIN/RST，TCP keepalive 要 2 小时才发现）——实测就是这样让 IDE 卡在"出字一半不出"。
  // 60s 无数据即视为死连接：还没回响应头就重试，已回了一半就明确报"回复中断"。
  const UPSTREAM_IDLE_TIMEOUT_MS = 60000;
  const isTransientUpstreamError = (e) => {
    const s = String(e && e.message) + ' ' + String(e && e.code) + ' ' + String(e && e.name);
    if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|socket hang up|AggregateError|idle timeout/i.test(s)) return true;
    return Array.isArray(e && e.errors) && e.errors.length > 0;
  };
  const upstreamReqOpts = {
    host: target.hostname, port: target.port || (target.protocol === 'http:' ? 80 : 443),
    path: target.pathname + target.search,
    method: 'POST',
    // 关键：挂上 UpstreamAgent，聊天请求才会跟着 auto 探测的出站通道走
    // （Clash 开着走 Clash CONNECT 隧道，没开直连 + 瞬时错误重试）。
    // 原实现漏了这一行，上游请求恒走默认 globalAgent 直连，
    // upstreamProxy 配了也不生效——直连 opencode.ai 不通的时段 IDE 必失败。
    agent,
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + upstreamToken(up.apiKey),
      accept: 'text/event-stream',
      // 让上游知道请求从哪来。Qoder 原始请求带着 user-agent / cosy-version /
      // x-request-id，我们以前一个都没转发，网关那边看起来就像"某个匿名脚本"。
      // 只转发与"来源"有关、不含机器标识与令牌的字段：
      //   user-agent     原样转发（Qoder 的 Go 客户端发的是 Go-http-client/1.1）
      //   x-qoder-client 明确标注来自 Qoder IDE（user-agent 太通用，看不出产品）
      //   x-qoder-version Qoder 版本（取自 cosy-version）
      //   x-qoder-proxy  标记经过了本项目代理，便于网关侧区分直连与代理流量
      //   x-request-id   链路关联（Qoder 自己生成的请求 id）
      // 刻意不转发：authorization/cookie（Qoder 凭据）、cosy-machineid / -machinecode /
      // -machinetoken / -user（机器与用户标识）、cosy-clientip。这些属于隐私/安全边界，
      // 不该因为走了代理就泄漏给第三方网关。
      'user-agent': String(req.headers['user-agent'] || 'qoder-byok-proxy'),
      'x-qoder-client': 'Qoder-IDE',
      'x-qoder-proxy': 'byok',
      ...(req.headers['cosy-version'] ? { 'x-qoder-version': String(req.headers['cosy-version']) } : {}),
      ...(req.headers['x-request-id'] ? { 'x-request-id': String(req.headers['x-request-id']) } : {}),
      // OpenCode Go 需要 x-opencode-session + 专属 UA（覆盖上面的默认 UA）
      ...opencodeExtraHeaders(up, cfg),
      // 通用自定义头：config.json upstream.extraHeaders 里的键值对原样合并，
      // 优先级最高，可覆盖上面的一切（给任意需要自定义头的上游留的口子）。
      ...(up.extraHeaders && typeof up.extraHeaders === 'object'
        ? Object.fromEntries(Object.entries(up.extraHeaders).map(([k, v]) => [String(k), String(v)]))
        : {}),
    },
  };
  let wroteBody = false; // 已向客户端写过正文字节，重试会重复输出
  // 响应处理提成独立函数，重试时新请求直接复用
  const onUpstreamRes = (upRes, attempt) => {
    const status = upRes.statusCode || 0;
    if (status >= 400) {
      // 上游用 JSON 报错时没有 data: 行，原样转发会让客户端收到空流（界面显示 llm_return_empty）。
      let errBody = '';
      upRes.on('data', (c) => { errBody += c.toString('utf8'); });
      upRes.on('end', () => {
        // opencode.ai 的 inference 网关偶发 429 "service is overloaded"：请求根本没送到模型，
        // 属于瞬时过载而非用户配额耗尽。此时客户端一个字节都还没收到，短暂退避后重发，
        // IDE 端无感，避免把一次抖动直接弹成"上游限流，稍后重试"。
        if (status === 429 && attempt < MAX_UPSTREAM_ATTEMPTS && (!res.headersSent || !wroteBody)) {
          log({ kind: 'custom-serve-retry', attempt, code: 'rate_limited', status });
          setTimeout(() => sendUpstream(attempt + 1), 800 * attempt);
          return;
        }
        if (!res.headersSent) res.writeHead(200, {
          'content-type': 'text/event-stream;charset=UTF-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const mapped = mapUpstreamError(status, errBody);
        log({ kind: 'upstream-error', status, code: mapped.code, message: mapped.message, body: errBody.slice(0, 600) });
        res.write(envelope({ error: mapped }));
        emitVisibleFailure(res, mapped.message);
        res.end();
      });
      return;
    }
    if (!res.headersSent) res.writeHead(200, {
      'content-type': 'text/event-stream;charset=UTF-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    let buffer = '';
    let emittedChars = 0;      // 真正转发给客户端的内容量，0 = 上游给了空响应
    let sawFinish = false;     // 上游有没有给出 finish_reason（缺了就是半截断流）
    let finishReason = null;   // finish_reason 的具体值（stop/length/tool_calls…）
    // 每个 tool_call 累积的 arguments 字符串（流式分片拼接），流结束时统一校验完整性。
    // 观测措施 A：空参/残参失败（command is required 等）疑似上游中途截断参数流，
    // 先只记录不干预，观察一段时间评估重试与 token 开支后再决定是否丢弃/重试。
    const pendingCalls = new Map(); // index → {id, name, args} 完整 tool_call 缓冲
    // 必须用 StringDecoder 而不是 chunk.toString()：一个中文字符是 3 字节，
    // 被 TCP 分片切在两个 chunk 之间时，逐块 toString 会在边界产出替换字符 U+FFFD，
    // 然后被原样转发给 Qoder —— 表现为中文回复里偶发方块。StringDecoder 会
    // 把不完整的尾字节留到下一块再拼。这块风险只在中文/emoji 且发生分片时出现，
    // 靠普通测试抓不到，所以按代码事实直接修。
    const decoder = new StringDecoder('utf8');
    upRes.on('data', (chunk) => {
      buffer += decoder.write(chunk);
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const event = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const line = event.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let obj;
        try { obj = JSON.parse(data); } catch { continue; }
        normalizeChunk(obj);
        // 统计真正发出去的内容量。上游"200 但空流 / 非 JSON / choices 为空"时
        // 这里会一直是 0 —— 那种情况 Qoder 界面上什么都不显示，必须补一条可见提示。
        const d0 = obj && obj.choices && obj.choices[0] && obj.choices[0].delta;
        if (d0 && typeof d0.content === 'string') emittedChars += d0.content.length;
        const fr = obj && obj.choices && obj.choices[0] && obj.choices[0].finish_reason;
        if (fr) { sawFinish = true; finishReason = fr; }
        // 方案2：tool_call 增量不再边收边转发，先缓冲完整参数再校验。
        // 上游半途掐掉参数流时（finish 照给），残缺 JSON 到了客户端会变成
        // INVALID_PARAMETER 空参失败，且模型下轮原样重发形成失败循环。
        // 缓冲后流结束统一校验：完整才转发，残缺整条丢弃。
        const tcs = d0 && d0.tool_calls;
        if (Array.isArray(tcs)) {
          for (const tc of tcs) {
            const key = tc && tc.index != null ? tc.index : 0;
            if (!pendingCalls.has(key)) pendingCalls.set(key, { id: tc.id, name: '', args: '' });
            const slot = pendingCalls.get(key);
            if (tc.id) slot.id = tc.id;
            if (tc.function && tc.function.name) slot.name += String(tc.function.name);
            if (tc.function && tc.function.arguments) slot.args += String(tc.function.arguments);
          }
        }
        // 只透传文本部分（tool_calls 字段剥离，改由流结束后按校验结果补发）
        if (d0) {
          const clean = { ...obj, choices: [{ ...obj.choices[0], delta: { ...d0 } }] };
          delete clean.choices[0].delta.tool_calls;
          if (clean.choices[0].finish_reason) clean.choices[0].finish_reason = null; // finish 校验后统一补
          wroteBody = true;
          for (const piece of splitLargeChunk(clean)) res.write(envelope(piece));
        }
      }
    });
    upRes.on('end', () => {
      buffer += decoder.end();
      // 上游回了 200 却一个字节有效内容都没有：Qoder 不会自己报错，界面永远空白。
      // 对抗测试实测：空流 / 非 JSON / choices 为空 三种都会命中。
      // 纯工具调用流没有文本，emittedChars 为 0 是正常的；
      // 把缓冲中的 tool_call 参数量一并计入，避免误报"空响应"横幅
      let bufferedChars = 0;
      for (const slot of pendingCalls.values()) bufferedChars += slot.args.length;
      if (emittedChars + bufferedChars === 0) {
        log({ kind: 'empty-upstream-response', status });
        emitVisibleFailure(res, `上游返回了空响应（HTTP ${status}，没有任何内容）`,'请求已发出，但上游没有返回任何内容。检查上游服务是否正常。');
      } else if (!sawFinish) {
        // 已经吐了半句，上游就"正常"关闭了（没有 finish_reason）。
        // Qoder 不会报错，界面会永远停在这半句上，用户以为模型话说完了。
        log({ kind: 'truncated-upstream-response', status, emittedChars });
        emitVisibleFailure(res, '回复在输出中途断开了（上游正常关闭连接，但没有结束标记）', '这段回复不完整，需要的话请重发一次。');
      }
      // 方案2核心：流结束后统一校验缓冲的 tool_call 参数完整性。
      // 完整 → 按序补发给客户端，再补 finish；残缺 → 丢弃该条 tool_call。
      let brokenArgs = 0;
      const validCalls = [];
      for (const [key, slot] of [...pendingCalls.entries()].sort((a, b) => a[0] - b[0])) {
        let parsed = null;
        try { parsed = JSON.parse(slot.args); } catch {}
        if (parsed && slot.args.trim()) {
          validCalls.push({ key, slot });
        } else brokenArgs += 1;
      }
      if (brokenArgs > 0) {
        // 有残缺参数：不补 finish，直接断流。客户端只看到文本半句话，
        // 不会有残缺 tool_call 触发 INVALID_PARAMETER 失败循环。
        log({ kind: 'truncated-tool-call', route: routed.route, finishReason, emittedChars, toolCalls: pendingCalls.size, brokenArgs, action: 'dropped-no-finish' });
        res.end();
        return;
      }
      if (validCalls.length) {
        // 参数完整（或没有 tool_call）：补发攒好的 tool_call（拆 64KB 小片）+ finish
        for (const { key, slot } of validCalls) {
          emittedChars += slot.args.length;
          res.write(envelope({
            id: 'byok-tc', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'byok',
            choices: [{ index: 0, delta: { tool_calls: [{ index: key, type: 'function', function: { name: slot.name, arguments: slot.args } }] }, finish_reason: null }],
          }));
        }
        const fin = { choices: [{ index: 0, delta: {}, finish_reason: finishReason || 'tool_calls' }] };
        for (const piece of splitLargeChunk(fin)) res.write(envelope(piece));
      } else if (sawFinish) {
        // 纯文本流：补上被扣下的 finish
        const fin = { choices: [{ index: 0, delta: {}, finish_reason: finishReason }] };
        for (const piece of splitLargeChunk(fin)) res.write(envelope(piece));
      }
      log({ kind: 'custom-serve-end', route: routed.route, tools: forwarded.length, emittedChars, sawFinish, finishReason, brokenArgs });
      res.end();
    });
  };
  let currentReq = null; // 当前在途的上游请求，客户端断开时用它做 abort
  let idleRetries = 0;   // 空闲超时触发的重试次数，最多 1 次；用尽后直接断开交回 IDE 报错
  const MAX_IDLE_RETRIES = 1;
  const sendUpstream = (attempt) => {
    const upstreamReq = transport.request(upstreamReqOpts, (upRes) => onUpstreamRes(upRes, attempt));
    currentReq = upstreamReq;
    // 空闲超时：收到任一字节（含 reasoning 流）都会重置；60s 全静默即判死连接。
    upstreamReq.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => {
      log({ kind: 'upstream-idle-timeout', attempt, ms: UPSTREAM_IDLE_TIMEOUT_MS, headersSent: res.headersSent });
      upstreamReq.destroy(new Error('upstream idle timeout'));
    });
    upstreamReq.on('error', (e) => {
      const detail = String((e && e.message) || (e && e.code) || (e && e.name) || e);
      const nested = (e && Array.isArray(e.errors)) ? e.errors.map((x) => x.code || x.message).filter(Boolean).join(',') : '';
      log({ kind: 'custom-serve-error', attempt, message: String((e && e.message) || ''), code: String((e && e.code) || (e && e.name) || ''), nested: nested || undefined });
      // 客户端自己已经断开（IDE 里点了停止 / 重发）→ 不必重试也不必回写
      if (res.destroyed || res.writableEnded) return;
      // 走代理时连接被掐 → 立即降级直连，下一次重试读到的就是直连。
      // ECONNREFUSED=代理进程没了；TLS 握手前断开=代理活着但上游节点坏。
      const errSig = `${e && e.code || ''} ${e && e.message || ''}`;
      if (UPSTREAM_PROXY && /ECONNREFUSED|before secure TLS connection/i.test(errSig)) dropOutboundProxy(errSig.trim());
      // 空闲超时单独处理：只重试一次；用尽后不伪造 assistant 文本，直接断开这条流，
      // 让 IDE 走它自己的错误/重试流程（与真实上游断流观感一致）。
      if (/idle timeout/i.test(detail)) {
        if (!res.headersSent && idleRetries < MAX_IDLE_RETRIES) {
          idleRetries++;
          log({ kind: 'custom-serve-retry', attempt, code: detail });
          setTimeout(() => sendUpstream(attempt + 1), 300);
          return;
        }
        log({ kind: 'upstream-idle-giveup', attempt, headersSent: res.headersSent });
        res.destroy();
        return;
      }
      // 尚未收到响应头 + 瞬时网络错误 → 短间隔重发，IDE 端无感。
      // 已回 200 头但还没写过正文时，只对立即断流重试；超时说明上游慢/死，重试只会多等一轮。
      const immediateDrop = /ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|before secure TLS/i.test(errSig);
      const canRetry = res.headersSent ? (!wroteBody && immediateDrop) : isTransientUpstreamError(e);
      if (attempt < MAX_UPSTREAM_ATTEMPTS && canRetry) {
        log({ kind: 'custom-serve-retry', attempt, code: detail, afterHeaders: res.headersSent || undefined });
        setTimeout(() => sendUpstream(attempt + 1), 300 * attempt);
        return;
      }
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(envelope({ error: { code: 'upstream_error', message: detail } }));
      emitVisibleFailure(res, `无法连接上游 ${up.target || ''}：${detail}`);
      res.end();
    });
    upstreamReq.end(payload);
  };
  // 客户端中途断开（停止/重发/关窗口）→ 立刻掐掉上游请求，避免僵尸请求继续占并发
  res.on('close', () => {
    if (!res.writableEnded && currentReq && !currentReq.destroyed) {
      log({ kind: 'client-abort-upstream' });
      currentReq.destroy();
    }
  });
  sendUpstream(1);
}


let seq = 0;
// 日志尺寸上限：超过就把整份挪成 proxy.log.1（旧 .1 先删），日志占用封顶两份。
const LOG_MAX_BYTES = 10 * 1024 * 1024;
// 批量落盘：原来每条日志都 statSync + appendFileSync（Windows 上每次开/关句柄），
// 请求高峰期持续占事件循环。改为攒内存缓冲、250ms 写一批；退出前补刷。
let logBuf = '';
let logTimer = null;
function flushLog() {
  if (logTimer) { clearTimeout(logTimer); logTimer = null; }
  if (!logBuf) return;
  const chunk = logBuf;
  logBuf = '';
  try {
    try {
      if (fs.statSync(LOG).size > LOG_MAX_BYTES) {
        try { fs.unlinkSync(LOG + '.1'); } catch { /* 没有旧档就直接挪 */ }
        fs.renameSync(LOG, LOG + '.1');
      }
    } catch { /* 文件还没建，忽略 */ }
    fs.appendFileSync(LOG, chunk);
  } catch { /* 磁盘满/被锁时丢一批日志，不影响请求 */ }
}
process.on('exit', flushLog);
function log(entry) {
  entry.at = new Date().toISOString();
  entry.id = (++seq).toString(36);
  logBuf += JSON.stringify(entry) + '\n';
  if (!logTimer) logTimer = setTimeout(flushLog, 250);
  return entry.id;
}

// HTTPS agent used for outbound requests made by the proxy itself.
// When UPSTREAM_PROXY is configured (e.g. the account-switcher on 9940) traffic is
// tunnelled through it; otherwise we connect directly — chaining to a proxy that is
// not running used to fail every request with ECONNREFUSED.
//
// keepAlive 开着的理由：Qoder 每分钟会发若干后台请求（遥测、模型列表、更新检查），
// 每个都重开 TLS 既慢又占 CPU。之前是 keepAlive:false，配合"把上游的 connection: close
// 原样转给客户端"，导致连客户端那一侧也无法复用连接。上限给保守值，避免压垮源站。
class UpstreamAgent extends https.Agent {
  constructor(opts = {}) {
    super({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 8, ...opts });
  }
  createConnection(options, cb) {
    if (!UPSTREAM_PROXY) {
      const sock = tls.connect({ host: options.host, port: options.port || 443, servername: options.host, rejectUnauthorized: false });
      sock.once('secureConnect', () => cb(null, sock));
      sock.once('error', (e) => cb(e));
      return;
    }
    const target = `${options.host}:${options.port || 443}`;
    const connectReq = http.request({
      host: UPSTREAM_PROXY.host, port: UPSTREAM_PROXY.port, method: 'CONNECT', path: target,
      headers: { Host: target },
    });
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { cb(new Error('upstream CONNECT ' + res.statusCode)); socket.destroy(); return; }
      const tlsSock = tls.connect({ socket, servername: options.host, rejectUnauthorized: false });
      tlsSock.once('secureConnect', () => cb(null, tlsSock));
      tlsSock.once('error', (e) => cb(e));
    });
    connectReq.on('error', (e) => cb(e));
    connectReq.end();
  }
}
const agent = new UpstreamAgent();

// Qoder fires several internal tasks on the same endpoint (memory extraction, title
// generation, ...). Their model_config is empty and Qoder expects its own backend to
// answer them; serving them with our upstream model breaks the flow (the real user
// question never reaches the model). Detect and tunnel those instead.
function isInternalTask(text) {
  if (!text) return false;
  // RepoWiki 的 model_config 也是空的（不指定模型，走默认 auto），会被下面
  // 「空 model_config 即内部任务」误判。wiki 是真任务，先排除。
  if (cfgServeWiki() && /"session_type"\s*:\s*"wiki"/.test(text)) return false;
  // Distinctive prompts for Qoder's background tasks (survive a partially garbled decode).
  if (/You are the agent's memory system/i.test(text)) return true;
  if (/start extracting memories|extracting memories from/i.test(text)) return true;
  if (/You extract experience lessons/i.test(text)) return true;
  if (/"task_id":"(memory_generation|title_generation|summary|rename|naming|commit_message)/i.test(text)) return true;
  if (/"model_config":\{"key":"","display_name":""/.test(text)) return true;
  return false;
}

// CN 版（gateway.qoder.com.cn）的聊天请求不在头部带 x-model-source/x-model-key，
// 模型信息放在请求体的 model_config 里（key/url/api_key/source）。头部识别不到时
// 按请求体再判一次，否则自定义模型请求会被原样转给官方服务器，由服务端去生成
// 「自定义模型池」失败（Failed to generate custom pool）。
function customModelInBody(cfg, decoded) {
  if (!decoded || !/"model_config"/.test(decoded)) return '';
  let mc = null;
  try { mc = extractJsonValue(decoded, 'model_config'); } catch { /* ignore */ }
  if (!mc || typeof mc !== 'object') return '';
  const src = String(mc.source || '').toLowerCase();
  if (src && (cfg.customSourceValues || []).includes(src)) return 'source=' + src;
  const rid = String(cfg.recordId || 'model_mocktest');
  if (mc.key && String(mc.key) === rid) return 'key=' + mc.key;
  const norm = (u) => {
    try { const x = new URL(String(u)); return x.host + x.pathname.replace(/\/+$/, ''); } catch { return ''; }
  };
  const want = new Set();
  if (cfg.upstream && cfg.upstream.baseUrl) want.add(norm(cfg.upstream.baseUrl));
  for (const p of Object.values(cfg.profiles || {})) if (p && p.baseUrl) want.add(norm(p.baseUrl));
  if (mc.url && want.has(norm(mc.url))) return 'url=' + mc.url;
  return '';
}

function forward(req, res, bodyChunks) {
  const host = (req.headers.host || '').split(':')[0];
  const headers = { ...req.headers };
  const body = Buffer.concat(bodyChunks);
  if (body.length) headers['content-length'] = String(body.length);
  // 逐跳头必须剥掉，不能原样转给上游：
  //  - transfer-encoding: 我们在上面已经把 body 完整缓冲并按长度发送，若还带着
  //    chunked，头部会同时出现 transfer-encoding 和 content-length（违反 RFC 7230，
  //    部分服务器直接回 400）。
  //  - connection / keep-alive: 连接复用由 Node 的 agent 决定。原样转发会把客户端的
  //    "close" 传染给上游（反之亦然），实测表现为响应头一路 close、连接无法复用。
  delete headers['transfer-encoding'];
  delete headers['connection'];
  delete headers['keep-alive'];
  delete headers['proxy-connection'];

  const modelSource = String(req.headers['x-model-source'] || '').toLowerCase();
  const modelKey = String(req.headers['x-model-key'] || '');
  const isChat = /agent_chat_generation/i.test(req.url || '');
  const cfg = loadConfig();
  // RepoWiki 生成走的就是同一个 agent_chat_generation，但头部是 x-model-key=auto /
  // x-model-source=system，所以不会被当成 custom。它的请求体里 session_type="wiki"、
  // task_id="deepwiki_generate"，据此识别并接管，让 wiki 也能用自定义模型。
  if (isChat) {
    let decoded = null;
    try { decoded = decodeQoderBody(body); } catch { decoded = null; }
    const wikiBody = !!decoded && /"session_type"\s*:\s*"wiki"/.test(decoded);
    // RepoWiki 接管开关：关掉时，wiki 任务一律不接管（走官方），
    // 避免失败重试时白耗上游额度。
    if (wikiBody && !cfgServeWiki()) {
      log({ kind: 'wiki-skip-by-switch', url: req.url });
      // fall through to the plain tunnel below
    } else {
      const isWikiTask = wikiBody;
      const bodyCustom = customModelInBody(cfg, decoded);
      if (bodyCustom) log({ kind: 'custom-serve-detect', why: bodyCustom, url: req.url });
      const isCustom = cfg.serveCustomModels &&
        (cfg.customSourceValues.includes(modelSource) || /custom/i.test(modelKey) || bodyCustom || isWikiTask);
      if ((isCustom || isWikiTask) && cfg.serveCustomModels) {
        if (isInternalTask(decoded)) {
          log({ kind: 'internal-task-passthrough', url: req.url, task: (/"task_id":"([^"]*)"/.exec(decoded) || [])[1] || '' });
          // fall through to the plain tunnel below
        } else {
          serveCustomModel(req, res, decoded, cfg, body);
          return;
        }
      }
    }
  }

  const id = log({ kind: 'request', host, method: req.method, url: req.url, bodyLength: body.length });

  // 超时分两段：等响应头 8s（比 IDE 自己的 10s 超时短，坏连接能在 IDE 放弃前重试），
  // 收到响应头后放宽到 60s。未收到响应头时对瞬时错误重试 1 次。
  const FORWARD_HEAD_TIMEOUT_MS = 8000;
  const FORWARD_BODY_IDLE_TIMEOUT_MS = 60000;
  const MAX_FORWARD_RETRIES = 1;
  let forwardRetries = 0;
  let currentReq = null;
  const sendForward = (attempt) => {
    const proxyReq = https.request({
      host, port: 443, path: req.url, method: req.method, headers, agent,
    }, (upRes) => {
      proxyReq.setTimeout(FORWARD_BODY_IDLE_TIMEOUT_MS, () => {
        log({ kind: 'forward-idle-timeout', id, attempt, stage: 'body' });
        proxyReq.destroy(new Error('upstream idle timeout'));
      });
      // 响应方向同样剥掉逐跳头：上游回的 connection/keep-alive 只描述"它和我们的连接"，
      // 原样转给客户端会让客户端也断开（实测表现为 IDE 侧每请求重建连接）。
      // transfer-encoding 保留，让下游分帧与上游一致。
      const outHeaders = { ...upRes.headers };
      delete outHeaders['connection'];
      delete outHeaders['keep-alive'];
      delete outHeaders['proxy-connection'];
      res.writeHead(upRes.statusCode, outHeaders);
      upRes.pipe(res);
    });
    currentReq = proxyReq;
    proxyReq.setTimeout(FORWARD_HEAD_TIMEOUT_MS, () => {
      log({ kind: 'forward-idle-timeout', id, attempt, stage: 'header' });
      proxyReq.destroy(new Error('upstream idle timeout'));
    });
    proxyReq.on('error', (e) => {
      if (res.destroyed || res.writableEnded) return;
      const detail = String((e && e.message) || e.code || e);
      const retryable = /idle timeout|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|before secure TLS/i.test(detail);
      if (!res.headersSent && forwardRetries < MAX_FORWARD_RETRIES && retryable) {
        forwardRetries++;
        log({ kind: 'forward-retry', id, attempt, code: detail });
        setTimeout(() => sendForward(attempt + 1), 300);
        return;
      }
      log({ kind: 'error', id, message: detail });
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('proxy error: ' + detail);
    });
    proxyReq.end(body);
  };
  // 客户端已断开（IDE 超时/取消）：立刻掐掉上游请求，否则僵尸请求占满 maxSockets
  res.on('close', () => {
    if (!res.writableEnded && currentReq && !currentReq.destroyed) {
      log({ kind: 'client-abort-upstream', id, headersSent: res.headersSent });
      currentReq.destroy();
    }
  });
  sendForward(1);
}

// sink 主机的证书上下文：每主机一张 leaf（复用同一个 CA），懒加载后缓存
const sinkContexts = new Map();
function sinkContextFor(host) {
  if (sinkContexts.has(host)) return sinkContexts.get(host);
  let ctx = null;
  try {
    const r = require('./certs').ensureHostCert(DIR, host);
    if (r.ok) {
      ctx = tls.createSecureContext({ key: fs.readFileSync(r.keyPath), cert: fs.readFileSync(r.crtPath) });
    } else {
      log({ kind: 'sink-cert-error', host, error: r.error });
    }
  } catch (e) {
    log({ kind: 'sink-cert-error', host, error: e.message });
  }
  sinkContexts.set(host, ctx);
  return ctx;
}

// 静默应答：不解析 body、不连上游，直接 204。日志按分钟汇总，避免风暴把日志打满。
let sinkHits = 0;
let sinkLogAt = 0;
function serveSink(req, res, host) {
  req.resume();
  sinkHits++;
  const now = Date.now();
  if (now - sinkLogAt > 60000) {
    log({ kind: 'sink', host, hits: sinkHits, sample: String(req.url || '').slice(0, 120) });
    sinkHits = 0;
    sinkLogAt = now;
  }
  res.writeHead(204, { 'content-length': '0' });
  res.end();
}

// 隧道日志按分钟汇总：每个 CONNECT 一条会在风暴时把日志打满
// （实测 default.exp-tas.com 无退避重连，17 分钟攒了 10 万条 / 10MB）。
const tunnelHits = new Map();
let tunnelLogAt = 0;
function logTunnel(host, port) {
  const k = `${host}:${port}`;
  tunnelHits.set(k, (tunnelHits.get(k) || 0) + 1);
  const now = Date.now();
  if (now - tunnelLogAt < 60000) return;
  tunnelLogAt = now;
  const hits = {};
  for (const [hk, n] of tunnelHits) hits[hk] = n;
  tunnelHits.clear();
  log({ kind: 'tunnel', hits });
}

const mitmServer = https.createServer({
  key,
  cert,
  SNICallback: (servername, cb) => {
    const h = String(servername || '').toLowerCase();
    if (sinkHostsNow().has(h)) return cb(null, sinkContextFor(h));
    cb(null, secureContext);
  },
}, (req, res) => {
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  if (sinkHostsNow().has(host)) { serveSink(req, res, host); return; }
  const chunks = [];
  let size = 0;
  req.on('data', (c) => { if (size < 4 * 1024 * 1024) { chunks.push(c); size += c.length; } });
  req.on('end', () => forward(req, res, chunks));
});
// 启动时预签 sink 证书，避免第一次握手时 spawnSync(openssl) 卡住事件循环
for (const h of sinkHostsNow()) sinkContextFor(h);

const server = http.createServer((req, res) => {
  // Small status API used by the admin page and by the IDE live-model patch.
  if (req.method === 'GET' && (req.url === '/state' || req.url === '/api/state')) {
    const cfg = loadConfig();
    const up = (cfg && cfg.upstream) || {};
    // 能力字段来自 sqlite 模型记录（sync-model.js 写入）；IDE 轮询器据此热同步，
    // 控制台切上游（自动 sync）后 3s 内生效，无需重启 IDE。
    const recs = readModelRecord();
    // 读库失败拒答，防 IDE 写回归零字段
    if (!recs) {
      res.writeHead(503, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end('null');
      return;
    }
    // active 记录 id 与 admin.js activeRecordId / sync-model slug 规则一致
    const baseId = (cfg && cfg.recordId) || 'model_mocktest';
    const ap = cfg && cfg.activeProfile;
    const rid = (ap && cfg.profiles && cfg.profiles[ap])
      ? `${baseId}_${String(ap).replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'profile'}`
      : baseId;
    const rec = recs.find((x) => x && x.id === rid) || null;
    // 缺当前记录也拒答，避免下发 0 值
    if (!rec) {
      res.writeHead(503, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end('null');
      return;
    }
    // 版本号=全表内容哈希（基于脱敏后的记录，IDE 写回不含 apiKey 也不会引发假变更）；
    // IDE 轮询器见版本变化即拉 records 重载列表，自己写回内容不变 → 不会循环重载。
    const pubRecs = Array.isArray(recs)
      ? recs.map((r) => { const { apiKey, ...rest } = r || {}; return rest; })
      : [];
    const recJson = JSON.stringify(pubRecs);
    const hasRecords = Array.isArray(recs) && recs.length > 0;
    let h = 5381;
    for (let i = 0; i < recJson.length; i++) h = ((h * 33) ^ recJson.charCodeAt(i)) >>> 0;
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({
      ok: true,
      model: up.model || '',
      displayName: up.displayName || up.model || '',
      recordId: rid,
      baseUrl: up.baseUrl || '',
      reasoningEffort: up.reasoningEffort || null,
      maxTokens: up.maxTokens || null,
      upstreamHost: (() => { try { return new URL(up.baseUrl).host; } catch { return ''; } })(),
      is_vl: !!(rec && rec.is_vl),
      is_reasoning: !!(rec && rec.is_reasoning),
      max_input_tokens: (rec && rec.max_input_tokens) || 0,
      max_output_tokens: (rec && rec.max_output_tokens) || 0,
      thinkingConfig: (rec && rec.thinkingConfig) || null,
      // 空记录时版本必须置空：IDE 轮询器见非空版本就会把 records 写回 storage，
      // 若 DB 瞬时锁冲突读到 null，空列表会被广播并被 IDE 写回，模型全丢
      recordsVersion: hasRecords ? `v${h}-${recJson.length}` : '',
      records: pubRecs,
    }));
    return;
  }
  res.writeHead(400, { 'content-type': 'text/plain' });
  res.end('this proxy expects CONNECT');
});

server.on('connect', (req, clientSocket, head) => {
  const [rawHost, portStr] = (req.url || '').split(':');
  const host = String(rawHost || '').toLowerCase();
  const port = Number(portStr || 443);
  clientSocket.on('error', () => {});
  const mitmSet = mitmHostsNow();
  const sinkSet = sinkHostsNow();

  if (!mitmSet.has(host) && !sinkSet.has(host)) {
    logTunnel(host, port);
    // transparent tunnel; optionally chained through UPSTREAM_PROXY
    if (!UPSTREAM_PROXY) {
      const up = net.connect(port, host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) up.write(head);
      });
      up.on('data', (d) => clientSocket.write(d));
      clientSocket.on('data', (d) => up.write(d));
      up.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => up.destroy());
      return;
    }
    const up = net.connect(UPSTREAM_PROXY.port, UPSTREAM_PROXY.host, () => {
      up.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
    });
    let established = false;
    up.on('error', (e) => {
      // 本地代理失联（Clash 被关）：降级直连并直接重连一次，IDE 端这条隧道无感
      if (!established && /ECONNREFUSED/.test(String(e && e.code))) {
        dropOutboundProxy('tunnel-econnrefused');
        clientSocket.destroy();
        return;
      }
      clientSocket.destroy();
    });
    up.on('data', (chunk) => {
      if (!established) {
        const marker = chunk.indexOf('\r\n\r\n');
        if (marker < 0) return;
        established = true;
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const rest = chunk.subarray(marker + 4);
        if (rest.length) clientSocket.write(rest);
        return;
      }
      clientSocket.write(chunk);
    });
    clientSocket.on('data', (d) => up.write(d));
    clientSocket.on('error', () => up.destroy());
    return;
  }

  clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  if (head && head.length) clientSocket.unshift(head);
  // Let the https server perform the TLS handshake on the raw socket.
  mitmServer.emit('connection', clientSocket);
});

server.listen(PORT, '127.0.0.1', () => {
  const _chain = UPSTREAM_PROXY_FIXED
    ? `${UPSTREAM_PROXY_FIXED.host}:${UPSTREAM_PROXY_FIXED.port}`
    : (UPSTREAM_PROXY_FORCED_DIRECT ? 'direct'
      : `auto(${UPSTREAM_PROXY ? `${UPSTREAM_PROXY.host}:${UPSTREAM_PROXY.port}` : 'direct, probing'})`);
  log({ kind: 'listening', port: PORT, upstream: _chain, mitm: [...MITM_HOSTS] });
  console.log(`proxy listening on 127.0.0.1:${PORT} -> ${_chain}`);
});
