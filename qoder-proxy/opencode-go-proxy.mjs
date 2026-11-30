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
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import fs from "node:fs";
import pathmod from "node:path";
import { fileURLToPath } from "node:url";

// ESM 没有 __dirname，自己算（项目内其他 JS 是 CJS，直接有）
const __dirname = pathmod.dirname(fileURLToPath(import.meta.url));

const UPSTREAM_HOST = "opencode.ai";
const PORT = Number(process.env.PORT || 8787);
const HOST = "127.0.0.1";

// API Key 来源（每次请求时读取，改 config.json 即时生效）：
//   1. 环境变量 OPENCODE_API_KEY
//   2. config.json 的 upstream.apiKey（activeProfile 正指向 opencode.ai 时）
//   3. config.json 的 profiles 里任意 baseUrl 为 opencode.ai 的 profile
//      （IDE 切到别的上游时，Desktop 仍能拿到 OpenCode 的 Key，互不影响）
function loadApiKey() {
  if (process.env.OPENCODE_API_KEY) return process.env.OPENCODE_API_KEY;
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(pathmod.join(__dirname, "config.json"), "utf8"));
  } catch { return null; }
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

// 稳定会话 ID：优先环境变量；否则读写项目目录下的 .opencode-session 文件。
// 这样无论 launchd 拉起还是手动 node 启动，重启后 ID 都不变——上游按 session
// 做的前缀缓存（cached_tokens）能持续命中，长对话不会每轮重新 prefill 整个上下文。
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

// ---- 出站通道：本地 Clash 端口探测 + 真实可达性验证（跨设备通用，零配置）----
// 只看端口通不通不够：机场节点全挂时 Clash 进程还在、端口照样通，请求会一直撞死路。
// 所以每 30s 额外做一次到 opencode.ai 的 TLS 握手（不发 HTTP，成本低）验证出口：
// 代理不通而直连通 → 自动降级直连；代理恢复（连续 2 次可达）再切回，避免来回抖。
const CLASH_PROBE_PORTS = [7897, 7890, 7891, 1080];
let outboundProxy = null;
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
  if (probing || Date.now() < proxyCooldownUntil) return;
  probing = true;
  try {
    const found = await probeLocalPort();
    const [proxyOk, directOk] = await Promise.all([
      found ? tlsReachable(found) : Promise.resolve(false),
      tlsReachable(null),
    ]);
    if (proxyOk) proxyOkStreak++; else proxyOkStreak = 0;

    const prev = outboundProxy ? `${outboundProxy.host}:${outboundProxy.port}` : "direct";
    let next = outboundProxy;
    if (outboundProxy) {
      // 当前走代理：改端口了就跟过去；出口不可达而直连可用 → 立即降级
      if (found && proxyOk) {
        if (found.port !== outboundProxy.port) next = { host: "127.0.0.1", port: found.port };
      } else if (directOk) {
        next = null;
      }
    } else if (found && proxyOk && (firstProbe || proxyOkStreak >= 2)) {
      // 当前直连：代理连续 2 次可达才切回（首次探测除外），防止机场抖动来回跳
      next = { host: "127.0.0.1", port: found.port };
    }
    const now = next ? `${next.host}:${next.port}` : "direct";
    outboundProxy = next;
    lastProbeInfo = {
      at: new Date().toISOString(), port: found ? found.port : null,
      proxyOk, directOk, chosen: now,
    };
    firstProbe = false;
    if (prev !== now) {
      console.log(`出站通道: ${prev} -> ${now}（Clash ${proxyOk ? "可达" : "不可达"}，直连 ${directOk ? "可达" : "不可达"}）`);
      clearIdleSockets();
    } else if (!proxyOk && !directOk) {
      console.log(`出站探测: Clash 与直连均不可达，保持 ${now}`);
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

// 发上游请求（流式）：边收客户端 body 边发上游，同时 tee 一份用于网络抖动重试。
// 响应头一到就 resolve，响应体由调用方 pipe。网络错误且尚未收到响应头时重发，
// 最多 3 次；tee 超过 64MB 视为大请求，放弃重试以免内存翻倍。
const MAX_ATTEMPTS = 3;
const MAX_TEE_BYTES = 64 * 1024 * 1024;
function sendUpstream(req, upPath, search, method, headers) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    let upReq = null;
    const tee = [];
    let teeLen = 0;
    let teeOverflow = false;
    let clientEnded = false;
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };

    const attach = () => {
      attempt++;
      const r = https.request({
        host: UPSTREAM_HOST, port: 443, path: upPath + search, method, headers, agent: upstreamAgent,
      });
      upReq = r;
      r.on("response", (upRes) => { req.resume(); done(resolve, upRes); });
      // 背压：上游写缓冲满了就暂停读客户端，避免大 body 全堆内存
      r.on("drain", () => { if (!settled) req.resume(); });
      r.on("error", (err) => {
        if (settled) return;
        const code = err?.code || err?.message || String(err);
        if (outboundProxy && /ECONNREFUSED/.test(String(code))) dropOutboundProxy(String(code));
        const transient = /ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR|timeout|EPIPE|socket hang up/i.test(code);
        if (!transient || attempt >= MAX_ATTEMPTS || teeOverflow) {
          console.error(`${new Date().toISOString()} 代理请求失败: ${code}`);
          return done(reject, err);
        }
        console.error(`[attempt ${attempt}/${MAX_ATTEMPTS}] ${new Date().toISOString()} 代理请求失败: ${code}`);
        try { r.destroy(); } catch { /* ignore */ }
        setTimeout(() => {
          if (settled) return;
          attach();
          for (const c of tee) { try { upReq.write(c); } catch { /* ignore */ } }
          if (clientEnded) upReq.end();
        }, 300 * attempt);
      });
    };

    req.on("data", (c) => {
      if (!teeOverflow) {
        tee.push(c);
        teeLen += c.length;
        if (teeLen > MAX_TEE_BYTES) { teeOverflow = true; tee.length = 0; }
      }
      if (upReq && !upReq.destroyed && !upReq.writableEnded) {
        try { if (!upReq.write(c)) req.pause(); } catch { /* ignore */ }
      }
    });
    req.on("end", () => {
      clientEnded = true;
      if (upReq && !upReq.destroyed && !upReq.writableEnded) upReq.end();
    });
    req.on("error", (err) => done(reject, err));

    attach();
  });
}

