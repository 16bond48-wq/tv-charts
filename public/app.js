'use strict';

const $ = id => document.getElementById(id);
const cv = $('cv'), ctx = cv.getContext('2d');
const eqCv = $('eq'), eqCtx = eqCv.getContext('2d');

let bars = [];        // {t,o,h,l,c,v,tb,d,s}
let z = [];           // расхождение
let trades = [];
let view = { from: 0, count: 320 };

const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
const std = a => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))) || 1e-12; };
const fmt = (v, d = 2) => v.toLocaleString('ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d });

// ---------- расчёты ----------

function computeZ(N) {
  const close = bars.map(b => b.c), ser = bars.map(b => b.s);
  const out = new Array(bars.length).fill(NaN);
  for (let i = N; i < bars.length; i++) {
    const pw = close.slice(i - N, i + 1), sw = ser.slice(i - N, i + 1);
    out[i] = (pw[pw.length - 1] - mean(pw)) / std(pw) - (sw[sw.length - 1] - mean(sw)) / std(sw);
  }
  return out;
}

// Строгий бэктест: пока сделка открыта, новые сигналы игнорируются.
function backtest(N, K, thr, fee, mode) {
  const res = [];
  let busyUntil = -1;
  for (let i = N; i < bars.length - K - 1; i++) {
    if (i <= busyUntil || isNaN(z[i])) continue;
    let side = 0;
    if (z[i] > thr) side = mode === -1 ? -1 : 1;
    else if (z[i] < -thr) side = mode === -1 ? 1 : -1;
    if (!side) continue;
    const entry = bars[i + 1].o, exit = bars[i + K].c;
    res.push({
      i, iExit: i + K, t: bars[i].t, side, entry, exit,
      pnl: side * (exit / entry - 1) * 100 - fee
    });
    busyUntil = i + K;
  }
  return res;
}

function stats(list) {
  if (!list.length) return null;
  const p = list.map(t => t.pnl);
  const gp = p.filter(x => x > 0).reduce((s, x) => s + x, 0);
  const gl = -p.filter(x => x < 0).reduce((s, x) => s + x, 0);
  let eq = 0, peak = 0, dd = 0;
  const curve = p.map(x => { eq += x; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); return eq; });
  return {
    n: p.length, total: eq, avg: mean(p),
    win: p.filter(x => x > 0).length / p.length,
    pf: gl > 0 ? gp / gl : Infinity,
    t: p.length > 2 ? mean(p) / (std(p) / Math.sqrt(p.length)) : 0,
    dd, curve
  };
}

// ---------- отрисовка ----------

