/** External quotes. predicted.gg serves none. Yahoo chart first, Stooq as fallback. */

const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const UA = 'Mozilla/5.0 (compatible; NorthstarMomentum/1.0)';

async function fetchJson(url, timeoutMs = 12_000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': UA },
      signal: ac.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function fetchText(url, timeoutMs = 12_000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { accept: 'text/csv,text/plain,*/*', 'user-agent': UA },
      signal: ac.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

function yahooChartUrl(host, symbol, interval, range) {
  const q = new URLSearchParams({ interval, range, includePrePost: 'false' });
  return `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${q}`;
}

function parseYahooChart(doc, symbol) {
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo chart empty for ${symbol}`);
  const meta = result.meta ?? {};
  const closes = (result.indicators?.quote?.[0]?.close ?? [])
    .map((v) => (v == null ? null : Number(v)))
    .filter((v) => Number.isFinite(v) && v > 0);
  const last = Number(meta.regularMarketPrice ?? closes[closes.length - 1]);
  if (!Number.isFinite(last) || last <= 0) throw new Error(`Yahoo price missing for ${symbol}`);
  const prev = Number(meta.chartPreviousClose ?? meta.previousClose);
  const open = Number(meta.regularMarketOpen ?? meta.regularMarketDayOpen);
  const ts = Number(meta.regularMarketTime);
  const dayReturn = Number.isFinite(prev) && prev > 0 ? last / prev - 1 : null;
  const openReturn = Number.isFinite(open) && open > 0 ? last / open - 1 : dayReturn;
  return {
    symbol,
    price: last,
    closes,
    previousClose: Number.isFinite(prev) && prev > 0 ? prev : null,
    sessionOpen: Number.isFinite(open) && open > 0 ? open : null,
    dayReturn,
    openReturn,
    asOf: Number.isFinite(ts) ? new Date(ts * 1000).toISOString() : new Date().toISOString(),
    source: 'yahoo',
  };
}

async function fromYahoo(symbol) {
  let lastErr = null;
  for (const host of YAHOO_HOSTS) {
    try {
      const daily = await fetchJson(yahooChartUrl(host, symbol, '1d', '3mo'));
      return parseYahooChart(daily, symbol);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`Yahoo failed for ${symbol}`);
}

function stooqSymbol(symbol) {
  return `${symbol.toLowerCase()}.us`;
}

function parseStooqCsv(text, symbol) {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) throw new Error(`Stooq empty for ${symbol}`);
  const header = lines[0].toLowerCase();
  const closeIdx = header.split(',').findIndex((h) => h.trim() === 'close');
  if (closeIdx < 0) throw new Error(`Stooq header missing close for ${symbol}`);
  const closes = [];
  for (const line of lines.slice(1)) {
    const cols = line.split(',');
    const c = Number(cols[closeIdx]);
    if (Number.isFinite(c) && c > 0) closes.push(c);
  }
  const last = closes[closes.length - 1];
  if (!Number.isFinite(last) || last <= 0) throw new Error(`Stooq price missing for ${symbol}`);
  const prev = closes.length >= 2 ? closes[closes.length - 2] : null;
  const dayReturn = prev && prev > 0 ? last / prev - 1 : null;
  return {
    symbol,
    price: last,
    closes,
    previousClose: prev,
    sessionOpen: null,
    dayReturn,
    openReturn: dayReturn,
    asOf: new Date().toISOString(),
    source: 'stooq',
  };
}

async function fromStooq(symbol) {
  const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSymbol(symbol))}&i=d`;
  const text = await fetchText(url);
  return parseStooqCsv(text, symbol);
}

export async function fetchQuote(symbol) {
  const errors = [];
  try {
    return await fromYahoo(symbol);
  } catch (err) {
    errors.push(`yahoo: ${err.message}`);
  }
  try {
    return await fromStooq(symbol);
  } catch (err) {
    errors.push(`stooq: ${err.message}`);
  }
  const fail = new Error(`no price for ${symbol} (${errors.join('; ')})`);
  fail.code = 'PRICE_UNAVAILABLE';
  throw fail;
}

export async function fetchUniverse(symbols) {
  const quotes = {};
  const failed = [];
  for (const symbol of symbols) {
    try {
      quotes[symbol] = await fetchQuote(symbol);
    } catch (err) {
      failed.push({ symbol, error: err.message });
    }
  }
  return { quotes, failed };
}
