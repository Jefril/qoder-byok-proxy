#!/usr/bin/env node
/**
 * OpenCode Go → Qoder Desktop 本机代理
 *
 * 作用：Qoder Desktop 的自定义模型（BYOK）无法配置自定义 HTTP Header，
 * 而 OpenCode Go 要求每个请求携带稳定的 x-opencode-session 头。
 * 本代理监听本机端口，注入所需请求头后转发给 OpenCode Go API。
 * 与 IDE 用的 qoder-byok-proxy（proxy.js，MITM 私有协议）互补：
 *   IDE   → 8788 (MITM Qoder 私有协议，改写后转发上游)
 *   Desktop → 8787 (本代理，标准 OpenAI 协议直通，仅注入会话头)
 *
 * API Key：默认复用同目录 config.json 的 upstream.apiKey（上游须为 opencode.ai），
 *          也可用环境变量 OPENCODE_API_KEY 覆盖。
 * 用法：   node opencode-go-proxy.mjs   （由 start.sh 统一启停）
 *          可选：PORT=8787 OPENCODE_SESSION_ID=ses_自定义稳定ID
 *
 * Qoder Desktop 配置（设置 → 模型 → 添加模型 → 自定义 → OpenAI Compatible）：
 *   Base URL: http://127.0.0.1:8787/v1
 *   API Key: 随便填（如 local，代理会用真实 Key 覆盖）
 *   Model ID: 纯 ID，如 kimi-k3（不带 opencode-go/ 前缀）
 */

import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { randomUUID, createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import fs from "node:fs";
import pathmod from "node:path";
import { fileURLToPath } from "node:url";

// ESM 没有 __dirname，自己算（项目内其他 JS 是 CJS，直接有）
const __dirname = pathmod.dirname(fileURLToPath(import.meta.url));

const UPSTREAM_HOST = "opencode.ai";
const PORT = Number(process.env.PORT || 8787);
const HOST = "127.0.0.1";
// 60s 无任何字节判死：上游隧道会无 FIN/RST 静默掐断，不设超时客户端永远挂起
const UPSTREAM_IDLE_TIMEOUT_MS = 60 * 1000;

const CONFIG_PATH = pathmod.join(__dirname, "config.json");
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")); } catch { return {}; }
}

// API Key 来源（每次请求时读取，改 config.json 即时生效）：
//   1. 环境变量 OPENCODE_API_KEY
//   2. config.json 的 upstream.apiKey（activeProfile 正指向 opencode.ai 时）
//   3. config.json 的 profiles 里任意 baseUrl 为 opencode.ai 的 profile
//      （IDE 切到别的上游时，Desktop 仍能拿到 OpenCode 的 Key，互不影响）
function loadApiKey(cfg) {
  if (process.env.OPENCODE_API_KEY) return process.env.OPENCODE_API_KEY;
  if (!cfg) cfg = loadConfig();
  const isOC = (u) => {
    try {
      const h = new URL(u.baseUrl).hostname;
      return Boolean(u.apiKey) && (h === "opencode.ai" || h.endsWith(".opencode.ai"));
    } catch { return false; }
  };
  if (isOC(cfg.upstream || {})) return cfg.upstream.apiKey;
  for (const p of Object.values(cfg.profiles || {})) {
    if (isOC(p)) return p.apiKey;
  }
  return null;
}

// 固定会话 ID（兜底）：优先环境变量；否则读写项目目录下的 .opencode-session 文件。
// 仍然保留，是为了在请求体解析失败、或用户显式要求固定会话时有个稳定值。
const SESSION_FILE = pathmod.join(__dirname, ".opencode-session");
const FALLBACK_SESSION = (() => {
  const fromEnv = String(process.env.OPENCODE_SESSION_ID || "").trim();
  if (fromEnv) return fromEnv;
  try {
    const saved = fs.readFileSync(SESSION_FILE, "utf8").trim();
    if (/^ses_[A-Za-z0-9_-]{8,}$/.test(saved)) return saved;
  } catch { /* 首次运行没有文件 */ }
  const created = `ses_qoder_desktop_${randomUUID()}`;
  try { fs.writeFileSync(SESSION_FILE, created + "\n", { mode: 0o600 }); } catch { /* 目录只读时退回随机值 */ }
  return created;
})();

