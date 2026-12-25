import type { CreatorArtifact, WechatArticleSourceLink } from '@opencreator/protocol';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import type { CreatorServicesConfigStore } from '../../creator-services/config-store.js';
import { fetchCreatorService } from '../../creator-services/upstream-fetch.js';
import {
  resolveSafeExternalTarget,
  startValidatingHttpProxy,
  type ExternalUrlPolicy,
  type ResolvedSafeExternalTarget
} from '../../security/network-guard.js';
import { CreatorExecutorError } from '../executor.js';
import { spawnCreatorProcess, terminateProcessTree } from '../process-tree.js';
import { withYtDlpProxy } from '../yt-dlp/args.js';
import type { YtDlpRuntime } from '../yt-dlp/runtime.js';

const MAX_SOURCE_CHARS = 50_000;
const MAX_REDIRECTS = 5;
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
    throw new CreatorExecutorError('creator_source_unavailable', 'Invalid proxy URL');
  }
  if (parsedProxy.protocol === 'http:' || parsedProxy.protocol === 'https:') {
    return { trimmedProxy, useValidatingProxy: true, isSocks: false };
  }
  if (ALLOWED_SOCKS_PROXY_PROTOCOLS.has(parsedProxy.protocol)) {
    return { trimmedProxy, useValidatingProxy: false, isSocks: true };
  }
  throw new CreatorExecutorError(
    'creator_source_unavailable',
    `Unsupported proxy protocol: ${parsedProxy.protocol}`
  );
}
const require = createRequire(import.meta.url);
let pdfParser: ((buffer: Buffer) => Promise<{ text: string }>) | undefined;

export type ExtractedArticleSource = {
  id: string;
  type: 'video' | 'webpage' | 'document';
  title: string;
  origin: string;
  content: string;
  transcriptType?: 'human' | 'automatic';
  transcriptLanguage?: string;
};

export function createArticleSourceExtractor(input: {
  configStore: Pick<CreatorServicesConfigStore, 'read'>;
  getYtDlpRuntime?(): YtDlpRuntime | undefined;
  runYtDlp?: typeof runYtDlp;
  fetchService?: typeof fetchCreatorService;
  assertExternalUrl?: (url: string | URL) => Promise<URL>;
}) {
  const fetchService = input.fetchService ?? fetchCreatorService;
  const resolveTarget = input.assertExternalUrl
    ? async (url: string | URL): Promise<{ url: URL; pinnedTarget?: ResolvedSafeExternalTarget }> => ({
        url: await input.assertExternalUrl!(url)
      })
    : async (url: string | URL): Promise<{ url: URL; pinnedTarget?: ResolvedSafeExternalTarget }> => {
        const pinnedTarget = await resolveSafeExternalTarget(url);
        return { url: pinnedTarget.url, pinnedTarget };
      };
  const readVideoMetadata = input.runYtDlp ?? runYtDlp;
  return {
    async extract(request: {
      links: WechatArticleSourceLink[];
      documents: CreatorArtifact[];
      workdir: string;
      signal: AbortSignal;
      reportProgress(progress: Record<string, string | number | null>): void;
    }): Promise<ExtractedArticleSource[]> {
      const config = await input.configStore.read();
      const total = request.links.length + request.documents.length;
      const sources: ExtractedArticleSource[] = [];
      let completed = 0;
      for (const link of request.links) {
        assertNotAborted(request.signal);
        request.reportProgress({
          phase: link.kind === 'video' ? 'reading_video' : 'reading_webpage',
          percent: total === 0 ? 25 : Math.round(10 + completed / total * 35),
          message: link.label || link.url
        });
        sources.push(link.kind === 'video'
          ? await extractVideo(
              link,
              config.proxy,
              request.signal,
              input.getYtDlpRuntime?.(),
              readVideoMetadata,
              fetchService,
              resolveTarget
            )
          : await extractWebpage(link, config.proxy, request.signal, fetchService, resolveTarget));
        completed += 1;
      }
      for (const artifact of request.documents) {
        assertNotAborted(request.signal);
        const fileName = readMetadataString(artifact.metadata.fileName) ?? 'document';
        request.reportProgress({
          phase: 'reading_document',
          percent: total === 0 ? 25 : Math.round(10 + completed / total * 35),
          message: fileName
        });
        sources.push(await extractDocument(artifact));
        completed += 1;
      }
      return sources;
    }
  };
}

