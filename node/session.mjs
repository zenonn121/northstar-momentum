/** NYSE regular-session clock, including the 2026-12-24 early close. */

const NY = 'America/New_York';

const HOLIDAYS = new Set([
  '2026-01-01',
  '2026-01-19',
  '2026-02-16',
  '2026-04-03',
  '2026-05-25',
  '2026-06-19',
  '2026-07-03',
  '2026-09-07',
  '2026-11-26',
  '2026-12-25',
]);

const EARLY_CLOSE = {
  '2026-11-27': { hour: 13, minute: 0 },
  '2026-12-24': { hour: 13, minute: 0 },
};

let closeOverrideMin = null;

/** Optional HH:MM override for the session close, used by near-close lock and the trade window. */
export function setSessionCloseOverride(hhmm) {
  if (hhmm == null || hhmm === '') {
    closeOverrideMin = null;
    return closeOverrideMin;
  }
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm).trim());
  if (!m) throw new Error('SESSION_CLOSE must be HH:MM in New York time');
  closeOverrideMin = Number(m[1]) * 60 + Number(m[2]);
  return closeOverrideMin;
}

export function nyParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: NY,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const bag = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== 'literal') bag[part.type] = part.value;
  }
  const ymd = `${bag.year}-${bag.month}-${bag.day}`;
  return {
    ymd,
    weekday: bag.weekday,
    hour: Number(bag.hour),
    minute: Number(bag.minute),
    second: Number(bag.second),
    minutes: Number(bag.hour) * 60 + Number(bag.minute),
  };
}

export function sessionDate(date = new Date()) {
  return nyParts(date).ymd;
}

export function isWeekend(parts) {
  return parts.weekday === 'Sat' || parts.weekday === 'Sun';
}

export function closeMinutes(ymd) {
  if (Number.isFinite(closeOverrideMin)) return closeOverrideMin;
  const early = EARLY_CLOSE[ymd];
  if (early) return early.hour * 60 + early.minute;
  return 16 * 60;
}

export function isTradingDay(ymd, weekday) {
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  if (HOLIDAYS.has(ymd)) return false;
  return true;
}

export function sessionWindow(date = new Date()) {
  const parts = nyParts(date);
  const openMin = 9 * 60 + 30;
  const closeMin = closeMinutes(parts.ymd);
  return { parts, openMin, closeMin, tradingDay: isTradingDay(parts.ymd, parts.weekday) };
}

/** Regular hours only: 09:30 inclusive to the session close exclusive. */
export function inRegularHours(date = new Date()) {
  const { parts, openMin, closeMin, tradingDay } = sessionWindow(date);
  if (!tradingDay) return false;
  return parts.minutes >= openMin && parts.minutes < closeMin;
}

/** Tradable window with a small open/close buffer so day orders can fill. */
export function inTradeWindow(date = new Date(), openBufferMin = 5, closeBufferMin = 8) {
  const { parts, openMin, closeMin, tradingDay } = sessionWindow(date);
  if (!tradingDay) return false;
  return parts.minutes >= openMin + openBufferMin && parts.minutes < closeMin - closeBufferMin;
}

export function minutesToClose(date = new Date()) {
  const { parts, closeMin, tradingDay } = sessionWindow(date);
  if (!tradingDay) return null;
  return closeMin - parts.minutes;
}

export function nextRegularOpen(date = new Date()) {
  const start = new Date(date.getTime());
  for (let i = 0; i < 10; i += 1) {
    const probe = new Date(start.getTime() + i * 86_400_000);
    const parts = nyParts(probe);
    if (!isTradingDay(parts.ymd, parts.weekday)) continue;
    const openMin = 9 * 60 + 30;
    if (i === 0 && parts.minutes < openMin) {
      return { ymd: parts.ymd, minutesUntil: openMin - parts.minutes };
    }
    if (i > 0) return { ymd: parts.ymd, minutesUntil: null };
  }
  return null;
}
