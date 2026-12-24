/** External quotes. predicted.gg serves none. Yahoo chart first, Stooq as fallback. */

const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const UA = 'Mozilla/5.0 (compatible; NorthstarMomentum/1.0)';
const NY = 'America/New_York';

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

export function yahooChartUrl(host, symbol, interval, range) {
  const q = new URLSearchParams({ interval, range, includePrePost: 'false' });
  return `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${q}`;
}

function nyDate(unixSec) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: NY,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(unixSec * 1000));
}

function pairedBars(result) {
  const ts = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0] ?? {};
  const closes = quote.close ?? [];
  const opens = quote.open ?? [];
  const bars = [];
  for (let i = 0; i < ts.length; i += 1) {
    const close = Number(closes[i]);
    const open = Number(opens[i]);
    if (!Number.isFinite(close) || close <= 0) continue;
    bars.push({
      ts: Number(ts[i]),
      close,
      open: Number.isFinite(open) && open > 0 ? open : null,
    });
  }
  return bars;
}

/**
 * Previous close is yesterday's daily close, never chartPreviousClose.
 * On a 3mo chart, chartPreviousClose is the close at the start of the range.
 * If the last daily bar is today in New York, yesterday is the bar before it.
 */
export function previousCloseFromDaily(result, nowSec = Math.floor(Date.now() / 1000)) {
  const bars = pairedBars(result);
  if (bars.length === 0) return null;
  const last = bars[bars.length - 1];
  const today = nyDate(nowSec);
  if (nyDate(last.ts) === today) {
    return bars.length >= 2 ? bars[bars.length - 2].close : null;
  }
  return last.close;
}

export function sessionOpenFromIntraday(result) {
  const bars = pairedBars(result);
  for (const bar of bars) {
    if (bar.open) return bar.open;
  }
  const metaOpen = Number(result?.meta?.regularMarketOpen);
  return Number.isFinite(metaOpen) && metaOpen > 0 ? metaOpen : null;
}

export function parseYahooDaily(doc, symbol, nowSec = Math.floor(Date.now() / 1000)) {
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo chart empty for ${symbol}`);
  const bars = pairedBars(result);
  const closes = bars.map((b) => b.close);
  const meta = result.meta ?? {};
  const last = Number(meta.regularMarketPrice ?? closes[closes.length - 1]);
  if (!Number.isFinite(last) || last <= 0) throw new Error(`Yahoo price missing for ${symbol}`);
  const prev = previousCloseFromDaily(result, nowSec);
  const ts = Number(meta.regularMarketTime);
  return {
    symbol,
    price: last,
    closes,
    previousClose: prev,
    sessionOpen: null,
    dayReturn: prev && prev > 0 ? last / prev - 1 : null,
    openReturn: null,
    asOf: Number.isFinite(ts) ? new Date(ts * 1000).toISOString() : new Date().toISOString(),
    source: 'yahoo',
  };
}

export function applySessionOpen(quote, intradayDoc) {
  const result = intradayDoc?.chart?.result?.[0];
  const open = result ? sessionOpenFromIntraday(result) : null;
  const openReturn = open && quote.price > 0 ? quote.price / open - 1 : quote.dayReturn;
  return { ...quote, sessionOpen: open, openReturn };
}

/** Parse a recorded daily chart and optional 5m chart the way the live feed does. */
export function parseYahooCharts(dailyDoc, symbol, intradayDoc = null, nowSec = Math.floor(Date.now() / 1000)) {
  const quote = parseYahooDaily(dailyDoc, symbol, nowSec);
  return intradayDoc ? applySessionOpen(quote, intradayDoc) : { ...quote, openReturn: quote.dayReturn };
}

async function fromYahoo(symbol) {
  let lastErr = null;
  for (const host of YAHOO_HOSTS) {
    try {
      const daily = await fetchJson(yahooChartUrl(host, symbol, '1d', '3mo'));
      let quote = parseYahooDaily(daily, symbol);
      try {
        const intra = await fetchJson(yahooChartUrl(host, symbol, '5m', '1d'));
        quote = applySessionOpen(quote, intra);
      } catch {
        quote = { ...quote, openReturn: quote.dayReturn };
      }
      return quote;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`Yahoo failed for ${symbol}`);
}

function stooqSymbol(symbol) {
  return `${symbol.toLowerCase()}.us`;
}

export function parseStooqCsv(text, symbol) {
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