async function validateSourceUrl(
  rawUrl: string,
  resolveTarget: (url: string | URL) => Promise<{ url: URL; pinnedTarget?: ResolvedSafeExternalTarget }>,
  label: string
): Promise<{ url: URL; pinnedTarget?: ResolvedSafeExternalTarget }> {
  try {
    return await resolveTarget(rawUrl);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CreatorExecutorError('creator_source_unavailable', `Blocked or unsupported ${label} URL: ${reason}`);
  }
}

async function fetchExternalWithSafeRedirects(input: {
  url: string;
  headers: Record<string, string>;
  proxy: string;
  signal: AbortSignal;
  maxResponseBytes: number;
  fetchService: typeof fetchCreatorService;
  resolveTarget: (url: string | URL) => Promise<{ url: URL; pinnedTarget?: ResolvedSafeExternalTarget }>;
  label: string;
}): Promise<Response> {
  let current = await validateSourceUrl(input.url, input.resolveTarget, input.label);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await input.fetchService({
      endpoint: current.url,
      method: 'GET',
      headers: input.headers,
      proxy: input.proxy,
      signal: input.signal,
      redirect: 'manual',
      maxResponseBytes: input.maxResponseBytes,
      ...(current.pinnedTarget === undefined ? {} : { pinnedTarget: current.pinnedTarget })
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_REDIRECTS) {
        throw new CreatorExecutorError('creator_source_unavailable', `Too many or invalid redirects for ${input.label}`);
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, current.url).toString();
      } catch {
        throw new CreatorExecutorError('creator_source_unavailable', `Invalid redirect target for ${input.label}`);
      }
      current = await validateSourceUrl(nextUrl, input.resolveTarget, input.label);
      continue;
    }
    return response;
  }
  throw new CreatorExecutorError('creator_source_unavailable', `Too many redirects for ${input.label}`);
}

async function extractWebpage(
  link: WechatArticleSourceLink,
  proxy: string,
  signal: AbortSignal,
  fetchService: typeof fetchCreatorService,
  resolveTarget: (url: string | URL) => Promise<{ url: URL; pinnedTarget?: ResolvedSafeExternalTarget }>
): Promise<ExtractedArticleSource> {
  const response = await fetchExternalWithSafeRedirects({
    url: link.url,
    headers: {
      Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
      'User-Agent': 'OpenCreator/1.0'
    },
    proxy,
    signal,
    maxResponseBytes: 5 * 1024 * 1024,
    fetchService,
    resolveTarget,
    label: 'webpage'
  });
  if (!response.ok) {
    throw new CreatorExecutorError(
      'creator_source_unavailable',
      `Unable to read webpage (${response.status}): ${link.url}`
    );
  }
  const html = await response.text();
  const { load } = await import('cheerio');
  const $ = load(html);
  $('script,style,noscript,svg,nav,footer,form').remove();
  const title = cleanText(
    $('meta[property="og:title"]').attr('content')
      || $('h1').first().text()
      || $('title').first().text()
  ) || link.label || link.url;
  const root = $('#js_content,.rich_media_content,article,main,[role="main"]').first();
  const content = cleanText((root.length > 0 ? root : $('body')).text()).slice(0, MAX_SOURCE_CHARS);
  if (!content) {
    throw new CreatorExecutorError('creator_source_empty', `No readable text found at ${link.url}`);
  }
  return { id: link.id, type: 'webpage', title, origin: link.url, content };
}

