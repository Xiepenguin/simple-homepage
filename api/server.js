#!/usr/bin/env node
/* 个人主页 - API 服务 v2
   1) B 站数据代理（card / videos，带 wbi 签名 + 30 分钟缓存）
   2) 天气代理（小米天气优先 → Open-Meteo 兜底）
   3) 壁纸代理（Bing 图，磁盘缓存 7 天）
   安全：白名单路径、每 IP 限流、日志脱敏
*/
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- B 站 wbi 签名（可选）----------
// 「最新投稿」需要 wbi 签名。本仓库不包含该实现，算法属于 B 站内部机制。
// 如需启用：自行准备 api/wbi.js，导出 { encWbi, keyFromUrl }（详见 README）。
// 没有该文件时服务照常启动，只有 /api/bili/videos 返回 503。
let encWbi = null, keyFromUrl = null;
try {
  ({ encWbi, keyFromUrl } = require('./wbi'));
} catch (e) {
  // 未提供 wbi.js，投稿列表功能不可用
}

const PORT = parseInt(process.env.PORT || '8891', 10);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// 全部可配置：B站 UID、数据目录、Cookie 文件
const BILI_UID = process.env.BILI_UID || '';
const BASE_DIR = process.env.API_DIR || __dirname;
const COOKIE_FILE = process.env.BILI_COOKIE || path.join(BASE_DIR, '.bili-cookie');

// ---------- Cookie（必须先声明，safeLog 要用它做整体替换）----------
let cookie = '';
try { cookie = fs.readFileSync(COOKIE_FILE, 'utf8').trim(); }
catch (e) { console.log('[warn] 读不到 bili cookie'); }

// ---------- 安全日志 ----------
// 不做「含敏感词就丢弃」，而是把敏感的键值替换成 ***，保留其余诊断信息
const SECRET_KEY_RE = /(SESSDATA|bili_jct|accessKey|DedeUserID|buvid3|buvid4|b_nut)=\S*/gi;
const URL_SIG_RE = /([?&](?:e|u|upsig|hdnts|trid|deadline|oi|nbs)=)[^&\s]*/gi;

function maskSecrets(line) {
  return line
    .replace(SECRET_KEY_RE, (m, k) => k + '=***')
    .replace(URL_SIG_RE, (m, k) => k + '***')
    .replace(/(Cookie:\s*).*/gi, '$1***');
}

function safeLog(...args) {
  let out = args.map(a => typeof a === 'string' ? a : String(a)).join(' ');
  if (cookie && cookie.length > 8 && out.includes(cookie)) out = out.split(cookie).join('***');
  console.log(maskSecrets(out));
}

// ---------- 通用缓存 ----------
const memCache = new Map();      // key -> { t, data }
const inflight = new Map();      // key -> Promise
const failState = new Map();     // key -> { count, cooldownUntil }

// ---------- 资源限制：防止被当作免费代理 ----------
const CACHE_MAX = 500;           // 内存缓存条目上限
const IMG_CACHE_MAX_FILES = 800;           // 图片磁盘缓存文件数上限
const IMG_CACHE_MAX_BYTES = 300 * 1024 * 1024;  // 图片磁盘缓存总大小上限 300MB

function cacheSet(key, data) {
  // 简单 LRU：写入时若超限，删掉最旧的一批
  if (memCache.size >= CACHE_MAX && !memCache.has(key)) {
    const drop = Math.ceil(CACHE_MAX * 0.2);
    let i = 0;
    for (const k of memCache.keys()) {
      if (i++ >= drop) break;
      memCache.delete(k);
    }
  }
  memCache.set(key, { t: Date.now(), data });
}

function cacheGet(key, ttl) {
  const h = memCache.get(key);
  if (h && Date.now() - h.t < ttl) return h.data;
  return null;
}
function cacheGetStale(key) {
  const h = memCache.get(key);
  return h ? h.data : null;
}

// 所有 Map 的硬上限，防止被大量不同 key 撑爆内存
const FAIL_STATE_MAX = 300;
const INFLIGHT_MAX = 40;      // 同时进行的上游请求上限
const HITS_MAX = 3000;

function isCooling(key) {
  const f = failState.get(key);
  return f && f.cooldownUntil > Date.now();
}
function markFail(key, cooldownMs) {
  const f = failState.get(key) || { count: 0, cooldownUntil: 0 };
  f.count++;
  if (f.count >= 3) { f.cooldownUntil = Date.now() + (cooldownMs || 10 * 60 * 1000); f.count = 0; }
  // 超上限时清掉已经过期的条目；仍然超就淘汰最早写的
  if (failState.size >= FAIL_STATE_MAX && !failState.has(key)) {
    const now = Date.now();
    for (const [k, v] of failState) {
      if (v.cooldownUntil && v.cooldownUntil <= now) failState.delete(k);
    }
    if (failState.size >= FAIL_STATE_MAX) {
      const first = failState.keys().next().value;
      if (first !== undefined) failState.delete(first);
    }
  }
  failState.set(key, f);
}
function markOk(key) { failState.delete(key); }

