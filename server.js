// Локальный сервер дашборда: отдаёт статику и проксирует API propchart
// (прокси нужен, потому что браузер не пустит запрос к чужому домену со страницы localhost)
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const { captureSignalCard } = require('./shot.js');

const PORT = 8787;
const API = 'https://api.propchart.ru';
const PUBLIC = path.join(__dirname, 'public');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

// Библиотека графиков оригинала (Charting Library) отдаётся с prochart.ru
// по публичным адресам /bundles/*. Проксируем её через локальный сервер,
// чтобы iframe оставался same-origin — иначе виджет не увидит datafeed.
const TV_BASE = 'https://prochart.ru';
const tvCache = new Map();

async function proxyTv(pathname, res) {
  const cached = tvCache.get(pathname);
  if (cached) {
    res.writeHead(cached.status, { 'content-type': cached.type, 'cache-control': 'max-age=86400' });
    res.end(cached.body);
    return;
  }
  try {
    const url = TV_BASE + pathname.replace(/^\/tvlib/, '');
    const r = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      signal: AbortSignal.timeout(20000)
    });
    const body = Buffer.from(await r.arrayBuffer());
    const type = r.headers.get('content-type') || 'application/octet-stream';
    if (r.ok && body.length < 8e6) tvCache.set(pathname, { status: 200, type, body });
    res.writeHead(r.ok ? 200 : r.status, { 'content-type': type, 'cache-control': 'max-age=86400' });
    res.end(body);
  } catch (e) {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('library proxy error: ' + e.message);
  }
}

// Постраничная выгрузка: уровень seriesA зависит от окна выдачи,
// поэтому склеиваем страницы по приращениям, а не по абсолютным значениям.
async function loadHistory(symbol, interval, pages) {
  let endTime = Date.now();
  const chunks = [];
  for (let i = 0; i < pages; i++) {
    const url = `${API}/v1/history?symbol=${symbol}&interval=${interval}&endTime=${endTime}&limit=1000`;
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`API ${r.status}`);
    const d = await r.json();
    if (!d.candles || !d.candles.length) break;
    chunks.push(d);
    endTime = +d.candles[0][0] - 1;
  }
  chunks.reverse();

  const seen = new Set();
  const out = [];
  for (const { candles, seriesA } of chunks) {
    for (let i = 1; i < candles.length; i++) {
      const t = +candles[i][0];
      if (seen.has(t)) continue;
      seen.add(t);
      out.push({
        t,
        o: +candles[i][1], h: +candles[i][2], l: +candles[i][3], c: +candles[i][4],
        v: +candles[i][5], tb: +candles[i][9],
        d: seriesA[i] - seriesA[i - 1]          // приращение индикатора на этом баре
      });
    }
  }
  out.sort((a, b) => a.t - b.t);

  // s — непрерывный ряд индикатора, cvd — кумулятивная дельта объёма
  // (сервер отдаёт её в поле seriesB по WebSocket, но REST её не возвращает,
  //  поэтому считаем сами: delta = 2 * takerBuy - volume)
  let cum = 0, cvd = 0;
  for (const b of out) {
    b.s = (cum += b.d);
    b.cvd = (cvd += 2 * b.tb - b.v);
  }
  return out;
}

// Прямая загрузка с Binance — на случай, когда индикатор площадки не нужен
// или её API недоступен. REST обеих бирж проходит без VPN.
const BINANCE = {
  futures: 'https://fapi.binance.com/fapi/v1/klines',
  spot: 'https://api.binance.com/api/v3/klines'
};

async function loadBinance(market, symbol, interval, limit) {
  const url = `${BINANCE[market] || BINANCE.futures}?symbol=${symbol}&interval=${interval}&limit=${limit}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Binance ${r.status}`);
  const raw = await r.json();

  let cvd = 0;
  return raw.map(k => {
    const v = +k[5], tb = +k[9];
    cvd += 2 * tb - v;                       // дельта тейкеров, накопленная
    return { t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v, tb, cvd };
  });
}

// Кнопка «Открыть терминал» под карточкой/текстом сигнала: обычный текст
// ссылки в подписи бот не делает кликабельным, а inline-кнопка — делает.
const TG_TERM_URI = 'https://16bond48-wq.github.io/tv-charts/';
const TG_TERM_KB = JSON.stringify({ inline_keyboard: [[{ text: 'Открыть терминал', url: TG_TERM_URI }]] });
const TG_TERM_KB_OBJ = JSON.parse(TG_TERM_KB);

// Резервный канал отправки через PowerShell: системный WinHTTP/TLS-стек
// соединяется с api.telegram.org стабильно, в отличие от Node fetch.
// JSON-тело передаётся в base64 через переменную окружения — без проблем с кодировкой.
function sendViaPowerShell(token, payload) {
  return new Promise((resolve, reject) => {
    const ps = [
      "$ErrorActionPreference='Stop';",
      "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;",
      "$body=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TG_PAYLOAD));",
      "$uri='https://api.telegram.org/bot'+$env:TG_TOKEN+'/sendMessage';",
      "try { $r=Invoke-WebRequest -UseBasicParsing -Uri $uri -Method Post -ContentType 'application/json; charset=utf-8' -Body $body -TimeoutSec 25; Write-Output $r.Content }",
      "catch { $resp=$_.Exception.Response; if($resp){ $sr=New-Object System.IO.StreamReader($resp.GetResponseStream()); Write-Output $sr.ReadToEnd() } else { throw } }"
    ].join(' ');
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      env: Object.assign({}, process.env, {
        TG_TOKEN: token,
        TG_PAYLOAD: Buffer.from(payload, 'utf8').toString('base64'),
        NO_PROXY: '127.0.0.1,localhost,::1'
      }),
      timeout: 35000,
      windowsHide: true,
      encoding: 'utf8'
    }, (err, stdout) => {
      const s = String(stdout || '').trim();
      if (s.startsWith('{')) {
        try {
          const d = JSON.parse(s);
          return resolve({ status: d.ok !== false ? 200 : (d.error_code || 400), body: s });
        } catch (e) { /* ниже вернём ошибку */ }
      }
      reject(err || new Error('PowerShell Telegram response: ' + s.slice(0, 200)));
    });
  });
}