async function extractVideo(
  link: WechatArticleSourceLink,
  proxy: string,
  signal: AbortSignal,
  runtime: YtDlpRuntime | undefined,
  readVideoMetadata: typeof runYtDlp,
  fetchService: typeof fetchCreatorService,
  resolveTarget: (url: string | URL) => Promise<{ url: URL; pinnedTarget?: ResolvedSafeExternalTarget }>
): Promise<ExtractedArticleSource> {
  if (runtime === undefined) {
    throw new CreatorExecutorError(
      'creator_runtime_dependency_missing',
      'Video sources require the yt-dlp runtime component'
    );
  }
  const safeVideoTarget = await validateSourceUrl(link.url, resolveTarget, 'video');
  const payload = JSON.parse(await readVideoMetadata(runtime, safeVideoTarget.url.toString(), proxy, signal)) as Record<string, unknown>;
  const title = readString(payload.title) ?? link.label ?? link.url;
  const description = readString(payload.description) ?? '';
  const humanCaption = chooseCaption(payload.subtitles);
  const automaticCaption = chooseCaption(payload.automatic_captions);
  const caption = humanCaption ?? automaticCaption;
  if (caption === undefined) {
    throw new CreatorExecutorError(
      'creator_source_transcript_missing',
      `No subtitles are available for video: ${link.url}`
    );
  }
  const response = await fetchExternalWithSafeRedirects({
    url: caption.url,
    headers: { Accept: 'text/vtt,text/plain,application/json,application/xml,*/*' },
    proxy,
    signal,
    maxResponseBytes: 8 * 1024 * 1024,
    fetchService,
    resolveTarget,
    label: 'subtitle'
  });
  if (!response.ok) {
    throw new CreatorExecutorError(
      'creator_source_unavailable',
      `Unable to download subtitles (${response.status}): ${link.url}`
    );
  }
  const captions = await parseCaptions(await response.text(), caption.ext);
  if (!captions) {
    throw new CreatorExecutorError(
      'creator_source_transcript_missing',
      `No readable subtitles are available for video: ${link.url}`
    );
  }
  const content = [description, captions].filter(Boolean).join('\n\n').slice(0, MAX_SOURCE_CHARS);
  return {
    id: link.id,
    type: 'video',
    title,
    origin: link.url,
    content,
    transcriptType: humanCaption === undefined ? 'automatic' : 'human',
    transcriptLanguage: caption.language
  };
}

async function extractDocument(artifact: CreatorArtifact): Promise<ExtractedArticleSource> {
  if (artifact.path === null) {
    throw new CreatorExecutorError('creator_source_unavailable', 'Source document file is missing');
  }
  const fileName = readMetadataString(artifact.metadata.fileName) ?? 'document';
  const extension = extname(fileName).toLowerCase();
  const buffer = await readFile(artifact.path);
  let content: string;
  if (extension === '.pdf') {
    pdfParser ??= require('pdf-parse') as (buffer: Buffer) => Promise<{ text: string }>;
    content = cleanText((await pdfParser(buffer)).text);
  } else if (extension === '.html' || extension === '.htm') {
    const { load } = await import('cheerio');
    const $ = load(buffer.toString('utf8'));
    $('script,style,noscript,svg,nav,footer,form').remove();
    content = cleanText($('article,main,[role="main"]').first().text() || $('body').text());
  } else {
    content = buffer.toString('utf8').trim();
  }
  if (!content) {
    throw new CreatorExecutorError('creator_source_empty', `No readable text found in ${fileName}`);
  }
  return {
    id: artifact.id,
    type: 'document',
    title: fileName,
    origin: fileName,
    content: content.slice(0, MAX_SOURCE_CHARS)
  };
}

