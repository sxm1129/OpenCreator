# OpenCreator 发布手册

## 1. 适用范围

本文用于发布 OpenCreator Desktop 的 macOS x64、macOS arm64 和 Windows x64 安装包，以及 KrillinAI Server 和 CLI 的 macOS、Windows、Linux 独立程序包。Desktop 安装包包含固定版本的 Codex CLI、KrillinAI CLI、ffmpeg、ffprobe 和固定版本的 `yt-dlp`（默认固定 `2026.12.18.232715` 及其 SHA-256；仅显式设置 `OPENCREATOR_YTDLP_ALLOW_FLOATING=1` 时拉取浮动 nightly）；Whisper CLI 与模型不进入安装包，由 KrillinAI 在功能实际需要时下载到用户数据目录。

发布入口：

```bash
pnpm desktop:release
```

单独生成当前目标平台的 KrillinAI Server 和 CLI 发布包：

```bash
pnpm krillinai:package
```

本地仅生成可运行目录、构建清单并执行正式包校验：

```bash
OPENCREATOR_DESKTOP_OFFLINE=1 \
CSC_IDENTITY_AUTO_DISCOVERY=false \
pnpm desktop:package
```

`OPENCREATOR_DESKTOP_OFFLINE=1` 要求 pnpm、Electron headers、原生模块、Codex Runtime 和 Creator Runtime 构建缓存已经完整。缓存缺失时必须明确失败，不能静默切换为在线下载。

默认构建使用仓库内固定版本及 SHA-256 的 `yt-dlp`（不再默认拉取浮动 nightly）。仅当显式设置 `OPENCREATOR_YTDLP_ALLOW_FLOATING=1` 时，在线打包才会查询官方 yt-dlp nightly 最新发布并校验附件 SHA-256（缺失时读取同一版本的 `SHA2-256SUMS`）；查询、下载或校验失败会终止打包，不回退旧版本。实际版本、下载地址和哈希写入缓存 `versions.json`，版本继续写入包内 Runtime manifest。显式离线模式只使用带有效发布信息且哈希匹配的缓存；设置 `OPENCREATOR_YT_DLP_PATH` 时使用显式指定的独立程序。

## 2. 发布前条件

1. Node.js 22。
2. pnpm 9.15.0。
3. macOS 打包机使用 Command Line Tools（打包不使用完整 Xcode），提供 `codesign`、`notarytool` 和 `stapler`。
4. Windows 构建机允许执行 PowerShell 和 NSIS 打包工具。
5. 发布流程要求同一提交最近一次已完成的 `ci.yml` 运行结果为 `success`（`verify` 与 `publish` 均执行实时校验，拒绝历史绿灯绕过最新失败运行）；打包阶段保留签名、公证、资源一致性与包校验。
6. 打包脚本会删除目标架构旧目录，并要求构建后只找到一个 fresh package root。
7. Codex Runtime 三个平台清单中的 npm tarball integrity 和逐文件 SHA-256 已固定；macOS 打包会将 `codex-runtime` 纳入 Developer ID 签名与 `verify-package.mjs` 校验，并通过 `manifest.codexSigning` 保留原始未签名哈希。
8. Creator Runtime 的 KrillinAI、ffmpeg、ffprobe 和默认 `yt-dlp` 下载地址与 SHA-256 已固定；Stickman Chromium `149.0.7790.0` 下载与缓存同样执行全目录树 SHA-256 校验。
9. CI 执行 fail-closed 的 `pnpm audit --audit-level high`（已移除 `--ignore-registry-errors`）；仓库 CI 当前未集成 `osv-scanner-action`。
10. `.github/workflows/desktop-release.yml` 变更后建议在具备环境的机器上通过 actionlint 校验。

Desktop 使用 `resources/icon.png` 作为各平台统一的应用图标源。macOS 打包时通过 `iconutil` 与 `sharp` 生成并校验 `icon.icns`，并通过 `CFBundleIconFile` 引用（当前不使用 `Assets.car` / `CFBundleIconName`）。包校验会检查 PNG 与 App 的图标引用。

## 3. 版本与标签

