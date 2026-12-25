import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { safePublicRequestId, sanitizePublicErrorFacts, type PublicErrorFacts } from '@opencreator/protocol';
import { publicFactsFromHttpResponse } from '../creator/public-error-facts.js';
import {
  requestPinnedHttp,
  withBoundedResponse,
  type ResolvedSafeExternalTarget
} from '../security/network-guard.js';

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function toResponseHeaders(rawHeaders: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

export async function fetchCreatorService(input: {
  endpoint: URL;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string | Buffer;
  proxy?: string;
  signal: AbortSignal;
  redirect?: 'manual';
  maxResponseBytes: number;
  pinnedTarget?: ResolvedSafeExternalTarget;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  if (input.fetchImpl === undefined && !input.proxy && input.pinnedTarget !== undefined) {
    return await requestPinnedHttp({
      target: input.pinnedTarget,
      method: input.method,
      headers: input.headers,
      body: input.body,
      signal: input.signal,
      maxResponseBytes: input.maxResponseBytes
    });
  }
  if (input.fetchImpl !== undefined || !input.proxy) {
    const response = await (input.fetchImpl ?? fetch)(input.endpoint, {
      method: input.method,
      headers: input.headers,
      body: input.body === undefined
        ? undefined
        : typeof input.body === 'string'
          ? input.body
          : new Uint8Array(input.body),
      signal: input.signal,
      ...(input.redirect === undefined ? {} : { redirect: input.redirect })
    });
    return await withBoundedResponse(response, input.maxResponseBytes);
  }
  if (input.endpoint.protocol === 'http:') {
    const proxyUrl = new URL(input.proxy);
    if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') {
      throw new Error(`Unsupported proxy protocol for HTTP fetch: ${proxyUrl.protocol}`);
    }
    const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, '');
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80;
    const proxyRequestFn = proxyUrl.protocol === 'https:' ? httpsRequest : httpRequest;
    const proxyServername = proxyUrl.protocol === 'https:' && isIP(proxyHost) === 0 ? proxyHost : undefined;
    return await new Promise<Response>((resolveResponse, reject) => {
      const headers: Record<string, string> = { ...input.headers };
      if (!Object.keys(headers).some(key => key.toLowerCase() === 'host')) {
        headers.Host = input.endpoint.host;
      }
      if (proxyUrl.username || proxyUrl.password) {
        const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
        headers['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
      }
      if (input.body !== undefined) {
        headers['Content-Length'] = String(Buffer.byteLength(input.body));
      }
      const req = proxyRequestFn({
        host: proxyHost,
        port: proxyPort,
        method: input.method,
        path: input.endpoint.toString(),
        headers,
        agent: false,
        signal: input.signal,
        ...(proxyServername === undefined ? {} : { servername: proxyServername })
      }, response => {
        let failed = false;
        const fail = (error: Error) => {
          if (failed) return;
          failed = true;
          reject(error);
        };
        response.on('error', fail);
        const contentLength = Number(response.headers['content-length']);
        if (Number.isFinite(contentLength) && contentLength > input.maxResponseBytes) {
          fail(new Error('Creator service response is too large'));
          response.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          if (failed) return;
          size += chunk.length;
          if (size > input.maxResponseBytes) {
            fail(new Error('Creator service response is too large'));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (failed) return;
          const status = response.statusCode ?? 502;
          try {
            const headers = toResponseHeaders(response.headers);
            resolveResponse(new Response(
              NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks),
              { status, headers }
            ));
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
          }
        });
      });
      req.on('error', reject);
      req.end(input.body);
    });
  }

  return await new Promise<Response>((resolveResponse, reject) => {
    const headers = { ...input.headers };
    if (input.body !== undefined) {
      headers['Content-Length'] = String(Buffer.byteLength(input.body));
    }
    const request = httpsRequest(input.endpoint, {
      method: input.method,
      headers,
      agent: new HttpsProxyAgent(input.proxy!),
      signal: input.signal
    }, response => {
      let failed = false;
      const fail = (error: Error) => {
        if (failed) return;
        failed = true;
        reject(error);
      };
      response.on('error', fail);
      const contentLength = Number(response.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > input.maxResponseBytes) {
        fail(new Error('Creator service response is too large'));
        response.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        if (failed) return;
        size += chunk.length;
        if (size > input.maxResponseBytes) {
          fail(new Error('Creator service response is too large'));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (failed) return;
        resolveResponse(new Response(Buffer.concat(chunks), {
          status: response.statusCode ?? 502,
          headers: response.headers as HeadersInit
        }));
      });
    });
    request.on('error', reject);
    request.end(input.body);
  });
}

