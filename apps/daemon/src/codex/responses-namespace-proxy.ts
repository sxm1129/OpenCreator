import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

export type ResponsesNamespaceOriginalTool = {
  namespace: string;
  name: string;
};

export type ResponsesNamespaceProxyTarget = {
  providerId?: string;
  baseUrl: string;
};

export type FlattenResponsesNamespaceResult = {
  body: Record<string, unknown>;
  rewritten: boolean;
  flatToOriginal: Map<string, ResponsesNamespaceOriginalTool>;
};

export type ResponsesNamespaceProxy = {
  ensureStarted(): Promise<string>;
  getOverrideForTarget(target: ResponsesNamespaceProxyTarget): Promise<{
    overrides: string[];
    env: Record<string, string>;
  } | undefined>;
  close(): Promise<void>;
};

const MAX_REQUEST_BYTES = 20 * 1024 * 1024;
const MAX_FUNCTION_NAME_LENGTH = 64;
const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade'
]);
const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade'
]);
const LOOPBACK_NO_PROXY_HOSTS = ['127.0.0.1', 'localhost', '::1'];

export function flattenResponsesNamespaceRequest(
  rawBody: Record<string, unknown>
): FlattenResponsesNamespaceResult {
  const flatToOriginal = new Map<string, ResponsesNamespaceOriginalTool>();
  const originalToFlat = new Map<string, string>();
  const usedNames = new Set<string>();
  let rewritten = false;

  const body: Record<string, unknown> = { ...rawBody };

  if (Array.isArray(rawBody.tools)) {
    for (const tool of rawBody.tools) {
      if (isRecord(tool) && tool.type === 'function' && typeof tool.name === 'string') {
        usedNames.add(tool.name);
      }
    }

    const nextTools: unknown[] = [];
    for (const tool of rawBody.tools) {
      if (
        isRecord(tool)
        && tool.type === 'namespace'
        && typeof tool.name === 'string'
        && Array.isArray(tool.tools)
      ) {
        rewritten = true;
        for (const member of tool.tools) {
          if (isRecord(member) && member.type === 'function' && typeof member.name === 'string') {
            const key = originalToolKey(tool.name, member.name);
            const existing = originalToFlat.get(key);
            const flatName = existing ?? allocateFlatToolName(tool.name, member.name, usedNames);
            if (existing === undefined) {
              usedNames.add(flatName);
              originalToFlat.set(key, flatName);
              flatToOriginal.set(flatName, {
                namespace: tool.name,
                name: member.name
              });
            }
            nextTools.push({ ...member, name: flatName });
          } else {
            nextTools.push(member);
          }
        }
      } else {
        nextTools.push(tool);
      }
    }
    if (rewritten) body.tools = nextTools;
  }

  const resolveFlatName = (namespace: string, name: string): string => {
    const key = originalToolKey(namespace, name);
    const known = originalToFlat.get(key);
    if (known !== undefined) return known;
    const flatName = allocateFlatToolName(namespace, name, usedNames);
    usedNames.add(flatName);
    originalToFlat.set(key, flatName);
    flatToOriginal.set(flatName, { namespace, name });
    return flatName;
  };

  if (Array.isArray(rawBody.input)) {
    let inputChanged = false;
    const nextInput = rawBody.input.map(item => {
      if (!isRecord(item)) return item;
      if (
        item.type === 'function_call'
        && typeof item.namespace === 'string'
        && typeof item.name === 'string'
      ) {
        inputChanged = true;
        const { namespace, ...rest } = item;
        return {
          ...rest,
          name: resolveFlatName(namespace, item.name)
        };
      }
      if (item.type === 'function_call_output' && 'namespace' in item) {
        inputChanged = true;
        const { namespace: _namespace, ...rest } = item;
        return rest;
      }
      return item;
    });
    if (inputChanged) {
      body.input = nextInput;
      rewritten = true;
    }
  }

  if (isRecord(rawBody.tool_choice)) {
    const flattenedChoice = flattenToolChoice(rawBody.tool_choice, resolveFlatName);
    if (flattenedChoice !== undefined) {
      body.tool_choice = flattenedChoice;
      rewritten = true;
    }
  }

  return { body, rewritten, flatToOriginal };
}