1. 更新 `apps/desktop/package.json` 的版本。
2. 确认 GitHub Release 发布权限、签名凭据和目标版本更新元数据流程可用。
3. 先推送版本提交到 `master` 并等待 `ci.yml` 通过，再手动运行 `.github/workflows/desktop-release.yml`，选择 `target=all`（`verify` 会校验同一提交最近一次已完成的 `ci.yml` 为 `success`）。
4. 默认使用 `macos-15-intel`、`macos-15` 和 `windows-latest` 构建三个原生目标平台。macOS 使用 Developer ID 签名和 Apple 公证；Windows 默认要求 `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` 执行 Authenticode 签名（仅内部测试可显式设置 `allow_unsigned_windows=true`，此时产出独立的 `-unsigned` 产物与独立候选名，避免遮蔽正式候选）。
5. 可选的 `reuse_run_id` 允许复用先前 master 发布运行中成功平台的完整附件，避免重复打包。来源必须是已结束的同仓库发布运行，commit 必须是当前 master 的祖先，应用构建输入必须一致；对应平台 job 成功且 Desktop 与 KrillinAI 附件均存在、未过期才可复用。仅 E2E 测试代码和发布基础设施变化不改变应用构建输入。缺失平台正常补打，Linux 附件同样可以复用。
6. 新生成与复用的附件汇集到当前 run，确认三平台 Desktop、三平台 KrillinAI 和 Linux 共七组附件齐全后生成候选身份凭据。身份凭据记录源码指纹、commit、仓库、run、复用来源、`ciVerifiedCommit`、`windowsSigned` 以及 `ci-and-packaging` 验证范围。
7. 完整候选成功后创建并推送新的 annotated `v<version>` tag，版本必须匹配 `apps/desktop/package.json`，注释使用已提交的英文版本说明。tag 工作流只提升候选附件，不重复打包或测试；它校验候选来源、祖先关系、源码指纹、附件白名单及校验和后发布 GitHub Release。

发布阶段会按最终候选文件重新计算更新元数据和总校验清单。DMG 写入公证票据后大小和 SHA-512 会改变，不能沿用 Electron Builder 在公证前写入的 DMG 字段；ZIP/EXE 的更新校验必须与原候选完全一致。候选安装包、ZIP、blockmap、Runtime 和组件归档保持原始字节。

如果发布后仅需修复元数据，可在发布基础设施修复进入 master 后运行：

```bash
gh workflow run desktop-release.yml --ref master -f target=publish -f release_tag=v3.2.7
```

该入口要求现有 tag 是 master 的祖先，tag 与当前提交的应用构建指纹完全一致。它仍须校验完整候选的来源，逐一确认已发布的程序附件 SHA-256 与候选一致，最终只替换三个 latest YAML 与总校验清单；不会修改 tag 或重新构建、替换安装包。

CI 变更分类始终以最近一次成功的 `master` push CI 为基线，而不是只比较直接父提交。这样，失败的产品提交后即使只修复 workflow，也必须重新执行完整 CI，不会被 release-only 快速路径掩盖。
如果该基线对象已不在远端历史中，或不再是当前提交的祖先，分类器回退为完整 CI，不阻断分类步骤，也不将未知变更按纯发布改动处理。

候选构建在依赖安装前恢复缓存，并通过 `ELECTRON_CACHE` 让安装脚本复用 Electron 下载；新增 Chromium 下载缓存，工具和 Codex 下载缓存允许按平台与架构回退复用。Codex 归档仍须通过固定 integrity 校验，Creator Runtime 下载保持精确缓存键。Daemon/Web、Creator Runtime 与 Codex Runtime 独立并行准备。Remotion 组件公证与主应用打包并行，但全部成功后才允许生成可交付产物清单；App 和 DMG 的签名、公证、Web 资源哈希及包完整性校验继续执行。上传已压缩的发布附件时关闭 Artifact 二次压缩。

示例：

```bash
gh workflow run desktop-release.yml --ref master -f target=all
# 等待候选工作流全部通过后再创建 tag
git tag -a v3.0.0 -F apps/desktop/release-notes/v3.0.0.md
git push origin v3.0.0
```