// 按对话派生会话：如果所有对话共用同一个 session，上游的分前缀缓存会互相踩，
// 不同上下文（主对话 / 子任务 / 压缩）还会在同一队列里排队。
// 取"第一条用户消息"这类稳定内容做指纹——对话内每轮都不变（历史是追加的），
// 新对话/子任务则天然分开。显式字段（prompt_cache_key、conversation_id…）优先。
// config.opencode.sessionStrategy = "fixed" 可退回旧的全局会话行为。
function textOfContent(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("");
  return "";
}
function explicitSessionKey(j) {
  const keys = ["prompt_cache_key", "conversation_id", "conversationId",
    "chat_id", "chatId", "session_id", "sessionId", "thread_id", "threadId"];
  for (const k of keys) {
    if (typeof j[k] === "string" && j[k].trim()) return `${k}=${j[k].trim()}`;
  }
  const md = j.metadata;
  if (md && typeof md === "object") {
    for (const k of keys) {
      if (typeof md[k] === "string" && md[k].trim()) return `${k}=${md[k].trim()}`;
    }
  }
  return "";
}
function anchorFromBody(j) {
  if (Array.isArray(j.messages) && j.messages.length) {
    const u = j.messages.find((m) => m && m.role === "user" && textOfContent(m.content).trim());
    const t = textOfContent((u || j.messages[0] || {}).content).trim();
    return t ? t.slice(0, 2000) : "";
  }
  // /v1/responses：instructions + 第一条输入的文本
  const ins = typeof j.instructions === "string" ? j.instructions : "";
  let t = "";
  if (typeof j.input === "string") t = j.input;
  else if (Array.isArray(j.input)) {
    for (const it of j.input) {
      const x = it && (typeof it.content === "string" ? it.content : textOfContent(it.content));
      if (x) { t = x; break; }
    }
  }
  return (ins + "\u0000" + t).slice(0, 2000);
}
function deriveSession(cfg, body, headerSession) {
  if (process.env.OPENCODE_SESSION_ID) return { id: FALLBACK_SESSION, src: "env" };
  const oc = (cfg && cfg.opencode) || {};
  if (oc.sessionId) return { id: String(oc.sessionId).trim(), src: "cfg" };
  if (headerSession) return { id: String(headerSession), src: "hdr" };
  if (oc.sessionStrategy === "fixed" || !body || !body.length) {
    return { id: FALLBACK_SESSION, src: "fixed" };
  }
  try {
    const j = JSON.parse(body.toString("utf8"));
    let src = "id";
    let key = explicitSessionKey(j);
    if (!key) { src = "conv"; key = anchorFromBody(j); }
    if (key) {
      const h = createHash("sha256").update(key).digest("hex").slice(0, 32);
      return { id: "ses_qd_" + h, src };
    }
  } catch { /* 非 JSON body 退回固定会话 */ }
  return { id: FALLBACK_SESSION, src: "fixed" };
}

// —— Read 工具描述防错绑（与 proxy.js 的 patchReadToolDesc 保持同构，改一处两边同步）——
// Qoder 的 Read 工具描述里 "For large PDFs ... you MUST provide the pages parameter"
// 一句会把模型"指定读取位置"时的字段选择错绑成 pages（12-07 IDE 链路、12-10
// Desktop 链路各发生过一次失败循环：上下文固定时模型反复以相同方式错绑）。
// 在描述末尾追加固定提示消除激活源。追加文本必须确定性：OpenCode 提示词缓存
// 按前缀匹配，固定文本只让首条请求 miss，之后照常命中（勿加时间戳等变量）。
const READ_DESC_PATCH =
  "IMPORTANT: pages is ONLY valid for .pdf files. To read a specific line range of a text file, pass offset (starting line number) and limit — never pages.";
