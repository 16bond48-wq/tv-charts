#!/usr/bin/env node
// Облачный монитор сигналов ТВХ (GitHub Actions, работает без включённого ноутбука).
//
// Что делает:
//   1. Каждые 5 минут (по расписанию workflow) запрашивает историю propchart по
//      XAUUSDT / BTCUSDT на 15m и 5m.
//   2. Считает стратегию ТВХ — точная копия buildServerStrategy из server.js /
//      public/replica.html (EXT_N=3, MAX_WAIT=48).
//   3. При новом закрепе (fixTime новее состояния) «занимает» сигнал в
//      cloud/state.json и коммитит это в репозиторий (чтобы локальный сервер и
//      облако не дублировали отправку).
//   4. Рисует карточку 1600×900: слева данные сигнала, справа настоящий график
//      свечей + индикатор Crypto (SVG), скриншотит headless Chrome и отправляет
//      фото в Telegram. Если картинка не получилась — отправляет текст.
//   5. Если отправка не удалась — возвращает fixTime в состоянии, чтобы
//      следующий запуск повторил попытку (в пределах 2 часов свежести).
//
// Режимы запуска:
//   node cloud/monitor.mjs                         — штатная проверка (workflow)
//   TVH_TEST=XAUUSDT:5m node cloud/monitor.mjs     — тестовая отправка «Тест» без изменения состояния
//   node cloud/monitor.mjs --test-card XAUUSDT 5m out.png — только отрисовать карточку в файл
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const API = process.env.TVH_API || 'https://api.propchart.ru';
const STATE_FILE = path.join(__dirname, 'state.json');
const FRESH_MS = +(process.env.TVH_FRESH_MS || 2 * 3600 * 1000);
const MONITORS = String(process.env.TVH_MONITOR || 'XAUUSDT:15m,XAUUSDT:5m,BTCUSDT:15m,BTCUSDT:5m')
  .split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const p = s.split(':');
    return { symbol: p[0].toUpperCase().replace(/[^A-Z0-9]/g, ''), interval: p[1] || '15m' };
  });
const TG_TOKEN = process.env.TG_TOKEN || '';
const TG_CHAT = process.env.TG_CHAT_ID || '';
const LOG_FILE = process.env.TVH_CLOUD_LOG || '';

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  if (LOG_FILE) { try { fs.appendFileSync(LOG_FILE, line + '\n', 'utf8'); } catch (e) {} }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Золото (XAUUSDT) не торгуется в субботу и воскресенье (по Москве) — такие
// сигналы не отправляем, только берём fixTime на учёт, чтобы не досылать их позже.
function isWeekendMsk(ts) {
  try {
    const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Moscow', weekday: 'short' }).format(new Date(ts));
    return wd === 'Sat' || wd === 'Sun';
  } catch (e) {
    const d = new Date(ts + 3 * 3600 * 1000).getUTCDay();
    return d === 0 || d === 6;
  }
}
function isGoldSymbol(symbol) { return /^XAU/i.test(String(symbol || '')); }

// ---------- История и стратегия (копия логики server.js) ----------

const STRAT_IV_MS = { '1m': 60000, '5m': 300000, '15m': 900000, '30m': 1800000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };

async function loadRawHistory(symbol, interval) {
  const url = `${API}/v1/history?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&endTime=${Date.now()}&limit=1000`;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'tvh-cloud-monitor/1.0' } });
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
      const bars = Array.from(map.values()).sort((a, b) => a.time - b.time);
      if (!bars.length) throw new Error('пустая история');
      return bars;
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await sleep(1200 * (attempt + 1));
    }
  }
  throw lastErr || new Error('history failed');
}

