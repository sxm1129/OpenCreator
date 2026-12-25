import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockHttpsRequest = vi.fn();

vi.mock('node:https', async importOriginal => {
  const actual = await importOriginal<typeof import('node:https')>();
  return {
    ...actual,
    request: (...args: unknown[]) => mockHttpsRequest(...args)
  };
});

import { fetchCreatorService } from '../../src/creator-services/upstream-fetch.js';

afterEach(() => {
  mockHttpsRequest.mockReset();
});

describe('fetchCreatorService response size bounds', () => {
  it('rejects oversized Content-Length responses on the direct fetch path', async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        canceled = true;
      }
    });
    await expect(fetchCreatorService({
      endpoint: new URL('https://example.test/large'),
      method: 'GET',
      headers: {},
      signal: new AbortController().signal,
      maxResponseBytes: 32,
      fetchImpl: async () => new Response(body, {
        status: 200,
        headers: { 'Content-Length': '1024' }
      })
    })).rejects.toThrow(/too large/i);
    expect(canceled).toBe(true);
  });

  it('rejects streamed responses that exceed maxResponseBytes without Content-Length', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(20));
        controller.enqueue(new Uint8Array(20));
        controller.close();
      }
    });
    const response = await fetchCreatorService({
      endpoint: new URL('https://example.test/stream'),
      method: 'GET',
      headers: {},
      signal: new AbortController().signal,
      maxResponseBytes: 32,
      fetchImpl: async () => new Response(body, { status: 200 })
    });
    await expect(response.text()).rejects.toThrow(/too large/i);
  });

  it('allows null-body responses such as 204 without throwing', async () => {
    const response = await fetchCreatorService({
      endpoint: new URL('https://example.test/empty'),
      method: 'GET',
      headers: {},
      signal: new AbortController().signal,
      maxResponseBytes: 32,
      fetchImpl: async () => new Response(null, { status: 204 })
    });
    expect(response.status).toBe(204);
  });

  it('rejects cleanly without unhandled error when the HTTPS proxy branch exceeds Content-Length', async () => {
    const emitter = new EventEmitter();
    const response = Object.assign(emitter, {
      statusCode: 200,
      headers: { 'content-length': '1024' },
      destroy(error?: Error) {
        if (error !== undefined) {
          emitter.emit('error', error);
        }
      }
    });
    const request = Object.assign(new EventEmitter(), {
      end: vi.fn()
    });
    mockHttpsRequest.mockImplementationOnce((_url: URL, _options: unknown, callback: (res: typeof response) => void) => {
      queueMicrotask(() => callback(response));
      return request;
    });

    await expect(fetchCreatorService({
      endpoint: new URL('https://example.test/proxied-large'),
      method: 'GET',
      headers: {},
      proxy: 'http://127.0.0.1:7897',
      signal: new AbortController().signal,
      maxResponseBytes: 32
    })).rejects.toThrow(/too large/i);
  });

  it('rejects cleanly when streamed chunks in the HTTPS proxy branch exceed maxResponseBytes', async () => {
    const destroyed = vi.fn();
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: {},
      destroy: destroyed
    });
    const request = Object.assign(new EventEmitter(), {
      end: vi.fn()
    });
    mockHttpsRequest.mockImplementationOnce((_url: URL, _options: unknown, callback: (res: typeof response) => void) => {
      queueMicrotask(() => {
        callback(response);
        response.emit('data', Buffer.alloc(20));
        response.emit('data', Buffer.alloc(20));
        response.emit('end');
      });
      return request;
    });

    await expect(fetchCreatorService({
      endpoint: new URL('https://example.test/proxied-stream'),
      method: 'GET',
      headers: {},
      proxy: 'http://127.0.0.1:7897',
      signal: new AbortController().signal,
      maxResponseBytes: 32
    })).rejects.toThrow(/too large/i);
    expect(destroyed).toHaveBeenCalledTimes(1);
  });

  it('routes plain HTTP targets through the configured HTTP proxy and rejects unsupported proxy protocols', async () => {
    const { createServer } = await import('node:http');
    let observedPath: string | undefined;
    let observedHost: string | undefined;
    const proxyServer = createServer((req, res) => {
      observedPath = req.url;
      observedHost = req.headers.host;
      if (req.url === 'http://example.test/no-content') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === 'http://example.test/not-modified') {
        res.writeHead(304);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('proxied-ok');
    });
    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
    try {
      const port = (proxyServer.address() as { port: number }).port;
      const response = await fetchCreatorService({
        endpoint: new URL('http://example.test/thumb.png'),
        method: 'GET',
        headers: {},
        proxy: `http://127.0.0.1:${port}`,
        signal: new AbortController().signal,
        maxResponseBytes: 1024
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('proxied-ok');
      expect(observedPath).toBe('http://example.test/thumb.png');
      expect(observedHost).toBe('example.test');

      const noContent = await fetchCreatorService({
        endpoint: new URL('http://example.test/no-content'),
        method: 'GET',
        headers: {},
        proxy: `http://127.0.0.1:${port}`,
        signal: new AbortController().signal,
        maxResponseBytes: 1024
      });
      expect(noContent.status).toBe(204);

      const notModified = await fetchCreatorService({
        endpoint: new URL('http://example.test/not-modified'),
        method: 'GET',
        headers: {},
        proxy: `http://127.0.0.1:${port}`,
        signal: new AbortController().signal,
        maxResponseBytes: 1024
      });
      expect(notModified.status).toBe(304);
    } finally {
      await new Promise<void>(resolve => proxyServer.close(() => resolve()));
    }

    await expect(fetchCreatorService({
      endpoint: new URL('http://example.test/thumb.png'),
      method: 'GET',
      headers: {},
      proxy: 'socks5://127.0.0.1:1080',
      signal: new AbortController().signal,
      maxResponseBytes: 1024
    })).rejects.toThrow(/Unsupported proxy protocol/i);
  });
});
