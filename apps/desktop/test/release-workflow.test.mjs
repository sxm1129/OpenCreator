import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const releaseWorkflow = readFileSync(
  resolve(process.cwd(), '../../.github/workflows/desktop-release.yml'),
  'utf8'
);
const ciWorkflow = readFileSync(
  resolve(process.cwd(), '../../.github/workflows/ci.yml'),
  'utf8'
);

describe('Desktop release workflow', () => {
  it('uses OpenCreator as the release name', () => {
    expect(releaseWorkflow).toContain('name: OpenCreator Release');
    expect(releaseWorkflow).toContain('--title "OpenCreator $TAG"');
    expect(releaseWorkflow).not.toContain('--title "KrillinAI $TAG"');
  });

  it('runs CI on demand, for pull requests, and for every master push without skip tags', () => {
    expect(ciWorkflow).toContain('workflow_dispatch:');
    expect(ciWorkflow).toContain('pull_request:');
    expect(ciWorkflow).toContain('\n  push:');
    expect(ciWorkflow).toContain('      - master');
    expect(ciWorkflow).toContain('cancel-in-progress: true');
    expect(ciWorkflow).not.toContain('[package only]');
    expect(ciWorkflow).toContain('classify:');
    expect(ciWorkflow).toContain('release-checks:');
    expect(ciWorkflow).toContain('unit:');
    expect(ciWorkflow).toContain('compile:');
    expect(ciWorkflow).toContain('web-parity:');
    expect(ciWorkflow).toContain("needs.classify.outputs.release-only == 'true'");
    expect(ciWorkflow).toContain('--status success');
    expect(ciWorkflow).toContain("--jq '.[0].headSha // empty'");
    expect(ciWorkflow).toContain('name: Prepare generated build inputs');
  });

  it('runs a fail-closed dependency audit before expensive verification steps', () => {
    const auditCommand = 'pnpm audit --audit-level high';
    const auditStep = ciWorkflow.split('- name: Audit high severity dependencies')[1]
      .split('- run: pnpm templates:ci')[0];
    expect(auditStep).toContain(`run: ${auditCommand}\n`);
    expect(auditStep).not.toContain('|| true');
    expect(auditStep).not.toContain('continue-on-error: true');
    expect(ciWorkflow).not.toContain('--ignore-registry-errors');
    expect(ciWorkflow.indexOf(auditCommand)).toBeLessThan(
      ciWorkflow.indexOf('pnpm test')
    );
  });

  it('uses the release Environment and requires macOS signing secrets', () => {
    expect(releaseWorkflow).toContain('environment: release');
    expect(releaseWorkflow).toContain('name: 验证 macOS 正式签名凭据');
    expect(releaseWorkflow).toContain('secrets.MACOS_CERTIFICATE');
    expect(releaseWorkflow).toContain('secrets.MACOS_CERTIFICATE_PASSWORD');
    expect(releaseWorkflow).toContain('secrets.APPLE_ID');
    expect(releaseWorkflow).toContain('secrets.APPLE_APP_SPECIFIC_PASSWORD');
    expect(releaseWorkflow).toContain('secrets.APPLE_TEAM_ID');
    expect(releaseWorkflow).toContain(
      'release Environment 缺少 macOS 签名 Secret'
    );
  });

  it('requires signed Windows builds by default and wires WIN_CSC secrets', () => {
    const allowUnsignedInput = releaseWorkflow.split('allow_unsigned_windows:')[1]
      .split('\n  push:')[0];
    const verifyJob = releaseWorkflow.split('\n  verify:')[1].split('\n  reuse:')[0];
    const windowsStep = releaseWorkflow.split('name: 生成 Windows 安装包')[1]
      .split('name: 生成 KrillinAI Server 与 CLI 独立发布包')[0];
    expect(releaseWorkflow).toContain("if: matrix.platform == 'darwin'");
    expect(releaseWorkflow).toContain("if: matrix.platform == 'win32'");
    expect(allowUnsignedInput).toContain('default: false');
    expect(allowUnsignedInput).toContain('type: boolean');
    expect(verifyJob).toContain('win_artifact="opencreator-desktop-windows-x64"');
    expect(windowsStep).toContain('if [[ "$ALLOW_UNSIGNED_WINDOWS" != "true" ]]; then');
    expect(windowsStep).toContain('for name in WIN_CSC_LINK WIN_CSC_KEY_PASSWORD; do');
    expect(windowsStep).toContain('pnpm desktop:release');
    expect(windowsStep).toContain('unset WIN_CSC_LINK WIN_CSC_KEY_PASSWORD CSC_LINK CSC_KEY_PASSWORD');
    expect(windowsStep).toContain('pnpm desktop:dist');
    expect(windowsStep).toContain('secrets.WIN_CSC_LINK');
    expect(windowsStep).toContain('secrets.WIN_CSC_KEY_PASSWORD');
    expect(windowsStep).toContain('OPENCREATOR_ALLOW_UNSIGNED_WINDOWS');
    expect(releaseWorkflow).not.toContain('secrets.WINDOWS_CERTIFICATE');
    expect(releaseWorkflow).not.toContain('WINDOWS-UNSIGNED.txt');
  });

  it('provides GitHub API authentication to both desktop packaging steps', () => {
    const macStep = releaseWorkflow.split('name: 生成 macOS 正式签名安装包')[1]
      .split('name: 生成 Windows 安装包')[0];
    const windowsStep = releaseWorkflow.split('name: 生成 Windows 安装包')[1]
      .split('name: 生成 KrillinAI Server 与 CLI 独立发布包')[0];
    for (const step of [macStep, windowsStep]) {
      expect(step).toContain('GH_TOKEN: ${{ github.token }}');
    }
  });

  it('enforces latest CI green status before packaging and promoting releases and narrows package permissions', () => {
    const verifyJob = releaseWorkflow.split('\n  verify:')[1].split('\n  reuse:')[0];
    const packageJob = releaseWorkflow.split('\n  package:')[1].split('\n  krillinai-linux-package:')[0];
    const candidateReadyJob = releaseWorkflow.split('\n  candidate-ready:')[1].split('\n  publish:')[0];
    const publishJob = releaseWorkflow.split('\n  publish:')[1];
    const latestRunJq = "(sort_by(.createdAt) | reverse | .[0] // empty) | select(.conclusion == \"success\") | .databaseId // empty";
    expect(verifyJob).toContain('name: 校验同一提交的 CI 已通过');
    expect(verifyJob).toContain('--workflow ci.yml');
    expect(verifyJob).toContain(latestRunJq);
    expect(publishJob).toContain('--workflow ci.yml');
    expect(publishJob).toContain(latestRunJq);
    expect(publishJob).toContain('candidate.validation === "ci-and-packaging"');
    expect(publishJob).toContain('(candidate.windowsSigned === true || allowUnsigned)');
    expect(candidateReadyJob).toContain('WINDOWS_SIGNED: ${{ !inputs.allow_unsigned_windows }}');
    expect(candidateReadyJob).toContain('validation: "ci-and-packaging"');
    expect(releaseWorkflow).not.toContain('validation: "packaging-only"');
    expect(packageJob).toContain('permissions:\n      actions: read\n      contents: read');
  });

  it('cancels sibling package jobs while preserving failure diagnostics', () => {
    expect(releaseWorkflow).toContain('fail-fast: true');
    expect(releaseWorkflow).toContain('tail -n 80 desktop-release.log');
    expect(releaseWorkflow).toContain(
      '::error title=macOS release failure details::'
    );
    expect(releaseWorkflow).toContain('desktop-release.log');
  });

  it('supports single-platform validation and only marks complete all-platform candidates', () => {
    expect(releaseWorkflow).toContain('target:');
    expect(releaseWorkflow).toContain('default: all');
    expect(releaseWorkflow).toContain("TARGET: ${{ inputs.target || 'all' }}");
    expect(releaseWorkflow).toContain('matrix: ${{ fromJSON(needs.verify.outputs.matrix) }}');
    expect(releaseWorkflow).toContain(
      '{"include":[{"name":"macos-x64"'
    );
    expect(releaseWorkflow).toContain(
      '\\"include\\":[{\\"name\\":\\"windows-x64\\"'
    );
    expect(releaseWorkflow).toContain("candidate-ready:");
    expect(releaseWorkflow).toContain("inputs.target == 'all'");
    expect(releaseWorkflow).toContain('name: 确认全部发布附件已上传');
    expect(releaseWorkflow).toContain('validation: "ci-and-packaging"');
    expect(releaseWorkflow).toContain('windowsSigned:');
    expect(releaseWorkflow).toContain('reuse_run_id:');
    expect(releaseWorkflow).toContain('reused-artifacts:');
    expect(releaseWorkflow).toContain(
      "inputs.allow_unsigned_windows && format('opencreator-release-candidate-unsigned-{0}', steps.build-input.outputs.digest) || format('opencreator-release-candidate-{0}', steps.build-input.outputs.digest)"
    );
  });

  it('promotes an immutable successful master candidate instead of rebuilding a tag', () => {
    expect(releaseWorkflow).toContain("if: github.event_name == 'workflow_dispatch'");
    expect(releaseWorkflow).toContain('name: 查找可复用的完整候选构建');
    expect(releaseWorkflow).toContain('release-build-input.mjs digest');
    expect(releaseWorkflow).toContain('repos/$GH_REPO/compare/$candidate_sha...$RELEASE_SHA');
    expect(releaseWorkflow).toContain('comparison_status');
    expect(releaseWorkflow).toContain('CANDIDATE_BUILD_INPUT_DIGEST');
    expect(releaseWorkflow).toContain('candidate.schemaVersion === 2');
    expect(releaseWorkflow).toContain('candidate.buildInputDigest');
    expect(releaseWorkflow).toContain('当前 tag 没有可复用的完整候选构建');
    expect(releaseWorkflow).toContain('run-id: ${{ steps.candidate.outputs.run-id }}');
    expect(releaseWorkflow).toContain('name: ${{ steps.candidate.outputs.name }}');
    expect(releaseWorkflow).toContain('EXPECTED_SHA: ${{ steps.candidate.outputs.sha }}');
    expect(releaseWorkflow).toContain('name: 校验候选包身份凭据');
    expect(releaseWorkflow).toContain('needs: verify');
    expect(releaseWorkflow).not.toContain("startsWith(github.ref, 'refs/tags/') || inputs.target == 'all'");
  });

  it('republishes an existing tag only from master with matching inputs', () => {
    expect(releaseWorkflow).toContain('          - publish');
    expect(releaseWorkflow).toContain('release_tag:');
    expect(releaseWorkflow).toContain('promotion-target "$RELEASE_TAG"');
    expect(releaseWorkflow).toContain('"$GITHUB_REF" != refs/heads/master');
    expect(releaseWorkflow).toContain("inputs.target != 'publish'");
    expect(releaseWorkflow).toContain('TAG: ${{ needs.verify.outputs.release-tag }}');
    expect(releaseWorkflow).toContain('RELEASE_SHA: ${{ needs.verify.outputs.release-sha }}');
    expect(releaseWorkflow).toContain('pnpm install --filter @opencreator/daemon --frozen-lockfile --ignore-scripts');
    expect(releaseWorkflow).not.toContain('git tag -f');
    expect(releaseWorkflow).not.toContain('git push --force');
  });

  it('keeps build diagnostics separate from validated public release assets', () => {
    expect(releaseWorkflow).toContain(
      'opencreator-desktop-build-manifest-${{ matrix.platform }}-${{ matrix.arch }}.json'
    );
    expect(releaseWorkflow).toContain('pattern: opencreator-desktop-*');
    expect(releaseWorkflow).toContain('merge-multiple: true');
    expect(releaseWorkflow).toContain('name: desktop-build-diagnostics-${{ matrix.name }}');
    expect(releaseWorkflow).toContain('path: ${{ env.OPENCREATOR_DESKTOP_RELEASE_ASSETS }}/*');
    expect(releaseWorkflow).toContain('pattern: krillinai-release-*');
    expect(releaseWorkflow).toContain('path: ${{ env.OPENCREATOR_KRILLINAI_RELEASE_ASSETS }}/*');
    expect(releaseWorkflow).toContain('release-assets.mjs artifacts');
    expect(releaseWorkflow).not.toContain('apps/desktop/release/*.exe');
    expect(releaseWorkflow).not.toContain('apps/desktop/release/krillinai-*');
    expect(releaseWorkflow).toContain('--verify-tag --draft');
    expect(releaseWorkflow).toContain('--draft=false --latest');
  });

  it('publishes separate KrillinAI Server and CLI packages for desktop and Linux targets', () => {
    expect(releaseWorkflow).toContain('run: pnpm krillinai:package');
    expect(releaseWorkflow).toContain(
      'OPENCREATOR_KRILLINAI_TARGET_PLATFORM: ${{ matrix.platform }}'
    );
    expect(releaseWorkflow).toContain(
      'OPENCREATOR_KRILLINAI_TARGET_ARCH: ${{ matrix.arch }}'
    );
    expect(releaseWorkflow).toContain('krillinai-linux-package:');
    expect(releaseWorkflow).toContain('for arch in x64 arm64; do');
    expect(releaseWorkflow).toContain(
      'node scripts/package-krillinai-release.mjs'
    );
    expect(releaseWorkflow).toContain('name: krillinai-release-linux');
    const linuxJob = releaseWorkflow.split('\n  krillinai-linux-package:')[1].split('\n  candidate-ready:')[0];
    const install = linuxJob.indexOf('pnpm install --filter @opencreator/daemon --frozen-lockfile --ignore-scripts');
    expect(linuxJob).toContain('uses: pnpm/action-setup@v4');
    expect(install).toBeGreaterThan(0);
    expect(install).toBeLessThan(linuxJob.indexOf('node scripts/package-krillinai-release.mjs'));
  });

  it('invalidates the Desktop cache when Creator Runtime releases change', () => {
    expect(releaseWorkflow).toContain(
      "'apps/desktop/scripts/creator-runtime-releases.mjs'"
    );
    expect(releaseWorkflow).toContain(
      "'apps/desktop/packaging/daemon-runtime/pnpm-lock.yaml'"
    );
  });

  it('restores reusable tools and caches the version-bound Chromium download', () => {
    expect(releaseWorkflow).toContain(
      'ELECTRON_CACHE: ${{ github.workspace }}/apps/desktop/.cache/electron'
    );
    expect(releaseWorkflow.indexOf('key: desktop-tools-')).toBeLessThan(
      releaseWorkflow.indexOf('run: pnpm install --frozen-lockfile')
    );
    expect(releaseWorkflow).toContain(
      'restore-keys: |\n            desktop-tools-${{ runner.os }}-${{ matrix.arch }}-'
    );
    expect(releaseWorkflow).toContain(
      'restore-keys: |\n            codex-runtime-${{ runner.os }}-${{ matrix.arch }}-'
    );
    expect(releaseWorkflow).toContain(
      'path: .runtime/vendor/stickman-runtime/${{ matrix.platform }}-${{ matrix.arch }}'
    );
    expect(releaseWorkflow).toContain(
      "key: stickman-browser-${{ runner.os }}-${{ matrix.arch }}-${{ hashFiles('apps/desktop/scripts/prepare-stickman-runtime.mjs', 'apps/desktop/scripts/stickman-browser-download.mjs') }}"
    );
  });

  it('uploads compressed release archives without recompressing them', () => {
    expect(releaseWorkflow.match(/compression-level: 0/g)).toHaveLength(4);
  });
});