## 4. macOS 签名与公证

CI secrets：

| Secret | 用途 |
|---|---|
| `MACOS_CERTIFICATE` | Developer ID Application 的 `.p12`，支持 base64 或文件形式 |
| `MACOS_CERTIFICATE_PASSWORD` | `.p12` 密码 |
| `APPLE_ID` | 公证使用的 Apple ID |
| `APPLE_APP_SPECIFIC_PASSWORD` | Apple 专用密码 |
| `APPLE_TEAM_ID` | Apple Developer Team ID |

签名配置位于：

- `apps/desktop/electron-builder.yml`
- `apps/desktop/resources/entitlements.mac.plist`

未配置证书时，发布脚本会设置 `CSC_IDENTITY_AUTO_DISCOVERY=false` 并关闭 notarize，仍生成 unsigned artifact，用于内部测试，不能作为正式外发包。

正式包验证：

```bash
codesign --verify --deep --strict --verbose=2 "OpenCreator.app"
spctl --assess --type execute --verbose=4 "OpenCreator.app"
xcrun stapler validate "OpenCreator.app"
```

预期：

1. `codesign` 无错误。
2. `spctl` 返回 accepted。
3. `stapler` 返回 validation worked。
4. 从 DMG 拖入 Applications 后首次启动不提示应用已损坏。

## 5. Windows 签名

CI secrets：

| Secret | 用途 |
|---|---|
| `WIN_CSC_LINK` | Windows 代码签名证书（`.pfx` base64 或文件形式） |
| `WIN_CSC_KEY_PASSWORD` | 证书密码 |

发布脚本会将其映射为 Electron Builder 使用的 `CSC_LINK` 和 `CSC_KEY_PASSWORD`。默认正式构建缺少上述 Secret 时直接 fail-closed；仅显式设置 `allow_unsigned_windows=true`（`OPENCREATOR_ALLOW_UNSIGNED_WINDOWS=1` 且为 `dist` 模式）时才清除签名变量并生成内部测试用 unsigned NSIS 安装包。

## 6. 自动更新

正式包更新源固定为 Electron Builder 配置中的 GitHub Releases：

```text
provider: github
owner: krillinai
repo: OpenCreator
```

生产运行时不依赖 `OPENCREATOR_UPDATE_URL`。测试通过注入 fake updater 隔离，不允许把开发覆盖写入正式包。

GitHub Release 发布 24 个附件，另外 2 个源码归档由 GitHub 自动生成：

1. macOS arm64：`OpenCreator-<version>-mac-arm64.dmg`、对应 ZIP、ZIP blockmap 和 `latest-mac.yml`。
2. macOS x64：`OpenCreator-<version>-mac-x64.dmg`、对应 ZIP、ZIP blockmap 和 `latest-x64-mac.yml`。
3. Windows x64：`OpenCreator-<version>-win-x64.exe` 和 `latest.yml`。
4. KrillinAI Server：macOS arm64、macOS x64、Windows x64、Linux x64 和 Linux arm64 共 5 个独立程序包。
5. KrillinAI CLI：macOS arm64、macOS x64、Windows x64、Linux x64 和 Linux arm64 共 5 个独立程序包。
6. macOS arm64、macOS x64 和 Windows x64 三个独立 Remotion 组件归档。
7. 一份 `SHA256SUMS.txt`，覆盖以上 23 个文件。

安装包、更新文件的文件名、版本和 SHA512 保持 Electron Builder 原始输出，不在构建后重命名。macOS 更新使用 ZIP，其 DMG blockmap 不进入发布附件；Windows 当前关闭差分包，不生成独立 blockmap。

打包脚本按本次构建清单检查文件哈希，仅将白名单附件整理到 `apps/desktop/release/publish/<platform>-<arch>/`，该目录还包含本平台校验清单。发布任务合并平台附件后重新生成总校验清单；任何缺失或额外附件都会阻止发布。