/* 带合并 + 兜底的取数 */
async function getCached(key, ttl, cooldownMs, fetcher) {
  const fresh = cacheGet(key, ttl);
  if (fresh) return { data: fresh, source: 'cache' };
  if (isCooling(key)) return { data: cacheGetStale(key), source: 'stale' };
  if (inflight.has(key)) return inflight.get(key);
  // 并发上限：超了直接返回旧数据或空，避免上游请求无限堆积
  if (inflight.size >= INFLIGHT_MAX) {
    return { data: cacheGetStale(key), source: 'stale', error: 'busy' };
  }

  const p = (async () => {
    try {
      const d = await fetcher();
      cacheSet(key, d);
      markOk(key);
      return { data: d, source: 'fresh' };
    } catch (e) {
      markFail(key, cooldownMs);
      return { data: cacheGetStale(key), source: 'stale', error: String(e && e.message || e) };
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

// 上游请求超时（毫秒）
const UPSTREAM_TIMEOUT_MS = 15000;

// 带超时的 fetch：上游挂起时及时释放连接，避免请求堆积
// 带超时的请求：超时覆盖「响应头 + 响应体」整个过程。
// 用 withSignal 包住 body 读取，避免上游只发头不发体时永久挂起。
async function fetchWithTimeout(url, opt, timeoutMs, consume) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || UPSTREAM_TIMEOUT_MS);
  try {
    const r = await fetch(url, { ...(opt || {}), signal: ctrl.signal });
    if (typeof consume === 'function') return await consume(r, ctrl.signal);
    return r;
  } finally {
    clearTimeout(t);
  }
}

async function fetchJSON(url, opt) {
  if (url.includes('bilibili.com')) await biliGate();   // B站请求节流
  return await fetchWithTimeout(
    url,
    { ...opt, headers: { 'User-Agent': UA, ...((opt && opt.headers) || {}) } },
    UPSTREAM_TIMEOUT_MS,
    async (r) => {
      if (!r.ok) throw new Error('upstream http ' + r.status);
      // 读 body 全程受同一个 AbortController 保护
      return await r.json();
    }
  );
}

// ---------- B站全局速率限制（防止风控）----------
const BILI_MIN_INTERVAL = 1200;   // 两次 B站请求之间至少 1.2 秒
let biliNextAllowed = 0;
async function biliGate() {
  const now = Date.now();
  const wait = Math.max(0, biliNextAllowed - now);
  biliNextAllowed = Math.max(now, biliNextAllowed) + BILI_MIN_INTERVAL;
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}

// ---------- 限流：每 IP 每分钟 60 次 ----------
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  let h = hits.get(ip);
  if (!h || now > h.resetAt) {
    // 硬上限：满了先清过期，仍满就淘汰最早写入的一个
    if (hits.size >= HITS_MAX && !hits.has(ip)) {
      for (const [k, v] of hits) { if (now > v.resetAt) hits.delete(k); }
      if (hits.size >= HITS_MAX) {
        const first = hits.keys().next().value;
        if (first !== undefined) hits.delete(first);
      }
    }
    h = { count: 0, resetAt: now + 60000 };
    hits.set(ip, h);
  }
  h.count++;
  return h.count > 60 ? Math.ceil((h.resetAt - now) / 1000) : 0;
}

// ---------- 全局并发与音频流上限 ----------
const MAX_ACTIVE_REQ = 60;         // 同时处理的请求总数
const MAX_ACTIVE_STREAMS = 6;      // 同时进行的音频流
let activeReq = 0;
let activeStreams = 0;

// ---------- wbi 签名 ----------
let wbiKeys = null;
async function getWbiKeys() {
  if (!encWbi || !keyFromUrl) throw new Error('WBI_MODULE_MISSING');
  if (wbiKeys && Date.now() - wbiKeys.t < 6 * 3600 * 1000) return wbiKeys;
  const j = await fetchJSON('https://api.bilibili.com/x/web-interface/nav', {
    headers: { Referer: 'https://www.bilibili.com/', ...(cookie ? { Cookie: cookie } : {}) }
  });
  const w = (j.data && j.data.wbi_img) || {};
  if (!w.img_url || !w.sub_url) throw new Error('wbi key 获取失败');
  wbiKeys = { imgKey: keyFromUrl(w.img_url), subKey: keyFromUrl(w.sub_url), t: Date.now() };
  return wbiKeys;
}

// ---------- 天气：小米 ----------
const WMO_ICON = {0:'☀️',1:'🌤',2:'⛅',3:'☁️',45:'🌫',48:'🌫',51:'🌦',53:'🌦',55:'🌦',61:'🌦',63:'🌧',65:'🌧',71:'🌨',73:'🌨',75:'❄️',77:'🌨',80:'🌦',81:'🌧',82:'⛈',85:'🌨',86:'❄️',95:'⛈',96:'⛈',99:'⛈'};
const WMO_DESC = {0:'晴',1:'基本晴',2:'多云',3:'阴',45:'雾',48:'雾凇',51:'小毛毛雨',53:'毛毛雨',55:'大毛毛雨',61:'小雨',63:'中雨',65:'大雨',71:'小雪',73:'中雪',75:'大雪',77:'霰',80:'阵雨',81:'强阵雨',82:'暴雨',85:'阵雪',86:'强阵雪',95:'雷阵雨',96:'雷阵雨伴冰雹',99:'强雷暴伴冰雹'};

// 小米天气的天气代码 → 图标/文案
const MI_CODE = {
  0:'晴',1:'多云',2:'阴',3:'阵雨',4:'雷阵雨',5:'冰雹',6:'雨夹雪',7:'小雨',8:'中雨',9:'大雨',10:'暴雨',
  11:'大暴雨',12:'特大暴雨',13:'阵雪',14:'小雪',15:'中雪',16:'大雪',17:'暴雪',18:'雾',19:'冻雨',
  20:'沙尘暴',21:'小到中雨',22:'中到大雨',23:'大到暴雨',24:'暴雨到大暴雨',25:'大暴雨到特大暴雨',
  26:'小到中雪',27:'中到大雪',28:'大到暴雪',29:'浮尘',30:'扬沙',31:'强沙尘暴',32:'浓雾',33:'霾',34:'强浓雾',35:'重度霾'
};

// 小米天气的 appKey/sign 来自小米客户端的公开协议（非私密凭据）。
// 默认留空 → 不启用小米源，直接用 Open-Meteo。
// 想用小米源请自行抓取并设置环境变量：
//   MI_APPKEY=... MI_SIGN=...
const MI_APPKEY = process.env.MI_APPKEY || '';
const MI_SIGN = process.env.MI_SIGN || '';

async function fetchXiaomi(lat, lon) {
  const url = `https://weatherapi.market.xiaomi.com/wtr-v3/weather/all?`
    + `latitude=${lat}&longitude=${lon}&isLocated=true&days=1`
    + `&appKey=${encodeURIComponent(MI_APPKEY)}&sign=${encodeURIComponent(MI_SIGN)}`
    + `&romVersion=MKQ1.250303.001&isGlobal=false&locale=zh_cn&device=crux&modDevice=false&source=miui`;
  const j = await fetchJSON(url, { headers: { Referer: 'https://www.mi.com/' } });
  const c = j && j.current;
  if (!c || !c.temperature) throw new Error('小米天气无数据');
  const code = String(c.weather);
  const desc = MI_CODE[code] || '未知';
  // 简单映射到图标（按描述关键字）
  let icon = '🌡';
  if (/晴/.test(desc)) icon = '☀️';
  else if (/多云/.test(desc)) icon = '⛅';
  else if (/阴/.test(desc)) icon = '☁️';
  else if (/雾|霾/.test(desc)) icon = '🌫';
  else if (/雪/.test(desc)) icon = '🌨';
  else if (/雷/.test(desc)) icon = '⛈';
  else if (/雨/.test(desc)) icon = '🌧';

  // 预报（今天的最高最低）
  let hi = null, lo = null;
  try {
    const fd = j.forecastDaily || {};
    const tk = fd.temperature && fd.temperature.value;
    if (Array.isArray(tk) && tk.length) { hi = Math.round(tk[0].from); lo = Math.round(tk[0].to); }
  } catch (e) {}

  return {
    source: 'xiaomi',
    city: null,          // 小米不返回中文名，前端用传入的
    temp: Math.round(Number(c.temperature.value)),
    feels: Math.round(Number((c.feelsLike || {}).value || 0)),
    hum: Math.round(Number((c.humidity || {}).value || 0)),
    wind: Math.round(Number(((c.wind || {}).speed || {}).value || 0)),
    code: null, icon, desc,
    hi, lo
  };
}

// ---------- 天气：Open-Meteo（兜底）----------
async function fetchOpenMeteo(lat, lon) {
  const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
    + `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m`
    + `&daily=temperature_2m_max,temperature_2m_min&timezone=Asia%2FShanghai&forecast_days=1`;
  const j = await fetchJSON(u);
  const c = j.current, d = j.daily;
  if (!c) throw new Error('OM 无数据');
  return {
    source: 'openmeteo',
    city: null,
    temp: Math.round(c.temperature_2m),
    feels: Math.round(c.apparent_temperature),
    hum: Math.round(c.relative_humidity_2m),
    wind: Math.round(c.wind_speed_10m),
    code: c.weather_code,
    icon: WMO_ICON[c.weather_code] || '🌡',
    desc: WMO_DESC[c.weather_code] || '未知',
    hi: Math.round(d.temperature_2m_max[0]),
    lo: Math.round(d.temperature_2m_min[0])
  };
}

const WEATHER_TTL = 15 * 60 * 1000;
const WEATHER_COOLDOWN = 10 * 60 * 1000;

async function getWeather(lat, lon) {
  const grid = `${lat.toFixed(1)},${lon.toFixed(1)}`;
  const key = 'wx:' + grid;
  return await getCached(key, WEATHER_TTL, WEATHER_COOLDOWN, async () => {
    // 1) 小米（未配置 appKey/sign 时跳过）
    if (MI_APPKEY && MI_SIGN) {
      try { return await fetchXiaomi(lat, lon); }
      catch (e) { safeLog('[weather] 小米失败:', e.message); }
    }
    // 2) Open-Meteo
    return await fetchOpenMeteo(lat, lon);
  });
}

// ---------- 图片代理（壁纸 / B站封面共用）----------
const IMG_CACHE_DIR = path.join(BASE_DIR, 'imgcache');
// 缓存文件名用的短哈希（唯一实现）
function sha1(s) { return crypto.createHash('sha1').update(s).digest('hex').slice(0, 20); }

// 允许代理图片的目标域名（防 SSRF）
const IMG_HOST_RE = /^https:\/\/([a-z0-9-]+\.)*(hdslb\.com|bilibili\.com|bing\.com|bing\.net)$/i;
const IMG_MAX_BYTES = 12 * 1024 * 1024;   // 单张最大 12MB
const IMG_MAX_REDIRECTS = 3;

function imgUrlAllowed(u) {
  try {
    const p = new URL(u);
    return p.protocol === 'https:' && IMG_HOST_RE.test(p.origin.replace(/\/$/, ''));
  } catch (e) { return false; }
}

// 图片下载的 single-flight：同一张图并发只下载一次
const imgInflight = new Map();

async function proxyImage(src, ttlMs) {
  if (!imgUrlAllowed(src)) throw new Error('img host not allowed');

  const f = path.join(IMG_CACHE_DIR, sha1(src) + '.jpg');
  try {
    const st = fs.statSync(f);
    if (Date.now() - st.mtimeMs < ttlMs) return f;
  } catch (e) {}

  // 命中正在下载的同一张图 → 复用同一个 Promise
  const key = 'img:' + f;
  if (imgInflight.has(key)) return imgInflight.get(key);
  if (imgInflight.size >= 20) {
    // 下载并发上限
    return f;    // 让调用方读旧缓存（不存在则 404）
  }

  const p = downloadImage(src, f).finally(() => imgInflight.delete(key));
  imgInflight.set(key, p);
  return p;
}

async function downloadImage(src, f) {
  // 手动跟随重定向：每一跳都重新校验域名，避免被开放重定向引到内网
  let cur = src;
  let r = null;
  for (let hop = 0; hop <= IMG_MAX_REDIRECTS; hop++) {
    r = await fetchWithTimeout(cur, {
      redirect: 'manual',
      headers: {
        'User-Agent': UA,
        'Referer': 'https://www.bilibili.com/',
        'Accept': 'image/avif,image/webp,image/*,*/*;q=0.8'
      }
    });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get('location');
      if (!loc) throw new Error('redirect without location');
      const next = new URL(loc, cur).toString();
      if (!imgUrlAllowed(next)) throw new Error('redirect host not allowed');
      cur = next;
      continue;
    }
    break;
  }
  if (!r) throw new Error('no response');
  if (!r.ok) throw new Error('img http ' + r.status);

  // 限制类型与体积
  const ct = (r.headers.get('content-type') || '').toLowerCase();
  if (ct && !/^image\//.test(ct)) throw new Error('not an image: ' + ct);
  const cl = parseInt(r.headers.get('content-length') || '0', 10);
  if (cl && cl > IMG_MAX_BYTES) throw new Error('image too large');

  // 流式读取 + 边读边计数：不能先用 arrayBuffer() 整块进内存再判断
  // （分块响应、缺失/伪造 Content-Length 都能绕过事后检查）
  fs.mkdirSync(IMG_CACHE_DIR, { recursive: true });
  const tmp = f + '.' + process.pid + '.' + Date.now() + '.tmp';
  const buf = await readLimitedBody(r, IMG_MAX_BYTES);
  if (buf.length < 800) throw new Error('图片太小');

  // 原子写入：先写临时文件再 rename，保证读到的永远是完整文件
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, f);
  trimImgCache(f);          // 每次写入都检查容量（不再有 10 分钟宽限）
  return f;
}

