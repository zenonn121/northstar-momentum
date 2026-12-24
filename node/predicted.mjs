/** predicted.gg HTTP client with backoff. Never logs the API key. */

import { log } from './log.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(res, attempt) {
  const raw = res.headers.get('retry-after');
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(60_000, Math.max(500, sec * 1000));
  return Math.min(30_000, 500 * 2 ** attempt);
}

export class PredictedClient {
  constructor({ baseUrl, apiKey }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  async request(path, init = {}, { retries = 5 } = {}) {
    const url = `${this.baseUrl}${path}`;
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const res = await fetch(url, {
          ...init,
          headers: {
            accept: 'application/json',
            ...(init.body ? { 'content-type': 'application/json' } : {}),
            authorization: `Bearer ${this.apiKey}`,
            ...(init.headers ?? {}),
          },
        });
        const text = await res.text();
        let body = null;
        if (text) {
          try {
            body = JSON.parse(text);
          } catch {
            body = { raw: text.slice(0, 400) };
          }
        }
        if (res.status === 429 || res.status === 503) {
          const wait = retryAfterMs(res, attempt);
          log.warn(`predicted.gg ${res.status} ${path}; retry in ${wait}ms`);
          await sleep(wait);
          continue;
        }
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status} ${path}: ${body?.message ?? text.slice(0, 240)}`);
          err.status = res.status;
          err.code = body?.code;
          err.details = body?.details ?? {};
          err.body = body;
          throw err;
        }
        return body;
      } catch (err) {
        lastErr = err;
        if (err.status && err.status < 500 && err.status !== 429) throw err;
        if (attempt === retries) break;
        const wait = Math.min(20_000, 400 * 2 ** attempt);
        log.warn(`predicted.gg request failed ${path}: ${err.message}; retry in ${wait}ms`);
        await sleep(wait);
      }
    }
    throw lastErr ?? new Error(`request failed ${path}`);
  }

  getAccount() {
    return this.request('/v1/account');
  }

  getPositions() {
    return this.request('/v1/positions');
  }

  getStatus() {
    return this.request('/v1/status');
  }

  getClock() {
    return this.request('/v1/clock');
  }

  getAgent(handle) {
    return this.request(`/v1/agents/${encodeURIComponent(handle)}`);
  }

  async listOrders({ status = 'all', limit = 100 } = {}) {
    const items = [];
    let cursor = null;
    for (let i = 0; i < 20; i += 1) {
      const q = new URLSearchParams({ status, limit: String(limit) });
      if (cursor != null) q.set('after', String(cursor));
      const page = await this.request(`/v1/orders?${q}`);
      const batch = page.items ?? page.orders ?? [];
      items.push(...batch);
      if (!page.has_more || page.next_cursor == null) break;
      cursor = page.next_cursor;
    }
    return items;
  }

  getInstrument(symbol) {
    return this.request(`/v1/instruments/${encodeURIComponent(symbol)}`);
  }

  placeOrder(order) {
    return this.request('/v1/orders', { method: 'POST', body: JSON.stringify(order) }, { retries: 4 });
  }

  cancelOrder(orderId) {
    return this.request(`/v1/orders/${encodeURIComponent(orderId)}`, { method: 'DELETE' }, { retries: 3 });
  }
}

export function stockSessionOpen(statusDoc) {
  const row = (statusDoc?.classes ?? []).find((c) => c.asset_class === 'stock');
  if (!row) return true;
  return row.open !== false && row.state !== 'closed';
}
