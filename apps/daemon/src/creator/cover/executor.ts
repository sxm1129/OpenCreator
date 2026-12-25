import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CreatorServicesConfigStore } from '../../creator-services/config-store.js';
import {
  fetchCreatorService
} from '../../creator-services/upstream-fetch.js';
import {
  resolveSafeExternalTarget,
  startValidatingHttpProxy
} from '../../security/network-guard.js';
import type {
  CreatorExecutor,
  CreatorExecutorInput,
  CreatorExecutorResult
} from '../executor.js';
import { CreatorExecutorError } from '../executor.js';
import { publicFactsFromFailure, publicFactsFromHttpResponse } from '../public-error-facts.js';
import { spawnCreatorProcess, terminateProcessTree } from '../process-tree.js';
import { validateImageFile } from '../validators/image.js';
import { withYtDlpProxy } from '../yt-dlp/args.js';
import { classifyYtDlpFailure } from '../yt-dlp/failure.js';
import type { YtDlpRuntime } from '../yt-dlp/runtime.js';
import {
  generateCoverBrief,
  parseCoverSourceMetadata
} from './analyzer.js';
import { readCoverTextLanguage } from './styles.js';

export function createCoverAnalysisExecutor(input: {
  configStore: Pick<CreatorServicesConfigStore, 'read'>;
  ytDlpPath: string;
  ytDlpPrefixArgs?: string[];
  ytDlpEnv?: NodeJS.ProcessEnv;
  getYtDlpRuntime?(): YtDlpRuntime;
}): CreatorExecutor {
  return {
    id: 'cover-analysis',
    async run(stage) {
      const sourceUrl = typeof stage.job.state.sourceUrl === 'string'
        ? stage.job.state.sourceUrl.trim()
        : '';
      if (!isYoutubeUrl(sourceUrl)) {
        throw new CreatorExecutorError(
          'unsupported_source',
          'Only public YouTube URLs are supported for cover analysis'
        );
      }
      const config = await input.configStore.read();
      if (!config.llm.apiKey.trim()) {
        throw new CreatorExecutorError(
          'creator_llm_config_missing',
          'LLM configuration is incomplete'
        );
      }

      stage.reportProgress({
        phase: 'reading_source',
        percent: null,
        retryAttempt: null,
        retryTotal: null
      });
      const metadata = parseCoverSourceMetadata(JSON.parse(
        await runYtDlp(input, sourceUrl, config.proxy, stage)
      ));
      stage.reportProgress({
        phase: 'analyzing_source',
        percent: 45,
        retryAttempt: null,
        retryTotal: null
      });
      const brief = await generateCoverBrief({
        baseUrl: config.llm.baseUrl,
        apiKey: config.llm.apiKey,
        model: config.llm.model,
        proxy: config.proxy,
        metadata,
        userPrompt: typeof stage.job.state.prompt === 'string'
          ? stage.job.state.prompt
          : '',
        language: readCoverTextLanguage(stage.job.state.resolvedCoverTextLanguage),
        headlineOverride: typeof stage.job.state.coverHeadline === 'string'
          ? stage.job.state.coverHeadline
          : '',
        subheadlineOverride: typeof stage.job.state.coverSubheadline === 'string'
          ? stage.job.state.coverSubheadline
          : '',
        signal: stage.signal
      });
      const briefPath = join(stage.workdir, 'cover-brief.json');
      await writeFile(briefPath, `${JSON.stringify({
        source: {
          id: metadata.id,
          title: metadata.title,
          description: metadata.description ?? '',
          uploader: metadata.uploader ?? '',
          duration: metadata.duration ?? null,
          url: sourceUrl
        },
        brief
      }, null, 2)}\n`);
      const outputs: CreatorExecutorResult['outputs'] = [{
        kind: 'cover_brief',
        status: 'completed',
        path: briefPath,
        metadata: {
          sourceId: metadata.id,
          sourceTitle: metadata.title,
          sourceUrl,
          summary: brief.summary,
          headline: brief.headline,
          subheadline: brief.subheadline,
          emphasisTerms: brief.emphasisTerms,
          language: brief.language,
          fileName: 'cover-brief.json',
          mimeType: 'application/json'
        }
      }];

      if (metadata.thumbnail === undefined) {
        throw new CreatorExecutorError(
          'creator_cover_reference_missing',
          'The YouTube video does not expose a thumbnail reference'
        );
      }
      stage.reportProgress({ phase: 'downloading_thumbnail', percent: 75 });
      const thumbnail = await downloadThumbnail(
        metadata.thumbnail,
        config.proxy,
        stage.signal
      ).catch(error => {
        throw new CreatorExecutorError(
          'creator_cover_reference_missing',
          error instanceof Error
            ? `Unable to download the YouTube thumbnail: ${error.message}`
            : 'Unable to download the YouTube thumbnail',
          {},
          publicFactsFromFailure(error, 'thumbnail')
        );
      });
      const extension = extensionForMime(thumbnail.mimeType);
      const path = join(stage.workdir, `source-thumbnail.${extension}`);
      await writeFile(path, thumbnail.content);
      const image = await validateImageFile(path);
      outputs.push({
        kind: 'source_keyframe',
        status: 'completed',
        path,
        metadata: {
          ...image,
          sourceUrl,
          sourceTitle: metadata.title,
          role: 'platform-thumbnail',
          fileName: `source-thumbnail.${extension}`,
          mimeType: thumbnail.mimeType
        }
      });
      return {
        outputs,
        progress: {
          phase: 'completed',
          percent: 100,
          sourceTitle: metadata.title
        }
      };
    }
  };
}