function resize() {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.parentElement.clientWidth, h = Math.max(420, window.innerHeight - 150);
  cv.width = w * dpr; cv.height = h * dpr; cv.style.height = h + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  eqCv.width = eqCv.clientWidth * dpr; eqCv.height = 70 * dpr;
  eqCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function draw() {
  const w = cv.width / (window.devicePixelRatio || 1), h = cv.height / (window.devicePixelRatio || 1);
  ctx.clearRect(0, 0, w, h);
  if (!bars.length) return;

  const PAD = 56;
  const hPrice = Math.round(h * 0.52), hInd = Math.round(h * 0.24), hZ = h - hPrice - hInd - 24;
  const from = Math.max(0, view.from), to = Math.min(bars.length, from + view.count);
  const slice = bars.slice(from, to);
  if (!slice.length) return;
  const bw = (w - PAD) / slice.length;

  const css = getComputedStyle(document.documentElement);
  const C = k => css.getPropertyValue(k).trim();

  // --- панель цены ---
  const hi = Math.max(...slice.map(b => b.h)), lo = Math.min(...slice.map(b => b.l));
  const yP = v => 12 + (hi - v) / (hi - lo || 1) * (hPrice - 24);

  ctx.strokeStyle = C('--line'); ctx.lineWidth = 1;
  ctx.fillStyle = C('--dim'); ctx.font = '11px system-ui'; ctx.textAlign = 'left';
  for (let g = 0; g <= 4; g++) {
    const v = lo + (hi - lo) * g / 4, y = Math.round(yP(v)) + .5;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w - PAD, y); ctx.stroke();
    ctx.fillText(fmt(v, 1), w - PAD + 6, y + 4);
  }

  slice.forEach((b, i) => {
    const x = i * bw + bw / 2, up = b.c >= b.o;
    ctx.strokeStyle = ctx.fillStyle = up ? C('--up') : C('--dn');
    ctx.beginPath(); ctx.moveTo(x, yP(b.h)); ctx.lineTo(x, yP(b.l)); ctx.stroke();
    const y1 = yP(Math.max(b.o, b.c)), y2 = yP(Math.min(b.o, b.c));
    ctx.fillRect(x - Math.max(1, bw * .35), y1, Math.max(1.5, bw * .7), Math.max(1, y2 - y1));
  });

  // маркеры сделок
  for (const tr of trades) {
    if (tr.i < from || tr.i >= to) continue;
    const x = (tr.i - from) * bw + bw / 2;
    const y = tr.side > 0 ? yP(bars[tr.i].l) + 14 : yP(bars[tr.i].h) - 14;
    ctx.fillStyle = tr.side > 0 ? C('--up') : C('--dn');
    ctx.beginPath();
    ctx.moveTo(x, tr.side > 0 ? y - 8 : y + 8);
    ctx.lineTo(x - 5, y); ctx.lineTo(x + 5, y);
    ctx.closePath(); ctx.fill();
  }

  // --- панель индикатора ---
  const top2 = hPrice + 12;
  const si = slice.map(b => b.s);
  const sHi = Math.max(...si), sLo = Math.min(...si);
  const yS = v => top2 + (sHi - v) / (sHi - sLo || 1) * (hInd - 20);

  ctx.strokeStyle = C('--line');
  ctx.beginPath(); ctx.moveTo(0, top2 - 6); ctx.lineTo(w - PAD, top2 - 6); ctx.stroke();

  // нормированная цена поверх — чтобы расхождение было видно глазом
  ctx.strokeStyle = 'rgba(255,255,255,.22)'; ctx.lineWidth = 1; ctx.beginPath();
  slice.forEach((b, i) => {
    const norm = (b.c - lo) / (hi - lo || 1);
    const y = top2 + (1 - norm) * (hInd - 20);
    i ? ctx.lineTo(i * bw + bw / 2, y) : ctx.moveTo(i * bw + bw / 2, y);
  });
  ctx.stroke();

  ctx.strokeStyle = C('--ind'); ctx.lineWidth = 1.6; ctx.beginPath();
  slice.forEach((b, i) => { const x = i * bw + bw / 2, y = yS(b.s); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.stroke();

  ctx.fillStyle = C('--ind'); ctx.font = '11px system-ui';
  ctx.fillText('индикатор', 6, top2 + 12);
  ctx.fillStyle = 'rgba(255,255,255,.4)';
  ctx.fillText('цена (нормированная)', 78, top2 + 12);

  // --- панель расхождения ---
  const top3 = top2 + hInd;
  const thr = +$('thr').value;
  const zSlice = z.slice(from, to).map(v => isNaN(v) ? 0 : v);
  const zMax = Math.max(3, ...zSlice.map(Math.abs));
  const yZ = v => top3 + (zMax - v) / (2 * zMax) * (hZ - 16);

  ctx.strokeStyle = C('--line');
  ctx.beginPath(); ctx.moveTo(0, top3 - 6); ctx.lineTo(w - PAD, top3 - 6); ctx.stroke();

  ctx.setLineDash([3, 3]); ctx.strokeStyle = C('--acc');
  for (const lv of [thr, -thr]) {
    const y = Math.round(yZ(lv)) + .5;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w - PAD, y); ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.strokeStyle = 'rgba(255,255,255,.15)';
  const y0 = Math.round(yZ(0)) + .5;
  ctx.beginPath(); ctx.moveTo(0, y0); ctx.lineTo(w - PAD, y0); ctx.stroke();

  zSlice.forEach((v, i) => {
    const x = i * bw + bw / 2;
    ctx.strokeStyle = Math.abs(v) >= thr ? C('--acc') : 'rgba(120,132,150,.55)';
    ctx.lineWidth = Math.max(1, bw * .5);
    ctx.beginPath(); ctx.moveTo(x, yZ(0)); ctx.lineTo(x, yZ(v)); ctx.stroke();
  });
  ctx.lineWidth = 1;
  ctx.fillStyle = C('--dim'); ctx.fillText('расхождение z', 6, top3 + 12);
  ctx.textAlign = 'left';
  ctx.fillText('+' + thr + 'σ', w - PAD + 6, yZ(thr) + 4);
  ctx.fillText('−' + thr + 'σ', w - PAD + 6, yZ(-thr) + 4);

  // шкала времени
  ctx.fillStyle = C('--dim'); ctx.textAlign = 'center';
  const step = Math.max(1, Math.floor(slice.length / 8));
  for (let i = 0; i < slice.length; i += step) {
    const dt = new Date(slice[i].t);
    ctx.fillText(dt.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }),
      i * bw + bw / 2, h - 6);
  }
  ctx.textAlign = 'left';
}

