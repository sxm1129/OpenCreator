import { createDefaultCreatorServicesConfig } from '@opencreator/protocol';
import Fastify, { type FastifyInstance } from 'fastify';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerVideoGenerationRoutes } from '../../src/api/routes.video-generation.js';
import type { CreatorServicesConfigStore } from '../../src/creator-services/config-store.js';
import { createVideoGenerationService } from '../../src/video-generation/service.js';

describe('video generation API', () => {
  let server: FastifyInstance;
  let dataDir: string;

  beforeEach(async () => {
    server = Fastify({ logger: false });
    dataDir = await mkdtemp(join(tmpdir(), 'opencreator-video-generation-'));
  });

  afterEach(async () => {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('returns provider HTTP facts without exposing arbitrary response text', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.seedance.apiKey = 'sk-video-test';
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'quota_exceeded', message: 'token=private' }
    }), { status: 429 }));
    await registerVideoGenerationRoutes(server, createVideoGenerationService({
      dataDir, configStore: createConfigStore(config), fetchImpl: fetchImpl as typeof fetch
    }));

    const response = await server.inject({
      method: 'POST', url: '/video-generation/results',
      payload: { prompt: 'A portrait', provider: 'seedance', size: '1280x720', duration: 5 }
    });
    expect(response.json().error).toMatchObject({
      code: 'VIDEO_GENERATION_UPSTREAM_ERROR',
      publicFacts: { kind: 'rate-limited', provider: 'seedance', httpStatus: 429, upstreamCode: 'quota_exceeded' }
    });
    expect(response.body).not.toContain('private');
  });

  it('keeps only a safe upstream code from an asynchronous failed job', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.seedance.apiKey = 'sk-video-test';
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      id: 'remote_failed', status: 'failed',
      error: { code: 'CONTENT_REJECTED', message: 'api_key=private' }
    }), { status: 200 }));
    await registerVideoGenerationRoutes(server, createVideoGenerationService({
      dataDir, configStore: createConfigStore(config), fetchImpl: fetchImpl as typeof fetch,
      createId: () => 'video_failed_1234'
    }));
    const response = await server.inject({
      method: 'POST', url: '/video-generation/results',
      payload: { prompt: 'A portrait', provider: 'seedance', size: '1280x720', duration: 5 }
    });
    expect(response.json().result.error).toContain('CONTENT_REJECTED');
    expect(response.body).not.toContain('private');
  });

  it('creates, refreshes, stores, and serves an asynchronous video job', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.seedance.apiKey = 'sk-video-test';
    config.video.seedance.baseUrl = 'https://video.example.test/api/v3';
    const video = Buffer.from('test-video-content');
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      if (value === 'https://video.example.test/api/v3/contents/generations/tasks' && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'video_remote_123', status: 'queued', progress: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (value === 'https://video.example.test/api/v3/contents/generations/tasks/video_remote_123') {
        return new Response(JSON.stringify({
          id: 'video_remote_123',
          status: 'completed',
          progress: 100,
          content: { video_url: 'https://cdn.example.test/video.mp4' }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (value === 'https://cdn.example.test/video.mp4') {
        return new Response(video, { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }
      return new Response('not found', { status: 404 });
    });
    await registerVideoGenerationRoutes(server, createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: fetchImpl as typeof fetch,
      createId: () => 'video_result_1234',
      now: () => new Date('2026-08-20T00:00:00.000Z')
    }));

    const created = await server.inject({
      method: 'POST',
      url: '/video-generation/results',
      payload: {
        prompt: 'A cinematic city reveal',
        provider: 'seedance',
        model: 'doubao-seedance-2-0-260128',
        size: '1280x720',
        duration: 5
      }
    });
    expect(created.statusCode).toBe(202);
    expect(created.json().result).toMatchObject({
      id: 'video_result_1234',
      provider: 'seedance',
      model: 'doubao-seedance-2-0-260128',
      status: 'queued',
      videoSize: '1280x720',
      duration: 5
    });
    const createRequest = fetchImpl.mock.calls[0]?.[1];
    expect(JSON.parse(String(createRequest?.body))).toMatchObject({
      model: 'doubao-seedance-2-0-260128',
      content: [{ type: 'text', text: 'A cinematic city reveal' }],
      ratio: '16:9',
      duration: 5
    });

    const refreshed = await server.inject({
      method: 'GET',
      url: '/video-generation/results/video_result_1234'
    });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().result).toMatchObject({
      status: 'completed',
      progress: 100,
      mime: 'video/mp4',
      size: video.length
    });
    expect(refreshed.json().result.phase).toBeUndefined();
    expect((await readdir(join(dataDir, 'video-generation', 'video_result_1234'))).sort())
      .toEqual(['result.json', 'video.mp4']);

    const content = await server.inject({
      method: 'GET',
      url: '/video-generation/results/video_result_1234/content'
    });
    expect(content.statusCode).toBe(200);
    expect(content.headers['content-type']).toContain('video/mp4');
    expect(content.rawPayload).toEqual(video);
  });

  it('creates and refreshes a Kling text-to-video task with JWT authentication', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.kling.accessKey = 'kling-access';
    config.video.kling.secretKey = 'kling-secret';
    config.video.kling.baseUrl = 'https://kling.example.test';
    const video = Buffer.from('kling-video');
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      if (value === 'https://kling.example.test/v1/videos/text2video' && init?.method === 'POST') {
        return new Response(JSON.stringify({ data: { task_id: 'kling_video_task', task_status: 'submitted' } }), { status: 200 });
      }
      if (value === 'https://kling.example.test/v1/videos/text2video/kling_video_task') {
        return new Response(JSON.stringify({
          data: {
            task_id: 'kling_video_task',
            task_status: 'succeed',
            task_result: { videos: [{ url: 'https://cdn.example.test/kling.mp4' }] }
          }
        }), { status: 200 });
      }
      if (value === 'https://cdn.example.test/kling.mp4') return new Response(video, { status: 200 });
      return new Response('not found', { status: 404 });
    });
    await registerVideoGenerationRoutes(server, createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: fetchImpl as typeof fetch,
      createId: () => 'kling_video_result'
    }));

    const created = await server.inject({
      method: 'POST',
      url: '/video-generation/results',
      payload: { prompt: 'A runner in the rain', provider: 'kling', size: '720x1280', duration: 10 }
    });
    expect(created.statusCode).toBe(202);
    expect(created.json().result).toMatchObject({ provider: 'kling', status: 'queued', duration: 10 });
    expect((fetchImpl.mock.calls[0]?.[1]?.headers as Record<string, string>).Authorization).toMatch(/^Bearer /);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({
      model_name: 'kling-v2-1-master',
      aspect_ratio: '9:16',
      duration: '10'
    });

    const refreshed = await server.inject({ method: 'GET', url: '/video-generation/results/kling_video_result' });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().result).toMatchObject({ status: 'completed', size: video.length });
  });

  it('migrates an existing Google Veo configuration and draft to an Omni interaction', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.veo.apiKey = 'google-test';
    config.video.veo.baseUrl = 'https://gemini.example.test/v1beta';
    config.video.veo.model = 'veo-3.1-generate-preview';
    const video = Buffer.from('omni-video');
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      if (value === 'https://gemini.example.test/v1beta/interactions' && init?.method === 'POST') {
        return Response.json({ id: 'v1_omni-task', status: 'in_progress' });
      }
      if (value === 'https://gemini.example.test/v1beta/interactions/v1_omni-task' && init?.method === 'GET') {
        return Response.json({
          id: 'v1_omni-task', status: 'completed',
          steps: [
            { type: 'user_input', content: [{ type: 'video', mime_type: 'video/mp4', data: 'd3Jvbmc=' }] },
            { type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: video.toString('base64') }] }
          ]
        });
      }
      return new Response('not found', { status: 404 });
    });
    const service = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: fetchImpl as typeof fetch,
      createId: () => 'veo_video_result_1'
    });
    await registerVideoGenerationRoutes(server, service);

    const created = await server.inject({
      method: 'POST',
      url: '/video-generation/results',
      payload: { prompt: 'Clouds moving over mountains', provider: 'veo', model: 'veo-3.1-generate-preview', size: '1280x720', duration: 8 }
    });
    expect(created.statusCode).toBe(202);
    expect(created.json().result).toMatchObject({ provider: 'veo', model: 'gemini-omni-1.2-flash', status: 'in_progress', duration: 8 });
    expect(created.json().result).toMatchObject({
      progress: 0,
      progressKnown: false
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'gemini-omni-1.2-flash', input: 'Clouds moving over mountains', background: true,
      response_format: { type: 'video', aspect_ratio: '16:9', resolution: '720p', duration: '8s' }
    });

    const refreshed = await server.inject({ method: 'GET', url: '/video-generation/results/veo_video_result_1' });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().result).toMatchObject({ status: 'completed', size: video.length });
    expect((await service.read('veo_video_result_1')).content).toEqual(video);
    expect(fetchImpl.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
    expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get('x-goog-api-key')).toBe('google-test');
  });

  it('keeps completed direct Veo videos readable without polling retired Veo jobs', async () => {
    const config = createDefaultCreatorServicesConfig();
    const fetchImpl = vi.fn<typeof fetch>();
    const service = createVideoGenerationService({ dataDir, configStore: createConfigStore(config), fetchImpl });
    const video = Buffer.from('old-veo-video');
    const timestamp = '2026-10-20T12:00:00.000Z';
    for (const status of ['completed', 'in_progress'] as const) {
      const id = `legacy_veo_${status}`;
      const dir = join(dataDir, 'video-generation', id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'result.json'), JSON.stringify({ upstreamId: 'models/veo/operations/legacy', result: {
        id, prompt: 'Coast road', provider: 'veo', model: 'veo-3.1-generate-preview', videoSize: '1024x1024', duration: 8,
        status, progress: status === 'completed' ? 100 : 0, createdAt: timestamp, updatedAt: timestamp,
        ...(status === 'completed' ? { fileName: 'original.mp4', mime: 'video/mp4', size: video.length } : {})
      } }));
      if (status === 'completed') await writeFile(join(dir, 'video.mp4'), video);
    }
    await expect(service.refresh('legacy_veo_completed')).resolves.toMatchObject({ status: 'completed', model: 'veo-3.1-generate-preview' });
    expect((await service.read('legacy_veo_completed')).content).toEqual(video);
    await expect(service.refresh('legacy_veo_in_progress')).resolves.toMatchObject({ status: 'failed',
      publicFacts: { kind: 'provider-failed', provider: 'veo', upstreamCode: 'model_retired' } });
    expect((await service.get('legacy_veo_in_progress')).status).toBe('failed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['a different interaction', () => Response.json({ id: 'v1_other_job', status: 'in_progress' })],
    ['invalid video Base64', () => Response.json({ id: 'v1_omni_job', status: 'completed', steps: [
      { type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: '!!!!' }] }
    ] })],
    ['oversized JSON', () => new Response(new ReadableStream({ start(controller) {
      const chunk = new Uint8Array(1024 * 1024);
      for (let index = 0; index < 65; index++) controller.enqueue(chunk);
      controller.close();
    } }))]
  ] as const)('rejects an Omni polling response with %s', async (_name, response) => {
    const config = createDefaultCreatorServicesConfig();
    config.video.veo.apiKey = 'google-test';
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ id: 'v1_omni_job', status: 'in_progress' })).mockImplementationOnce(async () => response());
    const service = createVideoGenerationService({ dataDir, configStore: createConfigStore(config), fetchImpl });
    const request = { prompt: 'Coast road', provider: 'veo', size: '1280x720', duration: 8 } as const;
    await expect(service.create({ ...request, size: '1024x1024' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fetchImpl).not.toHaveBeenCalled();
    const result = await service.create(request);
    await expect(service.refresh(result.id)).rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR' });
    expect((await service.get(result.id)).status).toBe('in_progress');
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
  });

  it('maps an optional reference image to Seedance, Kling, and Omni image-to-video requests', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.seedance.apiKey = 'seedance-test';
    config.video.seedance.baseUrl = 'https://seedance.example.test/api/v3';
    config.video.kling.accessKey = 'kling-access';
    config.video.kling.secretKey = 'kling-secret';
    config.video.kling.baseUrl = 'https://kling.example.test';
    config.video.veo.apiKey = 'veo-test';
    config.video.veo.baseUrl = 'https://veo.example.test/v1beta';
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      const value = String(url);
      if (value.includes('seedance.example.test')) {
        return new Response(JSON.stringify({ id: 'seedance-image-job', status: 'queued' }));
      }
      if (value.includes('kling.example.test')) {
        return new Response(JSON.stringify({
          data: { task_id: 'kling-image-job', task_status: 'submitted' }
        }));
      }
      return Response.json({ id: 'v1_omni-image-job', status: 'in_progress' });
    });
    const ids = ['seedance_image_result', 'kling_image_result', 'veo_image_result'];
    const service = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: fetchImpl as typeof fetch,
      createId: () => ids.shift()!
    });
    const referenceImage = {
      mime: 'image/png' as const,
      data: Buffer.from('reference-image').toString('base64')
    };

    await service.create({
      prompt: 'Coast road',
      provider: 'seedance',
      size: '1280x720',
      duration: 5,
      referenceImage
    });
    await service.create({
      prompt: 'Coast road',
      provider: 'kling',
      size: '1280x720',
      duration: 5,
      referenceImage
    });
    await service.create({
      prompt: 'Coast road',
      provider: 'veo',
      size: '1280x720',
      duration: 8,
      referenceImage
    });

    expect(String(fetchImpl.mock.calls[1]?.[0])).toContain('/v1/videos/image2video');
    const seedanceBody = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
    expect(seedanceBody).not.toHaveProperty('ratio');
    expect(seedanceBody.content[1]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${referenceImage.data}` }
    });
    const klingBody = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body));
    expect(klingBody.image).toBe(referenceImage.data);
    const omniBody = JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body));
    expect(omniBody.input).toEqual([
      { type: 'image', data: referenceImage.data, mime_type: 'image/png' },
      { type: 'text', text: 'Coast road' }
    ]);
  });

  it('validates requests and requires video service configuration', async () => {
    const config = createDefaultCreatorServicesConfig();
    await registerVideoGenerationRoutes(server, createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: vi.fn() as typeof fetch
    }));

    const invalid = await server.inject({
      method: 'POST',
      url: '/video-generation/results',
      payload: { prompt: '', provider: 'unknown', size: 'unknown', duration: 3 }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('VALIDATION_FAILED');

    const invalidReference = await server.inject({
      method: 'POST',
      url: '/video-generation/results',
      payload: {
        prompt: 'A real prompt',
        provider: 'seedance',
        size: '1280x720',
        duration: 5,
        referenceImage: { mime: 'image/gif', data: 'R0lGODlh' }
      }
    });
    expect(invalidReference.statusCode).toBe(400);
    expect(invalidReference.json().error.code).toBe('VALIDATION_FAILED');

    const missingConfig = await server.inject({
      method: 'POST',
      url: '/video-generation/results',
      payload: { prompt: 'A real prompt', provider: 'seedance', size: '1280x720', duration: 5 }
    });
    expect(missingConfig.statusCode).toBe(409);
    expect(missingConfig.json().error.code).toBe('VIDEO_GENERATION_CONFIG_REQUIRED');
  });

  it('runs the AIAP 3-step video flow with preflight quote, Idempotency-Key, and cross-origin redirect stripping', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.aiap.apiKey = 'aiap-test-key';
    config.video.aiap.baseUrl = 'https://aiap.example.test/v1';
    const video = Buffer.from('aiap-generated-video');
    const seenAuthHeaders: Array<{ url: string; auth: string | null; redirect?: RequestRedirect }> = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push({ url: value, auth: headers.get('authorization'), redirect: init?.redirect });
      if (value === 'https://aiap.example.test/v1/video/generations/preflight' && init?.method === 'POST') {
        return Response.json({
          request_id: 'preflight-req-1',
          data: {
            quote_id: 'quote-123',
            expires_at: '2026-08-20T00:01:00.000Z',
            estimated_cost_amount: '1.925',
            currency: 'CNY'
          }
        });
      }
      if (value === 'https://aiap.example.test/v1/video/generations' && init?.method === 'POST') {
        return Response.json({ job_id: 'aiap_job_456', status: 'queued' }, { status: 201 });
      }
      if (value === 'https://aiap.example.test/v1/video/jobs/aiap_job_456' && init?.method === 'GET') {
        return Response.json({ id: 'aiap_job_456', status: 'succeeded' });
      }
      if (value === 'https://aiap.example.test/v1/video/jobs/aiap_job_456/result' && init?.method === 'GET') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://cdn.example.test/signed/aiap.mp4?sig=ok' }
        });
      }
      if (value === 'https://cdn.example.test/signed/aiap.mp4?sig=ok' && init?.method === 'GET') {
        return new Response(video, { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }
      return new Response('not found', { status: 404 });
    });
    const service = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: fetchImpl as typeof fetch,
      createId: () => 'aiap_video_result_1',
      now: () => new Date('2026-08-20T00:00:00.000Z')
    });
    await registerVideoGenerationRoutes(server, service);

    const created = await server.inject({
      method: 'POST',
      url: '/video-generation/results',
      payload: {
        prompt: 'A quiet lantern street at dusk',
        provider: 'aiap',
        model: 'lf/minimax-h3-highspeed',
        size: '1280x720',
        duration: 5
      }
    });
    expect(created.statusCode).toBe(202);
    expect(created.json().result).toMatchObject({
      id: 'aiap_video_result_1',
      provider: 'aiap',
      model: 'lf/minimax-h3-highspeed',
      status: 'queued',
      duration: 5
    });

    const preflightBody = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
    const submitHeaders = new Headers(fetchImpl.mock.calls[1]?.[1]?.headers);
    const submitBody = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body));
    expect(preflightBody).toEqual({
      model: 'lf/minimax-h3-highspeed',
      prompt: 'A quiet lantern street at dusk',
      resolution: '720p',
      ratio: '16:9',
      duration: 5
    });
    expect(submitHeaders.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/i);
    expect(submitBody).toEqual({
      ...preflightBody,
      quote_id: 'quote-123'
    });

    const refreshed = await server.inject({
      method: 'GET',
      url: '/video-generation/results/aiap_video_result_1'
    });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().result).toMatchObject({
      status: 'completed',
      progress: 100,
      mime: 'video/mp4',
      size: video.length
    });
    expect(refreshed.json().result.phase).toBeUndefined();
    expect((await readdir(join(dataDir, 'video-generation', 'aiap_video_result_1'))).sort())
      .toEqual(['result.json', 'video.mp4']);
    expect((await service.read('aiap_video_result_1')).content).toEqual(video);
    expect(seenAuthHeaders.every(entry => entry.redirect === 'manual')).toBe(true);
    expect(seenAuthHeaders.filter(entry => entry.url.startsWith('https://aiap.example.test/')).every(entry => entry.auth === 'Bearer aiap-test-key')).toBe(true);
    expect(seenAuthHeaders.filter(entry => entry.url.startsWith('https://cdn.example.test/')).every(entry => entry.auth === null)).toBe(true);
  });

  it('persists AIAP Idempotency-Key before submit so unknown outcomes replay with the same key and inline download failures keep the paid job', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.aiap.apiKey = 'aiap-test-key';
    config.video.aiap.baseUrl = 'https://aiap.example.test/v1';
    const seenKeys: string[] = [];
    let submitAttempts = 0;
    const video = Buffer.from('recovered-aiap-video');
    let downloadAttempts = 0;
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      if (value.endsWith('/preflight')) {
        return Response.json({
          data: { quote_id: 'quote-replay-1', expires_at: '2026-08-20T00:01:00.000Z', estimated_cost_amount: '1.925', currency: 'CNY' }
        });
      }
      if (value.endsWith('/video/generations') && init?.method === 'POST') {
        submitAttempts += 1;
        seenKeys.push(new Headers(init.headers).get('idempotency-key') ?? '');
        if (submitAttempts === 1) {
          return new Response('bad gateway', { status: 502 });
        }
        return Response.json({ job_id: 'aiap_recovered_1', status: 'succeeded' }, { status: 201 });
      }
      if (value.endsWith('/video/jobs/aiap_recovered_1') && init?.method === 'GET') {
        return Response.json({ id: 'aiap_recovered_1', status: 'succeeded' });
      }
      if (value.endsWith('/video/jobs/aiap_recovered_1/result') && init?.method === 'GET') {
        downloadAttempts += 1;
        if (downloadAttempts === 1) return new Response('transient error', { status: 503 });
        return new Response(video, { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }
      return new Response('not found', { status: 404 });
    });
    const pendingIds: string[] = [];
    const service = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: fetchImpl as typeof fetch,
      createId: () => 'aiap_replay_result_1',
      now: () => new Date('2026-08-20T00:00:00.000Z')
    });

    await expect(service.create({
      prompt: 'Ambiguous submit',
      provider: 'aiap',
      size: '1280x720',
      duration: 5
    }, { onPending: id => pendingIds.push(id) })).rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR' });
    expect(pendingIds).toEqual(['aiap_replay_result_1']);
    expect((await service.get('aiap_replay_result_1'))).toMatchObject({ status: 'queued', phase: 'reconciling' });

    // Second call replays same Idempotency-Key; inline succeeded fails first download without deleting the job
    await expect(service.refresh('aiap_replay_result_1')).rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR' });
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect((await service.get('aiap_replay_result_1'))).toMatchObject({ status: 'in_progress', phase: 'downloading' });

    // Third call polls and completes download without issuing another submit POST
    const completed = await service.refresh('aiap_replay_result_1');
    expect(completed).toMatchObject({ status: 'completed', size: video.length });
    expect(submitAttempts).toBe(2);
    expect((await service.read('aiap_replay_result_1')).content).toEqual(video);

    // Definite quote rejection persists failed status with publicFacts instead of deleting the onPending handle
    const rejectFetch = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/preflight')) {
        return Response.json({ data: { quote_id: 'q-409', expires_at: '2026-08-20T00:01:00.000Z' } });
      }
      return Response.json({ error: { code: 'VIDEO_QUOTE_CHANGED', message: 'Quote changed' } }, { status: 409 });
    });
    const rejectService = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: rejectFetch as typeof fetch,
      createId: () => 'aiap_reject_result_1',
      now: () => new Date('2026-08-20T00:00:00.000Z')
    });
    await expect(rejectService.create({ prompt: 'Rejected', provider: 'aiap', size: '1280x720', duration: 5 }))
      .rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR' });
    await expect(rejectService.get('aiap_reject_result_1'))
      .resolves.toMatchObject({ status: 'failed', publicFacts: { httpStatus: 409, upstreamCode: 'VIDEO_QUOTE_CHANGED' } });

    // Ambiguous 408 and non-quote 409 (e.g. idempotency conflict) keep reconciling state and idempotencyKey
    for (const [caseId, status, code] of [
      ['aiap_ambig_408_1', 408, 'REQUEST_TIMEOUT'],
      ['aiap_ambig_409_1', 409, 'REQUEST_IN_PROGRESS']
    ] as const) {
      const ambigFetch = vi.fn(async (url: RequestInfo | URL) => {
        if (String(url).endsWith('/preflight')) {
          return Response.json({ data: { quote_id: `q-${status}`, expires_at: '2026-08-20T00:01:00.000Z' } });
        }
        return Response.json({ error: { code, message: 'Still pending' } }, { status });
      });
      const ambigService = createVideoGenerationService({
        dataDir,
        configStore: createConfigStore(config),
        fetchImpl: ambigFetch as typeof fetch,
        createId: () => caseId,
        now: () => new Date('2026-08-20T00:00:00.000Z')
      });
      await expect(ambigService.create({ prompt: 'Ambiguous HTTP', provider: 'aiap', size: '1280x720', duration: 5 }))
        .rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR' });
      await expect(ambigService.get(caseId))
        .resolves.toMatchObject({ status: 'queued', phase: 'reconciling', publicFacts: { httpStatus: status, upstreamCode: code } });
    }
  });

  it.each([
    ['cross-origin bounce-back strips Authorization permanently', [
      new Response(null, { status: 302, headers: { Location: 'https://cdn.example.test/hop1' } }),
      new Response(null, { status: 302, headers: { Location: 'https://aiap.example.test/v1/private-endpoint' } }),
      new Response(Buffer.from('ok'), { status: 200, headers: { 'Content-Type': 'video/mp4' } })
    ], true, undefined, undefined],
    ['HTTPS to HTTP downgrade is rejected', [
      new Response(null, { status: 302, headers: { Location: 'http://cdn.example.test/insecure.mp4' } })
    ], false, /insecure redirect/i, 'http://cdn.example.test/insecure.mp4'],
    ['too many redirects are rejected', [
      new Response(null, { status: 302, headers: { Location: 'https://cdn.example.test/r1' } }),
      new Response(null, { status: 302, headers: { Location: 'https://cdn.example.test/r2' } }),
      new Response(null, { status: 302, headers: { Location: 'https://cdn.example.test/r3' } }),
      new Response(null, { status: 302, headers: { Location: 'https://cdn.example.test/r4' } })
    ], false, /Too many video download redirects/i, 'https://cdn.example.test/r4'],
    ['missing Location header is rejected', [
      new Response(null, { status: 302 })
    ], false, /invalid redirect/i, undefined]
  ] as const)('handles AIAP redirect security case: %s', async (_name, resultResponses, shouldSucceed, expectedMessage, forbiddenUrl) => {
    const config = createDefaultCreatorServicesConfig();
    config.video.aiap.apiKey = 'aiap-test-key';
    config.video.aiap.baseUrl = 'https://aiap.example.test/v1';
    const queue = [...resultResponses];
    const authLog: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      authLog.push({ url: value, auth: new Headers(init?.headers).get('authorization') });
      if (value.endsWith('/preflight')) return Response.json({ data: { quote_id: 'q1', expires_at: '2026-08-20T00:01:00.000Z' } });
      if (value.endsWith('/video/generations')) return Response.json({ job_id: 'aiap_redir_1', status: 'queued' }, { status: 201 });
      if (value.endsWith('/video/jobs/aiap_redir_1')) return Response.json({ id: 'aiap_redir_1', status: 'succeeded' });
      return queue.shift() ?? new Response('unexpected', { status: 500 });
    });
    const service = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: fetchImpl as typeof fetch,
      createId: () => `aiap_r_${Math.random().toString(36).slice(2, 10)}`,
      now: () => new Date('2026-08-20T00:00:00.000Z')
    });
    const created = await service.create({ prompt: 'Redirect check', provider: 'aiap', size: '1280x720', duration: 5 });
    if (shouldSucceed) {
      const done = await service.refresh(created.id);
      expect(done.status).toBe('completed');
      expect(authLog.find(entry => entry.url.endsWith('/private-endpoint'))?.auth).toBeNull();
    } else {
      await expect(service.refresh(created.id)).rejects.toMatchObject({
        code: 'VIDEO_GENERATION_UPSTREAM_ERROR',
        message: expect.stringMatching(expectedMessage!)
      });
      if (forbiddenUrl !== undefined) {
        expect(authLog.some(entry => entry.url === forbiddenUrl)).toBe(false);
      }
    }
  });

  it('rejects missing/expired AIAP quotes, invalid job IDs, reference images, and merges diagnosis without losing error.code', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.aiap.apiKey = 'aiap-test-key';
    config.video.aiap.baseUrl = 'https://aiap.example.test/v1';
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      if (value.endsWith('/preflight')) {
        return Response.json({
          data: { quote_id: '   ', expires_at: '2026-08-20T00:01:00.000Z' }
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    const service = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: fetchImpl as typeof fetch,
      createId: () => 'aiap_fail_result_1',
      now: () => new Date('2026-08-20T00:00:00.000Z')
    });

    await expect(service.create({
      prompt: 'Test reference image',
      provider: 'aiap',
      size: '1280x720',
      duration: 5,
      referenceImage: { mime: 'image/png', data: Buffer.from('img').toString('base64') }
    })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fetchImpl).not.toHaveBeenCalled();

    await expect(service.create({
      prompt: 'Test whitespace quote',
      provider: 'aiap',
      size: '1280x720',
      duration: 5
    })).rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR' });
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/video/generations'))).toHaveLength(0);

    fetchImpl.mockReset();
    fetchImpl.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      if (value.endsWith('/preflight')) {
        return Response.json({
          data: { quote_id: 'valid-quote', expires_at: '2026-08-20T00:01:00.000Z' }
        });
      }
      if (value.endsWith('/video/generations') && init?.method === 'POST') {
        return Response.json({ job_id: '../escape', status: 'queued' }, { status: 201 });
      }
      return new Response('not found', { status: 404 });
    });
    await expect(service.create({
      prompt: 'Test invalid job id',
      provider: 'aiap',
      size: '1280x720',
      duration: 5
    })).rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR' });

    fetchImpl.mockReset();
    fetchImpl.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      if (value.endsWith('/preflight')) {
        return Response.json({
          data: { quote_id: 'valid-quote', expires_at: '2026-08-20T00:01:00.000Z' }
        });
      }
      if (value.endsWith('/video/generations') && init?.method === 'POST') {
        return Response.json({ job_id: 'aiap_cancelled_1', status: 'queued' }, { status: 201 });
      }
      if (value.endsWith('/video/jobs/aiap_cancelled_1')) {
        return Response.json({
          id: 'aiap_cancelled_1',
          status: 'cancelled',
          request_id: 'req-diag-9',
          error: { code: 'QUOTA_EXCEEDED' },
          diagnosis: 'Scene unsupported. api_key=secret-value'
        });
      }
      return new Response('not found', { status: 404 });
    });

    const diagService = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: fetchImpl as typeof fetch,
      createId: () => 'aiap_diag_result_1',
      now: () => new Date('2026-08-20T00:00:00.000Z')
    });
    const created = await diagService.create({
      prompt: 'Test diagnosis',
      provider: 'aiap',
      size: '1280x720',
      duration: 5
    });
    const failed = await diagService.refresh(created.id);
    expect(failed.status).toBe('failed');
    expect(failed.publicFacts).toMatchObject({
      kind: 'provider-failed',
      provider: 'aiap',
      upstreamCode: 'QUOTA_EXCEEDED',
      upstreamMessage: 'Scene unsupported. [redacted]',
      requestId: 'req-diag-9'
    });
    expect(JSON.stringify(failed)).not.toContain('secret-value');
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/video/generations'))).toHaveLength(1);
  });

  it('rejects oversized AIAP JSON responses and cleans up partial files on stream download failure', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.aiap.apiKey = 'aiap-test-key';
    config.video.aiap.baseUrl = 'https://aiap.example.test/v1';

    const oversizedJsonFetch = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        for (let index = 0; index < 11; index++) controller.enqueue(chunk);
        controller.close();
      }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const oversizedService = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: oversizedJsonFetch as typeof fetch,
      createId: () => 'aiap_big_json_1',
      now: () => new Date('2026-08-20T00:00:00.000Z')
    });
    await expect(oversizedService.create({ prompt: 'Oversized JSON', provider: 'aiap', size: '1280x720', duration: 5 }))
      .rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR', message: expect.stringContaining('too large') });

    const brokenStreamFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      if (value.endsWith('/preflight')) {
        return Response.json({ data: { quote_id: 'q-stream-1', expires_at: '2026-08-20T00:01:00.000Z' } });
      }
      if (value.endsWith('/video/generations') && init?.method === 'POST') {
        return Response.json({ job_id: 'aiap_stream_1', status: 'succeeded' }, { status: 201 });
      }
      if (value.endsWith('/video/jobs/aiap_stream_1/result')) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'));
            controller.error(new Error('stream reset'));
          }
        }), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }
      return new Response('not found', { status: 404 });
    });
    const streamService = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: brokenStreamFetch as typeof fetch,
      createId: () => 'aiap_stream_fail_1',
      now: () => new Date('2026-08-20T00:00:00.000Z')
    });
    await expect(streamService.create({ prompt: 'Broken stream', provider: 'aiap', size: '1280x720', duration: 5 }))
      .rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR' });
    expect(await readdir(join(dataDir, 'video-generation', 'aiap_stream_fail_1'))).toEqual(['result.json']);
    expect(await streamService.get('aiap_stream_fail_1')).toMatchObject({ status: 'in_progress', phase: 'downloading' });
  });

  it('classifies local AIAP storage failures as 500 storage errors, cancels upstream reads, and rejects empty streams', async () => {
    const config = createDefaultCreatorServicesConfig();
    config.video.aiap.apiKey = 'aiap-test-key';
    config.video.aiap.baseUrl = 'https://aiap.example.test/v1';

    // Empty stream (0 bytes)
    const emptyFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      if (value.endsWith('/preflight')) return Response.json({ data: { quote_id: 'q-empty', expires_at: '2026-08-20T00:01:00.000Z' } });
      if (value.endsWith('/video/generations') && init?.method === 'POST') return Response.json({ job_id: 'aiap_empty_1', status: 'succeeded' }, { status: 201 });
      return new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
    });
    const emptyService = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: emptyFetch as typeof fetch,
      createId: () => 'aiap_empty_res_1',
      now: () => new Date('2026-08-20T00:00:00.000Z')
    });
    await expect(emptyService.create({ prompt: 'Empty', provider: 'aiap', size: '1280x720', duration: 5 }))
      .rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR', statusCode: 502 });
    expect(await readdir(join(dataDir, 'video-generation', 'aiap_empty_res_1'))).toEqual(['result.json']);

    // Real rename failure (video.mp4 pre-created as directory) -> 500 VIDEO_GENERATION_STORAGE_FAILED + .part cleaned up
    const renameDir = join(dataDir, 'video-generation', 'aiap_rename_fail_1');
    await mkdir(join(renameDir, 'video.mp4'), { recursive: true });
    const renameFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      if (value.endsWith('/preflight')) return Response.json({ data: { quote_id: 'q-ren', expires_at: '2026-08-20T00:01:00.000Z' } });
      if (value.endsWith('/video/generations') && init?.method === 'POST') return Response.json({ job_id: 'aiap_ren_1', status: 'succeeded' }, { status: 201 });
      return new Response(Buffer.from('valid-bytes'), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
    });
    const renameService = createVideoGenerationService({
      dataDir,
      configStore: createConfigStore(config),
      fetchImpl: renameFetch as typeof fetch,
      createId: () => 'aiap_rename_fail_1',
      now: () => new Date('2026-08-20T00:00:00.000Z')
    });
    await expect(renameService.create({ prompt: 'Rename fail', provider: 'aiap', size: '1280x720', duration: 5 }))
      .rejects.toMatchObject({ code: 'VIDEO_GENERATION_STORAGE_FAILED', statusCode: 500 });
    expect((await readdir(renameDir)).sort()).toEqual(['result.json', 'video.mp4']);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'cancels upstream reads when an async open error fires on a read-only directory',
    async () => {
      const config = createDefaultCreatorServicesConfig();
      config.video.aiap.apiKey = 'aiap-test-key';
      config.video.aiap.baseUrl = 'https://aiap.example.test/v1';

      // Real async write error firing during reader.read() (read-only dir -> EACCES on async open) cancels upstream reader
      const cancelled = vi.fn();
      const roDir = join(dataDir, 'video-generation', 'aiap_ro_fail_1');
      await mkdir(roDir, { recursive: true });
      await writeFile(join(roDir, 'result.json'), JSON.stringify({
        upstreamId: 'aiap_ro_job_1',
        result: {
          id: 'aiap_ro_fail_1',
          prompt: 'RO test',
          provider: 'aiap',
          model: 'lf/minimax-h3-highspeed',
          videoSize: '1280x720',
          duration: 5,
          status: 'in_progress',
          progress: 90,
          createdAt: '2026-08-20T00:00:00.000Z',
          updatedAt: '2026-08-20T00:00:00.000Z'
        }
      }));
      const roFetch = vi.fn(async (url: RequestInfo | URL) => {
        if (String(url).endsWith('/video/jobs/aiap_ro_job_1')) {
          return Response.json({ id: 'aiap_ro_job_1', status: 'succeeded' });
        }
        await chmod(roDir, 0o500);
        let isCancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let finishWait: (() => void) | undefined;
        const deadline = Date.now() + 2_000;
        return new Response(new ReadableStream({
          async pull(controller) {
            if (isCancelled) return;
            if (Date.now() >= deadline) {
              controller.close();
              return;
            }
            await new Promise<void>(resolve => {
              finishWait = resolve;
              timer = setTimeout(resolve, 40);
            });
            timer = undefined;
            finishWait = undefined;
            if (isCancelled) return;
            controller.enqueue(Buffer.from('chunk-after-open-error'));
          },
          cancel() {
            isCancelled = true;
            cancelled();
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            finishWait?.();
            finishWait = undefined;
          }
        }), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      });
      const roService = createVideoGenerationService({
        dataDir,
        configStore: createConfigStore(config),
        fetchImpl: roFetch as typeof fetch,
        now: () => new Date('2026-08-20T00:00:00.000Z')
      });
      try {
        await expect(roService.refresh('aiap_ro_fail_1'))
          .rejects.toMatchObject({ code: 'VIDEO_GENERATION_STORAGE_FAILED', statusCode: 500 });
        expect(cancelled).toHaveBeenCalledTimes(1);
      } finally {
        await chmod(roDir, 0o700);
      }
    }
  );

  async function runWithMockedWriter(options: {
    id: string;
    upstreamId: string;
    signal?: AbortSignal;
    onWrite?: () => boolean;
    onEnd?: (cb?: (err?: Error | null) => void) => void;
    onDestroy?: (emitter: EventEmitter & { closed: boolean }) => void;
    onRmPart?: () => void;
    run?: (refreshPromise: Promise<unknown>) => Promise<void>;
  }) {
    const config = createDefaultCreatorServicesConfig();
    config.video.aiap.apiKey = 'aiap-test-key';
    config.video.aiap.baseUrl = 'https://aiap.example.test/v1';

    const dir = join(dataDir, 'video-generation', options.id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'result.json'), JSON.stringify({
      upstreamId: options.upstreamId,
      result: {
        id: options.id,
        prompt: 'Stream edge test',
        provider: 'aiap',
        model: 'lf/minimax-h3-highspeed',
        videoSize: '1280x720',
        duration: 5,
        status: 'in_progress',
        progress: 90,
        createdAt: '2026-08-20T00:00:00.000Z',
        updatedAt: '2026-08-20T00:00:00.000Z'
      }
    }));

    const makeWriter = () => {
      const emitter = new EventEmitter() as EventEmitter & {
        closed: boolean;
        write: (chunk: unknown) => boolean;
        end: (cb?: (err?: Error | null) => void) => void;
        destroy: () => void;
      };
      emitter.closed = false;
      emitter.write = () => options.onWrite ? options.onWrite() : true;
      emitter.end = cb => {
        if (options.onEnd) options.onEnd(cb);
        else cb?.(new Error('disk full'));
      };
      emitter.destroy = () => {
        if (options.onDestroy) {
          options.onDestroy(emitter);
          return;
        }
        process.nextTick(() => {
          emitter.closed = true;
          emitter.emit('close');
        });
      };
      return emitter;
    };

    try {
      vi.resetModules();
      vi.doMock('node:fs', async importOriginal => {
        const actual = await importOriginal<typeof import('node:fs')>();
        return { ...actual, createWriteStream: () => makeWriter() };
      });
      vi.doMock('node:fs/promises', async importOriginal => {
        const actual = await importOriginal<typeof import('node:fs/promises')>();
        return {
          ...actual,
          rm: async (target: Parameters<typeof actual.rm>[0], rmOptions?: Parameters<typeof actual.rm>[1]) => {
            if (options.onRmPart && String(target).endsWith('.part')) options.onRmPart();
            return actual.rm(target, rmOptions);
          }
        };
      });
      const { createVideoGenerationService: createMockedService } = await import('../../src/video-generation/service.js');
      const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
        const value = String(url);
        if (!value.endsWith('/result')) {
          return Response.json({ id: value.split('/').pop(), status: 'succeeded' });
        }
        return new Response(Buffer.from('stream-bytes'), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      });
      const mockedService = createMockedService({
        dataDir,
        configStore: createConfigStore(config),
        fetchImpl: fetchImpl as typeof fetch,
        now: () => new Date('2026-08-20T00:00:00.000Z')
      });
      const refreshPromise = mockedService.refresh(options.id, options.signal ? { signal: options.signal } : undefined);
      if (options.run) {
        await options.run(refreshPromise);
        return;
      }
      await refreshPromise;
    } finally {
      vi.doUnmock('node:fs');
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  }

  it('waits for close past late destroy errors before removing the temp file', async () => {
    const rmOrder: string[] = [];
    let closeFired = false;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await runWithMockedWriter({
        id: 'aiap_late_err_1',
        upstreamId: 'aiap_late_job_1',
        onRmPart: () => rmOrder.push(closeFired ? 'rm-after-close' : 'rm-before-close'),
        onDestroy: emitter => {
          process.nextTick(() => emitter.emit('error', new Error('late destroy error')));
          closeTimer = setTimeout(() => {
            closeTimer = undefined;
            closeFired = true;
            emitter.closed = true;
            emitter.emit('close');
          }, 30);
        },
        run: async refreshPromise => {
          await expect(refreshPromise)
            .rejects.toMatchObject({ code: 'VIDEO_GENERATION_STORAGE_FAILED', statusCode: 500 });
        }
      });
      expect(rmOrder).toEqual(['rm-after-close']);
    } finally {
      if (closeTimer !== undefined) clearTimeout(closeTimer);
    }
  });

  it('keeps sync write throws as 500 during abort', async () => {
    const abortController = new AbortController();
    await runWithMockedWriter({
      id: 'aiap_sync_err_1',
      upstreamId: 'aiap_sync_job_1',
      signal: abortController.signal,
      onWrite: () => {
        abortController.abort();
        throw new Error('sync write failure');
      },
      run: async refreshPromise => {
        await expect(refreshPromise)
          .rejects.toMatchObject({ code: 'VIDEO_GENERATION_STORAGE_FAILED', statusCode: 500 });
      }
    });
  });

  it('classifies caller abort during drain wait as 502', async () => {
    const drainAbortController = new AbortController();
    await runWithMockedWriter({
      id: 'aiap_drain_ab_1',
      upstreamId: 'aiap_drain_job_1',
      signal: drainAbortController.signal,
      onWrite: () => {
        process.nextTick(() => drainAbortController.abort());
        return false;
      },
      run: async refreshPromise => {
        await expect(refreshPromise)
          .rejects.toMatchObject({ code: 'VIDEO_GENERATION_UPSTREAM_ERROR', statusCode: 502 });
      }
    });
  });

  it('classifies local drain timeout as 500 storage failure', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const guardController = new AbortController();
    let resolveWriteEntered!: () => void;
    const writeEntered = new Promise<void>(resolve => { resolveWriteEntered = resolve; });
    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await runWithMockedWriter({
        id: 'aiap_drain_to_1',
        upstreamId: 'aiap_drain_to_job_1',
        signal: guardController.signal,
        onWrite: () => {
          resolveWriteEntered();
          return false;
        },
        run: async refreshPromise => {
          const outcome = refreshPromise.then(
            () => ({ status: 'resolved' as const }),
            (error: unknown) => ({ status: 'rejected' as const, error })
          );
          try {
            await writeEntered;
            await new Promise<void>(resolve => process.nextTick(resolve));
            await vi.advanceTimersByTimeAsync(30_000);
            const settled = await Promise.race([
              outcome,
              new Promise<{ status: 'pending' }>(resolve => {
                guardTimer = realSetTimeout(() => resolve({ status: 'pending' }), 250);
              })
            ]);
            expect(settled).toMatchObject({
              status: 'rejected',
              error: { code: 'VIDEO_GENERATION_STORAGE_FAILED', statusCode: 500 }
            });
          } finally {
            if (guardTimer !== undefined) realClearTimeout(guardTimer);
            guardController.abort();
            await outcome;
          }
        }
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

function createConfigStore(config: ReturnType<typeof createDefaultCreatorServicesConfig>): CreatorServicesConfigStore {
  return {
    read: vi.fn(async () => config),
    write: vi.fn(async next => next),
    reset: vi.fn(async () => createDefaultCreatorServicesConfig())
  };
}