// Отправка карточки сигнала картинкой (скриншот) через sendPhoto.
// PNG пишем во временный файл: переменные окружения Windows ограничены ~32 КБ.
function sendPhotoViaPowerShell(token, chatId, photoBuf, caption) {
  return new Promise((resolve, reject) => {
    const tmp = path.join(os.tmpdir(), 'tvh_card_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.png');
    fs.writeFileSync(tmp, photoBuf);
    const ps = [
      "Add-Type -AssemblyName System.Net.Http;",
      "$bytes=[System.IO.File]::ReadAllBytes($env:TG_PHOTO_PATH);",
      "$cap=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TG_CAPTION_B64));",
      "$client=New-Object System.Net.Http.HttpClient;",
      "$client.Timeout=[TimeSpan]::FromSeconds(75);",
      "$form=New-Object System.Net.Http.MultipartFormDataContent;",
      "$pic=New-Object System.Net.Http.ByteArrayContent(,$bytes);",
      "$pic.Headers.ContentType=[System.Net.Http.Headers.MediaTypeHeaderValue]::Parse('image/png');",
      "$form.Add($pic,'photo','signal.png');",
      "$form.Add((New-Object System.Net.Http.StringContent($env:TG_CHAT)),'chat_id');",
      "$form.Add((New-Object System.Net.Http.StringContent($cap,[System.Text.Encoding]::UTF8)),'caption');",
      "$form.Add((New-Object System.Net.Http.StringContent($env:TG_MARKUP,[System.Text.Encoding]::UTF8)),'reply_markup');",
      "$r=$client.PostAsync('https://api.telegram.org/bot'+$env:TG_TOKEN+'/sendPhoto',$form).GetAwaiter().GetResult();",
      "Write-Output $r.Content.ReadAsStringAsync().GetAwaiter().GetResult()"
    ].join(' ');
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      env: Object.assign({}, process.env, {
        TG_TOKEN: token,
        TG_CHAT: String(chatId),
        TG_PHOTO_PATH: tmp,
        TG_CAPTION_B64: Buffer.from(String(caption || ''), 'utf8').toString('base64'),
        TG_MARKUP: TG_TERM_KB
      }),
      timeout: 90000,
      windowsHide: true,
      encoding: 'utf8'
    }, (err, stdout) => {
      try { fs.unlinkSync(tmp); } catch (e) {}
      const s = String(stdout || '').trim();
      if (s.startsWith('{')) {
        try {
          const d = JSON.parse(s);
          return resolve({ status: d.ok !== false ? 200 : (d.error_code || 400), body: s });
        } catch (e) {}
      }
      reject(err || new Error('PowerShell Telegram sendPhoto: ' + s.slice(0, 200)));
    });
  });
}

// Прямая отправка фото через Node fetch — второй канал для новой карточки,
// если PowerShell-отправка оборвалась (тайм-аут/обрыв TLS).
async function sendPhotoViaFetch(token, chatId, photoBuf, caption) {
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('photo', new Blob([photoBuf], { type: 'image/png' }), 'signal.png');
  fd.append('caption', String(caption || '').slice(0, 1024));
  fd.append('reply_markup', TG_TERM_KB);
  const r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: 'POST', body: fd, signal: AbortSignal.timeout(45000)
  });
  const body = await r.text();
  return { status: r.status, body };
}

// Размеры PNG из заголовка IHDR (ширина — байты 16–19, высота — 20–23).
function pngSize(buf) {
  try {
    if (!buf || buf.length < 24) return null;
    if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  } catch (e) { return null; }
}

function retry(fn, tries) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return fn(); } catch (e) { last = e; }
  }
  throw last;
}

function readTgConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'tg_config.json'), 'utf8'));
    return { ok: !!(cfg.token && cfg.chat_id), token: cfg.token || '', chat_id: cfg.chat_id || '' };
  } catch (e) {
    return { ok: false, token: '', chat_id: '' };
  }
}

// ---------- Серверная отправка сигналов ТВХ (не зависит от открытого браузера) ----------
// Логика стратегии перенесена из public/replica.html (buildStrategy), чтобы сервер и
// график считали один и тот же сигнал. Отправляем только при появлении нового закрепа
// (fixTime), при старте запоминаем текущий сигнал без рассылки.
const SIGNAL_MONITOR = String(process.env.TVH_MONITOR || 'XAUUSDT:15m,XAUUSDT:5m,BTCUSDT:15m,BTCUSDT:5m')
  .split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const p = s.split(':');
    return { symbol: p[0].toUpperCase(), interval: p[1] || '15m' };
  });
const SIGNAL_POLL_MS = Math.max(10000, +(process.env.TVH_POLL_MS || 30000));
const FRESH_MS = +(process.env.TVH_FRESH_MS || 2 * 3600 * 1000);  // пропущенный сигнал досылаем, только если он свежий
const DEDUPE_MS = 30 * 60 * 1000;                                  // не дублировать то, что уже отправил браузер
const STATE_FILE = path.join(__dirname, 'tg_state.json');
const SIGNAL_LOG = path.join(__dirname, 'tg_signals.log');

const sentKeys = new Map();   // ключ сигнала -> время отправки
function markSent(key) {
  sentKeys.set(key, Date.now());
  if (sentKeys.size > 200) {
    for (const [k, v] of sentKeys) if (Date.now() - v > 86400000) sentKeys.delete(k);
  }
}
function isDuplicate(key) {
  const t = sentKeys.get(key);
  return !!t && Date.now() - t < DEDUPE_MS;
}
// Ключ сигнала из подписи/текста: используется и серверным отправщиком, и прокси
// браузера, чтобы один и тот же сигнал не уходил дважды.
function signalKeyFromText(text) {
  const s = String(text || '');
  if (/^Тест/i.test(s.trim()) || s.indexOf('СИГНАЛ ТВХ') < 0) return null;
  const side = (s.match(/\b(SHORT|LONG)\b/) || [])[1] || '';
  const m = s.match(/\b([A-Z0-9]{1,12}USDT)\s*·\s*(5m|15m|30m|60m|1h|4h|1d)/);
  if (!m) return null;
  const prices = (s.match(/[\d\s\u00a0\u202f.,]+\s*\$/g) || [])
    .map(x => x.replace(/[^\d.,]/g, '').replace(/,/g, '.')).join('|');
  const when = (s.match(/\d{1,2}\s+\S+,\s+\d{2}:\d{2}\s+МСК/) || [])[0] || '';
  return `${m[1]}|${m[2]}|${side}|${prices || when}`;
}
function logSignal(msg) {
  try { fs.appendFileSync(SIGNAL_LOG, new Date().toISOString() + ' ' + msg + '\n', 'utf8'); } catch (e) {}
}
function readTgState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function saveTgState(st) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2), 'utf8'); } catch (e) {}
}

// ---------- Синхронизация состояния с облачным монитором (GitHub Actions) ----------
// Облако (cloud/monitor.mjs в репозитории tv-charts) шлёт сигналы, когда ноутбук
// выключен. Чтобы локальный сервер и облако не дублировали один и тот же сигнал,
// последние fixTime хранятся в cloud/state.json публичного репозитория: локальный
// сервер читает их при старте и «занимает» новый сигнал перед отправкой.
const CLOUD_REPO = process.env.TVH_CLOUD_REPO || '16bond48-wq/tv-charts';
const CLOUD_BRANCH = process.env.TVH_CLOUD_BRANCH || 'main';
const CLOUD_STATE_PATH = 'cloud/state.json';
const CLOUD_RAW_URL = `https://raw.githubusercontent.com/${CLOUD_REPO}/${CLOUD_BRANCH}/${CLOUD_STATE_PATH}`;
let ghTokenCache = { token: '', at: 0 };