// 流式读取响应体，超过上限立即中断
async function readLimitedBody(res, maxBytes) {
  const reader = res.body && res.body.getReader ? res.body.getReader() : null;
  if (!reader) {
    // 极少数无 body 的实现，退回整体读取（仍做上限检查）
    const b = Buffer.from(await res.arrayBuffer());
    if (b.length > maxBytes) throw new Error('image too large');
    return b;
  }
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (e) {}
        throw new Error('image too large');
      }
      chunks.push(Buffer.from(value));
    }
  } catch (e) {
    try { await reader.cancel(); } catch (_) {}
    throw e;
  }
  return Buffer.concat(chunks);
}

// 磁盘缓存清理：超过 IMG_CACHE_MAX_FILES 时，按 mtime 删除最旧的一批
// 磁盘缓存清理：每次写入后调用，同时限制文件数与总字节数
function trimImgCache(justWritten) {
  try {
    const files = fs.readdirSync(IMG_CACHE_DIR)
      .filter(n => n.endsWith('.jpg'))
      .map(n => {
        const p = path.join(IMG_CACHE_DIR, n);
        try {
          const st = fs.statSync(p);
          return { p, t: st.mtimeMs, sz: st.size };
        } catch (e) { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => a.t - b.t);          // 最旧在前

    let total = files.reduce((s, f) => s + f.sz, 0);
    let count = files.length;
    let dropped = 0;

    // 超文件数 或 超总字节 → 按最旧淘汰
    for (const f of files) {
      if (count <= IMG_CACHE_MAX_FILES && total <= IMG_CACHE_MAX_BYTES) break;
      if (f.p === justWritten) continue;   // 不删刚写入的这张
      try {
        fs.unlinkSync(f.p);
        total -= f.sz;
        count--;
        dropped++;
      } catch (e) { /* ignore */ }
    }
    if (dropped) {
      safeLog('[imgcache] trimmed', dropped, 'files, remain', count, 'size', Math.round(total / 1024) + 'KB');
    }
    // 顺手清理异常退出遗留的 .tmp
    const now = Date.now();
    for (const n of fs.readdirSync(IMG_CACHE_DIR)) {
      if (!n.endsWith('.tmp')) continue;
      const p = path.join(IMG_CACHE_DIR, n);
      try {
        if (now - fs.statSync(p).mtimeMs > 10 * 60 * 1000) fs.unlinkSync(p);
      } catch (e) {}
    }
  } catch (e) {
    safeLog('[imgcache] trim failed:', e.message);
  }
}

// ---------- 壁纸代理 ----------
async function getWallpaper(imgId) {
  if (!/^[A-Za-z0-9_\-]+$/.test(imgId || '')) throw new Error('bad id');
  const src = `https://cn.bing.com/th?id=OHR.${imgId}_UHD.jpg&rf=LaDigue_UHD.jpg&pid=hp&w=1920&h=1080&rs=1&c=4`;
  return { file: await proxyImage(src, 7 * 86400 * 1000) };
}

// B站封面（只允许 hdslb 域名；proxyImage 内部还有每一跳重定向校验）
async function getBiliCover(url) {
  if (!/^https:\/\/[a-z0-9-]+\.hdslb\.com\//i.test(url || '')) throw new Error('bad cover url');
  return { file: await proxyImage(url, 7 * 86400 * 1000) };
}

// ---------- HTTP ----------
const ALLOWED = new Set(['/api/weather', '/api/wallpaper', '/api/bili/card', '/api/bili/videos', '/api/bili/cover', '/api/music/playlist', '/api/music/url', '/api/music/stream', '/api/weather/locate', '/api/health']);

// 允许跨域访问的来源（同源部署时留空即可；需要给别站调用时用 CORS_ORIGINS 配置）
const CORS_ALLOW = (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

function corsHeaders(req) {
  const origin = (req && req.headers && req.headers.origin) || '';
  if (CORS_ALLOW.length && origin && CORS_ALLOW.includes(origin)) {
    return { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' };
  }
  // 默认不发通配 CORS：避免第三方页面直接抓取本接口数据
  return {};
}

function sendJSON(res, code, obj, extra, req) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...corsHeaders(req),
    ...(extra || {})
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  // 全局并发上限：超出直接 503，避免被拖垮
  if (activeReq >= MAX_ACTIVE_REQ) {
    return sendJSON(res, 503, { ok: false, msg: 'busy' }, { 'Retry-After': '2' });
  }
  activeReq++;
  // 最外层错误边界：任何未捕获异常都只影响本次请求，不能让进程退出
  try {
    await handleRequest(req, res);
  } catch (e) {
    safeLog('[zhuye-api] handler error:', e && e.message);
    try {
      if (!res.headersSent) {
        sendJSON(res, 500, { ok: false, msg: 'internal error' });
      } else {
        res.destroy();
      }
    } catch (_) { /* 响应已不可写 */ }
  } finally {
    activeReq--;            // 无论成功失败都释放名额
  }
});

// 畸形请求（非法请求行等）不让进程崩溃
server.on('clientError', (err, socket) => {
  try {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  } catch (_) { /* ignore */ }
});

// 最后防线：记录但存活
process.on('unhandledRejection', (e) => {
  safeLog('[zhuye-api] unhandledRejection:', (e && e.message) || String(e));
});

// ---------- 音乐：只允许播放配置收藏夹里的曲目 ----------
// 返回 { ok, list }；未配置或失败返回 null
async function getMusicPlaylist() {
  const fid = process.env.MUSIC_FID || '';
  if (!/^\d+$/.test(fid)) return null;
  const r = await getCached('music:' + fid, 30 * 60 * 1000, 30 * 60 * 1000, async () => {
    const all = [];
    for (let pn = 1; pn <= 6; pn++) {
      const j = await fetchJSON(
        `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${fid}&pn=${pn}&ps=20&platform=web`,
        { headers: { Referer: 'https://www.bilibili.com/', ...(cookie ? { Cookie: cookie } : {}) } }
      );
      if (j.code !== 0) throw new Error('fav ' + j.message);
      const m = (j.data || {}).medias || [];
      all.push(...m);
      if (m.length < 20) break;
    }
    return {
      ok: true,
      list: all.filter(x => x && x.bvid).map(x => ({
        bvid: x.bvid,
        title: x.title,
        up: (x.upper && x.upper.name) || '',
        cover: (x.cover || '').replace(/^http:/, 'https:'),
        duration: [Math.floor((x.duration || 0) / 60), (x.duration || 0) % 60]
          .map(n => String(n).padStart(2, '0')).join(':')
      }))
    };
  });
  return r.data || null;
}

// bvid 是否在配置收藏夹内（防止被当作免费音频代理）
async function musicBvidAllowed(bvid) {
  const pl = await getMusicPlaylist();
  if (!pl || !Array.isArray(pl.list)) return false;
  return pl.list.some(x => x.bvid === bvid);
}

async function handleRequest(req, res) {
  // URL 解析必须包在 try 内：畸形请求目标（如 "http://["）会抛 TypeError
  let u;
  try {
    u = new URL(req.url, 'http://127.0.0.1');
  } catch (e) {
    return sendJSON(res, 400, { ok: false, msg: 'bad request' });
  }
  const p = u.pathname;

  // 真实 IP（nginx 传 X-Real-IP）
  const ip = (req.headers['x-real-ip'] || req.socket.remoteAddress || '').toString();
  const wait = rateLimited(ip);
  if (wait) {
    return sendJSON(res, 429, { ok: false, msg: '请求太快了', retryAfter: wait }, { 'Retry-After': String(wait) });
  }

  if (!ALLOWED.has(p)) return sendJSON(res, 404, { ok: false, msg: 'not found' });

  try {
    if (p === '/api/health') {
      // 不暴露 Cookie 是否配置等内部状态
      return sendJSON(res, 200, { ok: true, ts: Date.now() });
    }

    // --- IP 归属地（代理 ipwho，避免前端跨域）---
    if (p === '/api/weather/locate') {
      const r = await getCached('iploc', 60 * 60 * 1000, 30 * 60 * 1000, async () => {
        const j = await fetchJSON('https://ipwho.is/');
        if (!j.success || !j.latitude) throw new Error('ipwho failed');
        return { ok: true, lat: j.latitude, lon: j.longitude,
                 city: j.city || j.region || '',
                 country: j.country || '' };
      });
      if (!r.data) return sendJSON(res, 200, { ok: false, msg: '定位服务不可用' });
      return sendJSON(res, 200, r.data);
    }

    // --- 天气 ---
    if (p === '/api/weather') {
      const lat = parseFloat(u.searchParams.get('lat'));
      const lon = parseFloat(u.searchParams.get('lon'));
      if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return sendJSON(res, 400, { ok: false, msg: 'bad coords' });
      }
      const r = await getWeather(lat, lon);
      if (!r.data) return sendJSON(res, 200, { ok: false, msg: '暂时取不到天气' });
      // 不把上游错误详情返回给客户端（可能包含响应体片段）
      return sendJSON(res, 200, { ok: true, ...r.data, stale: r.source === 'stale', err: r.error ? 'upstream error' : null });
    }

    // --- 壁纸 ---
    if (p === '/api/wallpaper') {
      const id = u.searchParams.get('id') || '';
      const r = await getWallpaper(id);
      const buf = fs.readFileSync(r.file);
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=604800',
        'Content-Length': buf.length
      });
      return res.end(buf);
    }

    // --- 音乐：B站收藏夹列表 ---
    // 安全：只允许服务端配置的收藏夹。客户端传 fid 会被忽略，
    // 避免他人借部署者 Cookie 读取任意私密收藏夹。
    if (p === '/api/music/playlist') {
      const r = await getMusicPlaylist();
      if (!r) return sendJSON(res, 503, { ok: false, msg: '未配置收藏夹或取不到' });
      return sendJSON(res, 200, r);
    }

    // --- 音乐：取音频地址（302 跳转，不经过我们服务器转流）---
    if (p === '/api/music/url') {
      const bvid = (u.searchParams.get('bvid') || '').trim();
      if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) return sendJSON(res, 400, { ok: false, msg: 'bad bvid' });
      // 只允许配置收藏夹里的曲目
      if (!await musicBvidAllowed(bvid)) return sendJSON(res, 403, { ok: false, msg: 'not in playlist' });

      const cacheKey = 'murl:' + bvid;
      const hit = cacheGet(cacheKey, 20 * 60 * 1000);
      if (hit) { res.writeHead(302, { 'Location': hit }); return res.end(); }

      const v = await fetchJSON(
        `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`,
        { headers: { Referer: 'https://www.bilibili.com/', ...(cookie ? { Cookie: cookie } : {}) } }
      );
      if (v.code !== 0) return sendJSON(res, 404, { ok: false, msg: '视频不存在' });
      const cid = v.data.cid;

      const pl = await fetchJSON(
        `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=16&fnver=0&fourk=1`,
        { headers: { Referer: `https://www.bilibili.com/video/${bvid}`, ...(cookie ? { Cookie: cookie } : {}) } }
      );
      if (pl.code !== 0) return sendJSON(res, 502, { ok: false, msg: '取流失败: ' + pl.message });

      const audios = ((pl.data || {}).dash || {}).audio || [];
      if (!audios.length) return sendJSON(res, 404, { ok: false, msg: '无音频轨' });
      // 选码率最高的
      audios.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
      const url = audios[0].baseUrl || audios[0].base_url;
      if (!url) return sendJSON(res, 502, { ok: false, msg: '无地址' });

      cacheSet(cacheKey, url);
      res.writeHead(302, { 'Location': url });
      return res.end();
    }

    // --- 音乐：音频流代理（绕过 CDN 防盗链，支持 Range）---
    if (p === '/api/music/stream') {
      // 音频流并发上限：长连接会持续占用带宽，不能只靠每分钟次数限流
      if (activeStreams >= MAX_ACTIVE_STREAMS) {
        return sendJSON(res, 429, { ok: false, msg: '同时播放过多，稍后再试' }, { 'Retry-After': '5' });
      }
      activeStreams++;
      // 客户端断开时释放名额（pipeline 会因目标关闭而结束）
      res.on('close', () => { activeStreams = Math.max(0, activeStreams - 1); });
      res.on('finish', () => { activeStreams = Math.max(0, activeStreams - 1); });

      const bvid = (u.searchParams.get('bvid') || '').trim();
      if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) return sendJSON(res, 400, { ok: false, msg: 'bad bvid' });
      // 只允许配置收藏夹里的曲目
      if (!await musicBvidAllowed(bvid)) return sendJSON(res, 403, { ok: false, msg: 'not in playlist' });

      const ck = 'msrc:' + bvid;
      let src = cacheGet(ck, 2 * 60 * 1000);
      if (!src) {
        const v = await fetchJSON(
          `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`,
          { headers: { Referer: 'https://www.bilibili.com/', ...(cookie ? { Cookie: cookie } : {}) } }
        );
        if (v.code !== 0) return sendJSON(res, 404, { ok: false, msg: '视频不存在' });
        const pl = await fetchJSON(
          `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${v.data.cid}&fnval=16&fnver=0&fourk=1`,
          { headers: { Referer: `https://www.bilibili.com/video/${bvid}`, ...(cookie ? { Cookie: cookie } : {}) } }
        );
        const audios = ((pl.data || {}).dash || {}).audio || [];
        if (!audios.length) return sendJSON(res, 404, { ok: false, msg: '无音频轨' });
        audios.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
        src = audios[0].baseUrl || audios[0].base_url;
        if (!src) return sendJSON(res, 502, { ok: false, msg: '无地址' });
        cacheSet(ck, src);
      }

      // 转发给 CDN，带上 Referer 骗过防盗链
      // 注意：绝不向 CDN 转发 B 站 Cookie（SESSDATA 等凭据只应发给 api.bilibili.com）
      const fwdHeaders = {
        'User-Agent': UA,
        'Referer': `https://www.bilibili.com/video/${bvid}`,
        'Origin': 'https://www.bilibili.com'
      };
      // 关键：B站 CDN 2026-11 起要求必须带 Range，否则 567
      fwdHeaders['Range'] = req.headers.range || 'bytes=0-';
      fwdHeaders['Accept'] = '*/*';
      fwdHeaders['Accept-Language'] = 'zh-CN,zh;q=0.9';

      let up = await fetchWithTimeout(src, { headers: fwdHeaders }, 30000);
      if (!up.ok && up.status !== 206) {
        // URL 可能过期了（B站签名 5~10 分钟），清缓存重取一次
        memCache.delete(ck);
        const v2 = await fetchJSON(
          `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`,
          { headers: { Referer: 'https://www.bilibili.com/', ...(cookie ? { Cookie: cookie } : {}) } }
        );
        if (v2.code === 0) {
          const pl2 = await fetchJSON(
            `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${v2.data.cid}&fnval=16&fnver=0&fourk=1`,
            { headers: { Referer: `https://www.bilibili.com/video/${bvid}`, ...(cookie ? { Cookie: cookie } : {}) } }
          );
          const au2 = ((pl2.data || {}).dash || {}).audio || [];
          au2.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
          const src2 = au2[0] && (au2[0].baseUrl || au2[0].base_url);
          if (src2) {
            cacheSet(ck, src2);
            up = await fetchWithTimeout(src2, { headers: fwdHeaders }, 30000);
          }
        }
      }
      if (!up.ok && up.status !== 206) {
        return sendJSON(res, 502, { ok: false, msg: 'CDN ' + up.status });
      }
      const h = {
        // B站 CDN 有时返回 video/mp4，但这是纯音频轨；
        // <audio> 拿到 video/* 会拒绝播放（MEDIA_ERR_SRC_NOT_SUPPORTED），必须改成 audio/*
        'Content-Type': (() => {
          const ct = (up.headers.get('content-type') || '').toLowerCase();
          if (ct.startsWith('audio/')) return ct;
          if (ct.includes('mp4')) return 'audio/mp4';
          if (ct.includes('webm')) return 'audio/webm';
          return 'audio/mp4';
        })(),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=1200',
        ...corsHeaders(req)
      };
      const cl = up.headers.get('content-length');
      const cr = up.headers.get('content-range');
      if (cl) h['Content-Length'] = cl;
      if (cr) h['Content-Range'] = cr;
      res.writeHead(up.status, h);
      // 流式转发：用 pipeline 统一处理源/目标/连接错误。
      // 直接 pipe 不监听源流 error，CDN 中途断开会触发未处理 error 事件导致进程退出。
      const { Readable } = require('stream');
      const { pipeline } = require('stream/promises');
      if (up.body) {
        try {
          await pipeline(Readable.fromWeb(up.body), res);
        } catch (e) {
          // 头已发送，只能销毁连接；这里吞掉异常，不影响进程
          safeLog('[stream] aborted:', e && e.message);
          try { res.destroy(); } catch (_) { /* ignore */ }
        }
      } else {
        res.end(Buffer.from(await up.arrayBuffer()));
      }
      return;
    }

    // --- B站封面代理 ---
    if (p === '/api/bili/cover') {
      const url = u.searchParams.get('u') || '';
      const r = await getBiliCover(url);
      const buf = fs.readFileSync(r.file);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800', 'Content-Length': buf.length });
      return res.end(buf);
    }

    // --- B站卡片 ---
    if (p === '/api/bili/card') {
      const r = await getCached('bili:card', 10 * 60 * 1000, 30 * 60 * 1000, async () => {
        const j = await fetchJSON(`https://api.bilibili.com/x/web-interface/card?mid=${BILI_UID}`, {
          headers: { Referer: `https://space.bilibili.com/${BILI_UID}`, ...(cookie ? { Cookie: cookie } : {}) }
        });
        if (j.code !== 0) throw new Error('bili ' + j.message);
        const c = j.data.card;
        return {
          ok: true, name: c.name, sign: c.sign, face: c.face,
          fans: c.fans, following: c.attention,
          level: (c.level_info || {}).current_level
        };
      });
      if (!r.data) return sendJSON(res, 200, { ok: false, msg: 'B站数据暂时取不到' });
      return sendJSON(res, 200, r.data);
    }

    // --- B站投稿 ---
    if (p === '/api/bili/videos') {
      // 需要 api/wbi.js；没提供就直接告诉调用方
      if (!encWbi || !keyFromUrl) {
        return sendJSON(res, 503, { ok: false, msg: '投稿列表需要 api/wbi.js（见 README）' });
      }
      // ps 必须落在 1..20，其余一律回落到 6（避免负数制造无限缓存 key）
      const rawPs = parseInt(u.searchParams.get('ps') || '6', 10);
      const ps = (Number.isInteger(rawPs) && rawPs >= 1 && rawPs <= 20) ? rawPs : 6;
      const r = await getCached('bili:videos:' + ps, 30 * 60 * 1000, 30 * 60 * 1000, async () => {
        const k = await getWbiKeys();
        const params = { mid: BILI_UID, ps, pn: 1, order: 'pubdate', platform: 'web' };
        const { query, w_rid } = encWbi(params, k.imgKey, k.subKey);
        const j = await fetchJSON(`https://api.bilibili.com/x/space/wbi/arc/search?${query}&w_rid=${w_rid}`, {
          headers: { Referer: `https://space.bilibili.com/${BILI_UID}`, ...(cookie ? { Cookie: cookie } : {}) }
        });
        if (j.code !== 0) throw new Error('bili ' + j.message);
        return {
          ok: true,
          total: j.data.page.count,
          list: (j.data.list.vlist || []).map(v => ({
            bvid: v.bvid,
            title: v.title,
            cover: v.pic.replace(/^http:/, 'https:'),
            play: v.play,
            created: v.created,
            length: v.length
          }))
        };
      });
      if (!r.data) return sendJSON(res, 200, { ok: false, msg: '投稿暂时取不到' });
      return sendJSON(res, 200, r.data);
    }

    sendJSON(res, 404, { ok: false });
  } catch (e) {
    safeLog('[err]', p, e.message);
    sendJSON(res, 500, { ok: false, msg: '服务异常' });
  }
}

server.listen(PORT, '127.0.0.1', () => {
  safeLog(`[zhuye-api] 127.0.0.1:${PORT} running`);
});
