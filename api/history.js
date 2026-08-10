// Прокси к API площадки для хостинга без постоянного процесса (Vercel и подобные).
// Нужен потому, что propchart отдаёт CORS только своему домену — напрямую
// из браузера на чужом сайте запрос не пройдёт.

const API = 'https://api.propchart.ru';

async function loadHistory(symbol, interval, pages) {
  let endTime = Date.now();
  const chunks = [];

  for (let i = 0; i < pages; i++) {
    const url = `${API}/v1/history?symbol=${symbol}&interval=${interval}&endTime=${endTime}&limit=1000`;
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`API ${r.status}`);
    const d = await r.json();
    if (!d.candles || !d.candles.length) break;
    chunks.push(d);
    endTime = +d.candles[0][0] - 1;
  }
  chunks.reverse();

  // Уровень seriesA свой для каждого окна выдачи, поэтому склеиваем по приращениям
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
        d: seriesA[i] - seriesA[i - 1]
      });
    }
  }
  out.sort((a, b) => a.t - b.t);

  let cum = 0, cvd = 0;
  for (const b of out) {
    b.s = (cum += b.d);
    b.cvd = (cvd += 2 * b.tb - b.v);
  }
  return out;
}

module.exports = async function handler(req, res) {
  const { searchParams } = new URL(req.url, 'http://localhost');
  try {
    const bars = await loadHistory(
      (searchParams.get('symbol') || 'BTCUSDT').toUpperCase(),
      searchParams.get('interval') || '15m',
      Math.min(6, Math.max(1, +searchParams.get('pages') || 2))
    );
    res.setHeader('cache-control', 's-maxage=10, stale-while-revalidate=30');
    res.status(200).json({ bars });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
};