Desktop 构建清单、builder 调试配置和 E2E 报告仅保留在 `desktop-build-diagnostics-*` CI Artifact，保存 14 天。KrillinAI Server 和 CLI 分别封装为独立发布包，不合并为工具集；Windows 签名说明放在 Release 正文，不再生成独立 TXT 附件。

客户端行为：

1. 每次启动和每 6 小时检查一次。
2. 发现更新后由用户确认下载。
3. 下载完成后由用户确认退出安装。
4. 不静默终止正在运行的任务。
5. 安装前停止通知、flush 窗口状态和日志，再停止 Daemon。
6. 安装准备或 `quitAndInstall()` 失败时恢复当前 Runtime 和通知能力。
7. 更新失败不影响当前版本继续运行。

## 7. 发布验证

```bash
pnpm test
pnpm typecheck
pnpm build
OPENCREATOR_DESKTOP_OFFLINE=1 \
  CSC_IDENTITY_AUTO_DISCOVERY=false \
  pnpm desktop:package
pnpm --filter @opencreator/desktop verify:package
pnpm --filter @opencreator/desktop e2e:package
OPENCREATOR_RUN_REAL_CODEX_SMOKE=1 pnpm --filter @opencreator/desktop e2e:real-codex
```

`verify:package` 会检查：

1. Desktop Main、Preload、Bootstrap 和共享运行时代码完整。
2. Web 静态资源完整。
3. Daemon 生产依赖完整。
4. 不包含 `.runtime`、源码映射、测试和旧打包目录。
5. `better_sqlite3.node` 存在。
6. RunAsNode、NODE_OPTIONS 和 Node CLI Inspector 已关闭。
7. ASAR 完整性和 OnlyLoadAppFromAsar 已启用；当前 `enableCookieEncryption` 为 `false`（`verify-package.mjs` 按当前配置校验 Fuses）。
8. macOS 代码签名结构、`codex-runtime` 签名和 `ElectronAsarIntegrity` 元数据有效。
9. Codex Runtime 与 Creator Runtime 的平台、架构、文件列表和 SHA-256 与固定清单一致。
10. Creator Runtime 不包含 Whisper 可执行文件或模型。

原生 SQLite 的真实加载、Runtime JSON/二进制/SSE、Daemon 恢复和进程回收由 packaged E2E 验证。启用 RunAsNode Fuse 后，不再使用正式可执行文件的 `-e` 模式执行 Node 烟测。

打包脚本会生成：

```text
apps/desktop/release/opencreator-desktop-build-manifest.json
```

`verify:package` 和 `e2e:package` 默认读取同一构建清单。CI 中打包脚本还会把 `OPENCREATOR_DESKTOP_PACKAGE_ROOT` 写入 `GITHUB_ENV`，禁止从多个旧目录中猜测产物。

### 7.1 依赖安全扫描

CI 当前在 `unit` job 中执行 fail-closed 的：

```bash
pnpm audit --audit-level high
```

仓库 `.github/workflows/*.yml` 当前未集成 `google/osv-scanner-action`。如本地安装了 `osv-scanner`，可额外在干净 checkout 中执行：

```bash
osv-scanner scan source --recursive .
```

不得因网络、registry 或扫描器失败而将未执行的审计记为 `PASS`。

### 7.2 Runtime 代理验收

Electron Main 当前通过 `apps/desktop/src/main/desktop-network.ts` 使用 `electron.net.fetch` 转发到固定 `127.0.0.1:<port>`，并设置 `redirect: 'manual'`；Token 仍只在 Main 完成最终同源校验后注入。

## 8. 发布后检查

1. 冷启动先显示 Codex 检测页。
2. 真实 hello Probe 成功后进入 Dashboard 。
3. 连续刷新五次不重复 Probe。
4. 关闭窗口后应用进入托盘，任务继续。
5. `opencreator://tasks` 和 `opencreator://thread/<id>` 聚焦现有实例。
6. 系统通知点击进入正确任务。
7. 真正退出后无 Daemon 或 Codex 子进程残留。
8. 日志和诊断文件中没有 token。
9. 更新检查直接使用 GitHub Releases，不依赖 `OPENCREATOR_UPDATE_URL`。
10. 构建清单中的 package root 与 verify、E2E 使用的产物一致。