const MAX_THUMBNAIL_REDIRECTS = 5;
const MAX_YT_DLP_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_YT_DLP_STDERR_BYTES = 64 * 1024;
const ALLOWED_SOCKS_PROXY_PROTOCOLS = new Set(['socks4:', 'socks4a:', 'socks5:', 'socks5h:']);

function validateProxyConfig(proxy: string): {
  trimmedProxy: string;
  useValidatingProxy: boolean;
  isSocks: boolean;
} {
  const trimmedProxy = proxy.trim();
  if (!trimmedProxy) {
    return { trimmedProxy: '', useValidatingProxy: true, isSocks: false };
  }
  let parsedProxy: URL;
  try {
    parsedProxy = new URL(trimmedProxy);
  } catch {
    throw new CreatorExecutorError('cover_source_analysis_failed', 'Invalid proxy URL');
  }
  if (parsedProxy.protocol === 'http:' || parsedProxy.protocol === 'https:') {
    return { trimmedProxy, useValidatingProxy: true, isSocks: false };
  }
  if (ALLOWED_SOCKS_PROXY_PROTOCOLS.has(parsedProxy.protocol)) {
    return { trimmedProxy, useValidatingProxy: false, isSocks: true };
  }
  throw new CreatorExecutorError(
    'cover_source_analysis_failed',
    `Unsupported proxy protocol: ${parsedProxy.protocol}`
  );
}

async function runYtDlp(
  input: {
    ytDlpPath: string;
    ytDlpPrefixArgs?: string[];
    ytDlpEnv?: NodeJS.ProcessEnv;
    getYtDlpRuntime?(): YtDlpRuntime;
  },
  url: string,
  proxy: string,
  stage: CreatorExecutorInput
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CreatorExecutorError(
      'unsupported_source',
      'Only public HTTP(S) YouTube URLs are supported for cover analysis'
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CreatorExecutorError(
      'unsupported_source',
      'Only public HTTP(S) YouTube URLs are supported for cover analysis'
    );
  }
  const safeUrl = parsed.toString();
  const { trimmedProxy, useValidatingProxy, isSocks } = validateProxyConfig(proxy);
  const proxyServer = useValidatingProxy
    ? await startValidatingHttpProxy(trimmedProxy ? { upstreamProxy: trimmedProxy } : {})
    : undefined;
  const effectiveProxy = proxyServer?.proxyUrl ?? trimmedProxy;
  try {
    return await new Promise((resolve, reject) => {
      const ytDlp = input.getYtDlpRuntime?.() ?? {
        version: 'configured',
        executable: input.ytDlpPath,
        prefixArgs: input.ytDlpPrefixArgs ?? [],
        env: input.ytDlpEnv ?? {}
      };
      const child = spawnCreatorProcess(
        ytDlp.executable,
        [
          ...ytDlp.prefixArgs,
          ...withYtDlpProxy([
            '--dump-single-json',
            '--no-playlist',
            '--',
            safeUrl
          ], effectiveProxy)
        ],
        {
          cwd: stage.workdir,
          env: {
            ...process.env,
            ...ytDlp.env,
            ...(proxyServer !== undefined
              ? {
                  HTTP_PROXY: proxyServer.proxyUrl,
                  HTTPS_PROXY: proxyServer.proxyUrl,
                  http_proxy: proxyServer.proxyUrl,
                  https_proxy: proxyServer.proxyUrl,
                  ALL_PROXY: '',
                  all_proxy: '',
                  NO_PROXY: '',
                  no_proxy: ''
                }
              : isSocks
                ? { NO_PROXY: '', no_proxy: '' }
                : {})
          },
          stdio: ['ignore', 'pipe', 'pipe']
        },
        stage.signal
      );
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderr = '';
      let pendingStderr = '';
      let failed = false;
      child.stdout?.on('data', chunk => {
        if (failed) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        stdoutBytes += buf.byteLength;
        if (stdoutBytes > MAX_YT_DLP_STDOUT_BYTES) {
          failed = true;
          void terminateProcessTree(child.pid);
          reject(new CreatorExecutorError(
            'cover_source_analysis_failed',
            'Video metadata response is too large'
          ));
          return;
        }
        stdoutChunks.push(buf);
      });
      child.stderr?.on('data', chunk => {
        if (failed) return;
        const text = String(chunk);
        stderr = (stderr + text).slice(-MAX_YT_DLP_STDERR_BYTES);
        pendingStderr += text;
        const lines = pendingStderr.split(/\r?\n/);
        pendingStderr = (lines.pop() ?? '').slice(-MAX_YT_DLP_STDERR_BYTES);
        for (const line of lines) reportYtDlpRetry(line, stage);
      });
      child.once('error', error => {
        if (failed) return;
        failed = true;
        reject(error);
      });
      child.once('close', code => {
        if (failed) return;
        if (pendingStderr) reportYtDlpRetry(pendingStderr, stage);
        const stdout = Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8');
        if (code === 0 && stdout.trim()) {
          resolve(stdout);
          return;
        }
        reject(classifyYtDlpFailure(stderr, code, 'cover_source_analysis_failed'));
      });
    });
  } finally {
    await proxyServer?.close();
  }
}