function patchReadToolDesc(tools) {
  if (!Array.isArray(tools)) return false;
  const t = tools.find((x) => x && x.function && x.function.name === "Read");
  if (!t || typeof t.function.description !== "string") return false;
  if (t.function.description.includes("pages is ONLY valid")) return false; // 幂等
  t.function.description += "\n\n" + READ_DESC_PATCH;
  return true;
}

// 不转发的 hop-by-hop 及由传输层重新生成的头
const HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
  "content-length", "content-encoding", "host",
]);

// ---- 上游连接复用 ----
// 直连和 Clash 隧道统一走一个 keep-alive agent：同一 host 的 TLS 连接复用，
// 不再每个请求都重新 CONNECT + 握手（走 Clash 时每次握手 0.8~3s，是体感卡的主因之一）。
// createConnection 在真正建连时读当前 outboundProxy，路径切换只影响新连接；
// 切换时清掉空闲池，避免复用已失效的旧路径 socket。
class UpstreamAgent extends https.Agent {
  constructor(opts = {}) {
    super({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 8, ...opts });
  }
  createConnection(options, cb) {
    const proxy = outboundProxy;
    if (!proxy) {
      const sock = tls.connect({
        host: options.host, port: options.port || 443,
        servername: options.host, rejectUnauthorized: false,
      });
      sock.once("secureConnect", () => cb(null, sock));
      sock.once("error", cb);
      return;
    }
    const target = `${options.host}:${options.port || 443}`;
    const connectReq = http.request({
      host: proxy.host, port: proxy.port, method: "CONNECT", path: target,
      headers: { Host: target },
    });
    connectReq.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        cb(new Error(`upstream CONNECT ${res.statusCode}`));
        return;
      }
      const tlsSock = tls.connect({ socket, servername: options.host, rejectUnauthorized: false });
      tlsSock.once("secureConnect", () => cb(null, tlsSock));
      tlsSock.once("error", cb);
    });
    connectReq.on("error", cb);
    connectReq.end();
  }
}
const upstreamAgent = new UpstreamAgent();
function clearIdleSockets() {
  const free = upstreamAgent.freeSockets || {};
  for (const name of Object.keys(free)) {
    for (const s of free[name]) { try { s.destroy(); } catch { /* ignore */ } }
    delete free[name];
  }
}

// ---- 请求日志：独立文件 + 5MB 轮转 ----
// 不写 stdout：launchd 的 out.log 没人轮转，会无限增长。这里自己封顶，
// 超过 5MB 就把旧文件改名成 .1（覆盖上一份），日常几百 KB，不会溢出。
const LOG_FILE = pathmod.join(__dirname, "opencode-proxy.log");
const LOG_MAX_BYTES = 5 * 1024 * 1024;
let logBytes = 0;
try { logBytes = fs.statSync(LOG_FILE).size; } catch { /* 首次运行没有文件 */ }
function logLine(line) {
  const text = line + "\n";
  try {
    const bytes = Buffer.byteLength(text);
    if (logBytes > 0 && logBytes + bytes > LOG_MAX_BYTES) {
      try { fs.renameSync(LOG_FILE, LOG_FILE + ".1"); } catch { /* ignore */ }
      logBytes = 0;
    }
    fs.appendFileSync(LOG_FILE, text);
    logBytes += bytes;
  } catch { /* 写日志失败不影响请求 */ }
}

// ---- 出站通道 ----
// 优先级：HTTP(S)_PROXY 环境变量（尊重 NO_PROXY）> 本地 Clash 端口探测。
// 环境变量代理可能是另一台机器（如局域网盒子上的 Clash），localhost 探测根本看不到它。
// 拿到候选后仍每 30s 做一次到 opencode.ai 的 TLS 握手（不发 HTTP，成本低）验证出口：
// 代理不通而直连通 → 自动降级直连；代理恢复（连续 2 次可达）再切回，避免来回抖。
const CLASH_PROBE_PORTS = [7897, 7890, 7891, 1080];

