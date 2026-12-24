import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

let logFile = null;

export function initLog(path) {
  logFile = path;
  mkdirSync(dirname(path), { recursive: true });
}

function write(level, message, extra) {
  const ts = new Date().toISOString();
  const tail = extra === undefined ? '' : ` ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`;
  const line = `[${ts}] ${level} ${message}${tail}`;
  if (level === 'ERROR') console.error(line);
  else console.log(line);
  if (logFile) {
    try {
      appendFileSync(logFile, `${line}\n`, { encoding: 'utf8' });
    } catch {
      // Keep trading even if the log file cannot be written.
    }
  }
}

export const log = {
  info: (message, extra) => write('INFO', message, extra),
  warn: (message, extra) => write('WARN', message, extra),
  error: (message, extra) => write('ERROR', message, extra),
};