function getGhToken() {
  if (process.env.TVH_GH_TOKEN) return process.env.TVH_GH_TOKEN;
  if (ghTokenCache.token && Date.now() - ghTokenCache.at < 30 * 60 * 1000) return ghTokenCache.token;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'cloud_sync.json'), 'utf8'));
    if (cfg && cfg.token) { ghTokenCache = { token: cfg.token, at: Date.now() }; return cfg.token; }
  } catch (e) {}
  try {
    const r = spawnSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8', timeout: 5000, windowsHide: true,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' })
    });
    const line = String(r.stdout || '').split(/\r?\n/).find(x => x.startsWith('password='));
    if (r.status === 0 && line) {
      const token = line.slice(9).trim();
      if (token) { ghTokenCache = { token, at: Date.now() }; return token; }
    }
  } catch (e) {}
  return '';
}
function ghHeaders() {
  const token = getGhToken();
  if (!token) return null;
  return { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'tvh-local-server', 'x-github-api-version': '2022-11-28' };
}
async function fetchCloudState() {
  try {
    const r = await fetch(CLOUD_RAW_URL + '?t=' + Date.now(), { signal: AbortSignal.timeout(8000), cache: 'no-store' });
    if (!r.ok) return null;
    const d = await r.json();
    return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
  } catch (e) { return null; }
}
async function fetchCloudStateApi() {
  const headers = ghHeaders();
  if (!headers) return null;
  try {
    const u = `https://api.github.com/repos/${CLOUD_REPO}/contents/${CLOUD_STATE_PATH}?ref=${encodeURIComponent(CLOUD_BRANCH)}&t=${Date.now()}`;
    const r = await fetch(u, { headers, signal: AbortSignal.timeout(10000), cache: 'no-store' });
    if (!r.ok) return null;
    const d = await r.json();
    const txt = Buffer.from(String(d.content || ''), 'base64').toString('utf8');
    const st = JSON.parse(txt);
    return { sha: d.sha, state: (st && typeof st === 'object' && !Array.isArray(st)) ? st : {} };
  } catch (e) { return null; }
}
function mergeTgStateWithCloud(cloud) {
  if (!cloud) return false;
  const state = readTgState();
  let changed = false;
  for (const [k, v] of Object.entries(cloud)) {
    const n = +v;
    if (!isFinite(n) || n <= 0) continue;
    if (n > (+state[k] || 0)) { state[k] = n; changed = true; }
  }
  if (changed) saveTgState(state);
  return changed;
}
// Захват сигнала в облачном состоянии до отправки:
//   'claimed'     — мы первые, отправляем локально;
//   'already'     — облако уже отправило этот fixTime, не дублируем;
//   'unavailable' — GitHub недоступен/нет токена, работаем как раньше (локально).
async function claimCloudSignal(key, fixTime) {
  const headers = ghHeaders();
  if (!headers) return 'unavailable';
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await fetchCloudStateApi();
    if (!cur) { await new Promise(r => setTimeout(r, 400)); continue; }
    const remoteVal = +cur.state[key] || 0;
    if (remoteVal >= fixTime) return 'already';
    const nextState = Object.assign({}, cur.state, { [key]: fixTime });
    try {
      const r = await fetch(`https://api.github.com/repos/${CLOUD_REPO}/contents/${CLOUD_STATE_PATH}`, {
        method: 'PUT', headers: Object.assign({ 'content-type': 'application/json' }, headers),
        body: JSON.stringify({
          message: `cloud: claim ${key} fix=${fixTime} (local)`,
          content: Buffer.from(JSON.stringify(nextState, null, 2) + '\n', 'utf8').toString('base64'),
          sha: cur.sha, branch: CLOUD_BRANCH
        }),
        signal: AbortSignal.timeout(12000)
      });
      if (r.ok) return 'claimed';
      if (r.status === 409 || r.status === 422) { await new Promise(x => setTimeout(x, 300 + attempt * 400)); continue; }
      return 'unavailable';
    } catch (e) { return 'unavailable'; }
  }
  return 'unavailable';
}
async function revertCloudSignal(key, fixTime, prev) {
  const headers = ghHeaders();
  if (!headers) return;
  try {
    const cur = await fetchCloudStateApi();
    if (!cur) return;
    if ((+cur.state[key] || 0) !== fixTime) return;
    const nextState = Object.assign({}, cur.state, { [key]: prev });
    await fetch(`https://api.github.com/repos/${CLOUD_REPO}/contents/${CLOUD_STATE_PATH}`, {
      method: 'PUT', headers: Object.assign({ 'content-type': 'application/json' }, headers),
      body: JSON.stringify({
        message: `cloud: revert ${key} fix=${fixTime} (local send failed)`,
        content: Buffer.from(JSON.stringify(nextState, null, 2) + '\n', 'utf8').toString('base64'),
        sha: cur.sha, branch: CLOUD_BRANCH
      }),
      signal: AbortSignal.timeout(12000)
    });
  } catch (e) {}
}
function isGoldSymbol(symbol) { return /^XAU/i.test(String(symbol || '')); }
function isWeekendMsk(ts) {
  try {
    const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Moscow', weekday: 'short' }).format(new Date(ts));
    return wd === 'Sat' || wd === 'Sun';
  } catch (e) {
    const d = new Date(ts + 3 * 3600 * 1000).getUTCDay();
    return d === 0 || d === 6;
  }
}
function isGoldWeekendText(text) {
  return /\bXAU[A-Z0-9]*\s*·\s*(5m|15m|30m|60m|1h|4h|1d)/.test(String(text || '')) && isWeekendMsk(Date.now());
}

const STRAT_IV_MS = { '1m': 60000, '5m': 300000, '15m': 900000, '30m': 1800000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
async function loadRawHistory(symbol, interval) {
  const url = `${API}/v1/history?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&endTime=${Date.now()}&limit=1000`;
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`API ${r.status}`);
  const d = await r.json();
  const candles = Array.isArray(d.candles) ? d.candles : [];
  const seriesA = Array.isArray(d.seriesA) ? d.seriesA : [];
  const map = new Map();
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!Array.isArray(c) || c.length < 6 || +c[0] <= 0) continue;
    map.set(+c[0], {
      time: +c[0], open: +c[1], high: +c[2], low: +c[3], close: +c[4], volume: +c[5],
      ind: seriesA[i] === undefined || seriesA[i] === null || !isFinite(+seriesA[i]) ? null : +seriesA[i]
    });
  }
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