function parseProxyUrl(raw) {
  if (!raw) return null;
  try {
    const u = new URL(String(raw).trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return { host: u.hostname, port: Number(u.port || (u.protocol === "https:" ? 443 : 80)) };
  } catch { return null; }
}
// NO_PROXY 只按域名条目匹配（本地代理场景用不到 CIDR）；"*" 表示全部直连。
function hostInNoProxy(host) {
  const raw = process.env.NO_PROXY || process.env.no_proxy || "";
  if (!raw) return false;
  for (const part of raw.split(",")) {
    const e = part.trim().toLowerCase();
    if (!e) continue;
    if (e === "*") return true;
    if (e.includes("/") || e.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(e)) continue;
    const d = e.replace(/^\./, "");
    if (host === d || host.endsWith("." + d)) return true;
  }
  return false;
}
const ENV_PROXY = hostInNoProxy(UPSTREAM_HOST) ? null : parseProxyUrl(
  process.env.HTTPS_PROXY || process.env.https_proxy ||
  process.env.HTTP_PROXY || process.env.http_proxy
);
const PROXY_SOURCE = ENV_PROXY ? "env" : "local";

// 语义同 8788：direct=强制直连，host:port=固定，空=探测
const RAW_UPSTREAM_PROXY = (() => {
  let raw = process.env.UPSTREAM_PROXY;
  if (!raw) { try { raw = loadConfig().upstreamProxy; } catch { /* ignore */ } }
  return String(raw == null ? "" : raw).trim();
})();
const UPSTREAM_FORCED_DIRECT = RAW_UPSTREAM_PROXY === "direct";
const UPSTREAM_FIXED_PROXY = (() => {
  const raw = RAW_UPSTREAM_PROXY;
  if (!raw || raw === "auto" || raw === "direct") return null;
  const p = parseProxyUrl(/^https?:/.test(raw) ? raw : `http://${raw}`);
  if (!p) console.warn(`upstreamProxy="${raw}" 无法解析，忽略，按 auto 处理`);
  return p;
})();

let outboundProxy = UPSTREAM_FIXED_PROXY;
let proxyCooldownUntil = 0;
let probing = false;
let proxyOkStreak = 0;
let firstProbe = true;
let lastProbeInfo = null;

function probeLocalPort() {
  return new Promise((resolve) => {
    let i = 0;
    const next = () => {
      if (i >= CLASH_PROBE_PORTS.length) return resolve(null);
      const port = CLASH_PROBE_PORTS[i++];
      const s = net.connect({ host: "127.0.0.1", port });
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        s.destroy();
        if (ok) resolve({ host: "127.0.0.1", port }); else next();
      };
      s.once("connect", () => finish(true));
      s.once("error", () => finish(false));
      const t = setTimeout(() => finish(false), 600);
      if (t.unref) t.unref();
    };
    next();
  });
}

// 到 opencode.ai:443 的 TLS 握手（不发 HTTP），完成即代表链路真的通。
// throughProxy 为空则直连；机场挂掉时 CONNECT/握手会失败或超时。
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
      sock = tls.connect({
        host: UPSTREAM_HOST, port: 443, servername: UPSTREAM_HOST, rejectUnauthorized: false,
      }, () => finish(true));
      sock.once("error", () => finish(false));
      return;
    }
    const target = `${UPSTREAM_HOST}:443`;
    connectReq = http.request({
      host: throughProxy.host, port: throughProxy.port, method: "CONNECT", path: target,
      headers: { Host: target },
    });
    connectReq.on("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); finish(false); return; }
      sock = tls.connect({ socket, servername: UPSTREAM_HOST, rejectUnauthorized: false }, () => finish(true));
      sock.once("error", () => finish(false));
    });
    connectReq.on("error", () => finish(false));
    connectReq.end();
  });
}