export function restoreResponsesNamespaceJson(
  payload: unknown,
  flatToOriginal: ReadonlyMap<string, ResponsesNamespaceOriginalTool>
): unknown {
  if (flatToOriginal.size === 0 || !isRecord(payload)) return payload;
  if (!Array.isArray(payload.output)) return payload;
  let changed = false;
  const output = payload.output.map(item => {
    const restored = restoreOutputItem(item, flatToOriginal);
    if (restored !== item) changed = true;
    return restored;
  });
  return changed ? { ...payload, output } : payload;
}

export function restoreResponsesNamespaceEvent(
  event: unknown,
  flatToOriginal: ReadonlyMap<string, ResponsesNamespaceOriginalTool>
): unknown {
  if (flatToOriginal.size === 0 || !isRecord(event)) return event;
  let changed = false;
  let next: Record<string, unknown> = event;

  if (isRecord(event.item)) {
    const restoredItem = restoreOutputItem(event.item, flatToOriginal);
    if (restoredItem !== event.item) {
      next = { ...next, item: restoredItem };
      changed = true;
    }
  }

  if (isRecord(event.response) && Array.isArray(event.response.output)) {
    const restoredResponse = restoreResponsesNamespaceJson(event.response, flatToOriginal);
    if (restoredResponse !== event.response) {
      next = changed ? { ...next, response: restoredResponse } : { ...event, response: restoredResponse };
      changed = true;
    }
  }

  return changed ? next : event;
}