// Точная копия buildStrategy из public/replica.html (EXT_N=3, MAX_WAIT=48)
function buildServerStrategy(bars, interval) {
  const n = bars.length;
  if (n < 12) return null;
  const F = 3, MAX_WAIT = 48, ivMs = STRAT_IV_MS[interval] || 900000, now = Date.now();
  const candidates = [];
  let lastHighI = -99, lastLowI = -99;
  const bt = b => Math.max(b.open, b.close), bb = b => Math.min(b.open, b.close);

  for (let i = F + 1; i + F < n; i++) {
    if (bars[i].ind === null) continue;
    let isHigh = true, isLow = true;
    for (let d = 1; d <= F; d++) {
      if (bt(bars[i]) <= bt(bars[i - d])) isHigh = false;
      if (bt(bars[i]) <= bt(bars[i + d])) isHigh = false;
      if (bb(bars[i]) >= bb(bars[i - d])) isLow = false;
      if (bb(bars[i]) >= bb(bars[i + d])) isLow = false;
    }
    if (isHigh === isLow) continue;
    if (isHigh && i - lastHighI <= F) continue;
    if (isLow && i - lastLowI <= F) continue;
    if (isHigh) lastHighI = i; else lastLowI = i;

    const short = isHigh, level = bars[i].ind;
    let tested = false, fixIdx = -1, b1 = short ? -Infinity : Infinity;
    const last = Math.min(n - 1, i + MAX_WAIT);
    for (let m = i + 1; m <= last; m++) {
      if (bars[m].time + ivMs > now) break;
      const val = bars[m].ind;
      if (val === null) continue;
      if (short) {
        if (val > level) {
          const isNew = val > b1;
          if (isNew) b1 = val;
          tested = true;
          if (isNew && fixIdx >= 0) fixIdx = -1;
        } else if (tested && fixIdx < 0) fixIdx = m;
      } else {
        if (val < level) {
          const isNew2 = val < b1;
          if (isNew2) b1 = val;
          tested = true;
          if (isNew2 && fixIdx >= 0) fixIdx = -1;
        } else if (tested && fixIdx < 0) fixIdx = m;
      }
    }
    if (fixIdx < 0) continue;

    let extIdx = -1;
    for (let p = i + 1; p < fixIdx; p++) {
      if (bars[p].ind === null) continue;
      if (short ? bars[p].ind > level : bars[p].ind < level) {
        if (extIdx < 0 || (short ? bars[p].ind > bars[extIdx].ind : bars[p].ind < bars[extIdx].ind)) extIdx = p;
      }
    }
    if (extIdx < 0) continue;
    if (short ? bars[extIdx].high >= bars[i].high : bars[extIdx].low <= bars[i].low) continue;

    const entryIdx = fixIdx + 1;
    const hasEntry = entryIdx < n;
    candidates.push({
      short, i, fixIdx, extIdx,
      fixTime: bars[fixIdx].time,
      entryTime: hasEntry ? bars[entryIdx].time : null,
      entry: hasEntry ? bars[entryIdx].open : null,
      tvh: hasEntry ? bars[entryIdx].open : null,
      level, high: bars[i].high, low: bars[i].low
    });
  }
  candidates.sort((a, b) => a.fixIdx - b.fixIdx);
  return candidates.length ? candidates[candidates.length - 1] : null;
}

function fmtPriceShort(v) {
  if (v === null || v === undefined || !isFinite(v)) return '—';
  return Number(v).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtCardTime(t) {
  try {
    return new Date(t).toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow', day: 'numeric', month: 'short',
      hour: '2-digit', minute: '2-digit'
    }) + ' МСК';
  } catch (e) { return ''; }
}
function fmtFullTime(t) {
  try {
    return new Date(t).toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
  } catch (e) { return ''; }
}
function fmtHM(t) {
  try {
    return new Date(t).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
  } catch (e) { return ''; }
}
function signalLevels(sig, ticker, tfLabel) {
  const MARGIN = { BTCUSDT: 5.0, XAUUSDT: 0.5, XAGUSDT: 0.05 };
  const RATIO = { '15m': 2.0, '5m': 1.0, '60m': 2.0, '1h': 2.0 };
  const entry = sig.entry !== null && sig.entry !== undefined ? sig.entry : sig.tvh;
  const margin = MARGIN[ticker] !== undefined ? MARGIN[ticker] : 0.05;
  const ratio = RATIO[tfLabel] || 2.0;
  const sl = sig.short ? (sig.high + margin) : (sig.low - margin);
  const risk = Math.abs(entry - sl);
  const tp = sig.short ? (entry - ratio * risk) : (entry + ratio * risk);
  return { entry, sl, tp, ratio };
}
function signalCaption(tfLabel, ticker, sig, lv, prefix) {
  const side = sig.short ? 'SHORT' : 'LONG';
  const mark = sig.short ? '🔴' : '🟢';
  return (prefix ? prefix + ' · ' : '') +
    mark + ' СИГНАЛ ТВХ · ' + side + '\n' +
    ticker + ' · ' + tfLabel + ' · ' + fmtCardTime(sig.entryTime || sig.fixTime) + '\n' +
    'Точка входа (ТВХ): ' + fmtPriceShort(lv.entry) + ' $\n' +
    'Stop Loss: ' + fmtPriceShort(lv.sl) + ' $\n' +
    'Take Profit: ' + fmtPriceShort(lv.tp) + ' $\n' +
    'Терминал: http://localhost:8787/';
}

