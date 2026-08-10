'use strict';

// Копия площадки TV Charts: две панели со свечами и индикатором «Crypto» снизу.
// Данные — те же, что у оригинала: история через свой прокси, живые тики по WebSocket.

const LWC = LightweightCharts;
const WS_URL = 'wss://api.propchart.ru/v1/stream';
const MSK = 3 * 3600;                       // сдвиг в UTC+3, как на оригинале

const COLORS = {
  up: '#26a69a', dn: '#ef5350', ind: '#2196f3', cvd: '#ffa726',
  bg: '#131722', grid: '#1c1f2a', txt: '#d1d4dc', dim: '#787b86'
};

const num = (v, d = 2) => v.toLocaleString('ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d });

function baseOptions(extra = {}) {
  return Object.assign({
    layout: { background: { color: COLORS.bg }, textColor: COLORS.dim, fontSize: 11 },
    grid: { vertLines: { color: COLORS.grid }, horzLines: { color: COLORS.grid } },
    rightPriceScale: { borderColor: COLORS.grid, scaleMargins: { top: 0.12, bottom: 0.12 } },
    timeScale: { borderColor: COLORS.grid, timeVisible: true, secondsVisible: false },
    crosshair: {
      mode: LWC.CrosshairMode.Normal,
      vertLine: { color: COLORS.dim, width: 1, style: 3, labelBackgroundColor: '#2a2e39' },
      horzLine: { color: COLORS.dim, width: 1, style: 3, labelBackgroundColor: '#2a2e39' }
    },
    handleScale: { axisPressedMouseMove: { time: true, price: true } }
  }, extra);
}

class Pane {
  constructor(root) {
    this.root = root;
    this.tf = root.dataset.tf;
    this.symbol = 'BTCUSDT';
    this.bars = [];
    this.ws = null;
    this.wsRetry = 0;

    this.elLegend = root.querySelector('.legend');
    this.elMain = root.querySelector('.main');
    this.elSub = root.querySelector('.sub');
    this.elLoading = root.querySelector('.loading');

    this.chart = LWC.createChart(this.elMain, baseOptions());
    this.candles = this.chart.addCandlestickSeries({
      upColor: COLORS.up, downColor: COLORS.dn,
      borderUpColor: COLORS.up, borderDownColor: COLORS.dn,
      wickUpColor: COLORS.up, wickDownColor: COLORS.dn
    });

    this.sub = LWC.createChart(this.elSub, baseOptions({
      rightPriceScale: { borderColor: COLORS.grid, scaleMargins: { top: 0.18, bottom: 0.12 } }
    }));
    this.indicator = this.sub.addLineSeries({
      color: COLORS.ind, lineWidth: 2, priceLineVisible: false,
      priceFormat: { type: 'price', precision: 4, minMove: 0.0001 }
    });
    this.cvd = this.sub.addLineSeries({
      color: COLORS.cvd, lineWidth: 1, priceLineVisible: false, visible: false,
      priceScaleId: 'left', priceFormat: { type: 'volume' }
    });
    this.sub.priceScale('left').applyOptions({ visible: false });

    this.syncScales();
    this.syncCrosshair();

    root.querySelectorAll('.tf').forEach(el => el.addEventListener('click', () => {
      root.querySelectorAll('.tf').forEach(x => x.classList.toggle('on', x === el));
      this.tf = el.dataset.v;
      this.load();
    }));

    new ResizeObserver(() => this.fit()).observe(root);
    this.fit();

    this.drawings = new Drawings(this);
  }

  fit() {
    this.chart.applyOptions({ width: this.elMain.clientWidth, height: this.elMain.clientHeight });
    this.sub.applyOptions({ width: this.elSub.clientWidth, height: this.elSub.clientHeight });
  }

  // Обе панели должны прокручиваться и масштабироваться как одна.
  syncScales() {
    let lock = false;
    const link = (a, b) => a.timeScale().subscribeVisibleLogicalRangeChange(r => {
      if (lock || !r) return;
      lock = true; b.timeScale().setVisibleLogicalRange(r); lock = false;
    });
    link(this.chart, this.sub);
    link(this.sub, this.chart);
  }

  syncCrosshair() {
    this.chart.subscribeCrosshairMove(p => {
      this.updateLegend(p.time);
      if (p.time === undefined) this.sub.clearCrosshairPosition();
      else {
        const v = this.byTime(p.time);
        if (v) this.sub.setCrosshairPosition(v.s, p.time, this.indicator);
      }
    });
    this.sub.subscribeCrosshairMove(p => {
      this.updateLegend(p.time);
      if (p.time === undefined) this.chart.clearCrosshairPosition();
      else {
        const v = this.byTime(p.time);
        if (v) this.chart.setCrosshairPosition(v.c, p.time, this.candles);
      }
    });
  }

  byTime(time) { return this.map ? this.map.get(time) : null; }

  async load() {
    this.elLoading.style.display = 'flex';
    this.elLoading.textContent = 'загрузка…';
    this.stopFeeds();
    try {
      const src = document.getElementById('src').value;
      this.source = src;

      const url = src === 'propchart'
        ? '/api/history?' + new URLSearchParams({ symbol: this.symbol, interval: this.tf, pages: 2 })
        : '/api/klines?' + new URLSearchParams({ market: src, symbol: this.symbol, interval: this.tf, limit: 1000 });

      const r = await fetch(url);
      const d = await r.json();
      if (d.error) throw new Error(d.error);

      this.bars = d.bars.map(b => Object.assign({}, b, { time: Math.floor(b.t / 1000) + MSK }));
      this.map = new Map(this.bars.map(b => [b.time, b]));

      this.candles.setData(this.bars.map(b => ({ time: b.time, open: b.o, high: b.h, low: b.l, close: b.c })));
      this.cvd.setData(this.bars.map(b => ({ time: b.time, value: b.cvd })));

      // Индикатор «Crypto» есть только у площадки. На прямых данных Binance
      // нижнюю панель занимает CVD — иначе она осталась бы пустой.
      const hasInd = this.source === 'propchart';
      this.indicator.applyOptions({ visible: hasInd });
      this.indicator.setData(hasInd ? this.bars.map(b => ({ time: b.time, value: b.s })) : []);
      this.cvd.applyOptions({
        visible: hasInd ? document.getElementById('showCvd').checked : true,
        priceScaleId: hasInd ? 'left' : 'right',
        lineWidth: hasInd ? 1 : 2
      });
      this.sub.priceScale('right').applyOptions({ visible: true });

      this.chart.timeScale().setVisibleLogicalRange({ from: this.bars.length - 160, to: this.bars.length + 4 });
      this.updateLegend();
      this.drawSignals(document.getElementById('showSig').checked);
      if (this.drawings) this.drawings.restore();   // у каждой пары символ+ТФ своя разметка
      this.elLoading.style.display = 'none';

      if (this.source === 'propchart') this.connect();
      else if (this.source === 'spot') this.connectBinance();
      else this.startPolling();                     // фьючерсный поток Binance режется провайдером
    } catch (e) {
      this.elLoading.textContent = 'ошибка: ' + e.message;
    }
  }

  // Останавливает всё, что тянет данные, перед сменой символа/ТФ/источника
  stopFeeds() {
    if (this.ws) { this.ws.onclose = null; this.ws.close(); this.ws = null; }
    if (this.poll) { clearInterval(this.poll); this.poll = null; }
    this.offset = undefined;
    setStatus(false, this);
  }

  // Приход новой свечи/тика из любого источника
  applyTick(bar, isNew) {
    const { time } = bar;
    this.candles.update({ time, open: bar.o, high: bar.h, low: bar.l, close: bar.c });

    const prev = this.bars[this.bars.length - 1];
    const base = isNew ? prev.cvd : (this.bars.length > 1 ? this.bars[this.bars.length - 2].cvd : 0);
    bar.cvd = base + (2 * bar.tb - bar.v);
    this.cvd.update({ time, value: bar.cvd });

    if (isNew) this.bars.push(bar);
    else Object.assign(this.bars[this.bars.length - 1], bar);
    this.map.set(time, this.bars[this.bars.length - 1]);
    this.updateLegend();
  }

  // Спотовый поток Binance — единственный, который проходит без VPN
  connectBinance() {
    const stream = `${this.symbol.toLowerCase()}@kline_${this.tf}`;
    const ws = this.ws = new WebSocket(`wss://stream.binance.com:9443/ws/${stream}`);

    ws.onopen = () => { this.wsRetry = 0; setStatus(true, this); };
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      const k = m.k;
      if (!k) return;
      const time = Math.floor(k.t / 1000) + MSK;
      const isNew = time > this.bars[this.bars.length - 1].time;
      this.applyTick({ time, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, tb: +k.V }, isNew);
    };
    ws.onclose = () => {
      setStatus(false, this);
      if (this.source !== 'spot') return;
      setTimeout(() => this.connectBinance(), Math.min(2000 * Math.pow(1.5, this.wsRetry++), 30000));
    };
    ws.onerror = () => ws.close();
  }

  // Фьючерсы: поток заблокирован, поэтому опрашиваем REST через свой сервер
  startPolling() {
    const tick = async () => {
      try {
        const p = new URLSearchParams({ market: 'futures', symbol: this.symbol, interval: this.tf, limit: 2 });
        const d = await (await fetch('/api/klines?' + p)).json();
        if (d.error || !d.bars || !d.bars.length) throw new Error(d.error || 'нет данных');
        setStatus(true, this);
        for (const b of d.bars) {
          const time = Math.floor(b.t / 1000) + MSK;
          const last = this.bars[this.bars.length - 1];
          if (time < last.time) continue;
          this.applyTick({ time, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, tb: b.tb }, time > last.time);
        }
      } catch { setStatus(false, this); }
    };
    tick();
    this.poll = setInterval(tick, 2000);
  }

  connect() {
    if (this.ws) { this.ws.onclose = null; this.ws.close(); }
    const ws = this.ws = new WebSocket(WS_URL);

    ws.onopen = () => {
      this.wsRetry = 0;
      setStatus(true, this);
      ws.send(JSON.stringify({ type: 'subscribe', symbol: this.symbol, interval: this.tf }));
    };

    ws.onmessage = ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }

      // Уровень seriesA у сервера свой, у нас — свой (склеен по приращениям).
      // Выравниваем один раз по общему бару, дальше держим постоянный сдвиг.
      if (m.type === 'snapshot' && Array.isArray(m.candles)) {
        for (let i = m.candles.length - 1; i >= 0; i--) {
          const t = Math.floor(+m.candles[i][0] / 1000) + MSK;
          const ours = this.map.get(t);
          if (ours) { this.offset = ours.s - m.seriesA[i]; break; }
        }
        return;
      }

      if (m.type !== 'update' || !m.candle) return;
      const k = m.candle;
      const time = Math.floor(+k[0] / 1000) + MSK;
      const bar = { time, o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5], tb: +k[9] };

      if (typeof m.seriesA === 'number' && this.offset !== undefined) {
        bar.s = m.seriesA + this.offset;
        this.indicator.update({ time, value: bar.s });
      }

      this.applyTick(bar, !!m.isNewCandle);
    };

    ws.onclose = () => {
      setStatus(false, this);
      if (this.source !== 'propchart') return;
      const wait = Math.min(2000 * Math.pow(1.5, this.wsRetry++), 30000);
      setTimeout(() => this.connect(), wait);
    };
    ws.onerror = () => ws.close();
  }

  updateLegend(time) {
    const b = (time !== undefined && this.byTime(time)) || this.bars[this.bars.length - 1];
    if (!b) return;
    const diff = b.c - b.o, pct = b.o ? diff / b.o * 100 : 0;
    const col = diff >= 0 ? COLORS.up : COLORS.dn;
    const tfLabel = { '5m': '5', '15m': '15', '1h': '60' }[this.tf] || this.tf;
    const hasInd = this.source === 'propchart';
    const market = this.source === 'spot' ? 'Binance спот' : 'Binance перп.';
    const indRow = hasInd
      ? `Crypto <b>${b.s !== undefined ? num(b.s, 4) : '—'}</b>` +
        (document.getElementById('showCvd').checked ? ` &nbsp; CVD <i>${num(b.cvd, 1)}</i>` : '')
      : `CVD <i>${num(b.cvd, 1)}</i>`;

    this.elLegend.innerHTML =
      `<div class="title">${this.symbol} · ${tfLabel} · ${market}</div>
       <div class="ohlc">
         <span>ОТКР <b style="color:${col}">${num(b.o, 1)}</b></span>
         <span>МАКС <b style="color:${col}">${num(b.h, 1)}</b></span>
         <span>МИН <b style="color:${col}">${num(b.l, 1)}</b></span>
         <span>ЗАКР <b style="color:${col}">${num(b.c, 1)}</b></span>
         <span style="color:${col}">${diff >= 0 ? '+' : ''}${num(diff, 1)} (${diff >= 0 ? '+' : ''}${num(pct, 2)}%)</span>
       </div>
       <div class="ind">${indRow}</div>`;
  }

  // Сигналы входа по расхождению цены и индикатора.
  // Внутри окна N обе величины приводятся к одной шкале, берётся разница z.
  // Ставка на возврат: цена ушла вверх без подтверждения — шорт, и наоборот.
  drawSignals(on, N = 24, K = 24, thr = 1.5) {
    if (!on || !this.bars.length) { this.candles.setMarkers([]); return; }

    const key = this.source === 'propchart' ? 's' : 'cvd';
    const close = this.bars.map(b => b.c);
    const ser = this.bars.map(b => b[key]);
    if (ser.some(v => v === undefined)) { this.candles.setMarkers([]); return; }

    const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
    const std = a => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))) || 1e-12; };

    const markers = [];
    let busyUntil = -1;
    for (let i = N; i < this.bars.length - 1; i++) {
      if (i <= busyUntil) continue;
      const pw = close.slice(i - N, i + 1), sw = ser.slice(i - N, i + 1);
      const z = (pw[pw.length - 1] - mean(pw)) / std(pw) - (sw[sw.length - 1] - mean(sw)) / std(sw);
      if (Math.abs(z) < thr) continue;

      const long = z < 0;
      markers.push({
        time: this.bars[i + 1].time,
        position: long ? 'belowBar' : 'aboveBar',
        color: long ? COLORS.up : COLORS.dn,
        shape: long ? 'arrowUp' : 'arrowDown',
        text: long ? 'ЛОНГ' : 'ШОРТ'
      });
      busyUntil = i + K;
    }
    this.candles.setMarkers(markers);
    this.signalCount = markers.length;
  }

  setSymbol(s) { this.symbol = s; this.load(); }
  toggleCvd(on) {
    if (this.source !== 'propchart') return;    // на данных Binance CVD и так основная линия
    this.cvd.applyOptions({ visible: on });
    this.updateLegend();
  }
}

// ---------- статус соединения ----------
const live = new Set();
function setStatus(on, pane) {
  on ? live.add(pane) : live.delete(pane);
  const ok = live.size > 0;
  document.getElementById('ws').classList.toggle('on', ok);
  document.getElementById('wsTxt').textContent = ok ? 'поток активен' : 'нет связи';
}

// ---------- запуск ----------
const panes = [...document.querySelectorAll('.pane')].map(el => new Pane(el));
panes.forEach(p => p.load());

document.getElementById('sym').addEventListener('change', e => {
  const s = e.target.value.trim().toUpperCase();
  e.target.value = s;
  panes.forEach(p => p.setSymbol(s));
});

document.getElementById('showCvd').addEventListener('change', e => {
  panes.forEach(p => p.toggleCvd(e.target.checked));
});

document.getElementById('src').addEventListener('change', () => panes.forEach(p => p.load()));

document.getElementById('showSig').addEventListener('change', e => {
  panes.forEach(p => p.drawSignals(e.target.checked));
});