export function openAiCompatibleEndpoint(baseUrl: string, resource: string): URL {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return new URL(`https://api.openai.com/v1/${resource}`);
  const base = new URL(trimmed);
  if (base.pathname.toLowerCase().endsWith(`/${resource.toLowerCase()}`)) return base;
  if (base.pathname === '' || base.pathname === '/') {
    base.pathname = `/v1/${resource}`;
  } else {
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/${resource}`;
  }
  return base;
}

export function appendEndpointPath(endpoint: URL, suffix: string): URL {
  const next = new URL(endpoint);
  next.pathname = `${next.pathname.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`;
  return next;
}

export function creatorProviderEndpoint(baseUrl: string, defaultBaseUrl: string, path: string): URL {
  const base = new URL(baseUrl.trim() || defaultBaseUrl);
  const normalizedPath = path.replace(/^\/+/, '');
  if (!base.pathname.toLowerCase().endsWith(`/${normalizedPath.toLowerCase()}`)) {
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/${normalizedPath}`;
  }
  return base;
}

export async function creatorServiceErrorInfo(
  response: Response,
  label: string,
  provider?: string
): Promise<{ message: string; publicFacts: PublicErrorFacts }> {
  let payload: unknown;
  try {
    payload = await response.json() as unknown;
  } catch {}
  const publicFacts = creatorServiceFailureFacts(payload, provider, {
    httpStatus: response.status,
    requestId: response.headers.get('x-request-id') ?? response.headers.get('x-tt-logid') ?? undefined
  });
  return {
    message: `${label} provider rejected the request with status ${response.status}`
      + (publicFacts.upstreamCode === undefined ? '' : ` (${publicFacts.upstreamCode})`)
      + (publicFacts.upstreamMessage === undefined ? '' : `: ${publicFacts.upstreamMessage}`),
    publicFacts
  };
}

export function creatorServiceFailureFacts(
  payload: unknown,
  provider?: string,
  options: { httpStatus?: number; requestId?: string } = {}
): PublicErrorFacts {
  const root = isRecord(payload) ? payload : {};
  const data = isRecord(root.data) ? root.data : {};
  const detail = isRecord(root.error) ? root.error : isRecord(data.error) ? data.error : isRecord(root.data) ? data : root;
  const code = detail.upstreamCode ?? detail.code ?? detail.error_code ?? detail.type
    ?? (options.httpStatus === undefined ? undefined : root.code ?? root.error_code);
  const message = detail.task_status_msg ?? detail.message ?? detail.error_msg ?? detail.msg
    ?? root.message ?? root.error_msg ?? (typeof root.error === 'string' ? root.error : undefined);
  const requestId = [detail.request_id, detail.requestId, root.request_id, root.requestId, options.requestId]
    .map(safePublicRequestId).find(candidate => candidate !== undefined);
  return sanitizePublicErrorFacts({
    ...(options.httpStatus === undefined
      ? { kind: 'provider-failed' as const, ...(provider === undefined ? {} : { provider }) }
      : publicFactsFromHttpResponse(options.httpStatus, provider)),
    upstreamCode: typeof code === 'number' && Number.isSafeInteger(code) ? String(code)
      : typeof code === 'string' ? code : undefined,
    upstreamMessage: typeof message === 'string' ? message : undefined,
    requestId
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