export function createResponsesNamespaceProxy(input: {
  resolveTarget(): Promise<ResponsesNamespaceProxyTarget | undefined>;
  fetchImpl?: typeof fetch;
}): ResponsesNamespaceProxy {
  const fetchImpl = input.fetchImpl ?? fetch;
  const token = randomBytes(16).toString('hex');
  const prefix = `/__oc_proxy/${token}`;
  const expectedPrefixBuffer = Buffer.from(prefix, 'utf8');
  let server: Server | undefined;
  let startWork: Promise<string> | undefined;
  let origin: string | undefined;
  let closed = false;

  const ensureStarted = async (): Promise<string> => {
    if (closed) throw new Error('Responses namespace proxy is closed');
    if (origin !== undefined) return `${origin}${prefix}`;
    if (startWork !== undefined) return startWork;
    const pending = (async () => {
      const created = createServer((request, response) => {
        void handleRequest(request, response);
      });
      await new Promise<void>((resolve, reject) => {
        created.once('error', reject);
        created.listen(0, '127.0.0.1', () => {
          created.off('error', reject);
          resolve();
        });
      });
      const address = created.address();
      if (!address || typeof address === 'string') {
        created.close();
        throw new Error('Responses namespace proxy failed to bind a loopback port');
      }
      if (closed) {
        await closeHttpServer(created);
        throw new Error('Responses namespace proxy is closed');
      }
      server = created;
      origin = `http://127.0.0.1:${address.port}`;
      return `${origin}${prefix}`;
    })();
    startWork = pending;
    try {
      return await pending;
    } catch (error) {
      if (startWork === pending) startWork = undefined;
      throw error;
    }
  };

  const getOverrideForTarget = async (target: ResponsesNamespaceProxyTarget) => {
    let targetOrigin: string;
    try {
      targetOrigin = new URL(target.baseUrl).origin;
    } catch {
      return undefined;
    }
    const proxyBaseUrl = await ensureStarted();
    if (targetOrigin === origin) return undefined;
    const keyPath = target.providerId === undefined
      ? 'openai_base_url'
      : `model_providers.${formatTomlKey(target.providerId)}.base_url`;
    return {
      overrides: [`${keyPath}=${JSON.stringify(proxyBaseUrl)}`],
      env: mergeNoProxyEnv()
    };
  };

  const close = async (): Promise<void> => {
    closed = true;
    const inFlightStart = startWork;
    startWork = undefined;
    if (inFlightStart !== undefined) {
      await inFlightStart.catch(() => undefined);
    }
    const active = server;
    server = undefined;
    origin = undefined;
    if (active === undefined) return;
    await closeHttpServer(active);
  };

  async function handleRequest(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const rawUrl = request.url ?? '/';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, origin ?? 'http://127.0.0.1');
    } catch {
      sendJson(response, 400, { error: { message: 'Invalid request URL' } });
      return;
    }
    const actualPrefix = parsedUrl.pathname.slice(0, prefix.length);
    const matchesPrefix =
      parsedUrl.pathname.length >= prefix.length
      && (parsedUrl.pathname.length === prefix.length || parsedUrl.pathname[prefix.length] === '/')
      && Buffer.byteLength(actualPrefix, 'utf8') === expectedPrefixBuffer.byteLength
      && timingSafeEqual(Buffer.from(actualPrefix, 'utf8'), expectedPrefixBuffer);

    if (!matchesPrefix) {
      sendJson(response, 404, { error: { message: 'Not found' } });
      return;
    }

    const relativePath = parsedUrl.pathname.slice(prefix.length) || '/';
    if (!relativePath.startsWith('/') || relativePath.startsWith('//')) {
      sendJson(response, 400, { error: { message: 'Invalid proxy path' } });
      return;
    }

    let target: ResponsesNamespaceProxyTarget | undefined;
    try {
      target = await input.resolveTarget();
    } catch {
      sendJson(response, 502, { error: { message: 'Failed to resolve upstream Responses target' } });
      return;
    }
    if (target === undefined) {
      sendJson(response, 502, { error: { message: 'Upstream Responses target is not configured' } });
      return;
    }

    let upstreamUrl: URL;
    let baseOrigin: string;
    try {
      upstreamUrl = new URL(target.baseUrl);
      baseOrigin = upstreamUrl.origin;
      if (baseOrigin === origin) {
        sendJson(response, 502, { error: { message: 'Upstream Responses target points to proxy' } });
        return;
      }
      upstreamUrl.pathname = `${upstreamUrl.pathname.replace(/\/+$/, '')}${relativePath}`;
      parsedUrl.searchParams.forEach((value, key) => {
        upstreamUrl.searchParams.append(key, value);
      });
      if (upstreamUrl.origin !== baseOrigin) {
        sendJson(response, 400, { error: { message: 'Invalid proxy target path' } });
        return;
      }
    } catch {
      sendJson(response, 502, { error: { message: 'Upstream Responses target URL is invalid' } });
      return;
    }

    const abortController = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) abortController.abort();
    };
    request.on('aborted', onClose);
    response.on('close', onClose);

    try {
      const method = (request.method ?? 'GET').toUpperCase();
      const rawBody = method === 'GET' || method === 'HEAD'
        ? undefined
        : await readRequestBody(request);
      const isResponsesPost = method === 'POST' && /\/responses$/i.test(relativePath);
      let outgoingBody = rawBody;
      let flatToOriginal: ReadonlyMap<string, ResponsesNamespaceOriginalTool> = new Map();

      if (isResponsesPost && rawBody !== undefined && rawBody.length > 0) {
        const parsed = tryParseJsonRecord(rawBody);
        if (parsed !== undefined) {
          const flattened = flattenResponsesNamespaceRequest(parsed);
          if (flattened.rewritten) {
            outgoingBody = Buffer.from(JSON.stringify(flattened.body), 'utf8');
            flatToOriginal = flattened.flatToOriginal;
          }
        }
      }

      const upstreamHeaders = filterRequestHeaders(request.headers);
      const upstreamResponse = await fetchImpl(upstreamUrl, {
        method,
        headers: upstreamHeaders,
        redirect: 'manual',
        ...(outgoingBody === undefined ? {} : { body: new Uint8Array(outgoingBody) }),
        signal: abortController.signal
      });

      const responseHeaders = filterResponseHeaders(upstreamResponse.headers);
      const contentType = upstreamResponse.headers.get('content-type')?.toLowerCase() ?? '';

      if (flatToOriginal.size === 0 || !upstreamResponse.body) {
        response.writeHead(upstreamResponse.status, responseHeaders);
        if (!upstreamResponse.body) {
          response.end();
          return;
        }
        await pipeWebBody(upstreamResponse.body, response);
        return;
      }

      if (contentType.includes('text/event-stream')) {
        response.writeHead(upstreamResponse.status, responseHeaders);
        await pipeRewrittenSse(upstreamResponse.body, response, flatToOriginal);
        return;
      }

      if (contentType.includes('application/json')) {
        const rawResponse = Buffer.from(await upstreamResponse.arrayBuffer());
        let payload = rawResponse;
        const parsed = tryParseJsonRecord(rawResponse);
        if (parsed !== undefined) {
          const restored = restoreResponsesNamespaceJson(parsed, flatToOriginal);
          if (restored !== parsed) {
            payload = Buffer.from(JSON.stringify(restored), 'utf8');
          }
        }
        response.writeHead(upstreamResponse.status, responseHeaders);
        response.end(payload);
        return;
      }

      response.writeHead(upstreamResponse.status, responseHeaders);
      await pipeWebBody(upstreamResponse.body, response);
    } catch (error) {
      if (error instanceof ProxyRequestError) {
        if (!response.headersSent && !response.destroyed && !response.writableEnded) {
          sendJson(response, error.status, { error: { message: error.message } });
          if (!request.complete) request.resume();
        }
        return;
      }
      if (abortController.signal.aborted || response.writableEnded) return;
      const message = error instanceof Error ? error.message : 'Responses namespace proxy error';
      if (!response.headersSent) {
        sendJson(response, 502, { error: { message } });
      } else {
        response.destroy();
      }
    } finally {
      request.off('aborted', onClose);
      response.off('close', onClose);
    }
  }

  return {
    ensureStarted,
    getOverrideForTarget,
    close
  };
}

