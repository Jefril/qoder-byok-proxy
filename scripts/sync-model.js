// 把上游网关的模型元数据同步进 Qoder 的自定义模型记录（state.vscdb）。
// 多上游版：遍历 config.profiles 每套写一条记录，IDE 模型选择器可直选。
// 记录 id 稳定为 <id>_<profile名>（activeProfile 仅决定排序），不随切换换 id；
// 记录的 model 字段写真名（如 glm-5.3），代理据此按请求体分流。
// 无 profiles 时退回单记录（只写 upstream，兼容旧配置）。
//
// 用法：node sync-model.js [--root <dir>] [--id model_mocktest]
// 退出码：0 成功；2 配置缺失；5 sqlite 失败
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');
const Q = require('./qoder-paths');

const argv = process.argv.slice(2);
const REPO = path.join(__dirname, '..');
const PROXY_DIR = path.join(REPO, 'qoder-proxy');

const argOf = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : '';
};

const ID = argOf('id') || 'model_mocktest';

let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(path.join(PROXY_DIR, 'config.json'), 'utf8'));
} catch (e) {
  console.error(`config.json 读取失败: ${e.message}`);
  process.exit(2);
}
const up = cfg.upstream || {};
const PROFILES = cfg.profiles && Object.keys(cfg.profiles).length ? cfg.profiles : null;

function rootDir() {
  const r = argOf('root');
  if (r) return r;
  if (cfg.ideRoot && Q.looksLikeIdeRoot(cfg.ideRoot)) return cfg.ideRoot;
  return Q.IS_MAC ? '/Applications/Qoder CN IDE.app' : 'D:\\Qoder IDE';
}
const APP = Q.appDirOf(rootDir());
if (!APP) {
  console.error(`找不到 Qoder 安装目录: ${rootDir()}`);
  process.exit(2);
}
const DB = path.join(Q.userDataDir(APP), 'User', 'globalStorage', 'state.vscdb');

// 单引号翻倍：拼进 SQL 的所有值必须过这里，displayName 里有 ' 时 UPDATE 才不会静默失败
const sqlLit = (v) => String(v).replace(/'/g, "''");

// 直连 GET JSON；agent:false 避开 NODE_USE_ENV_PROXY 自动挂 env 代理
function directGetJson(urlStr, headers, timeoutMs) {
  const u = new URL(urlStr);
  const mod = u.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      { host: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'GET', headers, timeout: timeoutMs, agent: false },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('direct fetch timeout')));
    req.on('error', reject);
    req.end();
  });
}

// 同 baseUrl+key 的网关查询只打一次
function gwFetcher() {
  const cache = new Map();
  return async (baseUrl, apiKey) => {
    const k = `${baseUrl}|${apiKey}`;
    if (cache.has(k)) return cache.get(k);
    let j = null;
    const url = `${baseUrl.replace(/\/+$/, '')}/models`;
    const headers = { authorization: `Bearer ${apiKey}` };
    // 直连 Cloudflare 间歇抖动，最多 3 次、间隔 1s
    for (let i = 0; i < 3 && !j; i++) {
      if (i) await new Promise((r) => setTimeout(r, 1000));
      try {
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
        if (res.ok) j = await res.json();
      } catch { /* 网关失败降级，用配置兜底 */ }
    }
    // env 代理（Clash）坏时 fetch 全败，直连兜底
    for (let i = 0; i < 2 && !j; i++) {
      if (i) await new Promise((r) => setTimeout(r, 1000));
      try { j = await directGetJson(url, headers, 8000); } catch { /* ignore */ }
    }
    cache.set(k, j);
    return j;
  };
}

// 兼容 bigmodel 顶层字段与 opencode 的 limit/capabilities 两种格式
function gatewayMeta(m) {
  if (!m) return null;
  const caps = m.capabilities || {};
  const gwLimit = m.limit || {};
  const gwInput = Number(m.max_input_tokens) > 0 ? Number(m.max_input_tokens) : Number(gwLimit.context) || 0;
  const gwOutput = Number(m.max_output_tokens) > 0 ? Number(m.max_output_tokens) : Number(gwLimit.output) || 0;
  return {
    displayName: m.display_name || m.id || '',
    maxInput: gwInput,
    maxOutput: gwOutput,
    // 网关可能回 "image" 或 MIME 形式 "image/jpeg"，都算
    isVl: ((m.modalities && m.modalities.input) || []).some((s) => s === 'image' || String(s).startsWith('image/')),
    isReasoning: !!m.reasoning || !!(caps.reasoning && caps.reasoning.supported),
    levels: (m.reasoning_levels || (caps.reasoning && caps.reasoning.effort) || []).filter(Boolean),
  };
}