## 9. 回滚

发生严重回归、签名异常或自动更新异常时，按以下顺序回滚：

1. **冻结有问题版本的自动更新分发**：先核对上一稳定 tag 与当前 Release 附件列表，不要删除历史 Release 或改动已发布安装包字节。
   ```bash
   gh release view v<bad-version> --json tagName,assets
   gh release view v<prev-good-version> --json tagName,assets
   ```
2. **恢复更新元数据与校验清单**（在 GitHub Releases 页面将 `v<bad-version>` 标记为 pre-release，并将 `v<prev-good-version>` 重新设为 latest，是最快的紧急止血手段；仅当 `master` 已精确回退到与 `v<prev-good-version>` 相同的 `apps/desktop/package.json` 版本及 `buildInputDigest`、且候选产物仍在 90 天保留期内时，才可运行 `target=publish` 重发元数据）：
   ```bash
   # 仅在 master 版本号与 buildInputDigest 均与 v<prev-good-version> 一致、且 90 天候选产物未过期时执行
   gh workflow run desktop-release.yml --ref master -f target=publish -f release_tag=v<prev-good-version>
   # 若需紧急人工恢复或核对元数据，下载上一稳定版本的 latest*.yml 与 SHA256SUMS.txt 并实际执行 SHA-256 校验
   gh release download v<prev-good-version> -p "latest*.yml" -p "SHA256SUMS.txt" -D /tmp/oc-rollback
   (cd /tmp/oc-rollback && grep -E "  latest.*\.yml$" SHA256SUMS.txt | shasum -a 256 -c -)
   # Linux 可改用 sha256sum -c -；如需校验安装包本身，需同时下载对应安装包并核对其 SHA256SUMS.txt 条目或 Release assets[].digest
   ```
   若已发布过更高版本且无法满足 `target=publish` 的同指纹前置条件，保持 `v<bad-version>` 为 pre-release、`v<prev-good-version>` 为 latest，并从 `master` 发布新的前向修复版本（fix-forward tag）。
3. **保留并备份用户数据**：严禁删除用户 `userData`、严禁降级或覆盖用户 `CODEX_HOME`。数据库文件为 `app.sqlite`（启用了 `WAL` 模式）。回滚或排查前优先完全退出 Desktop 与 Daemon，使用 SQLite 在线备份命令生成一致性副本并校验完整性：
   ```bash
   # macOS 示例（冷文件复制时须连同 app.sqlite-wal / app.sqlite-shm 一并备份）
   sqlite3 ~/.opencreator/data/app.sqlite ".backup '/tmp/app.sqlite.bak'"
   sqlite3 /tmp/app.sqlite.bak "PRAGMA integrity_check;"
   ```
   ```powershell
   # Windows PowerShell 示例（退出 Desktop 与 Daemon 后冷备份 app.sqlite 及其 WAL/SHM）
   $dataDir = "$env:USERPROFILE\.opencreator\data"
   New-Item -ItemType Directory -Force -Path "$env:TEMP\oc-backup" | Out-Null
   Copy-Item "$dataDir\app.sqlite*" -Destination "$env:TEMP\oc-backup\" -Force
   ```
4. **处理 schema 不兼容**：若问题版本已执行不可逆 SQLite migration，不得强行用旧版客户端写入新 schema 数据；保留 `/tmp/app.sqlite.bak`（或 `$env:TEMP\oc-backup\`）与当前 `~/.opencreator/data` 目录，优先发布前向修复版本（fix-forward）。
5. **回滚后验证清单**：
   - 安装 `v<prev-good-version>` 后确认冷启动、Codex 检测、默认项目与历史会话读取正常。
   - 确认自动更新检查不再提示 `v<bad-version>`。
   - 确认 `~/.opencreator/logs/desktop-main.log` 与诊断包无 Token 泄露及连续崩溃。

环境缺失导致无法完成的签名、公证、干净机、Windows 和真实升级验证，必须在最终验收报告中标记为 `BLOCKED_ENV` 或 `NOT_RUN`，不能记为 `PASS`。
