import { createRequire } from 'node:module';
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hashFile,
  verifyStickmanRuntime
} from './stickman-runtime-contract.mjs';
import {
  STICKMAN_CHROMIUM_VERSION,
  resolveStickmanBrowserSource
} from './stickman-browser-download.mjs';
import { copyRemotionDependencies, createRemotionComponentArtifact } from './remotion-component-artifact.mjs';
import { signRemotionComponent } from './sign-creator-runtime-after-pack.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, '..');
const rootDir = resolve(desktopDir, '../..');
const targetPlatform = normalizePlatform(
  process.env.OPENCREATOR_DESKTOP_TARGET_PLATFORM ?? process.platform
);
const targetArch = process.env.OPENCREATOR_DESKTOP_TARGET_ARCH ?? process.arch;
if (targetPlatform !== process.platform || targetArch !== process.arch) {
  throw new Error('Stickman Runtime preparation must run on its target platform and architecture');
}
const outputRoot = resolve(
  process.env.OPENCREATOR_STICKMAN_RUNTIME_OUTPUT
    ?? join(desktopDir, '.pack', 'stickman-runtime')
);
const bundleRoot = join(outputRoot, 'bundle');
const browserRoot = join(outputRoot, 'browser');
const fontRoot = join(outputRoot, 'fonts');
const assetsRoot = join(desktopDir, '.pack', 'stickman-assets');
const characterRoot = join(assetsRoot, 'characters');
const visualAssetRoot = join(assetsRoot, 'visual-assets');
const remotionVersion = '4.0.473';
const chromiumVersion = STICKMAN_CHROMIUM_VERSION;
const requireFromDaemon = createRequire(join(rootDir, 'apps', 'daemon', 'package.json'));
const { bundle } = requireFromDaemon('@remotion/bundler');
const yauzl = requireFromDaemon('yauzl');

rmSync(outputRoot, { recursive: true, force: true });
mkdirSync(outputRoot, { recursive: true });
rmSync(assetsRoot, { recursive: true, force: true });
mkdirSync(assetsRoot, { recursive: true });
await bundle({
  entryPoint: join(rootDir, 'packages', 'stickman-remotion', 'src', 'index.ts'),
  outDir: bundleRoot,
  enableCaching: false,
  onProgress: () => undefined,
  webpackOverride: configuration => ({
    ...configuration,
    resolve: {
      ...configuration.resolve,
      extensionAlias: {
        ...configuration.resolve?.extensionAlias,
        '.js': ['.ts', '.tsx', '.js']
      }
    }
  })
});

const browserSource = await resolveStickmanBrowserSource({
  targetPlatform,
  targetArch,
  rootDir,
  yauzl
});
const browserVersion = execFileSync(browserSource, ['--version'], {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 30_000
}).trim();
if (!browserVersion.includes(chromiumVersion)) {
  throw new Error(`Unexpected Chromium version: ${browserVersion}`);
}
cpSync(dirname(browserSource), browserRoot, { recursive: true });
const packagedBrowserExecutable = join(browserRoot, basename(browserSource));

cpSync(
  join(rootDir, 'packages', 'stickman-remotion', 'assets', 'fonts'),
  fontRoot,
  { recursive: true }
);
cpSync(
  join(rootDir, 'apps', 'web', 'public', 'dashboard', 'characters'),
  characterRoot,
  { recursive: true }
);
cpSync(
  join(rootDir, 'resources', 'stickman', 'visual-assets'),
  visualAssetRoot,
  { recursive: true }
);

const resources = [];
const rendererEntry = copyRemotionDependencies(outputRoot, requireFromDaemon);
addDirectory(bundleRoot, 'bundle', remotionVersion);
addDirectory(browserRoot, 'browser', chromiumVersion);
addDirectory(fontRoot, 'font', '@fontsource/noto-sans@5.2.8');
addDirectory(join(outputRoot, 'node_modules'), 'renderer', remotionVersion);
resources.push({ path: 'package.json', kind: 'renderer', version: remotionVersion, sha256: hashFile(join(outputRoot, 'package.json')), bytes: statSync(join(outputRoot, 'package.json')).size, platform: targetPlatform, arch: targetArch });
resources.sort((left, right) => left.path.localeCompare(right.path));
const manifest = {
  version: 1,
  platform: targetPlatform,
  arch: targetArch,
  remotionVersion,
  chromiumVersion,
  rendererEntry,
  bundlePath: normalizeRelative(relative(outputRoot, bundleRoot)),
  browserExecutable: normalizeRelative(relative(outputRoot, packagedBrowserExecutable)),
  resources
};
writeFileSync(join(outputRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
await signRemotionComponent(outputRoot);
verifyStickmanRuntime(outputRoot, targetPlatform, targetArch);
const appVersion = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8')).version;
const component = createRemotionComponentArtifact({ runtimeRoot: outputRoot, outputRoot: join(desktopDir, '.pack', 'components'), version: appVersion, platform: targetPlatform, arch: targetArch });
console.log(JSON.stringify({
  ok: true,
  outputRoot,
  resources: resources.length,
  browserVersion,
  component
}));

function addDirectory(root, kind, version) {
  visit(root);
  function visit(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) {
        resources.push({
          path: normalizeRelative(relative(outputRoot, path)),
          kind,
          sha256: hashFile(path),
          bytes: statSync(path).size,
          version,
          platform: targetPlatform,
          arch: targetArch
        });
      }
    }
  }
}

function normalizePlatform(value) {
  if (value === 'mac') return 'darwin';
  if (value === 'win') return 'win32';
  if (['darwin', 'win32', 'linux'].includes(value)) return value;
  throw new Error(`Unsupported Stickman Runtime platform: ${value}`);
}

function normalizeRelative(path) {
  return path.replaceAll('\\', '/');
}
