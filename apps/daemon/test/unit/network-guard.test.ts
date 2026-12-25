import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  assertSafeExternalUrl,
  isBlockedIpAddress,
  readResponseBytesBounded,
  requestPinnedHttp,
  resolveSafeExternalTarget,
  startValidatingHttpProxy
} from '../../src/security/network-guard.js';

describe('network guard SSRF protections', () => {
  it('blocks loopback, private, link-local, metadata, IPv4-mapped, NAT64, and IPv6 transition targets by default', () => {
    for (const ip of [
      '0.0.0.0',
      '127.0.0.1',
      '10.0.0.1',
      '100.64.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '::',
      '::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:0:127.0.0.1',
      '64:ff9b::169.254.169.254',
      '64:ff9b:1::1',
      '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
      '2002:7f00:0001::1',
      'fc00::1',
      'fe80::1',
      'fec0::1',
      'ff02::1'
    ]) {
      expect(isBlockedIpAddress(ip), ip).toBe(true);
    }
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);
    expect(isBlockedIpAddress('127.0.0.1', { allowLoopback: true })).toBe(false);
    expect(isBlockedIpAddress('::1', { allowLoopback: true })).toBe(false);
    expect(isBlockedIpAddress('::ffff:127.0.0.1', { allowLoopback: true })).toBe(false);
    expect(isBlockedIpAddress('169.254.169.254', { allowLoopback: true, allowPrivate: true })).toBe(true);
    expect(isBlockedIpAddress('192.168.1.10', { allowLoopback: true, allowPrivate: true })).toBe(false);
    expect(isBlockedIpAddress('fd00::1', { allowPrivate: true })).toBe(false);
    expect(isBlockedIpAddress('fe80::1', { allowLoopback: true, allowPrivate: true })).toBe(true);
  });

  it('rejects hostnames that resolve to blocked IPs, empty DNS, localhost, and metadata hostnames', async () => {
    await expect(assertSafeExternalUrl('http://metadata.google.internal./computeMetadata/v1/'))
      .rejects.toThrow(/metadata/i);
    await expect(assertSafeExternalUrl('http://localhost/admin'))
      .rejects.toThrow(/loopback/i);
    await expect(assertSafeExternalUrl('http://sub.localhost/admin'))
      .rejects.toThrow(/loopback/i);
    await expect(assertSafeExternalUrl('https://empty.example/test', {
      lookupImpl: async () => []
    })).rejects.toThrow(/Could not resolve/i);
    await expect(assertSafeExternalUrl('https://evil.example/test', {
      lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }]
    })).rejects.toThrow(/Blocked resolved IP/);
    await expect(assertSafeExternalUrl('https://dual.example/test', {
      lookupImpl: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 }
      ]
    })).rejects.toThrow(/Blocked resolved IP/);
    const resolved = await resolveSafeExternalTarget('https://public.example/article', {
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }]
    });
    expect(resolved.hostname).toBe('public.example');
    expect(resolved.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('bounds streamed response bytes directly in readResponseBytesBounded', async () => {
    const ok = new Response(new Uint8Array(16), { status: 200 });
    expect((await readResponseBytesBounded(ok, 16)).byteLength).toBe(16);

    const oversizedHeader = new Response('tiny', {
      status: 200,
      headers: { 'Content-Length': '999' }
    });
    await expect(readResponseBytesBounded(oversizedHeader, 16, 'too big')).rejects.toThrow('too big');

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(12));
        controller.enqueue(new Uint8Array(12));
        controller.close();
      }
    });
    await expect(readResponseBytesBounded(new Response(stream, { status: 200 }), 16, 'stream too big'))
      .rejects.toThrow('stream too big');
  });

  it('pins resolved IP addresses without a second DNS lookup in requestPinnedHttp', async () => {
    let observedHost: string | undefined;
    const server = createServer((req, res) => {
      observedHost = req.headers.host;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as { port: number }).port;
      let lookups = 0;
      const target = await resolveSafeExternalTarget(`http://rebind.example:${port}/data`, {
        allowLoopback: true,
        lookupImpl: async () => {
          lookups += 1;
          return [{ address: '127.0.0.1', family: 4 }];
        }
      });
      const response = await requestPinnedHttp({
        target,
        method: 'GET',
        headers: {},
        signal: new AbortController().signal,
        maxResponseBytes: 1024
      });
      expect(lookups).toBe(1);
      expect(response.status).toBe(200);
      expect(observedHost).toBe(`rebind.example:${port}`);
      expect(await response.json()).toEqual({ ok: true });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('blocks SSRF targets on every hop in the validating HTTP proxy', async () => {
    const proxy = await startValidatingHttpProxy();
    try {
      const { request } = await import('node:http');
      const status = await new Promise<number>((resolveStatus, rejectStatus) => {
        const proxyEndpoint = new URL(proxy.proxyUrl);
        const req = request({
          host: proxyEndpoint.hostname,
          port: Number(proxyEndpoint.port),
          method: 'GET',
          path: 'http://169.254.169.254/latest/meta-data/'
        }, res => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        });
        req.on('error', rejectStatus);
        req.end();
      });
      expect(status).toBe(403);

      const connectStatus = await new Promise<string>((resolveConnect, rejectConnect) => {
        const proxyEndpoint = new URL(proxy.proxyUrl);
        const req = request({
          host: proxyEndpoint.hostname,
          port: Number(proxyEndpoint.port),
          method: 'CONNECT',
          path: '127.0.0.1:443'
        });
        req.on('connect', (res, socket) => {
          socket.destroy();
          resolveConnect(String(res.statusCode));
        });
        req.on('error', rejectConnect);
        req.end();
      });
      expect(connectStatus).toBe('403');

      for (const badAuthority of ['public.example#127.0.0.1:443', 'public.example\\127.0.0.1:443']) {
        const badStatus = await new Promise<string>((resolveConnect, rejectConnect) => {
          const proxyEndpoint = new URL(proxy.proxyUrl);
          const req = request({
            host: proxyEndpoint.hostname,
            port: Number(proxyEndpoint.port),
            method: 'CONNECT',
            path: badAuthority
          });
          req.on('connect', (res, socket) => {
            socket.destroy();
            resolveConnect(String(res.statusCode));
          });
          req.on('error', rejectConnect);
          req.end();
        });
        expect(badStatus, badAuthority).toBe('400');
      }
    } finally {
      await proxy.close();
    }
  });

  it('uses TLS for https upstream proxy CONNECT and returns 502 on early upstream close', async () => {
    const { request } = await import('node:http');
    const { createServer: createTcpServer } = await import('node:net');

    let firstByte: number | undefined;
    const fakeTlsUpstream = createTcpServer(socket => {
      socket.once('data', chunk => {
        firstByte = chunk[0];
        socket.destroy();
      });
    });
    await new Promise<void>(resolve => fakeTlsUpstream.listen(0, '127.0.0.1', resolve));
    const tlsPort = (fakeTlsUpstream.address() as { port: number }).port;
    const tlsProxy = await startValidatingHttpProxy({
      upstreamProxy: `https://user:secret@127.0.0.1:${tlsPort}`,
      policy: { allowLoopback: true }
    });
    try {
      const proxyEndpoint = new URL(tlsProxy.proxyUrl);
      const status = await new Promise<string>((resolveConnect, rejectConnect) => {
        const req = request({
          host: proxyEndpoint.hostname,
          port: Number(proxyEndpoint.port),
          method: 'CONNECT',
          path: '127.0.0.1:443'
        });
        req.on('connect', (res, socket) => {
          socket.destroy();
          resolveConnect(String(res.statusCode));
        });
        req.on('error', rejectConnect);
        req.end();
      });
      expect(status).toBe('502');
      expect(firstByte).toBe(0x16);
    } finally {
      await tlsProxy.close();
      await new Promise<void>(resolve => fakeTlsUpstream.close(() => resolve()));
    }

    const closingSockets = new Set<import('node:net').Socket>();
    const closingUpstream = createTcpServer(socket => {
      closingSockets.add(socket);
      socket.once('close', () => closingSockets.delete(socket));
      socket.resume();
      socket.end();
    });
    await new Promise<void>(resolve => closingUpstream.listen(0, '127.0.0.1', resolve));
    const closingPort = (closingUpstream.address() as { port: number }).port;
    const httpProxy = await startValidatingHttpProxy({
      upstreamProxy: `http://127.0.0.1:${closingPort}`,
      policy: { allowLoopback: true }
    });
    try {
      const proxyEndpoint = new URL(httpProxy.proxyUrl);
      const status = await new Promise<string>((resolveConnect, rejectConnect) => {
        const req = request({
          host: proxyEndpoint.hostname,
          port: Number(proxyEndpoint.port),
          method: 'CONNECT',
          path: '127.0.0.1:443'
        });
        req.on('connect', (res, socket) => {
          socket.destroy();
          resolveConnect(String(res.statusCode));
        });
        req.on('error', rejectConnect);
        req.end();
      });
      expect(status).toBe('502');
    } finally {
      await httpProxy.close();
      for (const socket of closingSockets) socket.destroy();
      await new Promise<void>(resolve => closingUpstream.close(() => resolve()));
    }
  });
});