// Карточка сигнала рисуется через System.Drawing (Windows PowerShell), затем
// отправляется тем же sendPhoto, что и браузерная карточка.
function sendSignalCard(token, chatId, lv, tfLabel, ticker, sig, caption, prefix) {
  return new Promise((resolve, reject) => {
    const card = {
      short: !!sig.short, side: sig.short ? 'SHORT' : 'LONG',
      ticker, tfLabel, when: fmtCardTime(sig.entryTime || sig.fixTime),
      entry: fmtPriceShort(lv.entry), sl: fmtPriceShort(lv.sl), tp: fmtPriceShort(lv.tp),
      title: prefix ? prefix.toUpperCase() + ' · СИГНАЛ ТВХ' : 'СИГНАЛ ТВХ'
    };
    const ps = [
      "$ErrorActionPreference='Stop'",
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Drawing',
      'Add-Type -AssemblyName System.Net.Http',
      '$d=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TVH_CARD_B64))|ConvertFrom-Json',
      '$cap=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TG_CAPTION_B64))',
      '$W=960;$H=560',
      '$bmp=New-Object System.Drawing.Bitmap($W,$H)',
      '$g=[System.Drawing.Graphics]::FromImage($bmp)',
      '$g.SmoothingMode=[System.Drawing.Drawing2D.SmoothingMode]::AntiAlias',
      '$g.TextRenderingHint=[System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit',
      '$accent=if($d.short){[System.Drawing.Color]::FromArgb(255,77,90)}else{[System.Drawing.Color]::FromArgb(38,217,127)}',
      '$accBrush=New-Object System.Drawing.SolidBrush($accent)',
      '$grad=New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.Point(0,0)),(New-Object System.Drawing.Point($W,$H)),[System.Drawing.Color]::FromArgb(13,19,31),[System.Drawing.Color]::FromArgb(22,36,56))',
      '$g.FillRectangle($grad,0,0,$W,$H)',
      '$g.FillRectangle($accBrush,0,0,$W,10)',
      '$g.DrawRectangle((New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(26,255,255,255),2)),16,24,$W-32,$H-48)',
      '$muted=New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(143,163,189))',
      '$white=New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)',
      '$soft=New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(40,$accent.R,$accent.G,$accent.B))',
      '$font=\'Segoe UI\'',
      '$titleFont=New-Object System.Drawing.Font($font,20,[System.Drawing.FontStyle]::Bold)',
      '$mainFont=New-Object System.Drawing.Font($font,30,[System.Drawing.FontStyle]::Bold)',
      '$priceFont=New-Object System.Drawing.Font($font,56,[System.Drawing.FontStyle]::Bold)',
      '$labelFont=New-Object System.Drawing.Font($font,16,[System.Drawing.FontStyle]::Bold)',
      '$smallFont=New-Object System.Drawing.Font($font,16)',
      '$subFont=New-Object System.Drawing.Font($font,34,[System.Drawing.FontStyle]::Bold)',
      '$g.DrawString($d.title,$titleFont,$muted,48,52)',
      '$g.DrawString(($d.ticker+\'   \'+$d.tfLabel),$mainFont,$white,48,88)',
      '$g.DrawString($d.when,$smallFont,$muted,48,132)',
      '$badge=New-Object System.Drawing.Rectangle(($W-238),52,190,52)',
      '$g.FillRectangle($soft,$badge)',
      '$g.DrawRectangle((New-Object System.Drawing.Pen($accent,2)),$badge)',
      '$sf=New-Object System.Drawing.StringFormat',
      '$sf.Alignment=[System.Drawing.StringAlignment]::Center',
      '$sf.LineAlignment=[System.Drawing.StringAlignment]::Center',
      '$g.DrawString($d.side,$titleFont,$accBrush,(New-Object System.Drawing.RectangleF($badge.X,$badge.Y,$badge.Width,$badge.Height)),$sf)',
      '$box=New-Object System.Drawing.Rectangle(48,182,($W-96),168)',
      '$g.FillRectangle($soft,$box)',
      '$g.DrawRectangle((New-Object System.Drawing.Pen($accent,2)),$box)',
      '$g.DrawString(\'ТОЧКА ВХОДА (ТВХ)\',$labelFont,$muted,80,202)',
      '$g.FillEllipse($accBrush,80,264,24,24)',
      '$g.DrawString(($d.entry+\' $\'),$priceFont,$white,122,244)',
      '$boxY=376;$boxH=114;$boxW=(($W-96-24)/2)',
      '$b1=New-Object System.Drawing.Rectangle(48,$boxY,$boxW,$boxH)',
      '$g.FillRectangle((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(12,255,255,255))),$b1)',
      '$g.DrawRectangle((New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(26,255,255,255))),$b1)',
      '$g.DrawString(\'STOP LOSS\',$labelFont,$muted,76,($boxY+28))',
      '$g.DrawString(($d.sl+\' $\'),$subFont,(New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255,107,116))),76,($boxY+58))',
      '$b2=New-Object System.Drawing.Rectangle((48+$boxW+24),$boxY,$boxW,$boxH)',
      '$g.FillRectangle((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(12,255,255,255))),$b2)',
      '$g.DrawRectangle((New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(26,255,255,255))),$b2)',
      '$g.DrawString(\'TAKE PROFIT\',$labelFont,$muted,($b2.X+28),($boxY+28))',
      '$g.DrawString(($d.tp+\' $\'),$subFont,(New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(57,211,83))),($b2.X+28),($boxY+58))',
      '$g.DrawString(\'Авторская стратегия ТВХ · вход по закрепу · ориентиры SL / TP\',$smallFont,$muted,48,518)',
      '$ms=New-Object System.IO.MemoryStream',
      '$bmp.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png)',
      '$bytes=$ms.ToArray()',
      '$g.Dispose();$bmp.Dispose();$ms.Dispose()',
      '$client=New-Object System.Net.Http.HttpClient',
      '$form=New-Object System.Net.Http.MultipartFormDataContent',
      '$pic=New-Object System.Net.Http.ByteArrayContent(,$bytes)',
      '$pic.Headers.ContentType=[System.Net.Http.Headers.MediaTypeHeaderValue]::Parse(\'image/png\')',
      '$form.Add($pic,\'photo\',\'signal.png\')',
      '$form.Add((New-Object System.Net.Http.StringContent($env:TG_CHAT)),\'chat_id\')',
      '$form.Add((New-Object System.Net.Http.StringContent($cap,[System.Text.Encoding]::UTF8)),\'caption\')',
      '$r=$client.PostAsync(\'https://api.telegram.org/bot\'+$env:TG_TOKEN+\'/sendPhoto\',$form).GetAwaiter().GetResult()',
      'Write-Output $r.Content.ReadAsStringAsync().GetAwaiter().GetResult()'
    ].join('\n');
    // -EncodedCommand (UTF-16LE base64) сохраняет кириллицу в скрипте без искажений
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      env: Object.assign({}, process.env, {
        TG_TOKEN: token,
        TG_CHAT: String(chatId),
        TVH_CARD_B64: Buffer.from(JSON.stringify(card), 'utf8').toString('base64'),
        TG_CAPTION_B64: Buffer.from(String(caption || ''), 'utf8').toString('base64'),
        NO_PROXY: '127.0.0.1,localhost,::1'
      }),
      timeout: 45000,
      windowsHide: true,
      encoding: 'utf8'
    }, (err, stdout) => {
      const s = String(stdout || '').trim();
      if (s.startsWith('{')) {
        try {
          const d = JSON.parse(s);
          return resolve({ status: d.ok !== false ? 200 : (d.error_code || 400), body: s });
        } catch (e) {}
      }
      reject(err || new Error('PowerShell signal card: ' + s.slice(0, 200)));
    });
  });
}

let signalCardModPromise = null;
function loadSignalCardModule() {
  if (!signalCardModPromise) {
    signalCardModPromise = import(pathToFileURL(path.join(__dirname, 'cloud', 'monitor.mjs')).href);
  }
  return signalCardModPromise;
}

