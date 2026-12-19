import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import {
  basename,
  join,
  resolve
} from 'node:path';
import {
  parse,
  stringify
} from '@iarna/toml';

const PROBE_CONFIG_KEYS = [
  'model',
  'model_provider',
  'model_catalog_json',
  'model_context_window',
  'model_supports_reasoning_summaries',
  'openai_base_url',
  'chatgpt_base_url',
  'cli_auth_credentials_store',
  'forced_login_method',
  'forced_chatgpt_workspace_id',
  'service_tier',
  'web_search'
] as const;

type TomlDocument = ReturnType<typeof parse>;

export type CodexProbeHome = {
  path: string;
  cleanup(): void;
};

export function createCodexProbeHome(
  sourceHome: string,
  temporaryRoot = tmpdir()
): CodexProbeHome {
  const path = mkdtempSync(join(temporaryRoot, 'opencreator-codex-probe-'));
  chmodSync(path, 0o700);

  try {
    copyRegularFile(join(sourceHome, 'auth.json'), join(path, 'auth.json'));
    createMinimalProbeConfig(sourceHome, path);
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }

  return {
    path,
    cleanup() {
      rmSync(path, { recursive: true, force: true });
    }
  };
}

export function createCodexIsolatedHome(
  sourceHome: string,
  path: string
): CodexProbeHome {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  copyRegularFile(join(sourceHome, 'auth.json'), join(path, 'auth.json'));
  createMinimalProbeConfig(sourceHome, path);
  return {
    path,
    cleanup() {
      // The isolated session rollout must survive between turns.
    }
  };
}

export function importLocalCodexConfiguration(sourceHome: string, isolatedHome: string): boolean {
  if (resolve(sourceHome) === resolve(isolatedHome)
    || (existsSync(join(isolatedHome, 'auth.json')) || existsSync(join(isolatedHome, 'config.toml')))
    || (!existsSync(join(sourceHome, 'auth.json')) && !existsSync(join(sourceHome, 'config.toml')))) {
    return false;
  }
  createCodexIsolatedHome(sourceHome, isolatedHome);
  return true;
}

export function synchronizeLocalCodexConfiguration(
  sourceHome: string,
  isolatedHome: string,
  options: {
    clearMissingSource?: boolean;
    forceFileCredentialStore?: boolean;
  } = {}
): boolean {
  if (resolve(sourceHome) === resolve(isolatedHome)) return false;
  const sourceConfig = join(sourceHome, 'config.toml');
  const sourceAuth = join(sourceHome, 'auth.json');
  if (!existsSync(sourceConfig) && !existsSync(sourceAuth) && !options.clearMissingSource) return false;
  // Validate both inputs before changing the working runtime configuration.
  try {
    if (existsSync(sourceConfig)) parse(readFileSync(sourceConfig, 'utf8'));
    if (existsSync(sourceAuth)) JSON.parse(readFileSync(sourceAuth, 'utf8'));
  } catch {
    throw new Error('Local Codex configuration or credentials are invalid. Check config.toml and auth.json.');
  }
  const previous = configurationFingerprint(isolatedHome);
  for (const name of ['auth.json', 'config.toml']) {
    if (!existsSync(join(sourceHome, name))) rmSync(join(isolatedHome, name), { force: true });
  }
  createCodexIsolatedHome(sourceHome, isolatedHome);
  if (options.forceFileCredentialStore) {
    ensureFileCredentialStoreSync(isolatedHome);
  }
  return previous !== configurationFingerprint(isolatedHome);
}

function ensureFileCredentialStoreSync(isolatedHome: string): void {
  const configPath = join(isolatedHome, 'config.toml');
  const source = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const config = source.trim().length === 0 ? {} as TomlDocument : parse(source);
  if (config.cli_auth_credentials_store === 'file') return;
  config.cli_auth_credentials_store = 'file';
  mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
  chmodSync(isolatedHome, 0o700);
  writeFileSync(configPath, stringify(config), { mode: 0o600 });
  chmodSync(configPath, 0o600);
}

export type LocalCodexSynchronizationEvent = {
  sourceChanged: boolean;
  repaired: boolean;
};

export type LocalCodexHomeFollower = {
  (options?: { verifyRuntime?: boolean }): {
    codexHome: string;
    version: string;
    repaired: boolean;
  };
  markRuntimeOverride(): void;
};

