import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  linkSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';

type RuntimeLockRecord = {
  pid: number;
  startedAt?: string;
  token?: string;
};

const UNREADABLE_LOCK_GRACE_MS = 30_000;

export class RuntimeDataInUseError extends Error {
  readonly code = 'RUNTIME_DATA_IN_USE';

  constructor(
    readonly dataDir: string,
    readonly ownerPid?: number
  ) {
    super(
      ownerPid === undefined
        ? `OpenCreator Runtime data directory is already locked: ${dataDir}`
        : `OpenCreator Runtime data directory is already used by process ${ownerPid}: ${dataDir}`
    );
    this.name = 'RuntimeDataInUseError';
  }

  get details(): Record<string, unknown> {
    return {
      dataDir: this.dataDir,
      ...(this.ownerPid === undefined ? {} : { ownerPid: this.ownerPid })
    };
  }
}

export function acquireRuntimeLock(dataDir: string): () => void {
  const path = join(dataDir, 'opencreator-runtime.lock');
  const recoveryPath = `${path}.recovering`;
  const token = randomUUID();
  const startedAt = readProcessStartedAt(process.pid);
  const record: RuntimeLockRecord = {
    pid: process.pid,
    ...(startedAt === undefined ? {} : { startedAt }),
    token
  };
  const serialized = `${JSON.stringify(record)}\n`;

  let acquired = publishAtomicFile(path, serialized);
  if (!acquired) {
    const existing = inspectLockCandidate(path);
    if (!existing.stale) {
      throw new RuntimeDataInUseError(dataDir, existing.ownerPid);
    }
    const recoveryAcquired = acquireRecoveryGuard(recoveryPath, serialized, token);
    if (!recoveryAcquired) {
      throw new RuntimeDataInUseError(dataDir, existing.ownerPid);
    }
    try {
      const rechecked = inspectLockCandidate(path);
      if (!rechecked.stale) {
        throw new RuntimeDataInUseError(dataDir, rechecked.ownerPid);
      }
      rmSync(path, { force: true });
      acquired = publishAtomicFile(path, serialized);
      if (!acquired) {
        throw new RuntimeDataInUseError(dataDir, readLockRecord(path)?.pid);
      }
    } finally {
      releaseOwnedLockFile(recoveryPath, token);
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseOwnedLockFile(path, token);
  };
}

function acquireRecoveryGuard(
  recoveryPath: string,
  serialized: string,
  token: string
): boolean {
  if (publishAtomicFile(recoveryPath, serialized)) return true;
  const identity = readLockFileIdentity(recoveryPath);
  if (identity === undefined) {
    return publishAtomicFile(recoveryPath, serialized);
  }
  const candidate = inspectLockCandidate(recoveryPath);
  if (!candidate.stale) return false;
  const reclaimPath = `${recoveryPath}.reclaim.${identity}`;
  if (!publishAtomicFile(reclaimPath, serialized)) {
    return false;
  }
  try {
    const currentIdentity = readLockFileIdentity(recoveryPath);
    if (currentIdentity === undefined) {
      return publishAtomicFile(recoveryPath, serialized);
    }
    if (currentIdentity !== identity || !inspectLockCandidate(recoveryPath).stale) {
      return false;
    }
    rmSync(recoveryPath, { force: true });
    return publishAtomicFile(recoveryPath, serialized);
  } finally {
    releaseOwnedLockFile(reclaimPath, token);
  }
}

function readLockFileIdentity(filePath: string): string | undefined {
  try {
    const stat = statSync(filePath, { bigint: true });
    const raw = readFileSync(filePath);
    return createHash('sha256')
      .update(`${stat.dev}:${stat.ino}:${stat.mtimeNs}:`)
      .update(raw)
      .digest('hex')
      .slice(0, 24);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function publishAtomicFile(targetPath: string, content: string): boolean {
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, 'wx', 0o600);
    writeFileSync(fd, content);
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(tempPath, targetPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore cleanup error */ }
    }
    rmSync(tempPath, { force: true });
  }
}

function inspectLockCandidate(filePath: string): { stale: boolean; ownerPid?: number } {
  const record = readLockRecord(filePath);
  if (record !== undefined) {
    return isLockOwnerAlive(record)
      ? { stale: false, ownerPid: record.pid }
      : { stale: true, ownerPid: record.pid };
  }
  try {
    const stat = statSync(filePath);
    return { stale: Date.now() - stat.mtimeMs >= UNREADABLE_LOCK_GRACE_MS };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { stale: true };
    }
    return { stale: false };
  }
}

function releaseOwnedLockFile(filePath: string, token: string): void {
  try {
    const current = readLockRecord(filePath);
    if (current === undefined) return;
    if (current.token !== undefined ? current.token === token : current.pid === process.pid) {
      rmSync(filePath, { force: true });
    }
  } catch {
    // Process shutdown must continue even if the lock file cannot be removed.
  }
}

function readLockRecord(path: string): RuntimeLockRecord | undefined {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (!raw) return undefined;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
        ? parsed.pid
        : undefined;
      if (pid === undefined) return undefined;
      return {
        pid,
        ...(typeof parsed.startedAt === 'string' && parsed.startedAt ? { startedAt: parsed.startedAt } : {}),
        ...(typeof parsed.token === 'string' && parsed.token ? { token: parsed.token } : {})
      };
    }
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? { pid } : undefined;
  } catch {
    return undefined;
  }
}

function isLockOwnerAlive(record: RuntimeLockRecord): boolean {
  if (!processIsAlive(record.pid)) return false;
  if (record.startedAt !== undefined) {
    const actualStartedAt = readProcessStartedAt(record.pid);
    if (actualStartedAt !== undefined && actualStartedAt !== record.startedAt) {
      return false;
    }
  }
  return true;
}

function readProcessStartedAt(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      if (end < 0) return undefined;
      const fields = stat.slice(end + 2).trim().split(/\s+/);
      return fields[19] || undefined;
    }
    if (process.platform !== 'win32') {
      const value = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1_000
      }).trim();
      return value || undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
