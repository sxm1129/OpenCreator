import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LocalCodexProviderError,
  hasCustomCodexModelProvider,
  readCodexResponsesProxyTarget,
  readLocalCodexProvider,
  readLocalCodexImageConfiguration,
  readLocalCodexModelConfiguration
} from '../../src/codex/local-provider.js';

describe('local Codex provider', () => {
  let root = '';

  it('uses the standard API endpoint with a local key and preserves the text model', async () => {
    root = await codexHome(['model = "local-text-model"']);
    await writeFile(join(root, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'local-key' }));
    await expect(readLocalCodexModelConfiguration({ codexHome: root, env: {} })).resolves.toEqual({
      authentication: 'api_key', provider: { baseUrl: 'https://api.openai.com/v1', apiKey: 'local-key', model: 'local-text-model' }
    });
  });

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = '';
  });

  it('preserves API key image configuration', async () => {
    root = await codexHome(['openai_base_url = "https://api.example.test/v1"']);
    await writeFile(join(root, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'api-secret' }));
    await expect(readLocalCodexImageConfiguration({ codexHome: root })).resolves.toMatchObject({
      authentication: 'api_key', provider: { apiKey: 'api-secret', model: 'gpt-image-2' }
    });
  });

  it('exposes the selected text protocol without changing the image provider', async () => {
    root = await codexHome(['model = "local-text-model"', 'model_provider = "local"', '[model_providers.local]',
      'base_url = "https://local.example/v1"', 'wire_api = "responses"', 'experimental_bearer_token = "local-key"']);
    expect(await readLocalCodexModelConfiguration({ codexHome: root, env: {} })).toEqual({ authentication: 'api_key', wireApi: 'responses',
      provider: { baseUrl: 'https://local.example/v1', apiKey: 'local-key', model: 'local-text-model' } });
    expect(await readLocalCodexProvider({ codexHome: root, env: {} })).toEqual({
      baseUrl: 'https://local.example/v1', apiKey: 'local-key', model: 'gpt-image-2' });
  });

  it('honors an explicitly selected API mode even if an old OAuth token remains', async () => {
    root = await codexHome(['openai_base_url = "https://api.example.test/v1"']);
    await writeFile(join(root, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'api-secret', tokens: { access_token: 'old-oauth-secret' } }));
    await expect(readLocalCodexImageConfiguration({ codexHome: root })).resolves.toMatchObject({ authentication: 'api_key', provider: { apiKey: 'api-secret' } });
  });

  it('does not silently route corrupted authentication to a configured API provider', async () => {
    root = await codexHome(['openai_base_url = "https://api.example.test/v1"']);
    await writeFile(join(root, 'auth.json'), '{corrupt');
    await expect(readLocalCodexImageConfiguration({ codexHome: root })).rejects.toThrow('Could not read local Codex credentials');
  });

  it.each(['chatgpt', undefined])('recognizes OAuth credentials without treating them as API keys (%s)', async authMode => {
    root = await codexHome([]);
    await writeFile(join(root, 'auth.json'), JSON.stringify({ auth_mode: authMode, tokens: { access_token: 'oauth-secret' }, OPENAI_API_KEY: 'old-secret' }));
    const configuration = await readLocalCodexImageConfiguration({ codexHome: root });
    expect(configuration).toEqual({ authentication: 'chatgpt' });
    expect(JSON.stringify(configuration)).not.toContain('secret');
  });

  it('does not fall back to an old key when the selected ChatGPT login is incomplete', async () => {
    root = await codexHome(['openai_base_url = "https://api.example.test/v1"']);
    await writeFile(join(root, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: 'old-secret' }));
    await expect(readLocalCodexImageConfiguration({ codexHome: root })).rejects.toThrow('Sign in again');
  });

  it('reads the selected provider base URL and bearer token', async () => {
    root = await codexHome([
      'model = "gpt-5.6-sol"',
      'model_provider = "gateway"',
      '',
      '[model_providers.gateway]',
      'base_url = "https://forward.example.test/v1"',
      'experimental_bearer_token = "gateway-secret"'
    ]);

    await expect(readLocalCodexProvider({ codexHome: root })).resolves.toEqual({
      baseUrl: 'https://forward.example.test/v1',
      apiKey: 'gateway-secret',
      model: 'gpt-image-2'
    });
  });

  it('migrates a retired image model without modifying the local Codex configuration', async () => {
    root = await codexHome(['model = "gpt-image-1"']);
    await expect(readLocalCodexProvider({ codexHome: root, env: { OPENAI_API_KEY: 'local-key' } }))
      .resolves.toMatchObject({ model: 'gpt-image-2', apiKey: 'local-key' });
    await expect(readLocalCodexModelConfiguration({ codexHome: root, env: { OPENAI_API_KEY: 'local-key' } }))
      .resolves.toMatchObject({ provider: { model: 'gpt-image-1' } });
  });

  it('supports provider environment keys and configured image models', async () => {
    root = await codexHome([
      'model = "gpt-image-2"',
      'model_provider = "gateway"',
      '',
      '[model_providers.gateway]',
      'base_url = "https://forward.example.test/v1"',
      'env_key = "TEST_CODEX_PROVIDER_KEY"'
    ]);

    await expect(readLocalCodexProvider({
      codexHome: root,
      env: { TEST_CODEX_PROVIDER_KEY: 'environment-secret' }
    })).resolves.toEqual({
      baseUrl: 'https://forward.example.test/v1',
      apiKey: 'environment-secret',
      model: 'gpt-image-2'
    });
  });

  it('uses the API key credential stored by Codex', async () => {
    root = await codexHome([
      'model = "text-model"',
      'openai_base_url = "https://api.example.test/v1"'
    ]);
    await writeFile(join(root, 'auth.json'), JSON.stringify({
      auth_mode: 'apikey',
      OPENAI_API_KEY: 'stored-secret'
    }));

    await expect(readLocalCodexProvider({ codexHome: root })).resolves.toEqual({
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'stored-secret',
      model: 'gpt-image-2'
    });
  });

  it('does not treat a ChatGPT login token as an image API key', async () => {
    root = await codexHome(['model = "gpt-5"']);
    await writeFile(join(root, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'oauth-secret' }
    }));

    await expect(readLocalCodexProvider({ codexHome: root }))
      .rejects.toBeInstanceOf(LocalCodexProviderError);
  });

  describe('hasCustomCodexModelProvider', () => {
    it('returns true for a keyless custom provider with a local HTTP base URL', async () => {
      root = await codexHome([
        'model_provider = "ollama"',
        '',
        '[model_providers.ollama]',
        'base_url = "http://127.0.0.1:11434/v1"'
      ]);

      await expect(hasCustomCodexModelProvider({ codexHome: root })).resolves.toBe(true);
    });

    it('returns true for a custom provider even when auth.json has a stale ChatGPT token or is malformed', async () => {
      root = await codexHome([
        'model_provider = "maas"',
        '',
        '[model_providers.maas]',
        'base_url = "https://maas.example.test/v1"'
      ]);
      await writeFile(join(root, 'auth.json'), JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { access_token: 'stale-oauth-secret' }
      }));

      await expect(hasCustomCodexModelProvider({ codexHome: root })).resolves.toBe(true);

      await writeFile(join(root, 'auth.json'), '{corrupt');
      await expect(hasCustomCodexModelProvider({ codexHome: root })).resolves.toBe(true);
    });

    it.each([
      ['missing base_url', []],
      ['standard OpenAI host', ['base_url = "https://api.openai.com/v1"']],
      ['OpenAI host with trailing dot', ['base_url = "https://api.openai.com./v1"']],
      ['non-HTTP protocol', ['base_url = "ftp://gateway.example.test/v1"']],
      ['invalid URL', ['base_url = "not-a-url"']]
    ])('returns false for a custom provider with %s', async (_label, providerLines) => {
      root = await codexHome([
        'model_provider = "maas"',
        'openai_base_url = "https://unused.example.test/v1"',
        '',
        '[model_providers.maas]',
        ...providerLines
      ]);

      await expect(hasCustomCodexModelProvider({ codexHome: root })).resolves.toBe(false);
    });

    it('returns false when config.toml is missing or malformed', async () => {
      root = await mkdtemp(join(tmpdir(), 'opencreator-local-provider-'));
      await expect(hasCustomCodexModelProvider({ codexHome: root })).resolves.toBe(false);

      await writeFile(join(root, 'config.toml'), 'model_provider = [unterminated');
      await expect(hasCustomCodexModelProvider({ codexHome: root })).resolves.toBe(false);
    });

    it('returns true for a custom openai_base_url without auth.json or in apikey mode', async () => {
      root = await codexHome([
        'model_provider = "openai"',
        'openai_base_url = "https://gateway.example.test/v1"'
      ]);

      await expect(hasCustomCodexModelProvider({ codexHome: root })).resolves.toBe(true);

      await writeFile(join(root, 'auth.json'), JSON.stringify({
        auth_mode: 'apikey',
        tokens: { access_token: 'stale-oauth-secret' }
      }));
      await expect(hasCustomCodexModelProvider({ codexHome: root })).resolves.toBe(true);
    });

    it.each([
      ['chatgpt auth_mode', JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'oauth-secret' } })],
      ['incomplete chatgpt auth_mode', JSON.stringify({ auth_mode: 'chatgpt' })],
      ['implicit OAuth token', JSON.stringify({ tokens: { access_token: 'oauth-secret' } })],
      ['malformed auth.json', '{corrupt']
    ])('returns false for openai_base_url with %s', async (_label, authContents) => {
      root = await codexHome([
        'openai_base_url = "https://gateway.example.test/v1"'
      ]);
      await writeFile(join(root, 'auth.json'), authContents);

      await expect(hasCustomCodexModelProvider({ codexHome: root })).resolves.toBe(false);
    });

    it.each([
      ['missing openai_base_url', []],
      ['standard OpenAI host', ['openai_base_url = "https://api.openai.com/v1"']],
      ['OpenAI host with trailing dot', ['openai_base_url = "https://api.openai.com./v1"']],
      ['non-HTTP protocol', ['openai_base_url = "ftp://gateway.example.test/v1"']],
      ['invalid URL', ['openai_base_url = "not-a-url"']]
    ])('returns false for default openai provider with %s', async (_label, lines) => {
      root = await codexHome(lines);

      await expect(hasCustomCodexModelProvider({ codexHome: root })).resolves.toBe(false);
    });
  });

  describe('readCodexResponsesProxyTarget', () => {
    it('resolves custom non-OpenAI Responses providers and skips chat-only/official/chatgpt configs', async () => {
      root = await codexHome([
        'model = "lf/gpt-5.6-sol"',
        'model_provider = "maas"',
        '[model_providers.maas]',
        'base_url = "https://api.aiapbot.com/v1"'
      ]);
      await expect(readCodexResponsesProxyTarget({ codexHome: root })).resolves.toEqual({
        providerId: 'maas',
        baseUrl: 'https://api.aiapbot.com/v1'
      });

      const chatOnly = await codexHome([
        'model_provider = "maas"',
        '[model_providers.maas]',
        'base_url = "https://api.aiapbot.com/v1"',
        'wire_api = "chat"'
      ]);
      await expect(readCodexResponsesProxyTarget({ codexHome: chatOnly })).resolves.toBeUndefined();
      await rm(chatOnly, { recursive: true, force: true });

      const official = await codexHome(['openai_base_url = "https://api.openai.com/v1"']);
      await expect(readCodexResponsesProxyTarget({ codexHome: official })).resolves.toBeUndefined();
      await rm(official, { recursive: true, force: true });

      const chatgpt = await codexHome(['openai_base_url = "https://gateway.example.test/v1"']);
      await writeFile(join(chatgpt, 'auth.json'), JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { access_token: 'oauth-secret' }
      }));
      await expect(readCodexResponsesProxyTarget({ codexHome: chatgpt })).resolves.toBeUndefined();
      await rm(chatgpt, { recursive: true, force: true });

      const apiKeyBaseUrl = await codexHome(['openai_base_url = "https://gateway.example.test/v1"']);
      await writeFile(join(apiKeyBaseUrl, 'auth.json'), JSON.stringify({
        auth_mode: 'apikey',
        OPENAI_API_KEY: 'sk-test'
      }));
      await expect(readCodexResponsesProxyTarget({ codexHome: apiKeyBaseUrl })).resolves.toEqual({
        baseUrl: 'https://gateway.example.test/v1'
      });
      await rm(apiKeyBaseUrl, { recursive: true, force: true });

      const openaiProviderTable = await codexHome([
        'model_provider = "openai"',
        '[model_providers.openai]',
        'base_url = "https://proxy.example.test/v1"'
      ]);
      await expect(readCodexResponsesProxyTarget({ codexHome: openaiProviderTable })).resolves.toEqual({
        providerId: 'openai',
        baseUrl: 'https://proxy.example.test/v1'
      });
      await rm(openaiProviderTable, { recursive: true, force: true });

      const openaiChatWithBaseUrl = await codexHome([
        'model_provider = "openai"',
        '[model_providers.openai]',
        'base_url = "https://proxy.example.test/v1"',
        'wire_api = "chat"'
      ]);
      await expect(readCodexResponsesProxyTarget({ codexHome: openaiChatWithBaseUrl })).resolves.toBeUndefined();
      await rm(openaiChatWithBaseUrl, { recursive: true, force: true });

      const openaiChatFallbackUrl = await codexHome([
        'model_provider = "openai"',
        'openai_base_url = "https://chat-only.example.test/v1"',
        '[model_providers.openai]',
        'wire_api = "chat"'
      ]);
      await expect(readCodexResponsesProxyTarget({ codexHome: openaiChatFallbackUrl })).resolves.toBeUndefined();
      await rm(openaiChatFallbackUrl, { recursive: true, force: true });

      const openaiTableChatgpt = await codexHome([
        'model_provider = "openai"',
        '[model_providers.openai]',
        'base_url = "https://proxy.example.test/v1"'
      ]);
      await writeFile(join(openaiTableChatgpt, 'auth.json'), JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { access_token: 'oauth-secret' }
      }));
      await expect(readCodexResponsesProxyTarget({ codexHome: openaiTableChatgpt })).resolves.toBeUndefined();
      await rm(openaiTableChatgpt, { recursive: true, force: true });
    });
  });

  async function codexHome(lines: string[]): Promise<string> {
    const path = await mkdtemp(join(tmpdir(), 'opencreator-local-provider-'));
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'config.toml'), `${lines.join('\n')}\n`);
    return path;
  }
});
