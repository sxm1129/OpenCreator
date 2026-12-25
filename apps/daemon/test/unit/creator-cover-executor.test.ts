import {
  createDefaultCreatorServicesConfig,
  type CreatorJob,
  type CreatorStageRun
} from '@opencreator/protocol';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCoverAnalysisExecutor, downloadThumbnail } from '../../src/creator/cover/executor.js';
import type { CreatorExecutorInput } from '../../src/creator/executor.js';

let tempDir = '';

afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = '';
});

describe('creator cover executor', () => {
  it('passes the configured proxy to yt-dlp and reports network retries', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'creator-cover-executor-'));
    const scriptPath = join(tempDir, 'fake-yt-dlp.mjs');
    const argsPath = join(tempDir, 'args.json');
    await writeFile(scriptPath, `
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.COVER_ARGS_PATH, JSON.stringify(process.argv.slice(2)));
process.stderr.write('WARNING: [youtube] [Errno 60] Operation timed out. Retrying (1/3)...\\n');
process.stderr.write('WARNING: [youtube] [Errno 60] Operation timed out. Retrying (2/3)...\\n');
process.stderr.write('ERROR: [youtube] Unable to download API page: [Errno 60] Operation timed out\\n');
process.exit(1);
`);
    const config = createDefaultCreatorServicesConfig();
    config.proxy = 'http://127.0.0.1:7897';
    config.llm.apiKey = 'text-key';
    const reportProgress = vi.fn();
    const executor = createCoverAnalysisExecutor({
      configStore: { read: async () => config },
      ytDlpPath: process.execPath,
      ytDlpPrefixArgs: [scriptPath],
      ytDlpEnv: { COVER_ARGS_PATH: argsPath }
    });

    await expect(executor.run(stageInput(tempDir, reportProgress)))
      .rejects.toMatchObject({ code: 'network_unavailable', publicFacts: {
        kind: 'timeout', provider: 'yt-dlp'
      } });

    const argv = JSON.parse(await readFile(argsPath, 'utf8')) as string[];
    const proxyFlag = argv.indexOf('--proxy');
    const separator = argv.indexOf('--');
    expect(proxyFlag).toBeGreaterThan(-1);
    expect(argv[proxyFlag + 1]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(separator).toBeGreaterThan(proxyFlag + 1);
    expect(argv[separator + 1]).toBe('https://www.youtube.com/watch?v=cover-test');
    expect(reportProgress).toHaveBeenCalledWith({
      phase: 'reading_source',
      percent: null,
      retryAttempt: null,
      retryTotal: null
    });
    expect(reportProgress).toHaveBeenCalledWith({
      phase: 'reading_source_retry',
      percent: null,
      retryAttempt: 2,
      retryTotal: 3
    });
  });

  it('rejects lookalike YouTube hostnames and blocks SSRF targets in downloadThumbnail', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'creator-cover-executor-'));
    const config = createDefaultCreatorServicesConfig();
    config.llm.apiKey = 'text-key';
    const executor = createCoverAnalysisExecutor({
      configStore: { read: async () => config },
      ytDlpPath: process.execPath,
      ytDlpPrefixArgs: []
    });
    const input = stageInput(tempDir, vi.fn());
    input.job.state.sourceUrl = 'https://evilyoutube.com/watch?v=1';
    await expect(executor.run(input)).rejects.toMatchObject({ code: 'unsupported_source' });

    await expect(downloadThumbnail(
      'http://169.254.169.254/latest/meta-data/',
      '',
      new AbortController().signal
    )).rejects.toThrow(/Blocked/i);

    await expect(downloadThumbnail(
      'http://127.0.0.1:8080/thumb.png',
      '',
      new AbortController().signal
    )).rejects.toThrow(/Blocked/i);
  });

  it('blocks redirect-to-metadata, rejects unsupported proxy schemes, and bounds yt-dlp stdout in cover executor', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'creator-cover-executor-'));
    let canceled = false;
    const redirectBody = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      }
    });
    const redirectFetch = vi.fn(async () => new Response(redirectBody, {
      status: 302,
      headers: { Location: 'http://169.254.169.254/latest/meta-data/' }
    }));
    await expect(downloadThumbnail(
      'https://93.184.216.34/thumb.png',
      '',
      new AbortController().signal,
      { fetchService: redirectFetch as never }
    )).rejects.toThrow(/Blocked/i);
    expect(redirectFetch).toHaveBeenCalledTimes(1);
    expect(redirectFetch).toHaveBeenCalledWith(expect.objectContaining({ redirect: 'manual' }));
    expect(canceled).toBe(true);

    await expect(downloadThumbnail(
      'https://93.184.216.34/thumb.png',
      'file:///etc/passwd',
      new AbortController().signal,
      { fetchService: redirectFetch as never }
    )).rejects.toMatchObject({ message: expect.stringMatching(/Unsupported proxy protocol/i) });

    const floodScript = join(tempDir, 'flood.mjs');
    await writeFile(floodScript, 'process.stdout.write("a".repeat(17 * 1024 * 1024));\n');
    const config = createDefaultCreatorServicesConfig();
    config.llm.apiKey = 'text-key';
    const executor = createCoverAnalysisExecutor({
      configStore: { read: async () => config },
      ytDlpPath: process.execPath,
      ytDlpPrefixArgs: [floodScript]
    });
    await expect(executor.run(stageInput(tempDir, vi.fn())))
      .rejects.toMatchObject({
        code: 'cover_source_analysis_failed',
        message: 'Video metadata response is too large'
      });

    config.proxy = 'file:///etc/passwd';
    await expect(executor.run(stageInput(tempDir, vi.fn())))
      .rejects.toMatchObject({
        code: 'cover_source_analysis_failed',
        message: expect.stringMatching(/Unsupported proxy protocol/i)
      });
  });

  it('reports an extractor update suggestion with yt-dlp facts', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'creator-cover-executor-'));
    const scriptPath = join(tempDir, 'fake-yt-dlp.mjs');
    await writeFile(scriptPath, `process.stderr.write('ERROR: [youtube] Signature extraction failed. Please update to the latest version.\\n'); process.exit(1);`);
    const config = createDefaultCreatorServicesConfig();
    config.llm.apiKey = 'text-key';
    const executor = createCoverAnalysisExecutor({ configStore: { read: async () => config },
      ytDlpPath: process.execPath, ytDlpPrefixArgs: [scriptPath] });
    await expect(executor.run(stageInput(tempDir, vi.fn())))
      .rejects.toMatchObject({ code: 'yt_dlp_update_recommended', publicFacts: {
        kind: 'unsupported', provider: 'yt-dlp'
      } });
  });
});

