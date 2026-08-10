'use strict';

// Полная копия prochart на TradingView Charting Library:
// наш источник данных + индикатор «Crypto» внутри самого графика.
// Работает, как только в public/charting_library/ появится библиотека.

if (!window.__clReady || typeof TradingView === 'undefined' || !TradingView.widget) {
  // Библиотеки нет — на странице остаётся инструкция по установке.
  console.info('[full] charting_library не найдена, показана инструкция');
} else {
  document.getElementById('setup').style.display = 'none';
  document.getElementById('panes').style.display = 'flex';
  start();
}

function start() {
  const MSK = 'Europe/Moscow';
  const RESOLUTIONS = { '5': '5m', '15': '15m', '60': '1h' };

  // Общий склад значений индикатора: заполняется при загрузке истории,
  // индикатор потом просто читает готовое число по времени бара.
  const store = {
    data: {},                       // interval -> { times: [], values: [] }
    put(iv, times, values) { this.data[iv] = { times, values }; },
    valueAt(iv, timeMs) {
      const d = this.data[iv];
      if (!d) return null;
      // бинарный поиск ближайшего бара
      let lo = 0, hi = d.times.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (d.times[mid] === timeMs) return d.values[mid];
        d.times[mid] < timeMs ? lo = mid + 1 : hi = mid - 1;
      }
      return hi >= 0 ? d.values[hi] : null;
    },
    push(iv, timeMs, value, isNew) {
      const d = this.data[iv];
      if (!d) return;
      if (isNew) { d.times.push(timeMs); d.values.push(value); }
      else { d.times[d.times.length - 1] = timeMs; d.values[d.values.length - 1] = value; }
    }
  };

  const sockets = {};

  const datafeed = {
    onReady: cb => setTimeout(() => cb({
      supported_resolutions: ['5', '15', '60'],
      supports_time: true
    }), 0),

    resolveSymbol: (name, onResolve) => setTimeout(() => onResolve({
      ticker: name, name, description: '', type: 'crypto',
      session: '24x7', timezone: 'Etc/UTC', exchange: 'Binance',
      minmov: 1, pricescale: 100, has_intraday: true,
      visible_plots_set: 'ohlc', supported_resolutions: ['5', '15', '60'],
      volume_precision: 2, data_status: 'streaming'
    }), 0),

    getBars: async (symbolInfo, resolution, periodParams, onResult, onError) => {
      const iv = RESOLUTIONS[resolution] || '15m';
      try {
        const p = new URLSearchParams({ symbol: symbolInfo.ticker, interval: iv, pages: 2 });
        const d = await (await fetch('/api/history?' + p)).json();
        if (d.error) throw new Error(d.error);

        store.put(iv, d.bars.map(b => b.t), d.bars.map(b => b.s));

        const bars = d.bars
          .filter(b => b.t >= periodParams.from * 1000 && b.t <= periodParams.to * 1000)
          .map(b => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v }));

        onResult(bars, { noData: bars.length === 0 });
      } catch (e) {
        onError(e.message);
      }
    },

    subscribeBars: (symbolInfo, resolution, onTick, guid) => {
      const iv = RESOLUTIONS[resolution] || '15m';
      const ws = sockets[guid] = new WebSocket('wss://api.propchart.ru/v1/stream');
      let offset;

      ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', symbol: symbolInfo.ticker, interval: iv }));
      ws.onmessage = ev => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }

        // Уровень ряда у сервера свой — выравниваем по общему бару
        if (m.type === 'snapshot' && Array.isArray(m.candles)) {
          for (let i = m.candles.length - 1; i >= 0; i--) {
            const ours = store.valueAt(iv, +m.candles[i][0]);
            if (ours !== null) { offset = ours - m.seriesA[i]; break; }
          }
          return;
        }
        if (m.type !== 'update' || !m.candle) return;

        const k = m.candle;
        onTick({ time: +k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] });

        if (typeof m.seriesA === 'number' && offset !== undefined)
          store.push(iv, +k[0], m.seriesA + offset, !!m.isNewCandle);
      };
      ws.onclose = () => { if (sockets[guid] === ws) setTimeout(() => datafeed.subscribeBars(symbolInfo, resolution, onTick, guid), 3000); };
      ws.onerror = () => ws.close();
    },

    unsubscribeBars: guid => {
      const ws = sockets[guid];
      if (ws) { ws.onclose = null; ws.close(); delete sockets[guid]; }
    }
  };

  // Индикатор «Crypto» — ровно как у оригинала: значение приходит с сервера,
  // здесь оно только читается по времени текущего бара.
  const cryptoIndicator = () => Promise.resolve([{
    name: 'Crypto',
    metainfo: {
      _metainfoVersion: 51,
      id: 'Crypto@tv-basicstudies-1',
      description: 'Crypto',
      shortDescription: 'Crypto',
      is_price_study: false,
      isCustomIndicator: true,
      plots: [{ id: 'plot_0', type: 'line' }],
      defaults: { styles: { plot_0: { linestyle: 0, visible: true, linewidth: 2, color: '#2196f3' } }, precision: 4, inputs: {} },
      styles: { plot_0: { title: 'Crypto' } },
      inputs: [],
      format: { type: 'price', precision: 4 }
    },
    constructor: function () {
      this.main = ctx => {
        const iv = RESOLUTIONS[ctx.symbol.period] || `${ctx.symbol.period}m`;
        return [store.valueAt(iv, ctx.symbol.updatetime)];
      };
    }
  }]);

  function build(containerId, interval) {
    const widget = new TradingView.widget({
      container: containerId,
      library_path: '/charting_library/',
      datafeed,
      symbol: document.getElementById('sym').value.trim().toUpperCase(),
      interval,
      locale: 'ru',
      theme: 'dark',
      timezone: MSK,
      autosize: true,
      toolbar_bg: '#100f14',
      custom_indicators_getter: cryptoIndicator,
      disabled_features: ['header_symbol_search', 'header_compare'],
      enabled_features: ['study_templates'],
      overrides: { 'paneProperties.background': '#131722', 'paneProperties.backgroundType': 'solid' }
    });

    widget.onChartReady(() => widget.activeChart().createStudy('Crypto'));
    return widget;
  }

  let left = build('chart_left', '15');
  let right = build('chart_right', '5');

  document.getElementById('sym').addEventListener('change', () => {
    const s = document.getElementById('sym').value.trim().toUpperCase();
    left.setSymbol(s, '15', () => {});
    right.setSymbol(s, '5', () => {});
  });
}