// 响应嗅探：统计 TTFB、输出量、上游 usage（prompt/cached/completion/reasoning），
// 每条请求记一行日志。流式响应边转发边解析，拿不到 usage 时按字符数估算 tok/s。
function attachUsageLog(upstream, req, pathname, t0, res) {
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
    if (aborted) parts.push("(client-abort)");
    parts.push(outboundProxy ? `via=clash:${outboundProxy.port}` : "via=direct");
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
      outbound: outboundProxy ? `clash:${outboundProxy.port}` : "direct",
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

    // 每请求读一次 Key：config.json 里的 Key 换了立即生效，不用重启
    const apiKey = loadApiKey();
    if (!apiKey) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({
        error: "没有可用的 OpenCode API Key：请在 config.json 的 upstream.apiKey 里配置（上游须为 opencode.ai），或设 OPENCODE_API_KEY 环境变量",
      }));
      return;
    }

    // 会话 ID：客户端自带则沿用，否则用稳定的回退值
    const session =
      req.headers["x-opencode-session"] ||
      req.headers["x-qoder-session-id"] ||
      req.headers["x-session-id"] ||
      FALLBACK_SESSION;

    const headers = {
      "authorization": `Bearer ${apiKey}`,
      "x-opencode-session": String(session),
      "user-agent": "qoder-opencode-go-proxy/1.0",
      "accept": req.headers["accept"] || "application/json",
    };
    // 请求体不缓冲：直接沿用客户端的 content-type / content-length，
    // body 由 sendUpstream 边收边发。客户端没给 content-length（chunked）时
    // 交给 Node 自动分块，上游按 chunked 接收。
    if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
    if (req.headers["content-length"]) headers["content-length"] = req.headers["content-length"];

    // 网络层偶发抖动（直连或经代理皆可能）由 sendUpstream 内部重试，
    // 最多 3 次、递增间隔，拿到响应头即视为成功。HTTP 4xx/5xx 不属于网络错误，不重试。
    const t0 = Date.now();
    const upstream = await sendUpstream(req, upPath, incoming.search, req.method, headers);

    // 透传状态码与安全响应头（node:https 的 headers 是普通对象）
    const resHeaders = {};
    for (const [k, v] of Object.entries(upstream.headers)) {
      if (!HOP_HEADERS.has(k.toLowerCase())) resHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    res.writeHead(upstream.statusCode || 502, resHeaders);
    attachUsageLog(upstream, req, incoming.pathname, t0, res);

    // 流式转发（兼容 SSE 流式输出；客户端断开时 pipe 自动清理）。
    // 响应流中途断开时主动销毁客户端连接，避免 res 永远挂着。
    upstream.on("error", () => { try { res.destroy(); } catch { /* ignore */ } });
    upstream.pipe(res);
  } catch (err) {
    const code = err?.code || err?.message || String(err);
    console.error(`${new Date().toISOString()} 代理请求失败: ${code}`);
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
    }
    res.end(JSON.stringify({ error: String(err?.message || err) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`OpenCode Go 代理已启动: http://${HOST}:${PORT}`);
  console.log(`会话 ID: ${FALLBACK_SESSION}`);
  console.log("Qoder Base URL 请填: http://127.0.0.1:" + PORT + "/v1");
});

server.on("error", (err) => {
  console.error("代理启动失败:", err?.message || err);
  process.exit(1);
});