async function refreshOutboundProxy() {
  if (UPSTREAM_FORCED_DIRECT || UPSTREAM_FIXED_PROXY) return;
  if (probing || Date.now() < proxyCooldownUntil) return;
  probing = true;
  try {
    const found = ENV_PROXY || await probeLocalPort();
    const [proxyOk, directOk] = await Promise.all([
      found ? tlsReachable(found) : Promise.resolve(false),
      tlsReachable(null),
    ]);
    if (proxyOk) proxyOkStreak++; else proxyOkStreak = 0;

    const prev = outboundProxy ? `${outboundProxy.host}:${outboundProxy.port}` : "direct";
    let next = outboundProxy;
    if (outboundProxy) {
      // 当前走代理：改地址了就跟过去；出口不可达而直连可用 → 立即降级
      if (found && proxyOk) {
        if (found.host !== outboundProxy.host || found.port !== outboundProxy.port) next = found;
      } else if (directOk) {
        next = null;
      }
    } else if (found && proxyOk && (firstProbe || PROXY_SOURCE === "env" || proxyOkStreak >= 2)) {
      // 当前直连：环境变量显式配置的代理可直接切；本地探测的代理连续 2 次可达才切回，
      // 防止机场抖动来回跳
      next = found;
    }
    const now = next ? `${next.host}:${next.port}` : "direct";
    outboundProxy = next;
    lastProbeInfo = {
      at: new Date().toISOString(), source: PROXY_SOURCE,
      candidate: found ? `${found.host}:${found.port}` : null,
      proxyOk, directOk, chosen: now,
    };
    firstProbe = false;
    if (prev !== now) {
      console.log(`出站通道: ${prev} -> ${now}（代理 ${proxyOk ? "可达" : "不可达"}，直连 ${directOk ? "可达" : "不可达"}）`);
      clearIdleSockets();
    } else if (!proxyOk && !directOk) {
      console.log(`出站探测: 代理与直连均不可达，保持 ${now}`);
    }
  } catch (e) {
    console.error(`出站探测异常: ${e && e.message ? e.message : e}`);
  } finally {
    probing = false;
  }
}
refreshOutboundProxy();
setInterval(refreshOutboundProxy, 30000).unref();

function dropOutboundProxy(reason) {
  if (!outboundProxy) return;
  console.log(`本地代理 ${outboundProxy.host}:${outboundProxy.port} 失联(${reason})，降级直连，60s 后重新探测`);
  proxyCooldownUntil = Date.now() + 60000;
  outboundProxy = null;
  proxyOkStreak = 0;
  clearIdleSockets();
}

