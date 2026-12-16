// Files on disk: atomic JSON writes, the incremental state file, bundle
// names and bundle rotation.

import fs from 'node:fs/promises';
import path from 'node:path';

/** 2026-12-16T02:30:05Z -> 20261216-023005 (UTC, sorts by time). */
export function stamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`Cannot read ${file}: ${error.message}`);
  }
}

/** Write JSON through a temporary file, so a crash never leaves half a file. */
export async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`);
  await fs.rename(tmp, file);
}

const BUNDLE = /^(.+)-(\d{8}-\d{6})\.bundle$/;

/** Bundles of one repository in `dir`, newest first. */
export async function listBundles(dir, name) {
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .map((file) => ({ file, match: file.match(BUNDLE) }))
    .filter(({ match }) => match && match[1] === name)
    .map(({ file, match }) => ({ file: path.join(dir, file), stamp: match[2] }))
    .sort((a, b) => b.stamp.localeCompare(a.stamp));
}

function stampToDate(value) {
  const m = value.match(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/);
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}

/**
 * Keep the newest `keep` bundles, and with keepDays also drop bundles
 * older than that. The newest bundle is never removed.
 */
export async function rotateBundles(dir, name, { keep = 7, keepDays = 0, now = new Date() } = {}) {
  const bundles = await listBundles(dir, name);
  const cutoff = keepDays > 0 ? now.getTime() - keepDays * 86_400_000 : -Infinity;
  const removed = [];
  for (const [i, bundle] of bundles.entries()) {
    if (i === 0) continue;
    if (i >= keep || stampToDate(bundle.stamp).getTime() < cutoff) {
      await fs.rm(bundle.file, { force: true });
      removed.push(bundle.file);
    }
  }
  return removed;
}

/** Merge items by id, newer copies win, sorted by `number` then id. */
export function mergeById(existing, updates) {
  const map = new Map(existing.map((item) => [item.id, item]));
  for (const item of updates) map.set(item.id, item);
  return [...map.values()].sort((a, b) => (a.number ?? 0) - (b.number ?? 0) || a.id - b.id);
}
