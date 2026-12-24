/**
 * Offline grader entry for the predicted-stocks-week-01 sandbox.
 * The live trading loop is not started here: this process only publishes the
 * bind receipt so the house can score the signed predicted.gg window.
 *
 * Behaviour required by the bounty:
 *   read  ${MAKEFUN_BOT_DIR:-/bot}/PREDICTED.json
 *   write ${MAKEFUN_OUTPUT_DIR:-/output}/PREDICTED.json
 * Missing output directories are created. A failed copy exits 1.
 */

import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const RECEIPT_NAME = 'PREDICTED.json';

function sandboxRoot(envName: string, fallback: string): string {
  const raw = process.env[envName];
  if (typeof raw === 'string' && raw.trim() !== '') {
    return resolve(raw.trim());
  }
  return fallback;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function publishBindReceipt(): void {
  const sourceDir = sandboxRoot('MAKEFUN_BOT_DIR', '/bot');
  const destDir = sandboxRoot('MAKEFUN_OUTPUT_DIR', '/output');
  const sourcePath = resolve(sourceDir, RECEIPT_NAME);
  const destPath = resolve(destDir, RECEIPT_NAME);

  if (!existsSync(sourcePath)) {
    fail(`missing ${RECEIPT_NAME} under ${sourceDir}`);
  }

  const sourceStat = statSync(sourcePath);
  if (!sourceStat.isFile()) {
    fail(`${sourcePath} is not a regular file`);
  }

  mkdirSync(destDir, { recursive: true });

  try {
    copyFileSync(sourcePath, destPath);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    fail(`could not copy ${RECEIPT_NAME} from ${sourceDir} to ${destDir}: ${detail}`);
  }

  if (!existsSync(destPath) || !statSync(destPath).isFile()) {
    fail(`copy finished but ${destPath} is missing`);
  }
}

publishBindReceipt();