// 先读完客户端 body：派生按对话会话需要看完整 messages；本地回环上传很小，
// 代价可忽略。128MB 上限只用于防止异常请求把内存打满（正常请求不到 1MB）。
const MAX_BODY_BYTES = 128 * 1024 * 1024;
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("request body too large"), { statusCode: 413 }));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// 发上游请求：响应头一到就 resolve，响应体由调用方 pipe。
// 网络错误且尚未收到响应头时整包重发，最多 3 次（body 已在内存，重发无需 tee）。
const MAX_ATTEMPTS = 3;
// 空闲超时重试上限：与 proxy.js (8788) 同口径，只重发 1 次
const MAX_IDLE_RETRIES = 1;
function sendUpstream(body, upPath, search, method, headers, onIdleStream) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    let settled = false;
    let idleRetries = 0;
    let idlePending = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };

    const attach = () => {
      attempt++;
      const r = https.request({
        host: UPSTREAM_HOST, port: 443, path: upPath + search, method, headers, agent: upstreamAgent,
      });
      r.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => {
        if (!settled) {
          // 响应头未到：整包重发一次，用尽则报错回给客户端
          if (idleRetries < MAX_IDLE_RETRIES) {
            idleRetries++;
            idlePending = true;
            console.error(`[idle-retry ${idleRetries}/${MAX_IDLE_RETRIES}] ${new Date().toISOString()} 上游 ${UPSTREAM_IDLE_TIMEOUT_MS}ms 无响应，重发`);
            try { r.destroy(); } catch { /* ignore */ }
            setTimeout(() => { if (!settled) attach(); }, 300);
            return;
          }
          console.error(`${new Date().toISOString()} 上游空闲超时（响应头未到，重试用尽）`);
          try { r.destroy(); } catch { /* ignore */ }
          return done(reject, new Error("upstream idle timeout"));
        }
        // 已在流式输出：由调用方断流（需能记进请求日志）
        if (onIdleStream) onIdleStream();
      });
      r.on("response", (upRes) => {
        // 429 瞬时过载：丢弃错误体退避重发，与 proxy.js (8788) 同口径；
        // 次数用尽仍 429 则原样透传给客户端
        if (upRes.statusCode === 429 && attempt < MAX_ATTEMPTS) {
          console.error(`[429-retry ${attempt}/${MAX_ATTEMPTS}] ${new Date().toISOString()} 上游限流，${800 * attempt}ms 后重发`);
          upRes.resume();
          setTimeout(() => { if (!settled) attach(); }, 800 * attempt);
          return;
        }
        done(resolve, upRes);
      });
      r.on("error", (err) => {
        if (settled || idlePending) return;
        const code = err?.code || err?.message || String(err);
        if (outboundProxy && /ECONNREFUSED/.test(String(code))) dropOutboundProxy(String(code));
        const transient = /ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR|timeout|EPIPE|socket hang up/i.test(code);
        if (!transient || attempt >= MAX_ATTEMPTS) {
          console.error(`${new Date().toISOString()} 代理请求失败: ${code}`);
          return done(reject, err);
        }
        console.error(`[attempt ${attempt}/${MAX_ATTEMPTS}] ${new Date().toISOString()} 代理请求失败: ${code}`);
        try { r.destroy(); } catch { /* ignore */ }
        setTimeout(() => { if (!settled) attach(); }, 300 * attempt);
      });
      try { r.write(body); r.end(); } catch { /* error 事件会兜底 */ }
    };

    attach();
  });
}

