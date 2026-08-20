import fs from 'fs';
import path from 'path';
import os from 'os';
import type { UnansweredQuery } from '@/lib/api';

function resolveStorePath(): string {
  const primaryDir = path.join(process.cwd(), 'data');
  try {
    if (!fs.existsSync(primaryDir)) {
      fs.mkdirSync(primaryDir, { recursive: true });
    }
    fs.accessSync(primaryDir, fs.constants.W_OK);
    return path.join(primaryDir, 'dismissed-queries.json');
  } catch {
    const tmpDir = path.join(os.tmpdir(), 'nautilus-overrides');
    try {
      if (!fs.existsSync(tmpDir)) {
        fs.mkdirSync(tmpDir, { recursive: true });
      }
      return path.join(tmpDir, 'dismissed-queries.json');
    } catch {
      return path.join(primaryDir, 'dismissed-queries.json');
    }
  }
}

function readAll(): Record<string, UnansweredQuery> {
  try {
    const file = resolveStorePath();
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAll(data: Record<string, UnansweredQuery>): void {
  const file = resolveStorePath();
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

export function getDismissedQueries(): Record<string, UnansweredQuery> {
  return readAll();
}

export function saveDismissedQuery(query: UnansweredQuery): UnansweredQuery {
  const all = readAll();
  const entry: UnansweredQuery = { ...query, status: 'dismissed' };
  all[String(query.id)] = entry;
  writeAll(all);
  return entry;
}

export function clearDismissedQuery(id: number): void {
  const all = readAll();
  delete all[String(id)];
  writeAll(all);
}