async function sendSignalAlert(sig, symbol, interval, prefix, bars) {
  const cfg = readTgConfig();
  if (!cfg.ok) throw new Error('tg_config.json не настроен');
  const lv = signalLevels(sig, symbol, interval);
  const caption = signalCaption(interval, symbol, sig, lv, prefix || '');
  const dkey = signalKeyFromText(caption);
  if (dkey && isDuplicate(dkey)) return { skipped: true };
  if (dkey) markSent(dkey);

  // Отправляем только новую карточку 1600×900 — тот же рендер, что у облачного
  // монитора: слева данные сигнала, справа SVG-график со свечами, индикатором
  // Crypto, «кругляшками» экстремума/закрепа и линией входа (headless Chrome + CDP).
  // Старые варианты (скриншот терминала и карточка System.Drawing 960×560) больше
  // не используем: именно старая карточка ушла пользователю 27.12 в 12:10 МСК,
  // когда отправка нового фото через PowerShell оборвалась по тайм-ауту.
  // Если фото не ушло ни с первой, ни со второй попытки — шлём текст (подпись).
  let lastErr = null;
  let photoBuf = null;
  let useBars = bars;
  try {
    if (!useBars || !useBars.length) useBars = await loadRawHistory(symbol, interval);
  } catch (e) {
    lastErr = e;
    logSignal(`SHOT bars fail ${symbol}|${interval}: ${String(e.message).slice(0, 160)}`);
  }
  for (let renderAttempt = 1; renderAttempt <= 2 && !photoBuf && useBars && useBars.length; renderAttempt++) {
    try {
      const cardMod = await loadSignalCardModule();
      const built = cardMod.buildSignalCardHtml(sig, symbol, interval, useBars, prefix || '');
      photoBuf = await cardMod.renderCardPng(built.html);
      logSignal(`SHOT ok ${symbol}|${interval} card=svg bytes=${photoBuf.length}${renderAttempt > 1 ? ' retry=' + renderAttempt : ''}`);
    } catch (e) {
      lastErr = e;
      logSignal(`SHOT fail ${symbol}|${interval} card=svg try=${renderAttempt}: ${String(e.message).slice(0, 160)}`);
    }
  }
  if (photoBuf) {
    const sendAttempts = [
      ['ps', () => sendPhotoViaPowerShell(cfg.token, cfg.chat_id, photoBuf, caption)],
      ['fetch', () => sendPhotoViaFetch(cfg.token, cfg.chat_id, photoBuf, caption)],
      ['ps-retry', () => sendPhotoViaPowerShell(cfg.token, cfg.chat_id, photoBuf, caption)]
    ];
    for (const [attemptName, attemptFn] of sendAttempts) {
      try {
        const res = await attemptFn();
        if (res.status >= 200 && res.status < 300) {
          if (attemptName !== 'ps') logSignal(`SHOT sendPhoto ok ${symbol}|${interval} via=${attemptName}`);
          return res;
        }
        lastErr = new Error('sendPhoto ' + attemptName + ': ' + String(res.body || '').slice(0, 160));
        logSignal(`SHOT sendPhoto fail ${symbol}|${interval} via=${attemptName}: ${lastErr.message}`);
      } catch (e) {
        lastErr = e;
        logSignal(`SHOT sendPhoto err ${symbol}|${interval} via=${attemptName}: ${String(e.message).slice(0, 160)}`);
      }
    }
    logSignal(`SHOT sendPhoto all attempts failed ${symbol}|${interval}, падаю в текст`);
  }
  try {
    const textPayload = JSON.stringify({
      chat_id: String(cfg.chat_id), text: String(caption).slice(0, 4000), disable_web_page_preview: true,
      reply_markup: TG_TERM_KB_OBJ
    });
    const res = await sendViaPowerShell(cfg.token, textPayload);
    if (res.status >= 200 && res.status < 300) return res;
    throw new Error('sendMessage: ' + String(res.body || '').slice(0, 160));
  } catch (e) {
    if (dkey) sentKeys.delete(dkey);
    logSignal(`TEXT fail ${symbol}|${interval}: ${String(e.message).slice(0, 160)}`);
    throw lastErr || e;
  }
}

// Обработка одного инструмента: расчёт стратегии, проверка свежести/выходного
// золота/дублей, захват сигнала в облачном состоянии, отправка новой карточки.
async function processInstrumentSignal(symbol, interval, opts) {
  opts = opts || {};
  const key = symbol + '|' + interval;
  const bars = opts.bars || await loadRawHistory(symbol, interval);
  const sig = buildServerStrategy(bars, interval);
  if (!sig) return { ok: true, skipped: true, reason: 'no-signal' };
  const state = readTgState();
  const prev = state[key] || 0;
  if (sig.fixTime <= prev) return { ok: true, skipped: true, reason: 'no-new', fixTime: sig.fixTime };
  const fresh = Date.now() - sig.fixTime <= FRESH_MS;
  const goldWeekend = isGoldSymbol(symbol) && isWeekendMsk(sig.entryTime || sig.fixTime);
  const lv = signalLevels(sig, symbol, interval);
  const caption = signalCaption(interval, symbol, sig, lv, '');
  const dkey = signalKeyFromText(caption);
  if (!prev || !fresh || goldWeekend || (dkey && isDuplicate(dkey))) {
    state[key] = sig.fixTime;
    saveTgState(state);
    const reason = goldWeekend ? 'weekend-gold' : (!fresh ? 'stale' : (!prev ? 'prime' : 'duplicate'));
    logSignal(`prime/skip ${key} fix=${sig.fixTime} fresh=${fresh}${goldWeekend ? ' weekend-gold' : ''}`);
    return { ok: true, skipped: true, reason, fixTime: sig.fixTime };
  }
  // Синхронизация с облаком: если облако уже отправило этот сигнал — пропускаем,
  // иначе занимаем fixTime в облачном состоянии, чтобы облако не прислало дубль.
  let cloudClaim = 'unavailable';
  try { cloudClaim = await claimCloudSignal(key, sig.fixTime, prev); } catch (e) { cloudClaim = 'unavailable'; }
  if (cloudClaim === 'already') {
    state[key] = sig.fixTime;
    saveTgState(state);
    logSignal(`cloud-skip ${key} fix=${sig.fixTime} (уже отправлено облаком)`);
    return { ok: true, skipped: true, reason: 'cloud-sent', fixTime: sig.fixTime };
  }
  state[key] = sig.fixTime;
  saveTgState(state);
  logSignal(`SEND ${key} ${sig.short ? 'SHORT' : 'LONG'} fix=${sig.fixTime} entry=${lv.entry}${cloudClaim === 'claimed' ? ' cloud-claim=ok' : ''}`);
  try {
    const res = await sendSignalAlert(sig, symbol, interval, '', bars);
    logSignal(res && res.skipped ? `SKIP duplicate ${key}` : `OK ${key}`);
    return {
      ok: true, sent: !(res && res.skipped), skipped: !!(res && res.skipped),
      fixTime: sig.fixTime, side: sig.short ? 'SHORT' : 'LONG', entry: lv.entry
    };
  } catch (e) {
    // Не теряем сигнал: откатываем состояние, чтобы повторить на следующем опросе.
    const st2 = readTgState();
    st2[key] = prev;
    saveTgState(st2);
    if (cloudClaim === 'claimed') {
      try { await revertCloudSignal(key, sig.fixTime, prev); } catch (e2) {}
    }
    logSignal(`ERR ${key}: ${e.message}`);
    return { ok: false, error: e.message, fixTime: sig.fixTime };
  }
}

