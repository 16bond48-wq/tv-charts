// Локальный сервер дашборда: отдаёт статику и проксирует API propchart
// (прокси нужен, потому что браузер не пустит запрос к чужому домену со страницы localhost)
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 8787;
const API = 'https://api.propchart.ru';
const PUBLIC = path.join(__dirname, 'public');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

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

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);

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

  // Главная — наша копия площадки (индикатор внутри графика).
  const routes = { '/': 'charts.html', '/copy': 'charts.html', '/tv': 'tv.html',
                   '/full': 'full.html', '/lab': 'index.html' };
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
  // Браузер открываем только когда сервер реально готов принимать запросы,
  // иначе вкладка успевает открыться раньше и показывает ошибку подключения.
  openBrowser();
});