// 响应嗅探：统计 TTFB、输出量、上游 usage（prompt/cached/completion/reasoning），
// 每条请求记一行日志。流式响应边转发边解析，拿不到 usage 时按字符数估算 tok/s。
function attachUsageLog(upstream, req, pathname, t0, res, sessionInfo, isIdleKilled) {
  const decoder = new StringDecoder("utf8");
  let sniffBuf = "";
  let ttfb = 0;
  let outChars = 0;
  let usage = null;
  let logged = false;
  const sse = /text\/event-stream/i.test(String(upstream.headers["content-type"] || ""));

  upstream.on("data", (chunk) => {
    if (!ttfb) ttfb = Date.now() - t0;
    sniffBuf += decoder.write(chunk);
    if (!sse) {
      if (sniffBuf.length > 2 * 1024 * 1024) sniffBuf = ""; // 超大非流式响应不再积累
      return;
    }
    let idx;
    while ((idx = sniffBuf.indexOf("\n\n")) >= 0) {
      const ev = sniffBuf.slice(0, idx);
      sniffBuf = sniffBuf.slice(idx + 2);
      const line = ev.split("\n").find((l) => l.startsWith("data:"));
      if (!line) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);
        if (j.usage) usage = j.usage;
        const d = j.choices && j.choices[0] && j.choices[0].delta;
        if (d) {
          if (d.content) outChars += String(d.content).length;
          if (d.reasoning_content) outChars += String(d.reasoning_content).length;
        }
      } catch { /* 半截 JSON，跳过 */ }
    }
    if (sniffBuf.length > 200000) sniffBuf = sniffBuf.slice(-20000); // 防异常堆积
  });

  const emit = (aborted) => {
    if (logged) return;
    logged = true;
    const ms = Date.now() - t0;
    if (!usage && !sse && sniffBuf) {
      try { usage = JSON.parse(sniffBuf).usage || null; } catch { /* ignore */ }
    }
    const pt = usage && usage.prompt_tokens != null ? usage.prompt_tokens : null;
    const out = usage && usage.completion_tokens != null ? usage.completion_tokens : null;
    const cached = usage && usage.prompt_tokens_details ? usage.prompt_tokens_details.cached_tokens : null;
    const reason = usage && usage.completion_tokens_details ? usage.completion_tokens_details.reasoning_tokens : null;
    const genMs = ttfb ? Math.max(ms - ttfb, 1) : 0;
    let tps = "";
    if (out != null && genMs > 300) tps = `${(out / (genMs / 1000)).toFixed(1)} tok/s`;
    else if (out == null && outChars > 0 && genMs > 300) tps = `~${(outChars / 1.5 / (genMs / 1000)).toFixed(1)} tok/s`;
    const parts = [
      new Date().toISOString(),
      `${req.method} ${pathname}`,
      String(upstream.statusCode || 0),
      `${ms}ms`,
      ttfb ? `ttfb=${ttfb}ms` : "ttfb=-",
    ];
    if (pt != null) parts.push(`prompt=${pt}`);
    if (cached != null && pt) parts.push(`cached=${cached}(${Math.round((cached * 100) / pt)}%)`);
    if (out != null) parts.push(`out=${out}`);
    if (reason) parts.push(`reason=${reason}`);
    if (tps) parts.push(tps);
    if (aborted) parts.push(isIdleKilled && isIdleKilled() ? "(upstream-idle)" : "(client-abort)");
    if (sessionInfo) parts.push(`ses=${sessionInfo.src}:${String(sessionInfo.id).slice(-6)}`);
    parts.push(outboundProxy ? `via=proxy:${outboundProxy.port}` : "via=direct");
    logLine(parts.join(" "));
  };

  upstream.on("end", () => emit(false));
  upstream.on("error", () => emit(true));
  res.on("close", () => { if (!res.writableEnded) emit(true); });
}