function stageInput(
  workdir: string,
  reportProgress: CreatorExecutorInput['reportProgress']
): CreatorExecutorInput {
  const createdAt = '2026-09-02T00:00:00.000Z';
  const job: CreatorJob = {
    id: 'cover_job',
    projectId: 'project_1',
    templateId: 'cover',
    templateVersion: 2,
    status: 'running',
    revision: 1,
    presetOrigin: null,
    state: {
      sourceType: 'youtube',
      sourceUrl: 'https://www.youtube.com/watch?v=cover-test',
      prompt: ''
    },
    agentThreadId: null,
    stages: [],
    artifacts: [],
    providerRequests: [],
    activities: [],
    createdAt,
    updatedAt: createdAt
  };
  const stageRun: CreatorStageRun = {
    id: 'cover_stage',
    jobId: job.id,
    stageId: 'analyze-source',
    executor: 'cover-analysis',
    status: 'running',
    dispatchStatus: 'claimed',
    claimOwner: 'test',
    claimExpiresAt: null,
    attempt: 1,
    idempotencyKey: 'cover-analysis-test',
    scopeKey: null,
    inputFingerprint: null,
    progress: { workflow: true },
    errorCode: null,
    errorMessage: null,
    startedAt: createdAt,
    finishedAt: null
  };
  return {
    stageRun,
    job,
    inputArtifacts: [],
    workdir,
    signal: new AbortController().signal,
    reportProgress
  };
}
