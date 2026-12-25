import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const STICKMAN_CHROMIUM_VERSION = '149.0.7790.0';

// Verified against Google's official x-goog-hash MD5 headers from storage.googleapis.com.
export const STICKMAN_BROWSER_SHA256 = Object.freeze({
  'darwin-arm64': '17ef152eba8ffcfebc42e25ab295eb040d8e62455cff7dfcc735b652456d6899',
  'darwin-x64': '2597bf0940b54afbdfcb76519b5c8cf423cec49eea90ce1c4123456aca47a851',
  'win32-x64': '8a112c0e768907ff382ff994dcde35cdbd0e1f5a3a475da93d3a83e3260e78c2',
  'linux-x64': 'a3b011ab4c726e215cdeb623907a09cfb48f07054a7271fdda555ee2ae4f804d'
});

const VERIFIED_MARKER_NAME = '.verified-browser.json';

export function browserPlatformKey(platform, arch) {
  if (platform === 'win32' && arch === 'x64') return 'win64';
  if (platform === 'linux' && arch === 'x64') return 'linux64';
  if (platform === 'darwin' && arch === 'x64') return 'mac-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64';
  throw new Error(`Unsupported Chromium target: ${platform}-${arch}`);
}

export function resolveStickmanBrowserAsset(platform, arch, env = process.env) {
  const target = `${platform}-${arch}`;
  const platformKey = browserPlatformKey(platform, arch);
  const pinnedSha256 = STICKMAN_BROWSER_SHA256[target];
  if (!pinnedSha256) {
    throw new Error(`No pinned Chromium SHA-256 for target ${target}`);
  }
  const overrideUrl = env.OPENCREATOR_STICKMAN_BROWSER_URL?.trim();
  const overrideSha256 = env.OPENCREATOR_STICKMAN_BROWSER_SHA256?.trim().toLowerCase();
  if (overrideSha256 !== undefined && overrideSha256 !== '' && !/^[a-f0-9]{64}$/.test(overrideSha256)) {
    throw new Error('OPENCREATOR_STICKMAN_BROWSER_SHA256 must be a 64-character hex SHA-256 digest');
  }
  if (overrideSha256 && !overrideUrl) {
    throw new Error('OPENCREATOR_STICKMAN_BROWSER_SHA256 requires OPENCREATOR_STICKMAN_BROWSER_URL');
  }
  if (overrideUrl) {
    const parsed = new URL(overrideUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`Unsupported Stickman browser URL protocol: ${parsed.protocol}`);
    }
    const sha256 = overrideSha256 || pinnedSha256;
    return {
      version: STICKMAN_CHROMIUM_VERSION,
      platformKey,
      url: overrideUrl,
      sha256,
      executableName: platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
    };
  }
  return {
    version: STICKMAN_CHROMIUM_VERSION,
    platformKey,
    url: `https://storage.googleapis.com/chrome-for-testing-public/${STICKMAN_CHROMIUM_VERSION}/${platformKey}/chrome-headless-shell-${platformKey}.zip`,
    sha256: pinnedSha256,
    executableName: platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
  };
}

