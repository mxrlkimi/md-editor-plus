import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { pathToFileURL } from 'url';
import { LspServer } from '../../src/companion/lspServer';
import type { JsonRpcMessage } from '../../src/companion/lspProtocol';
import { findLspHost, listLspEntries, writeLspEntry } from '../../src/companion/lspRegistry';
import { openViaLspHost } from '../../src/companion/launcher';

let tmp: string;
let reg: string;
let file: string;
let sent: JsonRpcMessage[];
let windows: string[];
let lsp: LspServer | null;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | null | false, ms = 3000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await wait(15);
  }
}

function startLsp(initializationOptions?: unknown): LspServer {
  const s = new LspServer({
    send: (m) => { sent.push(m); },
    distDir: path.join(tmp, 'dist'),
    settingsFile: path.join(tmp, 'settings.json'),
    editorCommand: 'zed',
    openWindow: async (u) => { windows.push(u); },
    exit: () => { /* tests do not exit */ },
    registryDir: reg,
    debounceMs: 0,
    syncWaitMs: 20,
    requestTimeoutMs: 2000,
  });
  s.handleMessage({ id: 1, method: 'initialize', params: { capabilities: { window: { showDocument: { support: true } } }, initializationOptions } });
  s.handleMessage({ method: 'initialized', params: {} });
  return s;
}
const openDoc = (s: LspServer, f: string, text = '# Live\n') =>
  s.handleMessage({ method: 'textDocument/didOpen', params: { textDocument: { uri: pathToFileURL(f).toString(), languageId: 'markdown', version: 1, text } } });

/** A pid that belonged to a process that has exited. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  return Number(r.stdout.toString());
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdep-reg-'));
  reg = path.join(tmp, 'registry');
  file = path.join(tmp, 'note.md');
  fs.writeFileSync(file, '# On disk\n');
  sent = [];
  windows = [];
  lsp = null;
});
afterEach(async () => { await lsp?.dispose(); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('LSP host registry', () => {
  it('publishes a live host with its open documents (mode 0600) and removes it on dispose', async () => {
    lsp = startLsp();
    openDoc(lsp, file);
    const entry = await until(() => findLspHost(file, reg));
    expect(entry.pid).toBe(process.pid);
    expect(entry.token).toMatch(/^[0-9a-f]{48}$/);
    expect(entry.documents).toEqual([file]);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(reg, `${process.pid}.json`)).mode & 0o777).toBe(0o600);
    }
    await lsp.dispose();
    expect(listLspEntries(reg)).toEqual([]);
    expect(fs.readdirSync(reg)).toEqual([]);
  });

  it('drops a closed document from the entry', async () => {
    lsp = startLsp();
    openDoc(lsp, file);
    await until(() => findLspHost(file, reg));
    lsp.handleMessage({ method: 'textDocument/didClose', params: { textDocument: { uri: pathToFileURL(file).toString() } } });
    await until(() => findLspHost(file, reg) === null);
  });

  it('opens the live page through the host, which uses window/showDocument by default', async () => {
    lsp = startLsp();
    openDoc(lsp, file);
    await until(() => findLspHost(file, reg));
    const opened = openViaLspHost(file, reg);
    const req = await until(() => sent.find((m) => m.method === 'window/showDocument'));
    expect((req.params as { uri: string }).uri).toContain(`/edit?file=${encodeURIComponent(file)}`);
    lsp.handleMessage({ id: req.id as number, result: { success: true } });
    expect(await opened).toBe(true);
    expect(windows).toEqual([]);
  });

  it('respects openMode appWindow', async () => {
    lsp = startLsp({ openMode: 'appWindow' });
    openDoc(lsp, file);
    await until(() => findLspHost(file, reg));
    expect(await openViaLspHost(file, reg)).toBe(true);
    expect(windows).toHaveLength(1);
    expect(windows[0]).toContain(`/edit?file=${encodeURIComponent(file)}`);
    expect(sent.some((m) => m.method === 'window/showDocument')).toBe(false);
  });

  it('finds no host when the file is not open in any, or nothing is running', async () => {
    expect(findLspHost(file, reg)).toBeNull();
    expect(await openViaLspHost(file, reg)).toBe(false);
    lsp = startLsp();
    openDoc(lsp, file);
    await until(() => findLspHost(file, reg));
    const other = path.join(tmp, 'other.md');
    expect(findLspHost(other, reg)).toBeNull();
    expect(await openViaLspHost(other, reg)).toBe(false);
  });

  it('treats an entry of a dead process as absent and deletes it', async () => {
    const pid = deadPid();
    writeLspEntry({ pid, port: 1, token: 'x'.repeat(48), documents: [file] }, reg);
    const entryFile = path.join(reg, `${pid}.json`);
    expect(fs.existsSync(entryFile)).toBe(true);
    expect(findLspHost(file, reg)).toBeNull();
    expect(fs.existsSync(entryFile)).toBe(false);
    writeLspEntry({ pid, port: 1, token: 'x'.repeat(48), documents: [file] }, reg);
    expect(await openViaLspHost(file, reg)).toBe(false);
    expect(fs.existsSync(entryFile)).toBe(false);
  });

  it('ignores a corrupt entry and falls back (returns false) when the host does not answer', async () => {
    fs.mkdirSync(reg, { recursive: true });
    fs.writeFileSync(path.join(reg, '999999.json'), '{not json');
    expect(listLspEntries(reg)).toEqual([]);
    // Alive pid (this process) but nothing listens on the port.
    writeLspEntry({ pid: process.pid, port: 1, token: 'x'.repeat(48), documents: [file] }, reg);
    expect(await openViaLspHost(file, reg)).toBe(false);
  });
});
