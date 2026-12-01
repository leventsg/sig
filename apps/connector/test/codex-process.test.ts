import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CodexProcess, detectCodex, type CodexProcessOptions } from '../src/codex-process.ts';
import { tmpDir } from './helpers.ts';
import { pidAlive } from '../src/locks.ts';
const fake = fileURLToPath(new URL('./fake-codex.mjs', import.meta.url));
const processes: CodexProcess[] = [];
const dirs: string[] = [];
function peer(mode = 'normal', extra: Partial<CodexProcessOptions> = {}) {
  const p = new CodexProcess({ command: [process.execPath, fake, mode], cwd: process.cwd(), ...extra });
  processes.push(p);
  return p;
}
afterEach(async () => {
  await Promise.all(processes.splice(0).map(p => p.close(30)));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe('Codex installation', () => {
  it.each(['codex-cli 0.124.0', 'codex-cli 0.125.0', 'codex-cli 1.0.0'])('accepts %s', version => {
    expect(detectCodex([process.execPath, fake, version])).toEqual({ installed: true, version: version.split(' ')[1] });
  });
  it.each(['codex-cli 0.123.9', 'codex-cli 0.124.0-alpha.1', 'garbage', 'fail'])('rejects %s', version => {
    expect(detectCodex([process.execPath, fake, version]).installed).toBe(false);
  });
  it('rejects missing and timed out binaries', () => {
    expect(detectCodex(['/sig-no-such-codex']).installed).toBe(false);
    expect(detectCodex([process.execPath, fake, 'hang'], 40).installed).toBe(false);
  });
});
describe('CodexProcess', () => {
  it('handshakes before RPC, uses increasing IDs and the app-server argv', async () => {
    const p = peer();
    await p.start();
    expect(await p.rpc('echo', { value: 42 })).toMatchObject({ value: 42, initialized: true, id: 2, argv: ['app-server'] });
    expect(await p.rpc('echo')).toMatchObject({ id: 3 });
  });
  it.each(['reject', 'silent'])('fails and cleans up %s initialization', async mode => {
    const p = peer(mode, { defaultRpcTimeoutMs: 80 });
    await expect(p.start()).rejects.toThrow(mode === 'reject' ? /handshake rejected/ : /timed out/);
    await p.waitExit();
    expect(p.hasExited).toBe(true);
  });
  it('rejects an incompatible initialize response', async () => {
    const p = peer('incompatible');
    await expect(p.start()).rejects.toThrow(/initialize|protocol/i);
    await p.waitExit();
  });
  it('handles spawn errors', async () => {
    const p = peer('', { command: ['/sig-no-such-codex'] });
    await expect(p.start()).rejects.toThrow();
    await p.close();
  });
  it('decodes UTF-8 across chunks and only splits on LF', async () => {
    const p = peer(); await p.start();
    expect(await p.rpc('split')).toEqual({ text: '你好🙂\u2028尾' });
  });
  it('terminates instead of replacing invalid UTF-8 in a protocol response', async () => {
    const p = peer(); await p.start();
    const bytes = [...Buffer.from('{"id":2,"result":{"text":"'), 0xff, ...Buffer.from('"}}\n')];
    await expect(p.rpc('raw-bytes', { bytes })).rejects.toThrow(/protocol.*UTF-8/i);
    await p.waitExit(); expect(p.hasExited).toBe(true);
  });
  it('reports an incomplete UTF-8 sequence at EOF as a protocol error', async () => {
    const p = peer(); await p.start();
    await expect(p.rpc('raw-bytes', { bytes: [0xe2], end: true })).rejects.toThrow(/protocol.*UTF-8/i);
    await p.waitExit();
  });
  it('matches out-of-order responses and ignores late timed-out responses without retrying', async () => {
    const p = peer(); await p.start();
    const slow = p.rpc('delay', { ms: 80 }, 10);
    await expect(slow).rejects.toThrow(/timed out/);
    const a = p.rpc('delay', { ms: 60, name: 'a' });
    const b = p.rpc('delay', { ms: 5, name: 'b' });
    expect(await b).toMatchObject({ name: 'b' });
    expect(await a).toMatchObject({ name: 'a' });
    await new Promise(r => setTimeout(r, 40));
    expect(await p.rpc('echo')).toMatchObject({ id: 5 });
  });
  it('applies the default timeout to ordinary RPCs and remains usable', async () => {
    const p = peer('normal', { defaultRpcTimeoutMs: 100 }); await p.start();
    await expect(p.rpc('never')).rejects.toThrow(/timed out.*delivery is uncertain/);
    expect(await p.rpc('echo')).toMatchObject({ id: 3 });
  });
  it('separates notifications and server requests, replying method-not-found to unknown requests', async () => {
    const events: Array<{ method: string; params?: unknown }> = [];
    const p = peer('normal', {
      onNotification: event => events.push(event),
      onRequest: request => request.method === 'test/request' ? { accepted: true } : undefined,
    });
    await p.start(); await p.rpc('events');
    await expect.poll(() => events.filter(e => e.method === 'test/reply').length).toBe(2);
    expect(events).toContainEqual({ method: 'test/reply', params: { id: 'server-1', error: { code: -32601, message: 'Method not found' } } });
    expect(events).toContainEqual({ method: 'test/reply', params: { id: 7, result: { accepted: true } } });
    expect(p.hasExited).toBe(false);
  });
  it.each(['not json\n', '[]\n', '{"id":2}\n', '{"id":2,"result":{},"error":{}}\n', '{"method":4}\n'])('terminates on malformed output %s', async text => {
    const p = peer(); await p.start();
    await expect(p.rpc('raw', { text })).rejects.toThrow(/protocol/i);
    await p.waitExit();
  });
  it('rejects all pending RPCs on exit', async () => {
    const p = peer(); await p.start();
    const pending = expect(p.rpc('never')).rejects.toThrow(/exit|closed|EOF/i);
    await expect(p.rpc('exit')).rejects.toThrow(/exit|closed|EOF/i);
    await pending;
  });
  it('treats EOF without process exit as connection loss and kills the process', async () => {
    const p = peer(); await p.start();
    await expect(p.rpc('eof')).rejects.toThrow(/EOF|closed/i);
    await p.waitExit();
  });
  it('rejects a truncated final line', async () => {
    const p = peer(); await p.start();
    await p.rpc('raw', { text: '{"id":' }, 20).catch(() => {});
    await expect(p.rpc('eof')).rejects.toThrow(/protocol/i);
  });
  it('closes idempotently, rejects pending requests, and kills a stubborn process', async () => {
    const p = peer('stubborn'); await p.start();
    const pending = expect(p.rpc('never')).rejects.toThrow(/closed/i);
    await Promise.all([p.close(30), p.close(30)]); await pending;
    expect(p.hasExited).toBe(true);
    expect(pidAlive(p.pid!)).toBe(false);
    await expect(p.rpc('echo')).rejects.toThrow();
  });
  it('cleans detached descendants as well as the root', async () => {
    const p = peer('stubborn'); await p.start();
    const { pid } = await p.rpc('descendant') as { pid: number };
    await p.close(30);
    await expect.poll(() => pidAlive(pid)).toBe(false);
  });
  it('cleans descendants born during the stop grace period', async () => {
    const dir = tmpDir('codex-late-child'); dirs.push(dir);
    const path = join(dir, 'child.pid');
    const p = peer('late-child', { env: { CHILD_PID_FILE: path } }); await p.start();
    await p.close(100);
    const pid = Number(readFileSync(path, 'utf8'));
    try { expect(pidAlive(pid)).toBe(false); }
    finally { if (pidAlive(pid)) process.kill(pid, 'SIGKILL'); }
  });
  it('strips SIG_* even in overrides and inherits proxy configuration', async () => {
    const p = peer('normal', { env: { SIG_TEST_SECRET: 'secret', HTTPS_PROXY: 'http://localhost:1234' } });
    await p.start();
    expect(await p.rpc('env')).toEqual({ sig: null, proxy: 'http://localhost:1234' });
  });
  it('bounds and redacts stderr including chunk-split secrets; never logs stdout', async () => {
    const dir = tmpDir('codex-stderr'); dirs.push(dir);
    const file = join(dir, 'stderr.log');
    const p = peer('normal', { stderrFile: file, stderrTailBytes: 128 }); await p.start();
    await p.rpc('stderr');
    await p.rpc('echo', { privateSession: 'stdout-private-session' });
    await p.close();
    expect(Buffer.byteLength(p.getStderrTail())).toBeLessThanOrEqual(128);
    const log = readFileSync(file, 'utf8');
    expect(log).not.toContain('sk-proj-');
    expect(log).not.toContain('ijklmnop');
    expect(log).not.toContain('stdout-private-session');
    expect(log).toContain('[redacted]');
  });
});
