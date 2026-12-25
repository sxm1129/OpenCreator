import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireRuntimeLock,
  RuntimeDataInUseError
} from '../../src/runtime-lock.js';

let tempDir = '';

afterEach(() => {
  if (tempDir.length > 0) rmSync(tempDir, { recursive: true, force: true });
  tempDir = '';
});

describe('Runtime data lock', () => {
  it('prevents two Runtime owners and releases cleanly', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'opencreator-runtime-lock-'));
    const release = acquireRuntimeLock(tempDir);
    let conflict: unknown;
    try {
      acquireRuntimeLock(tempDir);
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(RuntimeDataInUseError);
    expect(conflict).toMatchObject({
      code: 'RUNTIME_DATA_IN_USE',
      dataDir: tempDir,
      ownerPid: process.pid,
      details: {
        dataDir: tempDir,
        ownerPid: process.pid
      }
    });
    release();
    const releaseAgain = acquireRuntimeLock(tempDir);
    releaseAgain();
  });

  it('removes a stale lock', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'opencreator-runtime-lock-'));
    writeFileSync(join(tempDir, 'opencreator-runtime.lock'), '99999999\n');
    const release = acquireRuntimeLock(tempDir);
    release();
  });

  it.skipIf(process.platform === 'win32')('replaces a PID-reused lock whose recorded start marker differs', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'opencreator-runtime-lock-'));
    writeFileSync(
      join(tempDir, 'opencreator-runtime.lock'),
      JSON.stringify({ pid: process.pid, startedAt: 'different-start-marker', token: 'old-token' })
    );
    const release = acquireRuntimeLock(tempDir);
    expect(() => acquireRuntimeLock(tempDir)).toThrow(RuntimeDataInUseError);
    release();
  });

  it('does not remove a lock file replaced by a newer owner on release', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'opencreator-runtime-lock-'));
    const releaseFirst = acquireRuntimeLock(tempDir);
    writeFileSync(
      join(tempDir, 'opencreator-runtime.lock'),
      JSON.stringify({ pid: process.pid, token: 'newer-owner-token' })
    );
    releaseFirst();
    expect(() => acquireRuntimeLock(tempDir)).toThrow(RuntimeDataInUseError);
  });

  it('refuses stealing a recent empty or unreadable lock file', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'opencreator-runtime-lock-'));
    writeFileSync(join(tempDir, 'opencreator-runtime.lock'), '');
    expect(() => acquireRuntimeLock(tempDir)).toThrow(RuntimeDataInUseError);
  });

  it('refuses stale takeover when another contender already holds a fresh recovery guard', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'opencreator-runtime-lock-'));
    writeFileSync(join(tempDir, 'opencreator-runtime.lock'), '99999999\n');
    writeFileSync(join(tempDir, 'opencreator-runtime.lock.recovering'), 'other-contender\n');
    expect(() => acquireRuntimeLock(tempDir)).toThrow(RuntimeDataInUseError);
  });

  it('recovers from an orphaned recovery guard owned by a dead process or past the grace window', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'opencreator-runtime-lock-'));
    const lockPath = join(tempDir, 'opencreator-runtime.lock');
    const recoveryPath = `${lockPath}.recovering`;
    writeFileSync(lockPath, '99999999\n');
    writeFileSync(recoveryPath, JSON.stringify({ pid: 99999999, token: 'dead-recovery' }));
    const releaseDead = acquireRuntimeLock(tempDir);
    releaseDead();

    writeFileSync(lockPath, '99999999\n');
    writeFileSync(recoveryPath, 'legacy-corrupt\n');
    const past = new Date(Date.now() - 60_000);
    utimesSync(recoveryPath, past, past);
    const releaseExpired = acquireRuntimeLock(tempDir);
    releaseExpired();
  });

  it('allows at most one winner across concurrent stale recovery attempts', async () => {
    const { spawn } = await import('node:child_process');
    tempDir = mkdtempSync(join(tmpdir(), 'opencreator-runtime-lock-'));
    const lockPath = join(tempDir, 'opencreator-runtime.lock');
    const recoveryPath = `${lockPath}.recovering`;
    writeFileSync(lockPath, '99999999\n');
    writeFileSync(recoveryPath, JSON.stringify({ pid: 99999999, token: 'dead-recovery' }));
    const workerModule = new URL('../../src/runtime-lock.ts', import.meta.url).href;
    const workerCode = [
      `import { acquireRuntimeLock } from ${JSON.stringify(workerModule)};`,
      'try {',
      `  const release = acquireRuntimeLock(${JSON.stringify(tempDir)});`,
      '  await new Promise(resolve => setTimeout(resolve, 150));',
      '  release();',
      '  console.log("WON");',
      '} catch {',
      '  console.log("LOST");',
      '}'
    ].join('\n');
    const runWorker = () => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', workerCode], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let out = '';
      child.stdout.on('data', chunk => { out += String(chunk); });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve(out.trim()) : reject(new Error(`exit ${code}`)));
    });
    const results = await Promise.all([runWorker(), runWorker(), runWorker(), runWorker()]);
    expect(results.filter(result => result === 'WON')).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('keeps process start marker stable across TZ and LC_ALL changes', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'opencreator-runtime-lock-'));
    const prevTz = process.env.TZ;
    const prevLc = process.env.LC_ALL;
    try {
      process.env.TZ = 'Asia/Tokyo';
      process.env.LC_ALL = 'C';
      const release = acquireRuntimeLock(tempDir);
      process.env.TZ = 'America/New_York';
      expect(() => acquireRuntimeLock(tempDir)).toThrow(RuntimeDataInUseError);
      release();
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
      if (prevLc === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = prevLc;
    }
  });
});