function restoreOutputItem(
  item: unknown,
  flatToOriginal: ReadonlyMap<string, ResponsesNamespaceOriginalTool>
): unknown {
  if (!isRecord(item) || item.type !== 'function_call' || typeof item.name !== 'string') {
    return item;
  }
  const original = flatToOriginal.get(item.name);
  if (original === undefined) return item;
  return {
    ...item,
    namespace: original.namespace,
    name: original.name
  };
}

function flattenToolChoice(
  toolChoice: Record<string, unknown>,
  resolveFlatName: (namespace: string, name: string) => string
): Record<string, unknown> | undefined {
  if (
    toolChoice.type === 'function'
    && typeof toolChoice.namespace === 'string'
    && typeof toolChoice.name === 'string'
  ) {
    const { namespace, ...rest } = toolChoice;
    return {
      ...rest,
      name: resolveFlatName(namespace, toolChoice.name)
    };
  }
  if (toolChoice.type === 'allowed_tools' && Array.isArray(toolChoice.tools)) {
    let changed = false;
    const tools = toolChoice.tools.map(entry => {
      if (
        isRecord(entry)
        && entry.type === 'function'
        && typeof entry.namespace === 'string'
        && typeof entry.name === 'string'
      ) {
        changed = true;
        const { namespace, ...rest } = entry;
        return {
          ...rest,
          name: resolveFlatName(namespace, entry.name)
        };
      }
      return entry;
    });
    if (changed) return { ...toolChoice, tools };
  }
  return undefined;
}

function allocateFlatToolName(
  namespace: string,
  name: string,
  usedNames: ReadonlySet<string>
): string {
  const candidate = `${sanitizeIdentifier(namespace)}__${sanitizeIdentifier(name)}`;
  if (candidate.length <= MAX_FUNCTION_NAME_LENGTH && !usedNames.has(candidate)) {
    return candidate;
  }
  const digest = createHash('sha256')
    .update(`${namespace}\0${name}`)
    .digest('hex');
  for (let hashLen = 8; hashLen <= digest.length; hashLen += 2) {
    const suffix = `_${digest.slice(0, hashLen)}`;
    const prefix = candidate.slice(0, MAX_FUNCTION_NAME_LENGTH - suffix.length);
    const hashed = `${prefix}${suffix}`;
    if (!usedNames.has(hashed)) return hashed;
  }
  return digest.slice(0, MAX_FUNCTION_NAME_LENGTH);
}

function sanitizeIdentifier(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9_-]/g, '_');
  return sanitized.length > 0 ? sanitized : 'tool';
}

function originalToolKey(namespace: string, name: string): string {
  return `${namespace}\0${name}`;
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

class ProxyRequestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'ProxyRequestError';
  }
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  });
}

function mergeNoProxyEnv(): Record<string, string> {
  const existing = [process.env.NO_PROXY, process.env.no_proxy]
    .filter((value): value is string => value !== undefined && value.length > 0)
    .flatMap(value => value.split(',').map(entry => entry.trim()).filter(Boolean));
  const merged = [...new Set([...existing, ...LOOPBACK_NO_PROXY_HOSTS])].join(',');
  return {
    NO_PROXY: merged,
    no_proxy: merged
  };
}

function filterRequestHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP_REQUEST_HEADERS.has(key.toLowerCase())) continue;
    filtered[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  return filtered;
}

function filterResponseHeaders(headers: Headers): Record<string, string> {
  const filtered: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) return;
    filtered[key] = value;
  });
  return filtered;
}