export async function downloadThumbnail(
  url: string,
  proxy: string,
  signal: AbortSignal,
  options: { fetchService?: typeof fetchCreatorService } = {}
): Promise<{ content: Buffer; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }> {
  const fetchService = options.fetchService ?? fetchCreatorService;
  const { trimmedProxy } = validateProxyConfig(proxy);
  let current = await resolveSafeExternalTarget(url);
  let response: Response | undefined;
  for (let hop = 0; hop <= MAX_THUMBNAIL_REDIRECTS; hop += 1) {
    response = await fetchService({
      endpoint: current.url,
      method: 'GET',
      headers: {},
      proxy: trimmedProxy,
      signal,
      redirect: 'manual',
      maxResponseBytes: 20 * 1024 * 1024,
      pinnedTarget: current
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_THUMBNAIL_REDIRECTS) {
        throw new Error('Thumbnail redirected too many times or missed Location');
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, current.url).toString();
      } catch {
        throw new Error('Thumbnail redirect target is invalid');
      }
      current = await resolveSafeExternalTarget(nextUrl);
      continue;
    }
    break;
  }
  if (response === undefined) {
    throw new Error('Thumbnail request failed');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw Object.assign(new Error(`Thumbnail request failed: HTTP ${response.status}`), {
      publicFacts: publicFactsFromHttpResponse(response.status, 'thumbnail')
    });
  }
  const content = Buffer.from(await response.arrayBuffer());
  const mimeType = imageMime(response.headers.get('content-type'), content);
  return { content, mimeType };
}

function imageMime(
  contentType: string | null,
  content: Buffer
): 'image/png' | 'image/jpeg' | 'image/webp' {
  const normalized = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  if (normalized === 'image/png' || normalized === 'image/jpeg' || normalized === 'image/webp') {
    return normalized;
  }
  if (content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return 'image/png';
  }
  if (content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    content.subarray(0, 4).toString('ascii') === 'RIFF'
    && content.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  throw new Error('Unsupported thumbnail image');
}

function extensionForMime(mimeType: 'image/png' | 'image/jpeg' | 'image/webp') {
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/webp') return 'webp';
  return 'png';
}

function reportYtDlpRetry(line: string, stage: CreatorExecutorInput): void {
  const retry = /Retrying \((\d+)\/(\d+)\)/i.exec(line);
  if (retry === null) return;
  stage.reportProgress({
    phase: 'reading_source_retry',
    percent: null,
    retryAttempt: Number(retry[1]),
    retryTotal: Number(retry[2])
  });
}

function isYoutubeUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
  } catch {
    return false;
  }
}