// Точная копия buildServerStrategy из server.js (EXT_N=3, MAX_WAIT=48)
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
      timeZone: 'Europe/Moscow', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
    }) + ' МСК';
  } catch (e) { return ''; }
}
function fmtFullTime(t) {
  try {
    return new Date(t).toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  } catch (e) { return ''; }
}
function fmtHM(t) {
  try {
    return new Date(t).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
  } catch (e) { return ''; }
}
function fmtAxis(v, digits) {
  try { return Number(v).toLocaleString('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits }); }
  catch (e) { return Number(v).toFixed(digits); }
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

// ---------- SVG-график для карточки ----------

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildChartSvg(bars, sig, symbol, interval, lv) {
  const W = 940, H = 700;
  const N = interval === '5m' ? 96 : 72;
  const all = bars;
  const end = all.length;
  const start = Math.max(0, end - N);
  const slice = all.slice(start, end);
  if (slice.length < 5) throw new Error('мало свечей для графика');

  const short = sig.short;
  const accent = short ? '#ff4d5a' : '#2ee6a6';
  const accentSoft = short ? 'rgba(255,77,90,.16)' : 'rgba(46,230,166,.16)';

  // Индексы событий сигнала в видимом окне
  const sigOriginTime = bars[sig.i] ? bars[sig.i].time : null;
  let fixPos = -1, extPos = -1, sigPos = -1, entryPos = -1, bluePos = -1;
  for (let i = 0; i < slice.length; i++) {
    if (slice[i].time === sig.fixTime) fixPos = i;
    if (sigOriginTime !== null && slice[i].time === sigOriginTime) sigPos = i;
    if (sig.entryTime !== null && sig.entryTime !== undefined && slice[i].time === sig.entryTime) entryPos = i;
  }
  if (entryPos < 0 && fixPos >= 0 && fixPos + 1 < slice.length) entryPos = fixPos + 1;
  if (sigPos >= 0 && fixPos > sigPos) {
    let best = -1;
    for (let i = sigPos + 1; i < fixPos; i++) {
      if (slice[i].ind === null) continue;
      if (short ? slice[i].ind > sig.level : slice[i].ind < sig.level) {
        if (bluePos < 0) bluePos = i;   // первое пересечение уровня (B1-сторона)
        if (best < 0 || (short ? slice[i].ind > slice[best].ind : slice[i].ind < slice[best].ind)) best = i;
      }
    }
    extPos = best;   // экстремум B1 (фиолетовая точка на Crypto)
  }

  // Ценовой диапазон
  let pMin = Infinity, pMax = -Infinity;
  for (const b of slice) { if (b.low < pMin) pMin = b.low; if (b.high > pMax) pMax = b.high; }
  if (isFinite(lv.entry)) { pMin = Math.min(pMin, lv.entry); pMax = Math.max(pMax, lv.entry); }
  if (!isFinite(pMin) || !isFinite(pMax) || pMax <= pMin) { pMin = pMin - 1; pMax = pMax + 1; }
  const pPad = (pMax - pMin) * 0.08;
  pMin -= pPad; pMax += pPad;

  // Диапазон индикатора
  let iMin = Infinity, iMax = -Infinity;
  for (const b of slice) { if (b.ind === null) continue; if (b.ind < iMin) iMin = b.ind; if (b.ind > iMax) iMax = b.ind; }
  if (!isFinite(iMin) || !isFinite(iMax)) { iMin = -1; iMax = 1; }
  if (iMax - iMin < 1e-9) { iMax += 1; iMin -= 1; }
  const iPad = (iMax - iMin) * 0.12;
  iMin -= iPad; iMax += iPad;
  if (isFinite(sig.level)) { iMin = Math.min(iMin, sig.level - iPad * 0.4); iMax = Math.max(iMax, sig.level + iPad * 0.4); }

  const padL = 18, padR = 100, top = 124, priceBottom = 416;
  const indTop = 462, indBottom = 636;
  const plotR = W - padR;
  const plotW = plotR - padL;
  const step = plotW / slice.length;
  const xAt = i => padL + step * (i + 0.5);
  const yP = v => priceBottom - ((v - pMin) / (pMax - pMin)) * (priceBottom - top);
  const yI = v => indBottom - ((v - iMin) / (iMax - iMin)) * (indBottom - indTop);

  const priceDigits = Math.abs(pMax) >= 1000 ? 1 : Math.abs(pMax) >= 100 ? 2 : Math.abs(pMax) >= 1 ? 4 : 6;
  const indDigits = Math.abs(iMax) >= 100 ? 0 : Math.abs(iMax) >= 10 ? 2 : 4;
  const priceFmtAxis = v => fmtAxis(v, Math.abs(pMax) >= 100 ? 2 : priceDigits);

  let out = '';
  out += `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="'DejaVu Sans','Segoe UI',Arial,sans-serif">`;
  out += `<defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0d1729"/><stop offset="1" stop-color="#090f1b"/></linearGradient>
    <linearGradient id="toolbar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#152238"/><stop offset="1" stop-color="#0e1829"/></linearGradient>
    <linearGradient id="accentLine" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${accent}" stop-opacity=".0"/><stop offset=".5" stop-color="${accent}" stop-opacity=".55"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></linearGradient>
  </defs>`;
  out += `<rect x="0" y="0" width="${W}" height="${H}" rx="18" fill="url(#bg)"/>`;
  out += `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="18" fill="none" stroke="#22344f"/>`;

  // Верхняя панель (как в терминале)
  out += `<rect x="14" y="14" width="${W - 28}" height="58" rx="12" fill="url(#toolbar)" stroke="#22344f"/>`;
  out += `<text x="32" y="49" font-size="17" font-weight="700" fill="#e8f0ff">◆ ${esc(symbol)}</text>`;
  out += `<rect x="158" y="31" width="52" height="26" rx="7" fill="#22375c" stroke="#3d5c8f"/>`;
  out += `<text x="184" y="49" font-size="14" font-weight="800" fill="#cfe2ff" text-anchor="middle">${esc(String(interval).toUpperCase())}</text>`;
  out += `<circle cx="236" cy="44" r="9" fill="#13233c" stroke="#2c4770"/><text x="236" y="48" font-size="11" font-weight="700" fill="#8fb8ff" text-anchor="middle">C</text>`;
  out += `<text x="${W - 34}" y="49" font-size="13" font-weight="700" letter-spacing="1.2" fill="#8ea6c8" text-anchor="end">PROPCHART · CRYPTO DELTA</text>`;

  // OHLC-строка последней свечи
  const lastB = slice[slice.length - 1];
  const chg = lastB.open ? ((lastB.close - lastB.open) / lastB.open) * 100 : 0;
  const chgColor = chg >= 0 ? '#26a69a' : '#ef5350';
  out += `<text x="${padL + 2}" y="98" font-size="13.5" fill="#93a6c4">`;
  out += `<tspan font-weight="700" fill="#dbe7fb">${esc(symbol)} · ${esc(String(interval).toUpperCase())}</tspan>`;
  out += `<tspan dx="16" fill="#899bb8">ОТКР <tspan fill="#d7e1f3">${esc(priceFmtAxis(lastB.open))}</tspan></tspan>`;
  out += `<tspan dx="10" fill="#899bb8">МАКС <tspan fill="#d7e1f3">${esc(priceFmtAxis(lastB.high))}</tspan></tspan>`;
  out += `<tspan dx="10" fill="#899bb8">МИН <tspan fill="#d7e1f3">${esc(priceFmtAxis(lastB.low))}</tspan></tspan>`;
  out += `<tspan dx="10" fill="#899bb8">ЗАКР <tspan fill="#d7e1f3">${esc(priceFmtAxis(lastB.close))}</tspan></tspan>`;
  out += `<tspan dx="10" fill="${chgColor}" font-weight="700">${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%</tspan>`;
  out += `</text>`;

  // Сетка цены
  const pGridN = 4;
  for (let g = 0; g <= pGridN; g++) {
    const v = pMin + ((pMax - pMin) * g) / pGridN;
    const y = yP(v);
    out += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${plotR + 14}" y2="${y.toFixed(1)}" stroke="#182740" stroke-width="1"/>`;
    out += `<text x="${plotR + 20}" y="${(y + 4).toFixed(1)}" font-size="11.5" fill="#7f95b4">${esc(fmtAxis(v, Math.abs(pMax) >= 100 ? 2 : priceDigits))}</text>`;
  }
  // Сетка индикатора
  for (let g = 0; g <= 2; g++) {
    const v = iMin + ((iMax - iMin) * g) / 2;
    const y = yI(v);
    out += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${plotR + 14}" y2="${y.toFixed(1)}" stroke="#152338" stroke-width="1"/>`;
    out += `<text x="${plotR + 20}" y="${(y + 4).toFixed(1)}" font-size="11" fill="#647b9a">${esc(fmtAxis(v, indDigits))}</text>`;
  }
  // Вертикальная сетка и подписи времени
  const timeStepMarks = 6;
  for (let k = 0; k <= timeStepMarks; k++) {
    const idx = Math.min(slice.length - 1, Math.round((slice.length - 1) * k / timeStepMarks));
    const x = xAt(idx);
    out += `<line x1="${x.toFixed(1)}" y1="${top}" x2="${x.toFixed(1)}" y2="${indBottom}" stroke="#132036" stroke-width="1"/>`;
    let label = '';
    try {
      label = new Date(slice[idx].time).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch (e) { label = ''; }
    const anchor = k === 0 ? 'start' : k === timeStepMarks ? 'end' : 'middle';
    out += `<text x="${x.toFixed(1)}" y="${indBottom + 22}" font-size="11" fill="#6f86a6" text-anchor="${anchor}">${esc(label)}</text>`;
  }

  // Свечи
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i];
    const x = xAt(i);
    const up = b.close >= b.open;
    const col = up ? '#26a69a' : '#ef5350';
    const yH = yP(b.high), yL = yP(b.low);
    const yO = yP(b.open), yC = yP(b.close);
    const bodyTop = Math.min(yO, yC);
    const bodyH = Math.max(1.2, Math.abs(yO - yC));
    const bw = Math.max(3, Math.min(13, step * 0.62));
    out += `<line x1="${x.toFixed(1)}" y1="${yH.toFixed(1)}" x2="${x.toFixed(1)}" y2="${yL.toFixed(1)}" stroke="${col}" stroke-width="1.2"/>`;
    out += `<rect x="${(x - bw / 2).toFixed(1)}" y="${bodyTop.toFixed(1)}" width="${bw.toFixed(1)}" height="${bodyH.toFixed(1)}" rx="0.8" fill="${col}"/>`;
  }

  // Линия индикатора Crypto
  let linePts = '';
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i];
    if (b.ind === null) continue;
    linePts += `${linePts ? ' ' : ''}${xAt(i).toFixed(1)},${yI(b.ind).toFixed(1)}`;
  }
  if (linePts) {
    out += `<polyline points="${linePts}" fill="none" stroke="#4f8cff" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>`;
  }

  // Разделитель панелей
  out += `<line x1="${padL}" y1="438" x2="${W - padL}" y2="438" stroke="#1c2d47"/>`;
  out += `<text x="${padL + 4}" y="${indTop + 18}" font-size="13.5" font-weight="700" fill="#d7e4f8">Crypto</text>`;
  const lastInd = [...slice].reverse().find(b => b.ind !== null);
  if (lastInd) {
    out += `<text x="${padL + 66}" y="${indTop + 18}" font-size="13" font-weight="700" fill="#4f8cff">${esc(fmtAxis(lastInd.ind, indDigits))}</text>`;
  }

  // Уровень сигнала (жёлтый пунктир) на панели индикатора
  if (isFinite(sig.level)) {
    const yLvl = yI(sig.level);
    out += `<line x1="${padL}" y1="${yLvl.toFixed(1)}" x2="${plotR + 14}" y2="${yLvl.toFixed(1)}" stroke="#f0b90b" stroke-width="1.3" stroke-dasharray="7 5" opacity=".85"/>`;
    let ly = yLvl - 8;
    if (ly < indTop + 2) { ly = indTop + 2; }
    if (ly > indBottom - 20) { ly = indBottom - 20; }
    const lx = plotR + 18;
    out += `<rect x="${lx}" y="${ly.toFixed(1)}" width="76" height="19" rx="4" fill="#3b2f08" stroke="#8a6d12"/>`;
    out += `<text x="${lx + 6}" y="${(ly + 13.5).toFixed(1)}" font-size="11" font-weight="700" fill="#f5cf4f">${esc(fmtAxis(sig.level, indDigits))}</text>`;
  }

  // Шарики событий на индикаторе — как в терминале (dotOnPane, pane 1):
  // жёлтая — экстремум A1 (уровень на свече экстремума), синяя — первое
  // пересечение уровня, фиолетовая — экстремум B1, красная — закреп.
  // Крупные, с белой обводкой и мягким ореолом, чтобы было видно в Telegram.
  const dotInd = (pos, color, r) => {
    if (pos < 0 || !slice[pos] || slice[pos].ind === null || slice[pos].ind === undefined) return;
    const cx = xAt(pos).toFixed(1), cy = yI(slice[pos].ind).toFixed(1);
    out += `<circle cx="${cx}" cy="${cy}" r="${(r + 4.5).toFixed(1)}" fill="${color}" opacity=".18"/>`;
    out += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" stroke="#ffffff" stroke-width="2"/>`;
  };
  if (sigPos >= 0 && isFinite(sig.level)) {
    const cx = xAt(sigPos).toFixed(1), cy = yI(sig.level).toFixed(1);
    out += `<circle cx="${cx}" cy="${cy}" r="12" fill="#ffd54f" opacity=".18"/>`;
    out += `<circle cx="${cx}" cy="${cy}" r="7.5" fill="#ffd54f" stroke="#ffffff" stroke-width="2"/>`;
  }
  dotInd(bluePos, '#58a6ff', 6.8);
  dotInd(extPos, '#a371f7', 7.2);
  dotInd(fixPos, '#ef5350', 7.5);

  // Вертикаль свечи закрепа и входа
  if (fixPos >= 0) {
    const xf = xAt(fixPos);
    out += `<line x1="${xf.toFixed(1)}" y1="${top}" x2="${xf.toFixed(1)}" y2="${indBottom}" stroke="#e8b84a" stroke-width="1.2" stroke-dasharray="4 4" opacity=".75"/>`;
  }
  if (entryPos >= 0) {
    const xe = xAt(entryPos);
    out += `<line x1="${xe.toFixed(1)}" y1="${top}" x2="${xe.toFixed(1)}" y2="${indBottom}" stroke="${accent}" stroke-width="1.2" stroke-dasharray="3 4" opacity=".7"/>`;
  }

  // Горизонтальная линия входа + метки на правой оси (вход и текущая цена).
  // Если цены близко — разводим плашки по вертикали, чтобы они не накладывались.
  const yC = yP(lastB.close);
  let lyC = yC - 10;
  let lyE = isFinite(lv.entry) ? yP(lv.entry) - 10 : null;
  const tagH = 21;
  if (lyE !== null && Math.abs(lyE - lyC) < tagH + 2) {
    if (lyE <= lyC) lyE = lyC - (tagH + 2); else lyE = lyC + tagH + 1;
    const minY = top - 2, maxY = priceBottom - tagH - 1;
    if (lyE < minY) {
      lyE = minY;
      if (Math.abs(lyE - lyC) < tagH + 2) lyC = Math.min(maxY, lyE + tagH + 2);
    }
    if (lyE > maxY) {
      lyE = maxY;
      if (Math.abs(lyE - lyC) < tagH + 2) lyC = Math.max(minY, lyE - (tagH + 2));
    }
  }
  if (isFinite(lv.entry)) {
    const yE = yP(lv.entry);
    out += `<line x1="${padL}" y1="${yE.toFixed(1)}" x2="${plotR + 14}" y2="${yE.toFixed(1)}" stroke="${accent}" stroke-width="1.4" stroke-dasharray="6 4" opacity=".9"/>`;
    const lx = plotR + 18;
    if (Math.abs(lyE - (yE - 10)) > 1) {
      out += `<line x1="${plotR + 14}" y1="${yE.toFixed(1)}" x2="${lx}" y2="${(lyE + tagH / 2).toFixed(1)}" stroke="${accent}" stroke-width="1"/>`;
    }
    out += `<rect x="${lx}" y="${lyE.toFixed(1)}" width="80" height="${tagH}" rx="4" fill="${accent}"/>`;
    out += `<text x="${lx + 40}" y="${(lyE + 15.2).toFixed(1)}" font-size="11.5" font-weight="800" fill="#06131a" text-anchor="middle">${esc(fmtAxis(lv.entry, Math.abs(pMax) >= 100 ? 2 : priceDigits))}</text>`;
  }
  {
    const lx = plotR + 18;
    out += `<rect x="${lx}" y="${lyC.toFixed(1)}" width="80" height="20" rx="4" fill="#2962ff"/>`;
    out += `<text x="${lx + 40}" y="${(lyC + 14.6).toFixed(1)}" font-size="11.5" font-weight="700" fill="#ffffff" text-anchor="middle">${esc(fmtAxis(lastB.close, Math.abs(pMax) >= 100 ? 2 : priceDigits))}</text>`;
  }

  // Шарики на ценовом графике — как в терминале (dotOnPane, pane 0):
  // красная — экстремум A (тень свечи экстремума) с пунктирной линией уровня
  // от свечи экстремума до правого края, зелёная — точка входа (ТВХ).
  // Треугольника у свечи входа больше нет — в терминале его нет.
  // Шарики чуть меньше (r=6.5 вместо 8) и уведены от свечей на 14px за край
  // свечи: красная — за тень экстремума, зелёная — за край свечи входа
  // (SHORT выше свечи, LONG ниже). Линии уровней остаются на точных ценах.
  const dotPrice = (x, y, color) => {
    out += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="10" fill="${color}" opacity=".18"/>`;
    out += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="6.5" fill="${color}" stroke="#ffffff" stroke-width="2"/>`;
  };
  if (sigPos >= 0) {
    const extPrice = short ? slice[sigPos].high : slice[sigPos].low;
    const yExt = yP(extPrice);
    out += `<line x1="${xAt(sigPos).toFixed(1)}" y1="${yExt.toFixed(1)}" x2="${plotR + 14}" y2="${yExt.toFixed(1)}" stroke="#ef5350" stroke-width="1.1" stroke-dasharray="5 4" opacity=".5"/>`;
    dotPrice(xAt(sigPos), yExt + (short ? -14 : 14), '#ef5350');
  }
  if (entryPos >= 0 && isFinite(lv.entry)) {
    const entryTipY = short ? yP(slice[entryPos].high) : yP(slice[entryPos].low);
    dotPrice(xAt(entryPos), entryTipY + (short ? -14 : 14), '#39d353');
  }
  // Плашка направления в правом верхнем углу графика
  out += `<rect x="${plotR - 122}" y="${top + 4}" width="122" height="26" rx="13" fill="${accentSoft}" stroke="${accent}"/>`;
  out += `<text x="${plotR - 61}" y="${top + 21.5}" font-size="12.5" font-weight="800" letter-spacing="1.2" fill="${accent}" text-anchor="middle">${short ? 'SHORT' : 'LONG'} · ТВХ</text>`;

  // Нижняя подпись
  out += `<text x="${padL + 2}" y="${H - 10}" font-size="10.5" font-weight="600" letter-spacing="1.6" fill="#5d7392">TIME (UTC+3) · PROPCHART · SIGNAL CHART</text>`;
  out += `<text x="${W - 22}" y="${H - 10}" font-size="10.5" font-weight="600" letter-spacing="1.4" fill="#5d7392" text-anchor="end">ТВХ SIGNAL PRO · CLOUD</text>`;
  out += `</svg>`;
  return out;
}