export function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const declaredLength = Number(request.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    return Promise.reject(new ProxyRequestError(413, 'Request body exceeds maximum allowed size'));
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const cleanup = () => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onClose);
      request.off('close', onClose);
    };
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > MAX_REQUEST_BYTES) {
        settled = true;
        cleanup();
        request.pause();
        reject(new ProxyRequestError(413, 'Request body exceeds maximum allowed size'));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onClose = () => {
      if (settled || request.complete) return;
      settled = true;
      cleanup();
      reject(new Error('Client aborted request body'));
    };
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
    request.once('aborted', onClose);
    request.once('close', onClose);
  });
}

async function pipeWebBody(
  body: ReadableStream<Uint8Array>,
  response: ServerResponse
): Promise<void> {
  const readable = Readable.fromWeb(body as import('node:stream/web').ReadableStream);
  let finished = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const onFinish = () => {
        finished = true;
        resolve();
      };
      const onClose = () => {
        if (!response.writableEnded) {
          reject(new Error('Client closed response stream'));
        }
      };
      readable.once('error', reject);
      response.once('error', reject);
      response.once('close', onClose);
      response.once('finish', onFinish);
      readable.pipe(response);
      response.once('finish', () => {
        readable.off('error', reject);
        response.off('error', reject);
        response.off('close', onClose);
      });
    });
  } finally {
    if (!finished) {
      readable.destroy();
    }
  }
}

async function pipeRewrittenSse(
  body: ReadableStream<Uint8Array>,
  response: ServerResponse,
  flatToOriginal: ReadonlyMap<string, ResponsesNamespaceOriginalTool>
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let closed = response.destroyed || response.writableEnded;
  let streamError: unknown;

  const onError = (error: unknown) => {
    closed = true;
    streamError ??= error;
    void reader.cancel().catch(() => undefined);
  };
  const onClose = () => {
    closed = true;
    void reader.cancel().catch(() => undefined);
  };
  response.once('error', onError);
  response.once('close', onClose);

  const writeChunk = async (chunk: string): Promise<boolean> => {
    if (closed || response.destroyed || response.writableEnded) return false;
    const canContinue = response.write(chunk);
    if (canContinue || closed || response.destroyed || response.writableEnded) {
      return !closed && !response.destroyed && !response.writableEnded;
    }
    await new Promise<void>(resolve => {
      const done = () => {
        response.off('drain', done);
        response.off('close', done);
        response.off('error', done);
        resolve();
      };
      response.once('drain', done);
      response.once('close', done);
      response.once('error', done);
    });
    return !closed && !response.destroyed && !response.writableEnded;
  };

  try {
    while (!closed) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      while (!closed) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (match === null) break;
        const block = buffer.slice(0, match.index);
        const separator = match[0];
        buffer = buffer.slice(match.index + separator.length);
        const chunk = block.length === 0
          ? separator
          : `${rewriteSseBlock(block, flatToOriginal)}${separator}`;
        if (!await writeChunk(chunk)) break;
      }
    }
    if (!closed) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        await writeChunk(rewriteSseBlock(buffer, flatToOriginal));
      }
      if (!closed && !response.destroyed && !response.writableEnded) {
        response.end();
      }
    }
    if (streamError !== undefined) throw streamError;
  } finally {
    response.off('error', onError);
    response.off('close', onClose);
    await reader.cancel().catch(() => undefined);
  }
}

function rewriteSseBlock(
  block: string,
  flatToOriginal: ReadonlyMap<string, ResponsesNamespaceOriginalTool>
): string {
  const lineEnding = block.includes('\r\n') ? '\r\n' : '\n';
  const lines = block.split(/\r?\n/);
  const dataLines: string[] = [];
  const otherLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(line.startsWith('data: ') ? 6 : 5));
    } else {
      otherLines.push(line);
    }
  }
  if (dataLines.length === 0) return block;
  const rawData = dataLines.join('\n');
  if (rawData.trim() === '[DONE]') return block;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData) as unknown;
  } catch {
    return block;
  }
  const restored = restoreResponsesNamespaceEvent(parsed, flatToOriginal);
  if (restored === parsed) return block;
  return [...otherLines, `data: ${JSON.stringify(restored)}`].join(lineEnding);
}

function tryParseJsonRecord(buffer: Buffer): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(buffer.toString('utf8')) as unknown;
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(body.length),
    ...extraHeaders
  });
  response.end(body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