export function hashFileStream(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(read === buffer.length ? buffer : buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function readVerifiedMarker(vendorRoot) {
  const markerPath = join(vendorRoot, VERIFIED_MARKER_NAME);
  if (!existsSync(markerPath)) return undefined;
  try {
    return JSON.parse(readFileSync(markerPath, 'utf8'));
  } catch {
    return undefined;
  }
}

function computeDirectoryTreeSha256(rootDir) {
  const entries = [];
  const walk = dir => {
    for (const name of readdirSync(dir).sort()) {
      const fullPath = join(dir, name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Stickman browser cache contains unexpected symlink: ${fullPath}`);
      }
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile()) {
        entries.push({
          path: relative(rootDir, fullPath).replaceAll('\\', '/'),
          size: stat.size,
          sha256: hashFileStream(fullPath)
        });
      } else {
        throw new Error(`Stickman browser cache contains unexpected entry: ${fullPath}`);
      }
    }
  };
  walk(rootDir);
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

function isVerifiedCacheHit(vendorRoot, extractedRoot, executable, asset) {
  if (!existsSync(executable)) return false;
  try {
    if (!lstatSync(executable).isFile()) return false;
    const marker = readVerifiedMarker(vendorRoot);
    if (
      marker?.version !== asset.version
      || marker?.platformKey !== asset.platformKey
      || marker?.archiveSha256 !== asset.sha256
      || typeof marker?.executableSha256 !== 'string'
      || typeof marker?.treeSha256 !== 'string'
    ) {
      return false;
    }
    return hashFileStream(executable) === marker.executableSha256
      && computeDirectoryTreeSha256(extractedRoot) === marker.treeSha256;
  } catch {
    return false;
  }
}

export async function resolveStickmanBrowserSource(input) {
  const {
    targetPlatform,
    targetArch,
    rootDir,
    yauzl,
    env = process.env,
    downloadArchive = defaultDownloadArchive
  } = input;
  const configured = env.OPENCREATOR_STICKMAN_BROWSER_PATH?.trim();
  if (configured) {
    const path = resolve(configured);
    if (!existsSync(path)) throw new Error(`Configured Stickman browser is missing: ${path}`);
    return path;
  }
  const asset = resolveStickmanBrowserAsset(targetPlatform, targetArch, env);
  const vendorRoot = resolve(
    env.OPENCREATOR_STICKMAN_RUNTIME_VENDOR
      ?? join(rootDir, '.runtime', 'vendor', 'stickman-runtime', `${targetPlatform}-${targetArch}`)
  );
  const extractedRoot = join(vendorRoot, `chrome-headless-shell-${asset.platformKey}`);
  const executable = join(extractedRoot, asset.executableName);
  if (isVerifiedCacheHit(vendorRoot, extractedRoot, executable, asset)) {
    return executable;
  }
  const offline = env.OPENCREATOR_DESKTOP_OFFLINE === '1';
  if (offline) {
    throw new Error(
      `Verified Stickman browser ${asset.version} (${asset.platformKey}) is unavailable in offline cache: ${vendorRoot}`
    );
  }

  rmSync(vendorRoot, { recursive: true, force: true });
  mkdirSync(vendorRoot, { recursive: true });
  const archivePath = join(vendorRoot, `chrome-headless-shell-${asset.platformKey}.zip`);
  const partialPath = `${archivePath}.${process.pid}.partial`;
  rmSync(partialPath, { force: true });
  const proxy = env.OPENCREATOR_DOWNLOAD_PROXY?.trim();
  try {
    await downloadArchive(asset.url, partialPath, { proxy, rootDir });
    const actualSha256 = hashFileStream(partialPath);
    if (actualSha256 !== asset.sha256) {
      throw new Error(
        `Stickman browser SHA-256 mismatch: expected ${asset.sha256}, received ${actualSha256}`
      );
    }
    await extractZip(yauzl, partialPath, vendorRoot);
  } finally {
    rmSync(partialPath, { force: true });
  }
  if (!existsSync(executable) || !lstatSync(executable).isFile()) {
    throw new Error(`Downloaded Stickman browser executable is missing: ${executable}`);
  }
  if (targetPlatform !== 'win32') chmodSync(executable, 0o755);
  writeFileSync(
    join(vendorRoot, VERIFIED_MARKER_NAME),
    `${JSON.stringify({
      version: asset.version,
      platformKey: asset.platformKey,
      archiveSha256: asset.sha256,
      executableSha256: hashFileStream(executable),
      treeSha256: computeDirectoryTreeSha256(extractedRoot),
      source: asset.url
    }, null, 2)}\n`
  );
  return executable;
}

function defaultDownloadArchive(url, destination, options = {}) {
  const args = [
    '--fail',
    '--location',
    '--proto', '=https,http',
    '--proto-redir', '=https,http',
    '--retry', '3',
    '--connect-timeout', '20',
    '--max-time', '600',
    '--output', destination
  ];
  if (options.proxy) args.push('--proxy', options.proxy);
  args.push('--', url);
  execFileSync('curl', args, {
    cwd: options.rootDir ?? process.cwd(),
    stdio: 'inherit',
    timeout: 660_000
  });
}

function extractZip(yauzl, archivePath, destination) {
  return new Promise((resolvePromise, reject) => {
    yauzl.open(archivePath, { lazyEntries: true }, (openError, zipFile) => {
      if (openError || !zipFile) {
        reject(openError ?? new Error('Stickman browser archive could not be opened'));
        return;
      }
      zipFile.once('error', reject);
      zipFile.once('end', resolvePromise);
      zipFile.on('entry', entry => {
        const entryName = entry.fileName.replaceAll('\\', '/');
        const target = resolve(destination, entryName);
        const rel = relative(destination, target);
        if (rel.startsWith('..') || isAbsolute(rel)) {
          zipFile.close();
          reject(new Error(`Stickman browser archive path escapes target: ${entryName}`));
          return;
        }
        if (entryName.endsWith('/')) {
          mkdirSync(target, { recursive: true });
          zipFile.readEntry();
          return;
        }
        mkdirSync(dirname(target), { recursive: true });
        zipFile.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            zipFile.close();
            reject(streamError ?? new Error(`Cannot extract ${entryName}`));
            return;
          }
          pipeline(stream, createWriteStream(target)).then(
            () => zipFile.readEntry(),
            error => {
              zipFile.close();
              reject(error);
            }
          );
        });
      });
      zipFile.readEntry();
    });
  });
}