// ---------- Карточка 1600×900 ----------

function buildCardHtml(d, chartSvg) {
  const short = d.side === 'SHORT';
  const accent = short ? '#ff4d5a' : '#2ee6a6';
  const accentSoft = short ? 'rgba(255,77,90,.14)' : 'rgba(46,230,166,.14)';
  const gradA = short ? '#ffb3b9' : '#a9fbe0';
  const gradB = short ? '#ff4d5a' : '#2ee6a6';
  const gradC = short ? '#c2202f' : '#0f9c70';
  const dirWord = short ? 'SHORT' : 'LONG';
  const subWord = short ? 'СИГНАЛ НА ПРОДАЖУ' : 'СИГНАЛ НА ПОКУПКУ';
  const stratWord = short ? 'МЕДВЕЖИЙ СИГНАЛ' : 'БЫЧИЙ СИГНАЛ';
  const arrow = short ? '▼' : '▲';
  const kicker = d.prefix ? String(d.prefix).toUpperCase() + ' · ТОРГОВЫЙ СИГНАЛ' : 'ТОРГОВЫЙ СИГНАЛ';
  const ticker = esc(d.ticker);
  const tf = esc(d.tfLabel);
  const tfUpper = tf.toUpperCase();
  const dirSize = short ? '148px' : '178px';

  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{width:1600px;height:900px;overflow:hidden}
  body{font-family:"DejaVu Sans","Segoe UI","Liberation Sans",Arial,sans-serif;background:#060f0d;color:#eaf3ef;-webkit-font-smoothing:antialiased}
  .card{position:relative;width:1600px;height:900px;padding:16px;
    background:
      radial-gradient(900px 640px at 10% 112%, rgba(34,197,134,.22), transparent 62%),
      radial-gradient(820px 560px at 96% -8%, rgba(34,197,134,.17), transparent 58%),
      linear-gradient(135deg,#06110e 0%,#0a1b16 48%,#0d221b 100%);}
  .card:before{content:"";position:absolute;inset:0;pointer-events:none;
    background-image:linear-gradient(rgba(255,255,255,.028) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.028) 1px,transparent 1px);
    background-size:58px 58px;}
  .frame{position:relative;width:100%;height:100%;border-radius:30px;padding:2px;
    background:linear-gradient(120deg,rgba(233,196,106,.85),rgba(46,230,166,.55) 26%,rgba(255,255,255,.10) 58%,rgba(233,196,106,.72));}
  .inner{position:relative;width:100%;height:100%;border-radius:28px;padding:30px 40px 20px 44px;
    background:linear-gradient(135deg,rgba(8,20,17,.97),rgba(9,26,21,.97));overflow:hidden;display:flex;flex-direction:column;}
  .inner:after{content:"";position:absolute;left:-140px;top:-160px;width:560px;height:560px;border-radius:50%;
    background:radial-gradient(circle, rgba(46,230,166,.10), transparent 65%);pointer-events:none}
  .toprow{display:flex;align-items:center;justify-content:space-between;height:46px;flex:0 0 auto;position:relative;z-index:2}
  .brand{display:flex;align-items:center;gap:14px}
  .logo{width:22px;height:22px;background:linear-gradient(135deg,#f4d58a,#d9a441);transform:rotate(45deg);border-radius:4px;
    box-shadow:0 0 16px rgba(233,196,106,.55);margin-left:6px}
  .brand-name{font-size:27px;font-weight:800;letter-spacing:3px;color:#f4f7f5;line-height:1.05}
  .brand-sub{font-size:11.5px;font-weight:600;letter-spacing:2.6px;color:#c8a85c;margin-top:3px}
  .pill{font-size:13px;font-weight:700;letter-spacing:2px;color:#cfe9df;padding:9px 22px;border-radius:20px;
    border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.035)}
  .mid{flex:1 1 auto;display:flex;align-items:stretch;gap:28px;margin-top:16px;min-height:0;position:relative;z-index:2}
  .left{width:560px;flex:0 0 560px;display:flex;flex-direction:column;padding-top:6px}
  .kicker{font-size:16px;font-weight:700;letter-spacing:4.2px;color:#e3b954}
  .dir{font-size:${dirSize};font-weight:900;letter-spacing:-3px;line-height:.93;margin-top:8px;text-transform:uppercase;
    background:linear-gradient(180deg,${gradA} 0%,${gradB} 56%,${gradC} 100%);
    -webkit-background-clip:text;background-clip:text;color:transparent;
    filter:drop-shadow(0 0 26px ${short ? 'rgba(255,77,90,.35)' : 'rgba(46,230,166,.32)'});}
  .dirsub{font-size:33px;font-weight:800;letter-spacing:.6px;color:#f2f7f5;margin-top:10px}
  .diamond{width:10px;height:10px;background:linear-gradient(135deg,#f4d58a,#d9a441);transform:rotate(45deg);margin:14px 0 12px 4px;
    box-shadow:0 0 10px rgba(233,196,106,.5)}
  .strategy{display:flex;align-items:center;gap:16px;border-radius:18px;padding:13px 18px;
    background:linear-gradient(120deg,${accentSoft},rgba(255,255,255,.02));border:1px solid ${short ? 'rgba(255,77,90,.42)' : 'rgba(46,230,166,.40)'};}
  .s-icon{width:52px;height:52px;flex:0 0 52px;border-radius:50%;display:flex;align-items:center;justify-content:center;
    border:2px solid ${accent};color:${accent};font-size:19px;background:rgba(0,0,0,.18)}
  .s-label{font-size:10.5px;font-weight:700;letter-spacing:2.4px;color:#9fb3ad}
  .s-title{font-size:26px;font-weight:800;color:${accent};line-height:1.15;margin-top:1px}
  .s-line{font-size:14px;color:#c9d6d2;margin-top:2px;font-weight:500}
  .stats{display:flex;gap:10px;margin-top:14px}
  .stat{flex:1;border-radius:14px;padding:9px 12px 10px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08)}
  .st-label{font-size:10px;font-weight:700;letter-spacing:1.4px;color:#8fa39d;white-space:nowrap}
  .st-val{font-size:21px;font-weight:800;margin-top:3px;white-space:nowrap;letter-spacing:0}
  .st-val.entry{color:${accent}} .st-val.sl{color:#ff6b74} .st-val.tp{color:#39d353}
  .chips{display:flex;gap:10px;margin-top:15px;flex-wrap:nowrap}
  .chip{font-size:13px;font-weight:700;letter-spacing:1.2px;padding:8px 18px;border-radius:20px;white-space:nowrap;
    border:1px solid rgba(255,255,255,.16);color:#d6e2de;background:rgba(255,255,255,.03)}
  .chip.gold{color:#f0cf7d;border-color:rgba(233,196,106,.55);background:rgba(233,196,106,.08)}
  .chip.accent{color:${accent};border-color:${short ? 'rgba(255,77,90,.55)' : 'rgba(46,230,166,.55)'};background:${accentSoft}}
  .when{font-size:13.5px;color:#9eafa9;margin-top:13px;font-weight:500}
  .right{flex:1 1 auto;min-width:0;display:flex;align-items:center;justify-content:center}
  .chart-wrap{width:100%;aspect-ratio:940 / 700;border-radius:22px;padding:8px;background:linear-gradient(160deg,#101d2c,#0b1521);
    border:1px solid rgba(255,255,255,.10);box-shadow:0 16px 44px rgba(0,0,0,.38), inset 0 1px 0 rgba(255,255,255,.05);overflow:hidden}
  .chart-wrap svg{display:block;width:100%;height:100%;border-radius:14px}
  .footrow{flex:0 0 auto;display:flex;justify-content:space-between;align-items:center;margin-top:14px;padding-top:11px;
    border-top:1px solid rgba(255,255,255,.09);font-size:11.5px;font-weight:600;letter-spacing:3px;color:#7f918c;position:relative;z-index:2}
  </style></head><body>
  <div class="card"><div class="frame"><div class="inner">
    <div class="toprow">
      <div class="brand"><div class="logo"></div><div><div class="brand-name">ТВХ SIGNAL PRO</div><div class="brand-sub">АВТОРСКАЯ СТРАТЕГИЯ · ${ticker}</div></div></div>
      <div class="pill">CRYPTO DELTA · ${tfUpper} · TV CHARTS</div>
    </div>
    <div class="mid">
      <div class="left">
        <div class="kicker">${esc(kicker)}</div>
        <div class="dir">${dirWord}</div>
        <div class="dirsub">${subWord}</div>
        <div class="diamond"></div>
        <div class="strategy">
          <div class="s-icon">${arrow}</div>
          <div>
            <div class="s-label">СТРАТЕГИЯ</div>
            <div class="s-title">${stratWord}</div>
            <div class="s-line">${ticker} · ${tf} · вход ${esc(d.entry)} $</div>
          </div>
        </div>
        <div class="stats">
          <div class="stat"><div class="st-label">ТОЧКА ВХОДА (ТВХ)</div><div class="st-val entry">${esc(d.entry)} $</div></div>
          <div class="stat"><div class="st-label">STOP LOSS</div><div class="st-val sl">${esc(d.sl)} $</div></div>
          <div class="stat"><div class="st-label">TAKE PROFIT</div><div class="st-val tp">${esc(d.tp)} $</div></div>
        </div>
        <div class="chips"><span class="chip gold">${ticker}</span><span class="chip accent">${tfUpper} · ${esc(d.timeHM)}</span><span class="chip">CRYPTO DELTA</span></div>
        <div class="when">Время сигнала: ${esc(d.whenFull)} (МСК)</div>
      </div>
      <div class="right">
        <div class="chart-wrap">${chartSvg}</div>
      </div>
    </div>
    <div class="footrow"><div>ТВХ SIGNAL PRO · ТЕРМИНАЛ СИГНАЛОВ</div><div>${ticker} · CRYPTO DELTA · ТВХ</div></div>
  </div></div></div>
  </body></html>`;
}

function buildSignalCardHtml(sig, symbol, interval, bars, prefix) {
  const lv = signalLevels(sig, symbol, interval);
  const svg = buildChartSvg(bars, sig, symbol, interval, lv);
  const whenTs = sig.entryTime || sig.fixTime;
  const html = buildCardHtml({
    side: sig.short ? 'SHORT' : 'LONG',
    ticker: symbol, tfLabel: interval, prefix: prefix || '',
    entry: fmtPriceShort(lv.entry), sl: fmtPriceShort(lv.sl), tp: fmtPriceShort(lv.tp),
    whenFull: fmtFullTime(whenTs), timeHM: fmtHM(whenTs)
  }, svg);
  return { html, lv };
}

function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser', '/usr/bin/chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : null,
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch (e) {} }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium-browser', 'chromium']) {
    const r = spawnSync('which', [name], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once('error', () => resolve(0));
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

class CDP {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.nextId = 1; this.pending = new Map(); }
  connect() {
    return new Promise((resolve, reject) => {
      try { this.ws = new WebSocket(this.wsUrl); } catch (e) { return reject(e); }
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error('CDP websocket error'));
      this.ws.onmessage = ev => {
        let m;
        try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.id && this.pending.has(m.id)) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error)));
          else p.resolve(m.result);
        }
      };
    });
  }
  send(method, params) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      try { this.ws.send(JSON.stringify({ id, method, params: params || {} })); }
      catch (e) { this.pending.delete(id); reject(e); }
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r && r.exceptionDetails) throw new Error('page eval: ' + (r.exceptionDetails.text || 'error'));
    return r && r.result ? r.result.value : undefined;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function launchChromeForCard(chrome, profileDir) {
  const port = await freePort();
  if (!port) throw new Error('нет свободного порта для Chrome');
  const args = [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--disable-translate',
    '--window-size=1600,900',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    'about:blank'
  ];
  const proc = spawn(chrome, args, { stdio: 'ignore', windowsHide: true });
  let cdp = null;
  const close = async () => {
    try { if (cdp) cdp.close(); } catch (e) {}
    try { proc.kill(); } catch (e) {}
    await sleep(350);
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); } catch (e) {}
  };
  try {
    let target = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
        const list = await r.json();
        target = list.find(x => x.type === 'page');
        if (target) break;
      } catch (e) {}
      await sleep(200);
    }
    if (!target) throw new Error('DevTools не поднялся');
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
  } catch (e) {
    await close();
    throw e;
  }
  return { cdp, close };
}

async function renderCardPng(html) {
  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome не найден в системе');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvh_cloud_card_'));
  const htmlPath = path.join(dir, 'card.html');
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(htmlPath, html, 'utf8');
  const { cdp, close } = await launchChromeForCard(chrome, profileDir);
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: pathToFileURL(htmlPath).href });
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      try {
        const ok = await cdp.eval(`(function(){ return document.readyState === 'complete' && document.body && document.querySelectorAll('.chart-wrap svg').length === 1; })()`);
        if (ok) break;
      } catch (e) {}
    }
    await sleep(450);
    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png', clip: { x: 0, y: 0, width: 1600, height: 900, scale: 1 }
    });
    if (!shot || !shot.data) throw new Error('пустой скриншот карточки');
    const buf = Buffer.from(shot.data, 'base64');
    if (buf.length < 15000) throw new Error('пустой скриншот карточки (' + buf.length + ' байт)');
    return buf;
  } finally {
    await close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); } catch (e) {}
  }
}

// ---------- Telegram ----------

// Кнопка «Открыть терминал» под карточкой/текстом: обычный текст ссылки
// в подписи бот не делает кликабельным, а inline-кнопка — делает.
const TG_TERM_KB = JSON.stringify({ inline_keyboard: [[{ text: 'Открыть терминал', url: 'https://16bond48-wq.github.io/tv-charts/' }]] });

async function tgSendPhoto(photoBuf, caption) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = new FormData();
      fd.append('chat_id', String(TG_CHAT));
      fd.append('photo', new Blob([photoBuf], { type: 'image/png' }), 'signal.png');
      fd.append('caption', String(caption || '').slice(0, 1024));
      fd.append('reply_markup', TG_TERM_KB);
      const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendPhoto`, {
        method: 'POST', body: fd, signal: AbortSignal.timeout(30000)
      });
      const txt = await r.text();
      if (r.ok) return JSON.parse(txt);
      lastErr = new Error(`sendPhoto ${r.status}: ${txt.slice(0, 200)}`);
      if (r.status === 400 || r.status === 401 || r.status === 403) break;
    } catch (e) { lastErr = e; }
    await sleep(1500 * (attempt + 1));
  }
  throw lastErr || new Error('sendPhoto failed');
}

async function tgSendText(text) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: String(TG_CHAT), text: String(text).slice(0, 4000), disable_web_page_preview: true, reply_markup: JSON.parse(TG_TERM_KB) }),
        signal: AbortSignal.timeout(20000)
      });
      const txt = await r.text();
      if (r.ok) return JSON.parse(txt);
      lastErr = new Error(`sendMessage ${r.status}: ${txt.slice(0, 200)}`);
      if (r.status === 400 || r.status === 401 || r.status === 403) break;
    } catch (e) { lastErr = e; }
    await sleep(1500 * (attempt + 1));
  }
  throw lastErr || new Error('sendMessage failed');
}

async function sendSignal(sig, symbol, interval, bars, prefix) {
  if (!TG_TOKEN || !TG_CHAT) throw new Error('TG_TOKEN / TG_CHAT_ID не заданы');
  const lv = signalLevels(sig, symbol, interval);
  const caption = signalCaption(interval, symbol, sig, lv, prefix || '');
  let photo = null;
  try {
    const { html } = buildSignalCardHtml(sig, symbol, interval, bars, prefix);
    photo = await renderCardPng(html);
  } catch (e) {
    log(`CARD fail ${symbol}|${interval}: ${e.message}`);
  }
  if (photo) {
    try {
      const res = await tgSendPhoto(photo, caption);
      log(`SENT photo ${symbol}|${interval} bytes=${photo.length} msg=${res && res.result ? res.result.message_id : '?'}`);
      return;
    } catch (e) {
      log(`PHOTO send fail ${symbol}|${interval}: ${e.message}`);
    }
  }
  await tgSendText(caption);
  log(`SENT text ${symbol}|${interval}`);
}

// ---------- Состояние в репозитории (cloud/state.json) ----------

function readState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const d = JSON.parse(raw);
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  } catch (e) { return {}; }
}
function writeState(st) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2) + '\n', 'utf8');
}
function git(args, opts) {
  const r = spawnSync('git', ['-C', ROOT, ...args], Object.assign({ encoding: 'utf8', timeout: 60000 }, opts || {}));
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${String((r.stderr || r.stdout || '')).trim().slice(0, 260)}`);
  return r.stdout || '';
}
function ensureGitIdentity() {
  const name = spawnSync('git', ['-C', ROOT, 'config', 'user.name'], { encoding: 'utf8' });
  if (name.status !== 0 || !name.stdout.trim()) {
    git(['config', 'user.name', 'tvh-cloud-bot']);
  }
  const email = spawnSync('git', ['-C', ROOT, 'config', 'user.email'], { encoding: 'utf8' });
  if (email.status !== 0 || !email.stdout.trim()) {
    git(['config', 'user.email', 'tvh-cloud-bot@users.noreply.github.com']);
  }
}
function commitAndPush(message) {
  git(['add', 'cloud/state.json']);
  const diff = spawnSync('git', ['-C', ROOT, 'diff', '--cached', '--quiet']);
  if (diff.status === 0) return false; // нет изменений
  git(['commit', '-m', message]);
  git(['push', 'origin', 'HEAD:main']);
  return true;
}
function resetToRemote() {
  git(['fetch', 'origin', 'main']);
  git(['reset', '--hard', 'origin/main']);
}

async function claimAndPush(pending, primeUpdates) {
  // pending: [{key, fixTime, ...}], primeUpdates: {key: fixTime}
  ensureGitIdentity();
  const remaining = new Map(pending.map(p => [p.key, p]));
  const primes = Object.assign({}, primeUpdates || {});
  let lastErr = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const cur = readState();
      for (const [k, v] of Object.entries(primes)) {
        if ((+cur[k] || 0) < v) cur[k] = v;
      }
      const claimed = [];
      for (const [k, p] of [...remaining]) {
        if ((+cur[k] || 0) >= p.fixTime) {
          remaining.delete(k);
          log(`claimed elsewhere ${k} fix=${p.fixTime}`);
          continue;
        }
        cur[k] = p.fixTime;
        claimed.push(k);
      }
      const changed = JSON.stringify(cur) !== JSON.stringify(readState());
      if (changed) writeState(cur);
      commitAndPush(`cloud: state (${claimed.length ? claimed.join(', ') : 'prime/heartbeat'})`);
      return { cur, claimed };
    } catch (e) {
      lastErr = e;
      log(`state push attempt ${attempt} failed: ${e.message}`);
      await sleep(1500 * attempt);
      try { resetToRemote(); } catch (e2) { log(`reset failed: ${e2.message}`); }
    }
  }
  throw lastErr || new Error('state sync failed');
}

async function revertFailed(failed) {
  if (!failed.length) return;
  ensureGitIdentity();
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      resetToRemote();
      const cur = readState();
      let changed = false;
      for (const p of failed) {
        if ((+cur[p.key] || 0) === p.fixTime) { cur[p.key] = p.prev; changed = true; }
      }
      if (!changed) return;
      writeState(cur);
      git(['add', 'cloud/state.json']);
      git(['commit', '-m', `cloud: revert failed send (${failed.map(f => f.key).join(', ')})`]);
      git(['push', 'origin', 'HEAD:main']);
      log(`reverted state for: ${failed.map(f => f.key).join(', ')}`);
      return;
    } catch (e) {
      log(`revert attempt ${attempt} failed: ${e.message}`);
      await sleep(1500 * attempt);
    }
  }
}

// ---------- Основные сценарии ----------

async function testSend(spec) {
  const p = String(spec || '').split(':');
  const symbol = (p[0] || 'XAUUSDT').toUpperCase();
  const interval = p[1] || '5m';
  log(`TEST send ${symbol}|${interval}`);
  const bars = await loadRawHistory(symbol, interval);
  const sig = buildServerStrategy(bars, interval);
  if (!sig) throw new Error('сигналов пока нет');
  await sendSignal(sig, symbol, interval, bars, 'Тест');
}

async function testCardFile(symbol, interval, outPath) {
  const bars = await loadRawHistory(symbol, interval);
  const sig = buildServerStrategy(bars, interval);
  if (!sig) throw new Error('сигналов пока нет');
  const { html, lv } = buildSignalCardHtml(sig, symbol, interval, bars, '');
  const buf = await renderCardPng(html);
  fs.writeFileSync(outPath, buf);
  log(`CARD ${symbol}|${interval} ${sig.short ? 'SHORT' : 'LONG'} entry=${fmtPriceShort(lv.entry)} fix=${sig.fixTime} -> ${outPath} (${buf.length} bytes)`);
}

async function main() {
  if (process.env.TVH_TEST) {
    await testSend(process.env.TVH_TEST);
    return;
  }

  const state = readState();
  let primeUpdates = {};
  const pending = [];
  let hadError = false;

  for (const { symbol, interval } of MONITORS) {
    if (!symbol) continue;
    const key = `${symbol}|${interval}`;
    try {
      const bars = await loadRawHistory(symbol, interval);
      const sig = buildServerStrategy(bars, interval);
      if (!sig) { log(`no signal ${key}`); continue; }
      const prev = +state[key] || 0;
      if (sig.fixTime <= prev) { log(`ok ${key} fix=${sig.fixTime} (state ${prev})`); continue; }
      const fresh = Date.now() - sig.fixTime <= FRESH_MS;
      const goldWeekend = isGoldSymbol(symbol) && isWeekendMsk(sig.entryTime || sig.fixTime);
      if (!prev || !fresh || goldWeekend) {
        primeUpdates[key] = sig.fixTime;
        log(`prime/skip ${key} fix=${sig.fixTime} fresh=${fresh}${goldWeekend ? ' weekend-gold' : ''}`);
        continue;
      }
      pending.push({ key, symbol, interval, sig, bars, prev, fixTime: sig.fixTime });
      log(`NEW signal ${key} ${sig.short ? 'SHORT' : 'LONG'} fix=${sig.fixTime}`);
    } catch (e) {
      hadError = true;
      log(`ERR ${key}: ${e.message}`);
    }
  }

  if (!pending.length) {
    if (Object.keys(primeUpdates).length) {
      try { await claimAndPush([], primeUpdates); } catch (e) { log(`prime save failed: ${e.message}`); hadError = true; }
    }
    if (hadError) process.exitCode = 1;
    return;
  }

  let claim;
  try {
    claim = await claimAndPush(pending, primeUpdates);
  } catch (e) {
    log(`claim failed, ничего не отправлено: ${e.message}`);
    process.exitCode = 1;
    return;
  }

  const failed = [];
  for (const key of claim.claimed) {
    const p = pending.find(x => x.key === key);
    if (!p) continue;
    try {
      log(`SEND ${key} ${p.sig.short ? 'SHORT' : 'LONG'} fix=${p.fixTime} entry=${signalLevels(p.sig, p.symbol, p.interval).entry}`);
      await sendSignal(p.sig, p.symbol, p.interval, p.bars, '');
    } catch (e) {
      log(`ERR send ${key}: ${e.message}`);
      failed.push(p);
    }
  }
  // Сигналы, которые уже были заняты локальным сервером/другим запуском, не отправляем.
  for (const p of pending) {
    if (!claim.claimed.includes(p.key)) log(`SKIP ${p.key} — уже отправлен (state=${claim.cur[p.key]})`);
  }
  if (failed.length) {
    await revertFailed(failed);
    process.exitCode = 1;
  }
}

// Запуск только при прямом вызове (node cloud/monitor.mjs ...). При импорте из
// server.js (локальная отправка карточек) модуль отдаёт только функции.
const isDirectRun = (() => {
  try {
    if (!process.argv[1]) return false;
    return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
  } catch (e) { return false; }
})();

if (isDirectRun) {
  const args = process.argv.slice(2);
  if (args[0] === '--test-card') {
    testCardFile(args[1] || 'XAUUSDT', args[2] || '5m', args[3] || path.join(os.tmpdir(), 'tvh_cloud_card.png'))
      .catch(e => { console.error('ERR', e.message); process.exitCode = 1; });
  } else {
    main().catch(e => { console.error('FATAL', e && e.stack || e); process.exitCode = 1; });
  }
}

export {
  loadRawHistory, buildServerStrategy, signalLevels, signalCaption,
  buildChartSvg, buildCardHtml, buildSignalCardHtml, renderCardPng, findChrome
};
