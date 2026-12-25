import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  STICKMAN_BROWSER_SHA256,
  STICKMAN_CHROMIUM_VERSION,
  resolveStickmanBrowserAsset,
  resolveStickmanBrowserSource
} from '../scripts/stickman-browser-download.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function makeFakeYauzl(entries) {
  const list = Array.isArray(entries) ? entries : [entries];
  return {
    open: vi.fn((archivePath, _opts, cb) => {
      let index = 0;
      const listeners = {};
      const zip = {
        once(event, fn) { listeners[event] = fn; },
        on(event, fn) { listeners[event] = fn; },
        close() {},
        readEntry() {
          if (index >= list.length) {
            listeners.end?.();
            return;
          }
          const current = list[index++];
          listeners.entry?.({ fileName: current.fileName, content: current.content });
        },
        openReadStream(entry, streamCb) {
          streamCb(null, Readable.from([Buffer.from(entry.content)]));
        }
      };
      expect(existsSync(archivePath)).toBe(true);
      cb(null, zip);
    })
  };
}

describe('Stickman browser download verification', () => {
  it('pins official SHA-256 digests for all supported platforms', () => {
    const targets = [
      ['darwin', 'arm64', 'mac-arm64', 'chrome-headless-shell'],
      ['darwin', 'x64', 'mac-x64', 'chrome-headless-shell'],
      ['win32', 'x64', 'win64', 'chrome-headless-shell.exe'],
      ['linux', 'x64', 'linux64', 'chrome-headless-shell']
    ];
    for (const [platform, arch, platformKey, executableName] of targets) {
      const target = `${platform}-${arch}`;
      expect(STICKMAN_BROWSER_SHA256[target]).toMatch(/^[a-f0-9]{64}$/);
      const asset = resolveStickmanBrowserAsset(platform, arch, {});
      expect(asset.url).toBe(
        `https://storage.googleapis.com/chrome-for-testing-public/${STICKMAN_CHROMIUM_VERSION}/${platformKey}/chrome-headless-shell-${platformKey}.zip`
      );
      expect(asset.sha256).toBe(STICKMAN_BROWSER_SHA256[target]);
      expect(asset.executableName).toBe(executableName);
    }
  });

  it('rejects invalid hash, missing URL for hash override, and non-http overrides', () => {
    expect(() => resolveStickmanBrowserAsset('darwin', 'arm64', {
      OPENCREATOR_STICKMAN_BROWSER_URL: 'https://mirror.example/browser.zip',
      OPENCREATOR_STICKMAN_BROWSER_SHA256: 'not-a-hash'
    })).toThrow(/SHA-256/);
    expect(() => resolveStickmanBrowserAsset('darwin', 'arm64', {
      OPENCREATOR_STICKMAN_BROWSER_SHA256: 'a'.repeat(64)
    })).toThrow(/OPENCREATOR_STICKMAN_BROWSER_URL/);
    expect(() => resolveStickmanBrowserAsset('darwin', 'arm64', {
      OPENCREATOR_STICKMAN_BROWSER_URL: 'file:///tmp/browser.zip'
    })).toThrow(/protocol/i);
    // URL-only override keeps the pinned SHA-256 for mirror downloads.
    expect(resolveStickmanBrowserAsset('darwin', 'arm64', {
      OPENCREATOR_STICKMAN_BROWSER_URL: 'https://mirror.example/browser.zip'
    }).sha256).toBe(STICKMAN_BROWSER_SHA256['darwin-arm64']);
  });

  it('honors OPENCREATOR_STICKMAN_BROWSER_PATH and rejects missing configured paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stickman-browser-path-'));
    roots.push(root);
    const localBinary = join(root, 'chrome-headless-shell');
    writeFileSync(localBinary, 'local-bin');
    const resolved = await resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: {},
      env: { OPENCREATOR_STICKMAN_BROWSER_PATH: localBinary }
    });
    expect(resolved).toBe(localBinary);
    await expect(resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: {},
      env: { OPENCREATOR_STICKMAN_BROWSER_PATH: join(root, 'missing') }
    })).rejects.toThrow(/missing/i);
  });

  it('fails closed in offline mode when the cache is absent or unverified, and accepts verified cache', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stickman-browser-offline-'));
    roots.push(root);
    const absentVendor = join(root, 'absent');
    const downloadArchive = vi.fn();
    await expect(resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: {},
      env: { OPENCREATOR_DESKTOP_OFFLINE: '1', OPENCREATOR_STICKMAN_RUNTIME_VENDOR: absentVendor },
      downloadArchive
    })).rejects.toThrow(/offline cache/i);

    const vendor = join(root, 'vendor');
    const exeDir = join(vendor, 'chrome-headless-shell-mac-arm64');
    mkdirSync(exeDir, { recursive: true });
    writeFileSync(join(exeDir, 'chrome-headless-shell'), 'unverified-binary');
    await expect(resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: {},
      env: { OPENCREATOR_DESKTOP_OFFLINE: '1', OPENCREATOR_STICKMAN_RUNTIME_VENDOR: vendor },
      downloadArchive
    })).rejects.toThrow(/offline cache/i);
    expect(downloadArchive).not.toHaveBeenCalled();

    const goodArchive = Buffer.from('offline-good-zip');
    const env = {
      OPENCREATOR_STICKMAN_RUNTIME_VENDOR: vendor,
      OPENCREATOR_STICKMAN_BROWSER_URL: 'https://mirror.example/chrome.zip',
      OPENCREATOR_STICKMAN_BROWSER_SHA256: sha256(goodArchive)
    };
    await resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: makeFakeYauzl([{ fileName: 'chrome-headless-shell-mac-arm64/chrome-headless-shell', content: 'browser-bin' }]),
      env,
      downloadArchive: (_url, dest) => writeFileSync(dest, goodArchive)
    });
    const offlineDownload = vi.fn();
    const cachedExe = await resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: {},
      env: { ...env, OPENCREATOR_DESKTOP_OFFLINE: '1' },
      downloadArchive: offlineDownload
    });
    expect(readFileSync(cachedExe, 'utf8')).toBe('browser-bin');
    expect(offlineDownload).not.toHaveBeenCalled();
  });

  it('rejects tampered archives and cleans partial files before extraction', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stickman-browser-hash-'));
    roots.push(root);
    const vendor = join(root, 'vendor');
    const goodArchive = Buffer.from('good-zip-bytes');
    const env = {
      OPENCREATOR_STICKMAN_RUNTIME_VENDOR: vendor,
      OPENCREATOR_STICKMAN_BROWSER_URL: 'https://mirror.example/chrome.zip',
      OPENCREATOR_STICKMAN_BROWSER_SHA256: sha256(goodArchive),
      OPENCREATOR_DOWNLOAD_PROXY: 'http://127.0.0.1:7897'
    };

    const badYauzl = makeFakeYauzl([{ fileName: 'chrome-headless-shell-mac-arm64/chrome-headless-shell', content: 'browser-bin' }]);
    const badDownload = vi.fn((_url, dest, options) => {
      expect(options.proxy).toBe('http://127.0.0.1:7897');
      writeFileSync(dest, 'tampered-zip-bytes');
    });
    await expect(resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: badYauzl,
      env,
      downloadArchive: badDownload
    })).rejects.toThrow(/SHA-256 mismatch/);
    expect(badYauzl.open).not.toHaveBeenCalled();
    expect(readdirSync(vendor).some(name => name.endsWith('.partial'))).toBe(false);
    expect(existsSync(join(vendor, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'))).toBe(false);

    // Download failure also cleans partial file.
    await expect(resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: badYauzl,
      env,
      downloadArchive: (_url, dest) => {
        writeFileSync(dest, 'incomplete');
        throw new Error('network failed');
      }
    })).rejects.toThrow(/network failed/);
    expect(readdirSync(vendor).some(name => name.endsWith('.partial'))).toBe(false);
  });

  it('rejects zip-slip archive entries and cleans partial files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stickman-browser-zipslip-'));
    roots.push(root);
    const vendor = join(root, 'vendor');
    const archive = Buffer.from('zip-slip-bytes');
    const env = {
      OPENCREATOR_STICKMAN_RUNTIME_VENDOR: vendor,
      OPENCREATOR_STICKMAN_BROWSER_URL: 'https://mirror.example/chrome.zip',
      OPENCREATOR_STICKMAN_BROWSER_SHA256: sha256(archive)
    };
    for (const badEntry of ['../escape.txt', '..\\escape-win.txt', '/tmp/escape-abs.txt']) {
      await expect(resolveStickmanBrowserSource({
        targetPlatform: 'darwin',
        targetArch: 'arm64',
        rootDir: root,
        yauzl: makeFakeYauzl([{ fileName: badEntry, content: 'evil' }]),
        env,
        downloadArchive: (_url, dest) => writeFileSync(dest, archive)
      })).rejects.toThrow(/escapes target/);
      expect(readdirSync(vendor).some(name => name.endsWith('.partial'))).toBe(false);
    }
  });

  it('verifies the full extracted cache tree against sibling tampering, extra files, and symlinks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stickman-browser-tree-'));
    roots.push(root);
    const vendor = join(root, 'vendor');
    const goodArchive = Buffer.from('good-tree-zip');
    const env = {
      OPENCREATOR_STICKMAN_RUNTIME_VENDOR: vendor,
      OPENCREATOR_STICKMAN_BROWSER_URL: 'https://mirror.example/chrome.zip',
      OPENCREATOR_STICKMAN_BROWSER_SHA256: sha256(goodArchive)
    };
    const entries = [
      { fileName: 'chrome-headless-shell-mac-arm64/chrome-headless-shell', content: 'browser-bin' },
      { fileName: 'chrome-headless-shell-mac-arm64/icudtl.dat', content: 'icu-data' }
    ];
    const goodDownload = vi.fn((_url, dest) => writeFileSync(dest, goodArchive));
    const exe = await resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: makeFakeYauzl(entries),
      env,
      downloadArchive: goodDownload
    });
    expect(goodDownload).toHaveBeenCalledTimes(1);

    // Unmodified cache hits.
    expect(await resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: {},
      env,
      downloadArchive: goodDownload
    })).toBe(exe);
    expect(goodDownload).toHaveBeenCalledTimes(1);

    // Tampering with sibling file invalidates cache.
    const sibling = join(vendor, 'chrome-headless-shell-mac-arm64', 'icudtl.dat');
    writeFileSync(sibling, 'tampered-icu');
    await resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: makeFakeYauzl(entries),
      env,
      downloadArchive: goodDownload
    });
    expect(goodDownload).toHaveBeenCalledTimes(2);
    expect(readFileSync(sibling, 'utf8')).toBe('icu-data');

    // Extra file invalidates cache.
    const extra = join(vendor, 'chrome-headless-shell-mac-arm64', 'injected.dylib');
    writeFileSync(extra, 'evil');
    await resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: makeFakeYauzl(entries),
      env,
      downloadArchive: goodDownload
    });
    expect(goodDownload).toHaveBeenCalledTimes(3);
    expect(existsSync(extra)).toBe(false);

    // Symlink inside cache invalidates cache.
    const linkPath = join(vendor, 'chrome-headless-shell-mac-arm64', 'link.dat');
    symlinkSync(sibling, linkPath);
    await resolveStickmanBrowserSource({
      targetPlatform: 'darwin',
      targetArch: 'arm64',
      rootDir: root,
      yauzl: makeFakeYauzl(entries),
      env,
      downloadArchive: goodDownload
    });
    expect(goodDownload).toHaveBeenCalledTimes(4);
    expect(existsSync(linkPath)).toBe(false);
  });
});