let polling = false;
async function checkSignalsOnce() {
  if (polling) return;
  polling = true;
  try {
    for (const { symbol, interval } of SIGNAL_MONITOR) {
      try {
        await processInstrumentSignal(symbol, interval, {});
      } catch (e) {
        logSignal(`ERR ${symbol}|${interval}: ${e.message}`);
      }
    }
  } finally {
    polling = false;
  }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);

  // Локальные настройки Telegram-бота (токен и chat_id читаются из tg_config.json,
  // чтобы любой браузер/вкладка на localhost:8787 работали без ручного ввода).
  if (u.pathname === '/api/telegram/config' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(readTgConfig()));
    return;
  }

  // Ручная проверка серверной карточки последнего сигнала (только с localhost)
  if (u.pathname === '/api/telegram/testSignalCard' && req.method === 'GET') {
    const remote = req.socket.remoteAddress || '';
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      res.writeHead(403); return res.end('forbidden');
    }
    try {
      const testSymbol = String(u.searchParams.get('symbol') || 'XAUUSDT').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'XAUUSDT';
      const testInterval = String(u.searchParams.get('interval') || '5m');
      const bars = await loadRawHistory(testSymbol, testInterval);
      const sig = buildServerStrategy(bars, testInterval);
      if (!sig) throw new Error('сигналов пока нет');
      const out = await sendSignalAlert(sig, testSymbol, testInterval, 'Тест', bars);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, result: out || {} }));
    } catch (e) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, description: e.message }));
    }
    return;
  }

  // Авто-отправка сигнала по запросу страницы (replica.html): страница больше не
  // рисует старую карточку сама, а просит сервер отправить новую карточку с
  // графиком и «кругляшками» — с той же дедупликацией и синхронизацией с облаком.
  if (u.pathname === '/api/telegram/signal' && req.method === 'POST') {
    const remote = req.socket.remoteAddress || '';
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      res.writeHead(403); return res.end('forbidden');
    }
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 16384) req.destroy(); });
    req.on('end', async () => {
      try {
        const body = JSON.parse(raw || '{}');
        const symbol = String(body.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const interval = String(body.interval || '15m');
        const allowed = ['1m', '5m', '15m', '30m', '1h', '60m', '4h', '1d'];
        if (!symbol || !allowed.includes(interval)) {
          res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ ok: false, error: 'нужны symbol и interval' }));
        }
        const out = await processInstrumentSignal(symbol, interval, {});
        res.writeHead(out.ok ? 200 : 502, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // Прокси отправки в Telegram: браузеру api.telegram.org часто недоступен
  // (Failed to fetch), поэтому шлём с сервера. Node fetch к Bot API на этой
  // машине нестабилен (connection reset), поэтому при ошибке дублируем запрос
  // через системный PowerShell Invoke-WebRequest (надёжныйTLS-стек Windows).
  // Тело: { token, chat_id, text } — токен хранится только в браузере клиента.
  if (u.pathname === '/api/telegram/send' && req.method === 'POST') {
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 65536) req.destroy(); });
    req.on('end', async () => {
      try {
        const { token, chat_id, text } = JSON.parse(raw || '{}');
        if (!token || !chat_id || !text) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, description: 'нужны token, chat_id и text' }));
        }
        const dkey = signalKeyFromText(text);
        if (dkey && isDuplicate(dkey)) {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ ok: true, skipped: true, description: 'дубль сигнала уже отправлен сервером' }));
        }
        if (isGoldWeekendText(text)) {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ ok: true, skipped: true, description: 'золото: выходной (сб/вс), сигнал не отправляется' }));
        }
        let textOut = String(text);
        if (textOut.indexOf('СИГНАЛ ТВХ') >= 0 && textOut.indexOf('localhost:8787') < 0) {
          textOut += '\nТерминал: http://localhost:8787/';
        }
        const payloadObj = {
          chat_id, text: textOut.slice(0, 4000), disable_web_page_preview: true
        };
        if (textOut.indexOf('СИГНАЛ ТВХ') >= 0) payloadObj.reply_markup = TG_TERM_KB_OBJ;
        const payload = JSON.stringify(payloadObj);
        let result = null;
        for (let attempt = 0; attempt < 2 && !result; attempt++) {
          try {
            const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: payload,
              signal: AbortSignal.timeout(12000)
            });
            result = { status: r.status, body: await r.text() };
          } catch (e) { /* пробуем PowerShell */ }
        }
        if (!result) result = await sendViaPowerShell(token, payload);
        const ok = result.status >= 200 && result.status < 300;
        if (ok && dkey) markSent(dkey);
        res.writeHead(ok ? 200 : result.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(result.body);
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, description: 'telegram proxy error: ' + e.message }));
      }
    });
    return;
  }

  // Карточка сигнала картинкой (скриншот) + подпись: { token, chat_id, image, caption }
  if (u.pathname === '/api/telegram/sendCard' && req.method === 'POST') {
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 2000000) req.destroy(); });
    req.on('end', async () => {
      try {
        const { token, chat_id, image, caption } = JSON.parse(raw || '{}');
        if (!token || !chat_id || !image) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, description: 'нужны token, chat_id и image' }));
        }
        const dkey = signalKeyFromText(caption);
        if (dkey && isDuplicate(dkey)) {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ ok: true, skipped: true, description: 'дубль сигнала уже отправлен сервером' }));
        }
        if (isGoldWeekendText(caption)) {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ ok: true, skipped: true, description: 'золото: выходной (сб/вс), сигнал не отправляется' }));
        }
        const photoBuf = Buffer.from(String(image).replace(/^data:image\/\w+;base64,/, ''), 'base64');
        // Страховка от уже открытых старых вкладок: старая браузерная карточка
        // 960×560 (signalCardImage) больше не отправляется в Telegram. Вместо неё
        // сервер сам пересобирает и шлёт новую карточку 1600×900 по symbol/tf
        // из подписи; если пересобрать не вышло — отказываем (старая вкладка
        // тогда упадёт в текстовую отправку, но не в старую картинку).
        const sz = pngSize(photoBuf);
        if (!sz || sz.w !== 1600 || sz.h !== 900) {
          let m = String(caption || '').match(/\b([A-Z][A-Z0-9]{1,})\s*·\s*(1m|5m|15m|30m|60m|1h|4h|1d)\b/);
          if (!m) m = String(caption || '').match(/\b((?:XAU|XAG|BTC|ETH)[A-Z0-9]{1,}|[A-Z]{3,}USDT)\b[^A-Za-z0-9]{0,8}(1m|5m|15m|30m|60m|1h|4h|1d)\b/);
          logSignal(`LEGACY card rejected size=${sz ? sz.w + 'x' + sz.h : '?'} sym=${m ? m[1] : '?'} tf=${m ? m[2] : '?'}`);
          if (m) {
            try {
              const out = await processInstrumentSignal(m[1], m[2], {});
              if (out && out.ok) {
                res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
                return res.end(JSON.stringify(Object.assign({ ok: true, rerendered: true }, out)));
              }
              logSignal(`LEGACY rerender not ok sym=${m[1]} tf=${m[2]}: ${out ? out.error || out.reason || '' : 'no-out'}`);
            } catch (e) {
              logSignal(`LEGACY rerender err sym=${m[1]} tf=${m[2]}: ${String(e.message).slice(0, 160)}`);
            }
          }
          res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ ok: false, description: 'старая карточка не отправляется; нужна новая 1600x900' }));
        }
        let result = null;
        try {
          const fd = new FormData();
          fd.append('chat_id', String(chat_id));
          fd.append('photo', new Blob([photoBuf], { type: 'image/png' }), 'signal.png');
          fd.append('caption', String(caption || '').slice(0, 1000));
          fd.append('reply_markup', TG_TERM_KB);
          const r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
            method: 'POST', body: fd, signal: AbortSignal.timeout(15000)
          });
          result = { status: r.status, body: await r.text() };
        } catch (e) { /* пробуем PowerShell */ }
        let parsed = null;
        try { parsed = JSON.parse((result && result.body) || '{}'); } catch (e) {}
        if (!result || !parsed || !parsed.ok) {
          result = await sendPhotoViaPowerShell(token, chat_id, photoBuf, caption);
        }
        const ok = result.status >= 200 && result.status < 300;
        if (ok && dkey) markSent(dkey);
        res.writeHead(ok ? 200 : result.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(result.body);
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, description: 'telegram card proxy error: ' + e.message }));
      }
    });
    return;
  }

  // Библиотека графиков — через прокси к prochart.ru (same-origin для iframe)
  if (u.pathname.startsWith('/tvlib/')) {
    await proxyTv(u.pathname, res);
    return;
  }

  if (u.pathname === '/api/tv/history') {
    try {
      const r = await fetch(`${API}/v1/history?${u.searchParams.toString()}`, {
        signal: AbortSignal.timeout(20000)
      });
      const body = await r.text();
      res.writeHead(r.ok ? 200 : r.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body);
    } catch (e) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (u.pathname === '/api/klines') {
    try {
      const bars = await loadBinance(
        u.searchParams.get('market') || 'futures',
        (u.searchParams.get('symbol') || 'BTCUSDT').toUpperCase(),
        u.searchParams.get('interval') || '15m',
        Math.min(1500, Math.max(2, +u.searchParams.get('limit') || 1000))
      );
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ bars }));
    } catch (e) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (u.pathname === '/api/history') {
    try {
      const symbol = (u.searchParams.get('symbol') || 'BTCUSDT').toUpperCase();
      const interval = u.searchParams.get('interval') || '15m';
      const pages = Math.min(12, Math.max(1, +u.searchParams.get('pages') || 6));
      const bars = await loadHistory(symbol, interval, pages);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ symbol, interval, bars }));
    } catch (e) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Главная — точная копия площадки (та же библиотека графиков).
  // Старая версия с lightweight-charts осталась на /copy и /full.
  const routes = { '/': 'replica.html', '/exact': 'replica.html', '/copy': 'charts.html',
                   '/tv': 'tv.html', '/full': 'full.html', '/lab': 'index.html' };
  const file = routes[u.pathname] || u.pathname.slice(1);
  const full = path.join(PUBLIC, file);
  if (!full.startsWith(PUBLIC) || !fs.existsSync(full)) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    // Сервер уже поднят в другом окне — это не ошибка, просто открываем браузер.
    console.log(`\n  Сервер уже запущен в другом окне — открываю браузер.\n`);
    openBrowser();
    process.exit(0);
  }
  throw e;
});

