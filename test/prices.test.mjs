import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseYahooCharts, previousCloseFromDaily } from '../node/prices.mjs';
import { trendEntry } from '../node/sizing.mjs';

function load(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
}

describe('Yahoo parser fixtures', () => {
  it('uses yesterday close from the daily bars, not chartPreviousClose', () => {
    const daily = load('yahoo-tqqq-daily.json');
    const intra = load('yahoo-tqqq-5m.json');
    const result = daily.chart.result[0];
    const lastTs = result.timestamp[result.timestamp.length - 1];
    const quote = parseYahooCharts(daily, 'TQQQ', intra, lastTs);
    const closes = result.indicators.quote[0].close.filter((v) => v != null);
    assert.equal(quote.previousClose, closes[closes.length - 2]);
    assert.notEqual(quote.previousClose, result.meta.chartPreviousClose);
    assert.ok(quote.dayReturn > 0);
    assert.ok(Math.abs(result.meta.chartPreviousClose - 78.58) < 0.02);
    assert.ok(quote.previousClose < 60);
  });

  it('reads session open from the 5m chart and lets TQQQ pass trend entry', () => {
    const daily = load('yahoo-tqqq-daily.json');
    const intra = load('yahoo-tqqq-5m.json');
    const lastTs = daily.chart.result[0].timestamp.at(-1);
    const quote = parseYahooCharts(daily, 'TQQQ', intra, lastTs);
    assert.ok(quote.sessionOpen > 0);
    assert.ok(quote.openReturn > 0);
    assert.equal(trendEntry(quote, quote.closes), true);
  });

  it('does not treat the range-start close as yesterday for TSLA either', () => {
    const daily = load('yahoo-tsla-daily.json');
    const result = daily.chart.result[0];
    const prev = previousCloseFromDaily(result, result.timestamp.at(-1));
    assert.notEqual(prev, result.meta.chartPreviousClose);
    assert.ok(prev > 300);
  });
});