export function createFollowingLocalCodexHome(
  sourceHome: string,
  isolatedHome: string,
  options: {
    forceFileCredentialStore?: boolean;
    initialSynced?: boolean;
    onSynchronized?: (event: LocalCodexSynchronizationEvent) => void;
  } = {}
): LocalCodexHomeFollower {
  let version: string | undefined = options.initialSynced
    ? configurationFingerprint(sourceHome)
    : undefined;
  let runtimeVersion: string | undefined = options.initialSynced
    ? configurationFingerprint(isolatedHome)
    : undefined;
  let runtimeOverridden = false;
  let repairGeneration = 0;

  const follow = (callOptions: { verifyRuntime?: boolean } = {}) => {
    const nextVersion = configurationFingerprint(sourceHome);
    const sourceChanged = nextVersion !== version;
    const shouldVerifyRuntime =
      !runtimeOverridden
      && Boolean(callOptions.verifyRuntime)
      && configurationFingerprint(isolatedHome) !== runtimeVersion;
    let repaired = false;
    if (sourceChanged || shouldVerifyRuntime) {
      repaired = synchronizeLocalCodexConfiguration(sourceHome, isolatedHome, {
        clearMissingSource: version !== undefined,
        forceFileCredentialStore: options.forceFileCredentialStore
      });
      if (repaired && !sourceChanged) repairGeneration += 1;
      version = nextVersion;
      runtimeVersion = configurationFingerprint(isolatedHome);
      runtimeOverridden = false;
      if (repaired) {
        options.onSynchronized?.({ sourceChanged, repaired });
      }
    }
    return {
      codexHome: isolatedHome,
      version: `${nextVersion}:${repairGeneration}`,
      repaired
    };
  };

  follow.markRuntimeOverride = () => {
    version = configurationFingerprint(sourceHome);
    runtimeVersion = configurationFingerprint(isolatedHome);
    runtimeOverridden = true;
  };

  return follow;
}

function configurationFingerprint(homePath: string): string {
  const digest = createHash('sha256');
  for (const name of ['auth.json', 'config.toml']) {
    const path = join(homePath, name);
    digest.update(name);
    digest.update(existsSync(path) ? readFileSync(path) : '<missing>');
  }
  return digest.digest('hex');
}

function createMinimalProbeConfig(sourceHome: string, probeHome: string): void {
  const sourcePath = join(sourceHome, 'config.toml');
  if (!existsSync(sourcePath)) return;
  const source = parse(readFileSync(sourcePath, 'utf8'));
  const config: TomlDocument = {};

  for (const key of PROBE_CONFIG_KEYS) {
    const value = source[key];
    if (value !== undefined) config[key] = value;
  }

  const providerId = typeof config.model_provider === 'string'
    ? config.model_provider
    : undefined;
  const providers = isRecord(source.model_providers)
    ? source.model_providers
    : undefined;
  const selectedProvider = providerId === undefined
    ? undefined
    : providers?.[providerId];
  if (providerId !== undefined && isRecord(selectedProvider)) {
    config.model_providers = {
      [providerId]: selectedProvider
    };
  }
  const sourceFeatures = isRecord(source.features) ? source.features : undefined;
  if (typeof sourceFeatures?.multi_agent === 'boolean') {
    config.features = {
      multi_agent: sourceFeatures.multi_agent
    };
  }

  relocateModelCatalog(config, sourceHome, probeHome);
  const destination = join(probeHome, 'config.toml');
  writeFileSync(destination, stringify(config), { mode: 0o600 });
  chmodSync(destination, 0o600);
}

function relocateModelCatalog(
  config: TomlDocument,
  sourceHome: string,
  probeHome: string
): void {
  if (typeof config.model_catalog_json !== 'string') return;
  const source = resolve(sourceHome, config.model_catalog_json);
  if (!existsSync(source)) return;
  const stat = statSync(source);
  if (!stat.isFile()) {
    throw new Error('Codex Probe model_catalog_json is not a regular file');
  }
  const destinationDir = join(probeHome, 'model-catalogs');
  const destination = join(destinationDir, basename(source));
  mkdirSync(destinationDir, { recursive: true });
  copyFileSync(source, destination);
  chmodSync(destination, 0o600);
  config.model_catalog_json = destination;
}

function copyRegularFile(source: string, destination: string): void {
  if (!existsSync(source)) return;
  const stat = statSync(source);
  if (!stat.isFile()) {
    throw new Error(`Codex Probe source is not a regular file: ${basename(source)}`);
  }
  copyFileSync(source, destination);
  chmodSync(destination, 0o600);
}

function isRecord(value: unknown): value is Record<string, TomlDocument[string]> {
  return (
    typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && !(value instanceof Date)
  );
}
