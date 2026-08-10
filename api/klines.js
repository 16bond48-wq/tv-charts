// Прокси к Binance: запасной источник, когда индикатор площадки не нужен.
// CORS у Binance открыт всем, но держим единый формат ответа с /api/history.

const BINANCE = {
  futures: 'https://fapi.binance.com/fapi/v1/klines',
  spot: 'https://api.binance.com/api/v3/klines'
};

module.exports = async function handler(req, res) {
  const { searchParams } = new URL(req.url, 'http://localhost');
  const market = searchParams.get('market') || 'futures';
  const symbol = (searchParams.get('symbol') || 'BTCUSDT').toUpperCase();
  const interval = searchParams.get('interval') || '15m';
  const limit = Math.min(1500, Math.max(2, +searchParams.get('limit') || 1000));

  try {
    const url = `${BINANCE[market] || BINANCE.futures}?symbol=${symbol}&interval=${interval}&limit=${limit}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`Binance ${r.status}`);
    const raw = await r.json();

    let cvd = 0;
    const bars = raw.map(k => {
      const v = +k[5], tb = +k[9];
      cvd += 2 * tb - v;
      return { t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v, tb, cvd };
    });

    res.setHeader('cache-control', 's-maxage=5, stale-while-revalidate=15');
    res.status(200).json({ bars });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
};