function openBrowser() {
  if (process.env.NO_OPEN === '1') return;
  require('child_process').exec(`start "" "http://localhost:${PORT}/"`, { shell: 'cmd.exe' });
}

server.listen(PORT, () => {
  console.log(`  Сервер слушает порт ${PORT}. Открываю браузер...\n`);
  // Прогреваем кэш библиотеки графиков, чтобы первая загрузка страницы была быстрой.
  setTimeout(warmTvCache, 300);
  // Серверный мониторинг сигналов: первый проход запоминает текущие сигналы
  // (без рассылки), дальше проверяем новые каждые SIGNAL_POLL_MS.
  logSignal(`START monitor=${SIGNAL_MONITOR.map(x => x.symbol + ':' + x.interval).join(',')} poll=${SIGNAL_POLL_MS}ms`);
  (async () => {
    try {
      const cloud = await fetchCloudState();
      if (cloud) {
        const merged = mergeTgStateWithCloud(cloud);
        logSignal(`CLOUD sync ${merged ? 'merged' : 'ok'} keys=${Object.keys(cloud).length}`);
      } else {
        logSignal('CLOUD sync unavailable');
      }
    } catch (e) { logSignal('CLOUD sync err: ' + e.message); }
    await checkSignalsOnce();
  })();
  setInterval(checkSignalsOnce, SIGNAL_POLL_MS);
  // Браузер открываем только когда сервер реально готов принимать запросы,
  // иначе вкладка успевает открыться раньше и показывает ошибку подключения.
  openBrowser();
});

function warmTvCache() {
  const core = [
    '/tvlib/bundles/runtime.b283dc97286bf865cf08.js',
    '/tvlib/bundles/ru.4716.e4ac74dfc9ec5374b00c.js',
    '/tvlib/bundles/6150.bda60280b05cea478076.css',
    '/tvlib/bundles/5142.2c34c8656148cc5203b7.js',
    '/tvlib/bundles/library.97ddeff81f861d17f06e.js'
  ];
  for (const p of core) {
    if (tvCache.has(p)) continue;
    fetch(TV_BASE + p.replace(/^\/tvlib/, ''), {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      signal: AbortSignal.timeout(20000)
    }).then(async r => {
      const body = Buffer.from(await r.arrayBuffer());
      if (r.ok && body.length < 8e6) {
        tvCache.set(p, { status: 200, type: r.headers.get('content-type') || 'application/octet-stream', body });
      }
    }).catch(() => {});
  }
}