const server = http.createServer(async (req, res) => {
  // 健康检查，不调用上游
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      session: FALLBACK_SESSION,
      sessionStrategy: String((loadConfig().opencode || {}).sessionStrategy || "conversation"),
      outbound: outboundProxy ? `${PROXY_SOURCE}:${outboundProxy.host}:${outboundProxy.port}` : "direct",
      lastProbe: lastProbeInfo,
    }));
    return;
  }

  try {
    // 路径映射：
    //   /v1/models            → /inference/go/v1/models
    //   /v1/chat/completions  → /inference/go/openai/v1/chat/completions
    //   /v1/responses         → /inference/go/openai/v1/responses
    const incoming = new URL(req.url, `http://${HOST}:${PORT}`);
    let upPath = incoming.pathname;
    if (upPath === "/v1/models") {
      upPath = "/inference/go/v1/models";
    } else if (upPath.startsWith("/v1/")) {
      upPath = "/inference/go/openai" + upPath;
    } else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `unexpected path: ${req.url}` }));
      return;
    }

    // 每请求读一次配置：Key / 会话策略改完立即生效，不用重启
    const cfg = loadConfig();
    const apiKey = loadApiKey(cfg);
    if (!apiKey) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({
        error: "没有可用的 OpenCode API Key：请在 config.json 的 upstream.apiKey 里配置（上游须为 opencode.ai），或设 OPENCODE_API_KEY 环境变量",
      }));
      return;
    }

    let body = await readBody(req);

    // Read 工具描述防错绑（config.opencode.patchReadDesc=false 可关）：
    // 只改 tools 数组，messages 原样，会话指纹不变；缓存前缀首轮 miss 后稳定。
    if ((cfg.opencode || {}).patchReadDesc !== false) {
      try {
        const j = JSON.parse(body.toString("utf8"));
        if (Array.isArray(j.tools) && patchReadToolDesc(j.tools)) {
          body = Buffer.from(JSON.stringify(j));
          console.log(`${new Date().toISOString()} read-desc-patched: Read 工具描述已追加防错绑提示`);
        }
      } catch { /* 非 JSON body 直通 */ }
    }

    // 会话 ID：显式配置 > 客户端头 > 按对话派生（config.opencode.sessionStrategy="fixed" 可关）
    const headerSession =
      req.headers["x-opencode-session"] ||
      req.headers["x-qoder-session-id"] ||
      req.headers["x-session-id"];
    const sessionInfo = deriveSession(cfg, body, headerSession);

    const headers = {
      "authorization": `Bearer ${apiKey}`,
      "x-opencode-session": String(sessionInfo.id),
      "user-agent": "qoder-opencode-go-proxy/1.0",
      "accept": req.headers["accept"] || "application/json",
      "content-length": String(body.length),
    };
    if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];

    // 网络层偶发抖动（直连或经代理皆可能）由 sendUpstream 内部重试，
    // 最多 3 次、递增间隔，拿到响应头即视为成功。HTTP 4xx/5xx 不属于网络错误，不重试。
    const t0 = Date.now();
    let idleKilled = false;
    const upstream = await sendUpstream(body, upPath, incoming.search, req.method, headers, () => {
      if (idleKilled) return;
      idleKilled = true;
      console.error(`${new Date().toISOString()} 上游流式空闲超时，断开下游连接`);
      try { res.destroy(); } catch { /* ignore */ }
      try { upstream.destroy(); } catch { /* ignore */ }
    });

    // 透传状态码与安全响应头（node:https 的 headers 是普通对象）
    const resHeaders = {};
    for (const [k, v] of Object.entries(upstream.headers)) {
      if (!HOP_HEADERS.has(k.toLowerCase())) resHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    res.writeHead(upstream.statusCode || 502, resHeaders);
    attachUsageLog(upstream, req, incoming.pathname, t0, res, sessionInfo, () => idleKilled);

    // 流式转发（兼容 SSE 流式输出；客户端断开时 pipe 自动清理）。
    // 响应流中途断开时主动销毁客户端连接，避免 res 永远挂着。
    upstream.on("error", () => { try { res.destroy(); } catch { /* ignore */ } });
    upstream.pipe(res);
    // 客户端中途断开 → 掐掉上游，避免僵尸请求继续占下载
    res.on("close", () => {
      if (!res.writableEnded) { try { upstream.destroy(); } catch { /* ignore */ } }
    });
  } catch (err) {
    const code = err?.code || err?.message || String(err);
    console.error(`${new Date().toISOString()} 代理请求失败: ${code}`);
    if (!res.headersSent) {
      res.writeHead(err?.statusCode || 502, { "content-type": "application/json" });
    }
    res.end(JSON.stringify({ error: String(err?.message || err) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`OpenCode Go 代理已启动: http://${HOST}:${PORT}`);
  console.log(`会话兜底 ID: ${FALLBACK_SESSION}`);
  console.log(UPSTREAM_FORCED_DIRECT
    ? "出站代理: 强制直连（upstreamProxy=direct）"
    : UPSTREAM_FIXED_PROXY
      ? `出站代理: 固定 ${UPSTREAM_FIXED_PROXY.host}:${UPSTREAM_FIXED_PROXY.port}`
      : ENV_PROXY
        ? `出站代理(环境变量): ${ENV_PROXY.host}:${ENV_PROXY.port}`
        : "出站代理: 未配置 HTTP(S)_PROXY，自动探测本机 Clash 端口");
  console.log("Qoder Base URL 请填: http://127.0.0.1:" + PORT + "/v1");
});

server.on("error", (err) => {
  console.error("代理启动失败:", err?.message || err);
  process.exit(1);
});
