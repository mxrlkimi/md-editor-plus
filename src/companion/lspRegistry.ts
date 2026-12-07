import * as fs from 'fs';
import * as path from 'path';
import { lspRegistryDir } from './paths';

/** What one running language-server host publishes so `md-editor-plus-zed open` can find it. */
export interface LspHostEntry { pid: number; port: number; token: string; documents: string[] }

const normal = (file: string): string => path.resolve(file);

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

function parse(file: string): LspHostEntry | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LspHostEntry>;
    if (typeof v.pid === 'number' && typeof v.port === 'number' && typeof v.token === 'string' && Array.isArray(v.documents)) {
      return { pid: v.pid, port: v.port, token: v.token, documents: v.documents.filter((d): d is string => typeof d === 'string') };
    }
  } catch { /* unreadable or half written */ }
  return null;
}

/** Write (or replace) this process's entry. Mode 0600: it holds the access token. */
export function writeLspEntry(entry: LspHostEntry, dir = lspRegistryDir()): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${entry.pid}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function removeLspEntry(pid = process.pid, dir = lspRegistryDir()): void {
  try { fs.unlinkSync(path.join(dir, `${pid}.json`)); } catch { /* gone */ }
}

/**
 * Entries of running hosts. An entry whose process is dead is stale: it is deleted and not
 * returned. A host that exited without cleaning up (crash, kill -9) leaves such an entry.
 */
export function listLspEntries(dir = lspRegistryDir()): LspHostEntry[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const live: LspHostEntry[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    const entry = parse(file);
    if (entry && entry.pid === Number(name.slice(0, -5)) && isAlive(entry.pid)) live.push(entry);
    else try { fs.unlinkSync(file); } catch { /* raced with another cleanup */ }
  }
  return live;
}

/** The running host that has `file` open as a Zed buffer, if any. */
export function findLspHost(file: string, dir = lspRegistryDir()): LspHostEntry | null {
  const wanted = normal(file);
  const real = (() => { try { return fs.realpathSync(wanted); } catch { return wanted; } })();
  for (const entry of listLspEntries(dir)) {
    if (entry.documents.some((d) => { const n = normal(d); return n === wanted || n === real; })) return entry;
  }
  return null;
}
