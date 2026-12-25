import { lookup } from 'node:dns/promises';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  connect as netConnect,
  isIP,
  type LookupFunction,
  type Socket
} from 'node:net';
import { connect as tlsConnect } from 'node:tls';

export type ExternalUrlPolicy = {
  allowLoopback?: boolean;
  allowPrivate?: boolean;
  lookupImpl?: (
    hostname: string,
    options: { all: true; verbatim: true }
  ) => Promise<Array<{ address: string; family: number }>>;
};

export type ResolvedExternalAddress = {
  address: string;
  family: 4 | 6;
};

export type ResolvedSafeExternalTarget = {
  url: URL;
  hostname: string;
  addresses: ResolvedExternalAddress[];
};

const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog'
]);

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade'
]);

export function isBlockedIpAddress(
  rawAddress: string,
  options: Pick<ExternalUrlPolicy, 'allowLoopback' | 'allowPrivate'> = {}
): boolean {
  const address = rawAddress.trim().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  const family = isIP(address);
  if (family === 4) {
    return isBlockedIpv4(address, options);
  }
  if (family === 6) {
    return isBlockedIpv6(address, options);
  }
  return true;
}

export async function resolveSafeExternalTarget(
  rawUrl: string | URL,
  options: ExternalUrlPolicy = {}
): Promise<ResolvedSafeExternalTarget> {
  let endpoint: URL;
  try {
    endpoint = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${String(rawUrl)}`);
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${endpoint.protocol}`);
  }
  const hostname = endpoint.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!hostname) {
    throw new Error('URL hostname is required');
  }
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new Error(`Blocked metadata hostname: ${hostname}`);
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    if (!options.allowLoopback) {
      throw new Error(`Blocked loopback hostname: ${hostname}`);
    }
    const resolveDns = options.lookupImpl ?? lookup;
    let records: Array<{ address: string; family: number }>;
    try {
      const resolved = await resolveDns(hostname, { all: true, verbatim: true });
      records = Array.isArray(resolved) ? resolved : [resolved];
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (options.lookupImpl === undefined && (code === 'ENOTFOUND' || code === 'EAI_AGAIN')) {
        return {
          url: endpoint,
          hostname,
          addresses: [{ address: '127.0.0.1', family: 4 }]
        };
      }
      throw new Error(`Could not resolve hostname: ${hostname}`);
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`Could not resolve hostname: ${hostname}`);
    }
    const addresses = validateResolvedRecords(records, hostname, options);
    return { url: endpoint, hostname, addresses };
  }
  const literalFamily = isIP(hostname);
  if (literalFamily !== 0) {
    if (isBlockedIpAddress(hostname, options)) {
      throw new Error(`Blocked target IP address: ${hostname}`);
    }
    return {
      url: endpoint,
      hostname,
      addresses: [{ address: hostname, family: literalFamily === 6 ? 6 : 4 }]
    };
  }
  const resolveDns = options.lookupImpl ?? lookup;
  const records = await resolveDns(hostname, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Could not resolve hostname: ${hostname}`);
  }
  const addresses = validateResolvedRecords(records, hostname, options);
  return { url: endpoint, hostname, addresses };
}

export async function assertSafeExternalUrl(
  rawUrl: string | URL,
  options: ExternalUrlPolicy = {}
): Promise<URL> {
  return (await resolveSafeExternalTarget(rawUrl, options)).url;
}

export function createPinnedLookup(addresses: ReadonlyArray<ResolvedExternalAddress>): LookupFunction {
  return (_hostname, options, callback) => {
    if (addresses.length === 0) {
      callback(new Error('No validated IP addresses available'), '', 4);
      return;
    }
    if (options.all) {
      callback(null, addresses.map(entry => ({ address: entry.address, family: entry.family })));
      return;
    }
    const requestedFamily = options.family === 4 || options.family === 6 ? options.family : undefined;
    const selected = (requestedFamily === undefined
      ? undefined
      : addresses.find(entry => entry.family === requestedFamily)) ?? addresses[0]!;
    callback(null, selected.address, selected.family);
  };
}

export async function requestPinnedHttp(input: {
  target: ResolvedSafeExternalTarget;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string | Buffer;
  signal: AbortSignal;
  maxResponseBytes: number;
  errorMessage?: string;
}): Promise<Response> {
  const errorMessage = input.errorMessage ?? 'Creator service response is too large';
  const headers: Record<string, string> = { ...input.headers };
  if (!Object.keys(headers).some(key => key.toLowerCase() === 'host')) {
    headers.Host = input.target.url.host;
  }
  if (input.body !== undefined) {
    headers['Content-Length'] = String(Buffer.byteLength(input.body));
  }
  const requestFn = input.target.url.protocol === 'https:' ? httpsRequest : httpRequest;
  const servername = input.target.url.protocol === 'https:' && isIP(input.target.hostname) === 0
    ? input.target.hostname
    : undefined;

  return await new Promise<Response>((resolveResponse, reject) => {
    let settled = false;
    const req = requestFn(input.target.url, {
      method: input.method,
      headers,
      agent: false,
      lookup: createPinnedLookup(input.target.addresses),
      signal: input.signal,
      ...(servername === undefined ? {} : { servername })
    }, response => {
      const failBeforeResolve = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let streamClosed = false;
      const failStream = (error: Error) => {
        if (streamClosed) return;
        streamClosed = true;
        response.destroy();
        if (streamController !== undefined) {
          streamController.error(error);
        } else {
          failBeforeResolve(error);
        }
      };
      response.on('error', failStream);
      const parsedLength = parseContentLengthHeader(response.headers['content-length']);
      if (parsedLength !== undefined && parsedLength > input.maxResponseBytes) {
        failBeforeResolve(new Error(errorMessage));
        response.destroy();
        return;
      }
      const status = response.statusCode ?? 502;
      const responseHeaders = toHeaders(response.headers);
      if (NULL_BODY_STATUSES.has(status)) {
        settled = true;
        response.resume();
        resolveResponse(new Response(null, { status, headers: responseHeaders }));
        return;
      }
      let total = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          response.on('data', (chunk: Buffer) => {
            if (streamClosed) return;
            total += chunk.length;
            if (total > input.maxResponseBytes) {
              failStream(new Error(errorMessage));
              return;
            }
            controller.enqueue(new Uint8Array(chunk));
          });
          response.on('end', () => {
            if (streamClosed) return;
            streamClosed = true;
            controller.close();
          });
        },
        cancel() {
          streamClosed = true;
          response.destroy();
        }
      });
      settled = true;
      resolveResponse(new Response(body, { status, headers: responseHeaders }));
    });
    req.on('error', error => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    req.end(input.body);
  });
}

export async function startValidatingHttpProxy(input: {
  upstreamProxy?: string;
  policy?: ExternalUrlPolicy;
} = {}): Promise<{ proxyUrl: string; close(): Promise<void> }> {
  const policy = input.policy ?? {};
  const trimmedUpstream = input.upstreamProxy?.trim() ?? '';
  let upstreamUrl: URL | undefined;
  if (trimmedUpstream) {
    upstreamUrl = new URL(trimmedUpstream);
    if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
      throw new Error(`Unsupported upstream proxy protocol: ${upstreamUrl.protocol}`);
    }
  }
  const openSockets = new Set<Socket>();
  let closing = false;
  const trackSocket = (socket: Socket) => {
    openSockets.add(socket);
    socket.once('close', () => openSockets.delete(socket));
  };

  const server = createHttpServer((req, res) => {
    void (async () => {
      let target: ResolvedSafeExternalTarget;
      try {
        target = await resolveSafeExternalTarget(req.url ?? '', policy);
        if (target.url.protocol !== 'http:') {
          throw new Error('Only http forwarding is supported outside CONNECT');
        }
      } catch {
        if (!res.headersSent) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('Blocked target URL');
        } else {
          res.destroy();
        }
        return;
      }
      if (closing) {
        res.destroy();
        return;
      }
      const headers = sanitizeProxyHeaders(req.headers);
      headers.host = target.url.host;
      let upstreamReq;
      if (upstreamUrl !== undefined) {
        const proxyAuth = buildProxyAuthorizationHeader(upstreamUrl);
        if (proxyAuth !== undefined) headers['proxy-authorization'] = proxyAuth;
        const proxyRequestFn = upstreamUrl.protocol === 'https:' ? httpsRequest : httpRequest;
        const proxyHost = upstreamUrl.hostname.replace(/^\[|\]$/g, '');
        const proxyPort = upstreamUrl.port ? Number(upstreamUrl.port) : upstreamUrl.protocol === 'https:' ? 443 : 80;
        const proxyServername = upstreamUrl.protocol === 'https:' && isIP(proxyHost) === 0
          ? proxyHost
          : undefined;
        upstreamReq = proxyRequestFn({
          host: proxyHost,
          port: proxyPort,
          method: req.method,
          path: target.url.toString(),
          headers,
          agent: false,
          ...(proxyServername === undefined ? {} : { servername: proxyServername })
        }, proxyRes => forwardProxyResponse(proxyRes, res));
      } else {
        upstreamReq = httpRequest(target.url, {
          method: req.method,
          headers,
          agent: false,
          lookup: createPinnedLookup(target.addresses)
        }, proxyRes => forwardProxyResponse(proxyRes, res));
      }
      upstreamReq.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end('Upstream error');
        } else {
          res.destroy();
        }
      });
      req.pipe(upstreamReq);
    })();
  });

  server.on('connection', trackSocket);
  server.on('connect', (req, clientSocket, head) => {
    trackSocket(clientSocket as Socket);
    void (async () => {
      const authority = parseConnectAuthority(req.url ?? '');
      if (authority === undefined) {
        clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      let target: ResolvedSafeExternalTarget;
      try {
        target = await resolveSafeExternalTarget(`https://${authority.urlHost}:${authority.port}/`, policy);
      } catch {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      if (closing) {
        clientSocket.destroy();
        return;
      }
      if (upstreamUrl !== undefined) {
        const proxyHost = upstreamUrl.hostname.replace(/^\[|\]$/g, '');
        const proxyPort = upstreamUrl.port ? Number(upstreamUrl.port) : upstreamUrl.protocol === 'https:' ? 443 : 80;
        const isTlsProxy = upstreamUrl.protocol === 'https:';
        const proxySocket: Socket = isTlsProxy
          ? tlsConnect({
              host: proxyHost,
              port: proxyPort,
              ...(isIP(proxyHost) === 0 ? { servername: proxyHost } : {})
            })
          : netConnect({ host: proxyHost, port: proxyPort });
        trackSocket(proxySocket);
        let tunnelEstablished = false;
        let tunnelFailed = false;
        const failTunnel = () => {
          if (tunnelEstablished || tunnelFailed) return;
          tunnelFailed = true;
          if (!clientSocket.destroyed) {
            clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            clientSocket.destroy();
          }
          proxySocket.destroy();
        };
        proxySocket.once('error', failTunnel);
        proxySocket.once('close', failTunnel);
        proxySocket.once('end', failTunnel);
        clientSocket.once('error', () => proxySocket.destroy());
        const normalizedAuthority = `${target.url.hostname}:${authority.port}`;
        proxySocket.once(isTlsProxy ? 'secureConnect' : 'connect', () => {
          const authHeader = buildProxyAuthorizationHeader(upstreamUrl!);
          const connectLines = [
            `CONNECT ${normalizedAuthority} HTTP/1.1`,
            `Host: ${normalizedAuthority}`,
            ...(authHeader === undefined ? [] : [`Proxy-Authorization: ${authHeader}`]),
            '',
            ''
          ];
          proxySocket.write(connectLines.join('\r\n'));
          let buffer = Buffer.alloc(0);
          const onData = (chunk: Buffer) => {
            buffer = Buffer.concat([buffer, chunk]);
            const headerEnd = buffer.indexOf('\r\n\r\n');
            if (headerEnd < 0) {
              if (buffer.length > 16 * 1024) {
                proxySocket.off('data', onData);
                failTunnel();
              }
              return;
            }
            proxySocket.off('data', onData);
            const statusLine = buffer.subarray(0, buffer.indexOf('\r\n')).toString('ascii');
            if (!/^HTTP\/1\.[01]\s+2\d\d(?:\s|$)/.test(statusLine)) {
              failTunnel();
              return;
            }
            tunnelEstablished = true;
            proxySocket.off('error', failTunnel);
            proxySocket.off('close', failTunnel);
            proxySocket.off('end', failTunnel);
            proxySocket.on('error', () => clientSocket.destroy());
            const rest = buffer.subarray(headerEnd + 4);
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head.length > 0) proxySocket.write(head);
            if (rest.length > 0) clientSocket.write(rest);
            proxySocket.pipe(clientSocket);
            clientSocket.pipe(proxySocket);
          };
          proxySocket.on('data', onData);
        });
        return;
      }

      let upstreamSocket: Socket;
      try {
        upstreamSocket = await connectPinnedSocket(target.addresses, authority.port);
      } catch {
        if (!clientSocket.destroyed) {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          clientSocket.destroy();
        }
        return;
      }
      if (closing || clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      trackSocket(upstreamSocket);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('Could not bind validating loopback proxy');
  }
  return {
    proxyUrl: `http://127.0.0.1:${address.port}`,
    async close() {
      closing = true;
      for (const socket of openSockets) socket.destroy();
      openSockets.clear();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    }
  };
}