export async function runYtDlp(
  runtime: YtDlpRuntime,
  url: string,
  proxy: string,
  signal: AbortSignal,
  options: { policy?: ExternalUrlPolicy } = {}
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CreatorExecutorError('creator_source_unavailable', `Invalid video URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CreatorExecutorError('creator_source_unavailable', `Unsupported video URL protocol: ${parsed.protocol}`);
  }
  const safeUrl = parsed.toString();
  const { trimmedProxy, useValidatingProxy, isSocks } = validateProxyConfig(proxy);
  const proxyServer = useValidatingProxy
    ? await startValidatingHttpProxy({
        ...(trimmedProxy ? { upstreamProxy: trimmedProxy } : {}),
        ...(options.policy === undefined ? {} : { policy: options.policy })
      })
    : undefined;
  const effectiveProxy = proxyServer?.proxyUrl ?? trimmedProxy;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...runtime.env,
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
  };
  try {
    return await new Promise((resolve, reject) => {
      const child = spawnCreatorProcess(runtime.executable, [
        ...runtime.prefixArgs,
        ...withYtDlpProxy(['--dump-single-json', '--no-playlist', '--', safeUrl], effectiveProxy)
      ], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      }, signal);
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderr = '';
      let failed = false;
      child.stdout?.on('data', chunk => {
        if (failed) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        stdoutBytes += buf.byteLength;
        if (stdoutBytes > MAX_YT_DLP_STDOUT_BYTES) {
          failed = true;
          void terminateProcessTree(child.pid);
          reject(new CreatorExecutorError('creator_source_unavailable', 'Video metadata response is too large'));
          return;
        }
        stdoutChunks.push(buf);
      });
      child.stderr?.on('data', chunk => {
        stderr = (stderr + String(chunk)).slice(-MAX_YT_DLP_STDERR_BYTES);
      });
      child.once('error', error => {
        if (failed) return;
        failed = true;
        reject(error);
      });
      child.once('close', code => {
        if (failed) return;
        const stdout = Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8');
        if (code === 0 && stdout.trim()) resolve(stdout);
        else reject(new CreatorExecutorError(
          'creator_source_unavailable',
          stderr.trim().slice(-500) || `Unable to read video source: ${safeUrl}`
        ));
      });
    });
  } finally {
    await proxyServer?.close();
  }
}

function chooseCaption(value: unknown): { url: string; ext: string; language: string } | undefined {
  if (!isRecord(value)) return undefined;
  const languages = [...new Set(['zh-Hans', 'zh-CN', 'zh', 'en-US', 'en', ...Object.keys(value)])];
  for (const language of languages) {
    const formats = value[language];
    if (!Array.isArray(formats)) continue;
    const candidates = formats.filter(isRecord);
    const preferred = ['vtt', 'json3', 'srv3', 'ttml', 'srt', 'ass']
      .flatMap(ext => candidates.filter(item => item.ext === ext))
      .at(0) ?? candidates[0];
    if (preferred !== undefined && typeof preferred.url === 'string') {
      return {
        url: preferred.url,
        ext: typeof preferred.ext === 'string' ? preferred.ext : '',
        language
      };
    }
  }
  return undefined;
}

async function parseCaptions(value: string, extension: string): Promise<string> {
  if (extension === 'json3') {
    try {
      const payload = JSON.parse(value) as { events?: Array<{ segs?: Array<{ utf8?: unknown }> }> };
      return (payload.events ?? [])
        .flatMap(event => event.segs ?? [])
        .map(segment => typeof segment.utf8 === 'string' ? segment.utf8 : '')
        .join('')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, MAX_SOURCE_CHARS);
    } catch {
      return '';
    }
  }
  if (extension === 'srv3' || extension === 'ttml' || /^\s*</.test(value)) {
    const { load } = await import('cheerio');
    const $ = load(value, { xmlMode: true });
    return cleanText($.root().text()).slice(0, MAX_SOURCE_CHARS);
  }
  return cleanCaptions(value);
}

function cleanCaptions(value: string): string {
  return value
    .replace(/^WEBVTT[^\n]*\n/i, '')
    .replace(/^\d\d:\d\d(?::\d\d)?[.,]\d+\s+-->.*$/gm, '')
    .replace(/^\d+$/gm, '')
    .replace(/<[^>]+>/g, '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter((line, index, lines) => line && line !== lines[index - 1])
    .join('\n')
    .slice(0, MAX_SOURCE_CHARS);
}

function cleanText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function readMetadataString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new CreatorExecutorError('creator_stage_canceled', 'Creator stage was canceled');
  }
}