function drawEquity(curve) {
  const w = eqCv.clientWidth, h = 70;
  eqCtx.clearRect(0, 0, w, h);
  if (!curve || curve.length < 2) return;
  const hi = Math.max(...curve, 0), lo = Math.min(...curve, 0);
  const y = v => 6 + (hi - v) / (hi - lo || 1) * (h - 12);
  const css = getComputedStyle(document.documentElement);
  eqCtx.strokeStyle = 'rgba(255,255,255,.15)';
  eqCtx.beginPath(); eqCtx.moveTo(0, y(0)); eqCtx.lineTo(w, y(0)); eqCtx.stroke();
  eqCtx.strokeStyle = curve[curve.length - 1] >= 0
    ? css.getPropertyValue('--up').trim() : css.getPropertyValue('--dn').trim();
  eqCtx.lineWidth = 1.6; eqCtx.beginPath();
  curve.forEach((v, i) => { const x = i / (curve.length - 1) * w; i ? eqCtx.lineTo(x, y(v)) : eqCtx.moveTo(x, y(v)); });
  eqCtx.stroke();
}

// ---------- обновление панелей ----------

function setRow(id, value, cls) {
  const el = $(id);
  el.textContent = value;
  el.className = cls || '';
}

function refresh() {
  const N = +$('N').value, K = +$('K').value, thr = +$('thr').value;
  const fee = +$('fee').value, mode = +$('mode').value;
  if (!bars.length) return;

  z = computeZ(N);
  trades = backtest(N, K, thr, fee, mode);
  const st = stats(trades);

  const last = bars[bars.length - 1], lastZ = z[z.length - 1];
  setRow('curPrice', fmt(last.c, 1));
  setRow('curInd', fmt(last.s, 3));
  setRow('curZ', isNaN(lastZ) ? '—' : fmt(lastZ, 2),
    isNaN(lastZ) ? '' : (Math.abs(lastZ) >= thr ? 'pos' : 'dim'));

  let sig = '<span class="badge none">нет</span>';
  if (!isNaN(lastZ) && Math.abs(lastZ) >= thr) {
    const side = lastZ > 0 ? (mode === -1 ? -1 : 1) : (mode === -1 ? 1 : -1);
    sig = side > 0 ? '<span class="badge long">лонг</span>' : '<span class="badge short">шорт</span>';
  }
  $('curSig').innerHTML = sig;

  if (st) {
    setRow('stN', st.n);
    setRow('stTotal', fmt(st.total, 1) + '%', st.total >= 0 ? 'pos' : 'neg');
    setRow('stAvg', fmt(st.avg, 3) + '%', st.avg >= 0 ? 'pos' : 'neg');
    setRow('stWin', fmt(st.win * 100, 1) + '%');
    setRow('stPF', fmt(st.pf, 2), st.pf >= 1 ? 'pos' : 'neg');
    setRow('stT', fmt(st.t, 2), Math.abs(st.t) >= 2 ? (st.t > 0 ? 'pos' : 'neg') : 'dim');
    setRow('stDD', fmt(st.dd, 1) + '%');
    drawEquity(st.curve);
  } else {
    ['stN', 'stTotal', 'stAvg', 'stWin', 'stPF', 'stT', 'stDD'].forEach(i => setRow(i, '—'));
    drawEquity(null);
  }
  const bh = (bars[bars.length - 1].c / bars[0].c - 1) * 100;
  setRow('stBH', fmt(bh, 1) + '%', bh >= 0 ? 'pos' : 'neg');

  // четверти
  const tb = document.querySelector('#qtbl tbody');
  tb.innerHTML = '';
  const t0 = bars[0].t, t1 = bars[bars.length - 1].t, step = (t1 - t0) / 4;
  for (let q = 0; q < 4; q++) {
    const part = trades.filter(x => x.t >= t0 + q * step && x.t < t0 + (q + 1) * step);
    const tot = part.reduce((s, x) => s + x.pnl, 0);
    const win = part.length ? part.filter(x => x.pnl > 0).length / part.length * 100 : 0;
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="dim">${new Date(t0 + q * step).toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' })}</td>
      <td>${part.length}</td>
      <td class="${tot >= 0 ? 'pos' : 'neg'}">${fmt(tot, 2)}</td>
      <td class="dim">${part.length ? fmt(win, 0) + '%' : '—'}</td>`;
    tb.appendChild(tr);
  }

  draw();
}

// ---------- загрузка ----------

async function load() {
  const btn = $('load');
  btn.disabled = true;
  $('status').textContent = 'загрузка истории…';
  try {
    const p = new URLSearchParams({
      symbol: $('symbol').value.trim().toUpperCase(),
      interval: $('interval').value,
      pages: $('pages').value
    });
    const r = await fetch('/api/history?' + p);
    const d = await r.json();
    if (d.error) throw new Error(d.error);
    bars = d.bars;
    view.from = Math.max(0, bars.length - view.count);
    $('status').textContent = `${bars.length} баров · ${new Date(bars[0].t).toLocaleDateString('ru-RU')} — ${new Date(bars[bars.length - 1].t).toLocaleDateString('ru-RU')}`;
    refresh();
  } catch (e) {
    $('status').textContent = 'ошибка: ' + e.message;
  } finally {
    btn.disabled = false;
  }
}

// ---------- события ----------

$('load').addEventListener('click', load);
['N', 'K', 'thr', 'fee', 'mode'].forEach(id => $(id).addEventListener('input', refresh));

cv.addEventListener('wheel', e => {
  e.preventDefault();
  const k = e.deltaY > 0 ? 1.15 : 1 / 1.15;
  view.count = Math.round(Math.min(2000, Math.max(60, view.count * k)));
  view.from = Math.min(Math.max(0, bars.length - view.count), view.from);
  draw();
}, { passive: false });

let drag = null;
cv.addEventListener('mousedown', e => drag = { x: e.clientX, from: view.from });
window.addEventListener('mouseup', () => drag = null);
window.addEventListener('mousemove', e => {
  if (!drag || !bars.length) return;
  const bw = cv.clientWidth / view.count;
  view.from = Math.max(0, Math.min(bars.length - view.count,
    drag.from - Math.round((e.clientX - drag.x) / bw)));
  draw();
});

window.addEventListener('resize', () => { resize(); draw(); });

resize();
load();