function buildRecord(p, meta, recId) {
  // 控制台显式设的显示名原样使用；网关带 "cn:xxx" / "a/b" 前缀时取最后一段
  let displayName = p.displayName;
  if (!displayName) {
    displayName = (meta && meta.displayName) || p.model;
    if (/^[a-z]+:/.test(displayName) || displayName.includes('/')) {
      displayName = p.model.split(/[/:]/).pop();
    }
  }
  const maxInput = Number(p.contextLength) > 0
    ? Number(p.contextLength)
    : ((meta && meta.maxInput) > 0 ? meta.maxInput : 128000);
  const maxOutput = Number(p.maxTokens) > 0
    ? Number(p.maxTokens)
    : ((meta && meta.maxOutput) > 0 ? meta.maxOutput : 0);
  const isVl = !!(meta && meta.isVl);
  // 网关没报能力时（如 bigmodel 只回 id），用 profile 配的 reasoningEffort 兜底
  const isReasoning = meta ? (meta.isReasoning || !!p.reasoningEffort) : !!p.reasoningEffort;
  let levels = (meta && meta.levels) || [];
  if (!levels.length && isReasoning && p.reasoningEffort) levels = [p.reasoningEffort];

  let efforts = null;
  let defaultLevel = null;
  if (levels.length) {
    defaultLevel = p.reasoningEffort && levels.includes(p.reasoningEffort) ? p.reasoningEffort : levels[0];
    efforts = {};
    for (const l of levels) {
      efforts[l] = { display_name: { cn_zh: l, en_us: l }, isDefault: l === defaultLevel };
    }
  }

  const record = {
    id: recId,
    provider: 'deepseek',
    providerDisplayName: 'DeepSeek',
    model: p.model,
    displayName,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    visible: true,
    hasApiKey: true,
    is_vl: isVl,
    is_reasoning: isReasoning,
    max_input_tokens: maxInput,
    reasoningLabel: '思考等级',
    createTime: Date.now(),
  };
  if (maxOutput > 0) record.max_output_tokens = maxOutput;
  if (efforts) {
    record.thinkingConfig = {
      enabled: { isDefault: true, defaultEffortKey: defaultLevel, efforts },
      disabled: { isDefault: false },
    };
  }
  return record;
}

const slug = (name) => String(name).replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'profile';

(async () => {
  const active = cfg.activeProfile || '';
  // activeProfile 排最前，其余按配置顺序；model 同名只留首条（代理按 model 分流）
  const entries = [];
  if (PROFILES) {
    const names = Object.keys(PROFILES).sort((a, b) => (a === active ? -1 : b === active ? 1 : 0));
    const seen = new Set();
    for (const name of names) {
      const p = PROFILES[name];
      if (!p || !p.model || !p.baseUrl || !p.apiKey) {
        console.warn(`跳过 profile ${name}: 缺 model/baseUrl/apiKey`);
        continue;
      }
      if (seen.has(p.model)) {
        console.warn(`跳过 profile ${name}: 模型 ${p.model} 重复`);
        continue;
      }
      seen.add(p.model);
      entries.push({ name, p, isActive: name === active });
    }
  }
  if (!entries.length) {
    if (!up.baseUrl || !up.apiKey || !up.model) {
      console.error('upstream 未配置完整（baseUrl / apiKey / model）且无可用 profiles');
      process.exit(2);
    }
    entries.push({ name: '', p: up, isActive: true });
  }

  const gw = gwFetcher();
  const built = [];
  for (const { name, p } of entries) {
    // id 稳定绑定 profile，不随切换换 id（轮询器按 id 热同步，换 id 会改错记录）
    const recId = name ? `${ID}_${slug(name)}` : ID;
    let j = null;
    try { j = await gw(p.baseUrl, p.apiKey); } catch { /* ignore */ }
    const m = j && Array.isArray(j.data) ? j.data.find((x) => x.id === p.model) : null;
    if (!m) console.warn(`profile ${name || 'upstream'}: 网关未查到 ${p.model}，用配置兜底`);
    const rec = buildRecord(p, gatewayMeta(m), recId);
    built.push(rec);
    console.log(`record [${name || 'upstream'}] id=${rec.id} model=${rec.model} displayName=${rec.displayName}`);
  }

  const sqlite = process.env.SQLITE3 || 'sqlite3';
  // 保留其它自定义模型，只替换本工具自己写的记录（id 前缀为 ID）；否则同步一次会清掉用户已有模型
  let records = [];
  const rr = spawnSync(sqlite, [DB, "SELECT value FROM ItemTable WHERE key='aicoding.customModels';"], { encoding: 'utf8', timeout: 30000 });
  if (rr.status === 0) {
    try {
      const parsed = JSON.parse((rr.stdout || '').trim() || '[]');
      if (Array.isArray(parsed)) records = parsed;
    } catch { /* ignore invalid cache */ }
  }
  const own = (x) => x && (x.id === ID || String(x.id || '').startsWith(`${ID}_`));
  records = records.filter((x) => !own(x)).concat(built);
  const json = JSON.stringify(records);
  const sql = `UPDATE ItemTable SET value = CAST('${sqlLit(json)}' AS TEXT) WHERE key='aicoding.customModels';`;
  const r = spawnSync(sqlite, [DB, sql], { encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) {
    console.error(`sqlite 失败: ${(r.stderr || '').slice(0, 300)}`);
    process.exit(5);
  }

  console.log(`${built.length} 条记录已写入 aicoding.customModels`);
  console.log('Restart Qoder IDE to reload the model list.');
})();
