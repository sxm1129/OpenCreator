import { EventEmitter } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCodexAppServerArgs,
  type CodexAppServerHost
} from '../../src/codex/app-server-host-2026-07-28.js';
import { createAppServerRuntimeManager } from '../../src/codex/app-server-runtime-manager.js';
import {
  createResponsesNamespaceProxy,
  flattenResponsesNamespaceRequest,
  readRequestBody,
  restoreResponsesNamespaceEvent,
  restoreResponsesNamespaceJson,
  type ResponsesNamespaceProxy
} from '../../src/codex/responses-namespace-proxy.js';

const servers: Array<{ close(): Promise<void> }> = [];
const proxies: ResponsesNamespaceProxy[] = [];

afterEach(async () => {
  while (proxies.length > 0) {
    await proxies.pop()!.close();
  }
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
});

describe('Responses namespace flattening helpers', () => {
  it('flattens namespace tools, rewrites input function_calls and tool_choice, and avoids collisions', () => {
    const longNamespace = `mcp__${'very_long_server_name_'.repeat(3)}`;
    const result = flattenResponsesNamespaceRequest({
      model: 'lf/gpt-5.6-sol',
      tools: [
        { type: 'function', name: 'exec_command', parameters: { type: 'object' } },
        {
          type: 'namespace',
          name: 'mcp__opencreator_schedule',
          description: 'Schedules',
          tools: [
            { type: 'function', name: 'list_schedules', description: 'List', strict: false, parameters: { type: 'object' } },
            { type: 'function', name: 'exec_command', description: 'Namespaced exec', parameters: { type: 'object' } }
          ]
        },
        {
          type: 'namespace',
          name: longNamespace,
          tools: [
            { type: 'function', name: 'run_action_with_long_name', description: 'Long', parameters: { type: 'object' } }
          ]
        }
      ],
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          namespace: 'mcp__opencreator_schedule',
          name: 'list_schedules',
          arguments: '{}'
        },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          namespace: 'mcp__opencreator_schedule',
          output: '[]'
        }
      ],
      tool_choice: {
        type: 'function',
        namespace: 'mcp__opencreator_schedule',
        name: 'list_schedules'
      }
    });

    expect(result.rewritten).toBe(true);
    const tools = result.body.tools as Array<Record<string, unknown>>;
    expect(tools.every(tool => tool.type === 'function')).toBe(true);
    expect(tools).toHaveLength(4);

    const flatListName = tools[1]!.name as string;
    const flatCollisionName = tools[2]!.name as string;
    const flatLongName = tools[3]!.name as string;

    expect(flatListName).toBe('mcp__opencreator_schedule__list_schedules');
    expect(flatCollisionName).not.toBe('exec_command');
    expect(flatCollisionName).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(flatLongName).toMatch(/^[A-Za-z0-9_-]{1,64}$/);

    const inputItems = result.body.input as Array<Record<string, unknown>>;
    expect(inputItems[1]).toMatchObject({
      type: 'function_call',
      name: flatListName,
      call_id: 'call_1'
    });
    expect(inputItems[1]).not.toHaveProperty('namespace');
    expect(inputItems[2]).not.toHaveProperty('namespace');
    expect(result.body.tool_choice).toEqual({
      type: 'function',
      name: flatListName
    });

    expect(restoreResponsesNamespaceJson({
      id: 'resp_1',
      output: [{
        type: 'function_call',
        name: flatListName,
        call_id: 'call_1',
        arguments: '{}'
      }]
    }, result.flatToOriginal)).toEqual({
      id: 'resp_1',
      output: [{
        type: 'function_call',
        namespace: 'mcp__opencreator_schedule',
        name: 'list_schedules',
        call_id: 'call_1',
        arguments: '{}'
      }]
    });

    expect(restoreResponsesNamespaceEvent({
      type: 'response.output_item.done',
      output_index: 0,
      item: { type: 'function_call', name: flatCollisionName, arguments: '{}' }
    }, result.flatToOriginal)).toEqual({
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'function_call',
        namespace: 'mcp__opencreator_schedule',
        name: 'exec_command',
        arguments: '{}'
      }
    });
  });

  it('leaves plain function-only requests untouched', () => {
    const body = {
      model: 'lf/gpt-5.6-sol',
      tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }],
      input: []
    };
    const result = flattenResponsesNamespaceRequest(body);
    expect(result.rewritten).toBe(false);
    expect(result.flatToOriginal.size).toBe(0);
    expect(result.body).toEqual(body);
  });

  it('flattens allowed_tools tool_choice entries', () => {
    const result = flattenResponsesNamespaceRequest({
      tools: [{
        type: 'namespace',
        name: 'mcp__opencreator_tools',
        tools: [{ type: 'function', name: 'get_context', parameters: { type: 'object' } }]
      }],
      tool_choice: {
        type: 'allowed_tools',
        mode: 'auto',
        tools: [{ type: 'function', namespace: 'mcp__opencreator_tools', name: 'get_context' }]
      }
    });
    expect(result.body.tool_choice).toEqual({
      type: 'allowed_tools',
      mode: 'auto',
      tools: [{ type: 'function', name: 'mcp__opencreator_tools__get_context' }]
    });
  });
});