export async function readResponseBytesBounded(
  response: Response,
  maxBytes: number,
  errorMessage = 'Creator service response is too large'
): Promise<Buffer> {
  assertContentLengthWithinLimit(response, maxBytes, errorMessage);
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(errorMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function withBoundedResponse(
  response: Response,
  maxBytes: number,
  errorMessage = 'Creator service response is too large'
): Promise<Response> {
  try {
    assertContentLengthWithinLimit(response, maxBytes, errorMessage);
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
  if (response.body === null || NULL_BODY_STATUSES.has(response.status)) {
    return response;
  }
  const reader = response.body.getReader();
  let total = 0;
  const boundedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          reader.releaseLock();
          return;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
          controller.error(new Error(errorMessage));
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        reader.releaseLock();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    }
  });
  return new Response(boundedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

function assertContentLengthWithinLimit(
  response: Response,
  maxBytes: number,
  errorMessage: string
): void {
  const header = response.headers.get('content-length');
  if (header === null || header.trim() === '') return;
  const parsed = Number(header);
  if (Number.isFinite(parsed) && parsed > maxBytes) {
    throw new Error(errorMessage);
  }
}

function isBlockedIpv4(
  address: string,
  options: Pick<ExternalUrlPolicy, 'allowLoopback' | 'allowPrivate'>
): boolean {
  const value = parseIpv4(address);
  if (value === undefined) return true;
  // Unspecified, link-local / cloud metadata, multicast, reserved.
  if (
    inIpv4Cidr(value, '0.0.0.0', 8)
    || inIpv4Cidr(value, '169.254.0.0', 16)
    || inIpv4Cidr(value, '224.0.0.0', 4)
    || inIpv4Cidr(value, '240.0.0.0', 4)
  ) {
    return true;
  }
  if (inIpv4Cidr(value, '127.0.0.0', 8)) {
    return !options.allowLoopback;
  }
  if (
    inIpv4Cidr(value, '10.0.0.0', 8)
    || inIpv4Cidr(value, '100.64.0.0', 10)
    || inIpv4Cidr(value, '172.16.0.0', 12)
    || inIpv4Cidr(value, '192.0.0.0', 24)
    || inIpv4Cidr(value, '192.0.2.0', 24)
    || inIpv4Cidr(value, '192.168.0.0', 16)
    || inIpv4Cidr(value, '198.18.0.0', 15)
    || inIpv4Cidr(value, '198.51.100.0', 24)
    || inIpv4Cidr(value, '203.0.113.0', 24)
  ) {
    return !options.allowPrivate;
  }
  return false;
}

function validateResolvedRecords(
  records: ReadonlyArray<{ address: string; family: number }>,
  hostname: string,
  options: Pick<ExternalUrlPolicy, 'allowLoopback' | 'allowPrivate'>
): ResolvedExternalAddress[] {
  const validated: ResolvedExternalAddress[] = [];
  for (const record of records) {
    if (isBlockedIpAddress(record.address, options)) {
      throw new Error(`Blocked resolved IP address for ${hostname}`);
    }
    const family = isIP(record.address);
    validated.push({ address: record.address, family: family === 6 ? 6 : 4 });
  }
  return validated;
}

function parseContentLengthHeader(header: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function toHeaders(rawHeaders: Record<string, string | string[] | undefined>): Headers {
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

function sanitizeProxyHeaders(
  rawHeaders: Record<string, string | string[] | undefined>
): Record<string, string | string[]> {
  const connectionValue = Array.isArray(rawHeaders.connection)
    ? rawHeaders.connection.join(',')
    : rawHeaders.connection ?? '';
  const dynamicHopByHop = new Set(
    connectionValue.split(',').map(token => token.trim().toLowerCase()).filter(Boolean)
  );
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || dynamicHopByHop.has(lower)) continue;
    result[lower] = value;
  }
  return result;
}

function buildProxyAuthorizationHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const credentials = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
  return `Basic ${Buffer.from(credentials).toString('base64')}`;
}

function forwardProxyResponse(proxyRes: IncomingMessage, res: import('node:http').ServerResponse): void {
  const headers = sanitizeProxyHeaders(proxyRes.headers);
  res.writeHead(proxyRes.statusCode ?? 502, headers);
  proxyRes.on('error', () => res.destroy());
  proxyRes.pipe(res);
}

function parseConnectAuthority(rawAuthority: string): { urlHost: string; port: number } | undefined {
  const authority = rawAuthority.trim();
  if (!authority || /[@/?#\\%\s]/.test(authority)) {
    return undefined;
  }
  let host: string;
  let portText: string;
  if (authority.startsWith('[')) {
    const closeBracket = authority.indexOf(']');
    if (closeBracket < 0 || authority[closeBracket + 1] !== ':') return undefined;
    host = authority.slice(1, closeBracket);
    portText = authority.slice(closeBracket + 2);
    if (isIP(host) !== 6) return undefined;
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon <= 0 || authority.indexOf(':') !== colon) return undefined;
    host = authority.slice(0, colon);
    portText = authority.slice(colon + 1);
    if (!/^[a-z0-9.-]+$/i.test(host)) return undefined;
  }
  if (!/^\d+$/.test(portText)) return undefined;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const urlHost = isIP(host) === 6 ? `[${host}]` : host;
  return { urlHost, port };
}

async function connectPinnedSocket(
  addresses: ReadonlyArray<ResolvedExternalAddress>,
  port: number
): Promise<Socket> {
  let lastError: Error = new Error('No validated IP addresses available');
  for (const entry of addresses) {
    try {
      return await new Promise<Socket>((resolveConnect, rejectConnect) => {
        const socket = netConnect({ host: entry.address, family: entry.family, port });
        const onConnect = () => {
          socket.off('error', onError);
          resolveConnect(socket);
        };
        const onError = (error: Error) => {
          socket.off('connect', onConnect);
          socket.destroy();
          rejectConnect(error);
        };
        socket.once('connect', onConnect);
        socket.once('error', onError);
      });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError;
}

function isBlockedIpv6(
  address: string,
  options: Pick<ExternalUrlPolicy, 'allowLoopback' | 'allowPrivate'>
): boolean {
  const words = expandIpv6(address);
  if (words === undefined) return true;
  // :: unspecified
  if (words.every(word => word === 0)) return true;
  // ::1 loopback
  if (words.slice(0, 7).every(word => word === 0) && words[7] === 1) {
    return !options.allowLoopback;
  }
  // ::ffff:0:0/96 IPv4-mapped
  if (words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff) {
    return isBlockedIpv4(wordsToIpv4(words[6]!, words[7]!), options);
  }
  // ::ffff:0:0:0/96 IPv4-translated (RFC 2765) and deprecated ::/96 IPv4-compatible (non-::/::1)
  if (
    (words.slice(0, 4).every(word => word === 0) && words[4] === 0xffff && words[5] === 0)
    || words.slice(0, 6).every(word => word === 0)
  ) {
    return true;
  }
  // 64:ff9b::/96 NAT64
  if (words[0] === 0x0064 && words[1] === 0xff9b && words.slice(2, 6).every(word => word === 0)) {
    return isBlockedIpv4(wordsToIpv4(words[6]!, words[7]!), options);
  }
  // 64:ff9b:1::/48 local-use NAT64 (RFC 8215), 2001::/32 Teredo, 2002::/16 6to4,
  // fec0::/10 deprecated site-local, fe80::/10 link-local, ff00::/8 multicast,
  // 100::/64 discard, 2001:db8::/32 documentation
  if (
    (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0x0001)
    || (words[0] === 0x2001 && words[1] === 0x0000)
    || words[0] === 0x2002
    || (words[0]! & 0xffc0) === 0xfec0
    || (words[0]! & 0xffc0) === 0xfe80
    || (words[0]! & 0xff00) === 0xff00
    || (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0)
    || (words[0] === 0x2001 && words[1] === 0x0db8)
  ) {
    return true;
  }
  // fc00::/7 unique local (private)
  if ((words[0]! & 0xfe00) === 0xfc00) {
    return !options.allowPrivate;
  }
  return false;
}

function parseIpv4(address: string): number | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return undefined;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function inIpv4Cidr(value: number, network: string, prefixBits: number): boolean {
  const net = parseIpv4(network);
  if (net === undefined) return false;
  const mask = prefixBits === 0 ? 0 : (0xffffffff << (32 - prefixBits)) >>> 0;
  return (value & mask) === (net & mask);
}

function expandIpv6(address: string): number[] | undefined {
  let normalized = address.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');
  if (normalized.includes('.') && lastColon >= 0) {
    const ipv4 = parseIpv4(normalized.slice(lastColon + 1));
    if (ipv4 === undefined) return undefined;
    normalized = `${normalized.slice(0, lastColon)}:${((ipv4 >>> 16) & 0xffff).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const groups = halves.length === 2
    ? [...left, ...Array<string>(missing).fill('0'), ...right]
    : left;
  if (groups.length !== 8) return undefined;
  const words: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    words.push(Number.parseInt(group, 16));
  }
  return words;
}

function wordsToIpv4(high: number, low: number): string {
  return `${(high >>> 8) & 0xff}.${high & 0xff}.${(low >>> 8) & 0xff}.${low & 0xff}`;
}