describe('Responses namespace proxy HTTP server', () => {
  it('flattens requests and restores SSE function_call events across split chunks', async () => {
    let seenAuth = '';
    let seenBody: Record<string, unknown> | undefined;
    const upstream = await startHttpServer((req, res) => {
      seenAuth = req.headers.authorization ?? '';
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        const toolName = (seenBody.tools as Array<{ name: string }>)[0]!.name;
        const fc = {
          id: 'fc_1',
          type: 'function_call',
          call_id: 'call_1',
          name: toolName,
          arguments: '{}',
          status: 'completed'
        };
        const stream = [
          `event: response.output_item.added\r\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { ...fc, status: 'in_progress', arguments: '' } })}\r\n\r\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: fc })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [fc] } })}\n\n`,
          'data: [DONE]\n\n'
        ].join('');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const midpoint = Math.floor(stream.length / 2);
        res.write(stream.slice(0, midpoint));
        setTimeout(() => res.end(stream.slice(midpoint)), 10);
      });
    });

    const proxy = createResponsesNamespaceProxy({
      resolveTarget: async () => ({ providerId: 'maas', baseUrl: `${upstream.origin}/v1` })
    });
    proxies.push(proxy);
    const baseUrl = await proxy.ensureStarted();

    const unauthorizedRes = await fetch(`${new URL(baseUrl).origin}/__oc_proxy/wrong-token/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    expect(unauthorizedRes.status).toBe(404);

    const response = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer proxy-test-key',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'lf/gpt-5.6-sol',
        stream: true,
        tools: [{
          type: 'namespace',
          name: 'mcp__opencreator_schedule',
          tools: [{ type: 'function', name: 'list_schedules', parameters: { type: 'object' } }]
        }],
        input: []
      })
    });

    expect(response.status).toBe(200);
    expect(seenAuth).toBe('Bearer proxy-test-key');
    expect((seenBody!.tools as Array<{ type: string; name: string }>)).toEqual([
      { type: 'function', name: 'mcp__opencreator_schedule__list_schedules', parameters: { type: 'object' } }
    ]);

    const text = await response.text();
    const jsonEvents = text
      .split(/\r?\n\r?\n/)
      .map(block => block.split(/\r?\n/).find(line => line.startsWith('data: '))?.slice(6))
      .filter((data): data is string => data !== undefined && data !== '[DONE]')
      .map(data => JSON.parse(data) as Record<string, unknown>);

    expect(jsonEvents[0]?.item).toMatchObject({
      type: 'function_call',
      namespace: 'mcp__opencreator_schedule',
      name: 'list_schedules'
    });
    expect(jsonEvents[1]?.item).toMatchObject({
      type: 'function_call',
      namespace: 'mcp__opencreator_schedule',
      name: 'list_schedules'
    });
    expect((jsonEvents[2]?.response as { output: Array<Record<string, unknown>> }).output[0]).toMatchObject({
      type: 'function_call',
      namespace: 'mcp__opencreator_schedule',
      name: 'list_schedules'
    });
    expect(text).toContain('data: [DONE]');
  });

  it('restores non-streaming JSON output and preserves upstream error responses', async () => {
    const upstream = await startHttpServer((req, res) => {
      if (req.url?.includes('error=1')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'UPSTREAM_BAD_REQUEST' } }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tools: Array<{ name: string }> };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'resp_json',
          output: [{ type: 'function_call', name: body.tools[0]!.name, call_id: 'c1', arguments: '{}' }]
        }));
      });
    });

    const proxy = createResponsesNamespaceProxy({
      resolveTarget: async () => ({ providerId: 'maas', baseUrl: `${upstream.origin}/v1` })
    });
    proxies.push(proxy);
    const baseUrl = await proxy.ensureStarted();

    const okRes = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tools: [{
          type: 'namespace',
          name: 'mcp__opencreator_tools',
          tools: [{ type: 'function', name: 'get_context', parameters: { type: 'object' } }]
        }]
      })
    });
    expect(okRes.status).toBe(200);
    await expect(okRes.json()).resolves.toMatchObject({
      output: [{ type: 'function_call', namespace: 'mcp__opencreator_tools', name: 'get_context' }]
    });

    const errRes = await fetch(`${baseUrl}/responses?error=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    expect(errRes.status).toBe(400);
    await expect(errRes.json()).resolves.toEqual({ error: { code: 'UPSTREAM_BAD_REQUEST' } });
  });

  it('uses redirect: manual, preserves target query params, returns 413 for >20 MiB, and guards malformed URLs/throwing resolveTarget', async () => {
    const seenCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const proxy = createResponsesNamespaceProxy({
      resolveTarget: async () => ({ providerId: 'a.b', baseUrl: 'https://azure.example.test/openai?api-version=2025-04-01' }),
      fetchImpl: async (input, init) => {
        seenCalls.push({ url: String(input), redirect: init?.redirect });
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:1/internal' }
        });
      }
    });
    proxies.push(proxy);
    const prevUpper = process.env.NO_PROXY;
    const prevLower = process.env.no_proxy;
    process.env.NO_PROXY = '';
    process.env.no_proxy = 'corp.internal';
    try {
      const override = await proxy.getOverrideForTarget({
        providerId: 'a.b',
        baseUrl: 'https://azure.example.test/openai?api-version=2025-04-01'
      });
      expect(override?.overrides[0]).toMatch(/^model_providers\."a\.b"\.base_url="http:\/\/127\.0\.0\.1:\d+\/__oc_proxy\/[a-f0-9]+"$/);
      expect(override?.env.NO_PROXY).toContain('corp.internal');
      expect(override?.env.no_proxy).toContain('corp.internal');
      expect(override?.env.NO_PROXY).toContain('127.0.0.1');
    } finally {
      if (prevUpper === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevUpper;
      if (prevLower === undefined) delete process.env.no_proxy;
      else process.env.no_proxy = prevLower;
    }

    const baseUrl = await proxy.ensureStarted();
    const redirectRes = await fetch(`${baseUrl}/responses?stream=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      redirect: 'manual'
    });
    expect(redirectRes.status).toBe(302);
    expect(seenCalls[0]?.redirect).toBe('manual');
    const forwardedUrl = new URL(seenCalls[0]!.url);
    expect(forwardedUrl.pathname).toBe('/openai/responses');
    expect(forwardedUrl.searchParams.get('api-version')).toBe('2025-04-01');
    expect(forwardedUrl.searchParams.get('stream')).toBe('true');

    const oversized = Buffer.alloc(20 * 1024 * 1024 + 1, 0x61);
    const tooLargeRes = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: oversized
    });
    expect(tooLargeRes.status).toBe(413);

    const throwingProxy = createResponsesNamespaceProxy({
      resolveTarget: async () => {
        throw new Error('target lookup failed');
      }
    });
    proxies.push(throwingProxy);
    const throwingBase = await throwingProxy.ensureStarted();
    const resolveFailRes = await fetch(`${throwingBase}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    expect(resolveFailRes.status).toBe(502);

    const malformedStatus = await new Promise<number>((resolve, reject) => {
      const target = new URL(baseUrl);
      const req = httpRequest({
        host: target.hostname,
        port: target.port,
        method: 'POST',
        path: 'http://[invalid'
      }, res => {
        res.resume();
        res.once('end', () => resolve(res.statusCode ?? 0));
      });
      req.once('error', reject);
      req.end();
    });
    expect(malformedStatus).toBe(400);

    const chunkedStatus = await new Promise<number>((resolve, reject) => {
      const target = new URL(`${baseUrl}/responses`);
      const req = httpRequest({
        host: target.hostname,
        port: target.port,
        method: 'POST',
        path: target.pathname,
        headers: {
          'content-type': 'application/json',
          'transfer-encoding': 'chunked'
        }
      }, res => {
        res.resume();
        res.once('end', () => resolve(res.statusCode ?? 0));
      });
      req.once('error', error => {
        if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') return;
        reject(error);
      });
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      for (let i = 0; i < 21; i += 1) {
        req.write(chunk);
      }
      req.end();
    });
    expect(chunkedStatus).toBe(413);
  });

  it('rejects partial-body aborts, cancels passthrough streams on premature close, and handles SSE backpressure', async () => {
    let upstreamCancelled = false;
    let passthroughCalls = 0;
    const proxy = createResponsesNamespaceProxy({
      resolveTarget: async () => ({ providerId: 'maas', baseUrl: 'https://maas.example.test/v1' }),
      fetchImpl: async () => {
        passthroughCalls += 1;
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('chunk-1'));
          },
          cancel() {
            upstreamCancelled = true;
          }
        }), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' }
        });
      }
    });
    proxies.push(proxy);
    const baseUrl = await proxy.ensureStarted();
    const target = new URL(`${baseUrl}/responses`);

    await new Promise<void>(resolve => {
      const req = httpRequest({
        host: target.hostname,
        port: target.port,
        method: 'POST',
        path: target.pathname,
        headers: { 'content-length': '1024' }
      });
      req.on('error', () => undefined);
      req.write('partial-16-bytes');
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 20);
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(passthroughCalls).toBe(0);
    // Proxy must stay responsive after premature partial-body disconnect.
    const abortCtrl = new AbortController();
    const passthroughRes = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: abortCtrl.signal
    });
    const passthroughReader = passthroughRes.body!.getReader();
    await passthroughReader.read();
    abortCtrl.abort();
    await passthroughReader.cancel().catch(() => undefined);
    await expect.poll(() => upstreamCancelled, { timeout: 2000 }).toBe(true);

    let sseFinished = false;
    const largePayload = 'x'.repeat(256 * 1024);
    const sseProxy = createResponsesNamespaceProxy({
      resolveTarget: async () => ({ providerId: 'maas', baseUrl: 'https://maas.example.test/v1' }),
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          for (let i = 0; i < 6; i += 1) {
            controller.enqueue(new TextEncoder().encode(
              `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: largePayload })}\n\n`
            ));
          }
          controller.close();
          sseFinished = true;
        }
      }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      })
    });
    proxies.push(sseProxy);
    const sseBase = await sseProxy.ensureStarted();
    const sseText = await (await fetch(`${sseBase}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tools: [{
          type: 'namespace',
          name: 'mcp__s',
          tools: [{ type: 'function', name: 'f', parameters: { type: 'object' } }]
        }]
      })
    })).text();
    expect(sseFinished).toBe(true);
    expect(sseText.match(/response\.output_text\.delta/g)?.length).toBeGreaterThanOrEqual(6);

    const fakeReq = Object.assign(new EventEmitter(), {
      headers: { 'content-length': '1024' },
      complete: false,
      pause: vi.fn(),
      off(event: string, listener: (...args: unknown[]) => void) {
        return EventEmitter.prototype.off.call(this, event, listener);
      }
    });
    const bodyPromise = readRequestBody(fakeReq as unknown as IncomingMessage);
    fakeReq.emit('data', Buffer.from('partial-16-bytes'));
    fakeReq.emit('close');
    await expect(bodyPromise).rejects.toThrow('Client aborted request body');
    expect(fakeReq.listenerCount('data')).toBe(0);
    expect(fakeReq.listenerCount('end')).toBe(0);
    expect(fakeReq.listenerCount('error')).toBe(0);
    expect(fakeReq.listenerCount('aborted')).toBe(0);
    expect(fakeReq.listenerCount('close')).toBe(0);
  });

  it('cancels upstream SSE reader on client abort and closes cleanly when closed during startup', async () => {
    let readerCancelled = false;
    const proxy = createResponsesNamespaceProxy({
      resolveTarget: async () => ({ providerId: 'maas', baseUrl: 'https://maas.example.test/v1' }),
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: response.created\ndata: {"type":"response.created","response":{"id":"r1","output":[]}}\n\n'));
        },
        cancel() {
          readerCancelled = true;
        }
      }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      })
    });
    proxies.push(proxy);
    const baseUrl = await proxy.ensureStarted();
    const abortController = new AbortController();
    const res = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tools: [{
          type: 'namespace',
          name: 'mcp__s',
          tools: [{ type: 'function', name: 'f', parameters: { type: 'object' } }]
        }]
      }),
      signal: abortController.signal
    });
    const reader = res.body!.getReader();
    await reader.read();
    abortController.abort();
    await reader.cancel().catch(() => undefined);
    await expect.poll(() => readerCancelled, { timeout: 2000 }).toBe(true);

    const racingProxy = createResponsesNamespaceProxy({
      resolveTarget: async () => undefined
    });
    const startPromise = racingProxy.ensureStarted();
    await racingProxy.close();
    await expect(startPromise).rejects.toThrow();
  });

  it('builds config override args and stops prepareHost if manager closes during resolveConfigOverrides', async () => {
    expect(buildCodexAppServerArgs({
      profile: 'default',
      configOverrides: ['model_providers.maas.base_url="http://127.0.0.1:9999/__oc_proxy/abc"']
    })).toEqual([
      '-c',
      'model_providers.maas.base_url="http://127.0.0.1:9999/__oc_proxy/abc"',
      'app-server',
      '--stdio'
    ]);

    let releaseOverride!: () => void;
    const overrideStarted = new Promise<void>(resolve => {
      releaseOverride = resolve;
    });
    let resolvePending!: () => void;
    const createHost = vi.fn(() => ({} as CodexAppServerHost));
    const manager = createAppServerRuntimeManager({
      codexBin: 'codex',
      codexHome: '/tmp/fake-codex-home',
      createHost,
      resolveConfigOverrides: async () => {
        releaseOverride();
        await new Promise<void>(resolve => {
          resolvePending = resolve;
        });
        return { overrides: ['openai_base_url="http://127.0.0.1:1/p"'] };
      }
    });
    const execution = manager.acquireScope({ kind: 'project', id: 'p1' }).startTurn({
      scope: { kind: 'project', id: 'p1' },
      runId: 'r1',
      thread: { id: 't1', projectId: 'p1', title: 't', status: 'active', createdAt: '', updatedAt: '', codexThreadId: null } as never,
      profile: 'default',
      cwd: '/tmp',
      prompt: 'hi',
      sandbox: 'read-only'
    } as never);
    await overrideStarted;
    const closePromise = manager.close();
    resolvePending();
    await expect(execution.result).rejects.toThrow();
    await closePromise;
    expect(createHost).not.toHaveBeenCalled();
  });
});

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ origin: string; close(): Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
  const wrapped = {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  };
  servers.push(wrapped);
  return wrapped;
}
