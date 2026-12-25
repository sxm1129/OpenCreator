package deps

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"krillin-ai/config"
	"krillin-ai/internal/resourcepath"
	"krillin-ai/internal/storage"
	"krillin-ai/log"
	"krillin-ai/pkg/util"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"go.uber.org/zap"
)

const pinnedYtDlpVersion = "2026.12.18.232715"

// Official SHA-256 pins verified against GitHub release checksums/digests and ModelScope file metadata.
var pinnedDependencySHA256 = map[string]string{
	// yt-dlp 2026.12.18.232715
	"https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/download/2026.12.18.232715/yt-dlp_linux":         "518a0e9b76f047eb12c4a08446e56a9c9e8ab8e1d277ec1e0fba635e54eb651f",
	"https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/download/2026.12.18.232715/yt-dlp_linux_aarch64": "dbdc724775dd24d83f6d762ee1c4e3c1c8d5d9538e1a147b734c50e1740f3589",
	"https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/download/2026.12.18.232715/yt-dlp_macos":         "a0ef3577f302b383eb9f05843118c04cd62adf8720d671d1b5bb5c7b4f2b4b72",
	"https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/download/2026.12.18.232715/yt-dlp.exe":           "a43298ed80e0b3217a8a67a8e2d71a9672075d6c23b48435f8a62a14d1253134",
	"https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/download/2026.12.18.232715/yt-dlp_arm64.exe":     "30a50afdf3b24700dac74556b21b3a1b0296ca233673c01ecbdd638170e31451",
	// edge-tts v0.0.1
	"https://github.com/puji4810/edge-tts-pkg/releases/download/v0.0.1/edge-tts-linux-amd64": "010b575afa533e82baceabfa4dcc32c6f6f8affbdd13236bb40cbbcb092414d1",
	"https://github.com/puji4810/edge-tts-pkg/releases/download/v0.0.1/edge-tts-linux-arm64": "da7a79dc07868516cb1084190fa4371a5d906747f10948b07bd86a9f59ec156f",
	"https://github.com/puji4810/edge-tts-pkg/releases/download/v0.0.1/edge-tts-macos-apple": "16c97718e6dc26ef53c38e6b70f2efbfbe01266c594806baadd9f41ce675f3a9",
	"https://github.com/puji4810/edge-tts-pkg/releases/download/v0.0.1/edge-tts-macos-intel": "089d6a975adc812fa79300bfa5c27a3d3d654df11fd3aef6abe1a246c2d8fe98",
	"https://github.com/puji4810/edge-tts-pkg/releases/download/v0.0.1/edge-tts-windows.exe": "496094bc802fe670dfdeedf479ddee7892dde096e61b26f13532c451ffd7a455",
	// ModelScope KrillinAI_dependency_cn
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffmpeg-6.1-linux-64.zip":               "8bb4a27f5fd02f3dd9a5e75c9eddf6ace1d50a08929ee0d20bbf17eb467fb711",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffmpeg-6.1-macos-64.zip":               "ffcd56ce5ef50c4d36d675b0ee80674f5a0869f94746460ff5d058a33cbd3128",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffmpeg-6.1-win-64.zip":                 "b0fb4bcef9d4b5f7a77d2e4854f80d4ce3e43809bc29fd1f97caa1b467f96993",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffprobe-6.1-linux-64.zip":              "cb690c360042b51d9e901db2b0185c585330c1067b5c5edf0b6a5e26e0375e2a",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffprobe-6.1-macos-64.zip":              "878ab8787ca6c48a11cb668c01d544be4c1bf655637d719cdf3b3179841545f2",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffprobe-6.1-win-64.zip":                "3c0ea2856cf65edff23a2d4e76b1ceabba65fe8b1bed684ee2eeba24aa9427c3",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/Faster-Whisper-XXL_r192.3.1_linux.zip": "f01cf0cb30593e5b47e746dae1b536440f374fd6074fe108b1d407cc7db2f139",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/Faster-Whisper-XXL_r194.5_windows.zip": "a329a8e079e971a40fb8b133773d8bcb316a2ce253f0ff7008d996f308f14877",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/faster-whisper-tiny.zip":               "8870b31777025e654120c605b7f4520d91efaf25dddf69221e52a5b43d9c628e",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/faster-whisper-medium.zip":             "8da24040b3efe4e2293aaabd0860ce4c16cf178571e800522f183d4b47850673",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/faster-whisper-large-v2.zip":           "715da20a8ed696d08cdf1c3fb550fff87bc47500311a0d3a5438db913c011c46",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/whispercpp-windows-cuda.zip":           "d95fda2f89728a76972143aac800927aa8bda2dcbca9a1dbb3a9b58c44eb1f60",
	"https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/whisperkit-large-v2.zip":               "033c24fc20a432886a26aa8bc90de42bd5948654f131cecb60d5668b20dbb1cb",
}

func computeFileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func downloadPinnedDependency(url, destPath, proxy string) error {
	return downloadAndVerifySHA256(url, destPath, proxy, util.DownloadFile)
}

func downloadAndVerifySHA256(url, destPath, proxy string, downloader func(string, string, string) error) error {
	expected, ok := pinnedDependencySHA256[url]
	if !ok || len(expected) != 64 {
		return fmt.Errorf("refusing to download unpinned dependency URL: %s", url)
	}
	tmpFile, err := os.CreateTemp(filepath.Dir(destPath), filepath.Base(destPath)+".*.partial")
	if err != nil {
		return fmt.Errorf("failed to create temporary download file: %w", err)
	}
	partial := tmpFile.Name()
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(partial)
		return fmt.Errorf("failed to close temporary download file: %w", err)
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(partial)
		}
	}()
	if err := downloader(url, partial, proxy); err != nil {
		return err
	}
	actual, err := computeFileSHA256(partial)
	if err != nil {
		return fmt.Errorf("failed to hash downloaded dependency: %w", err)
	}
	if subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) != 1 {
		return fmt.Errorf("dependency SHA-256 mismatch for %s: expected %s, got %s", url, expected, actual)
	}
	if err := os.Rename(partial, destPath); err != nil {
		return fmt.Errorf("failed to move verified dependency into place: %w", err)
	}
	cleanup = false
	return nil
}

func CheckDependency() error {
	if err := CheckCoreDependencies(); err != nil {
		return err
	}
	if err := CheckTranscriptionDependency(); err != nil {
		return err
	}
	return CheckTTSDependency()
}

func CheckCoreDependencies() error {
	if resourcepath.Offline() {
		return configurePackagedCoreDependencies()
	}
	err := checkAndDownloadFfmpeg()
	if err != nil {
		log.GetLogger().Error("ffmpeg环境准备失败", zap.Error(err))
		return err
	}
	err = checkAndDownloadFfprobe()
	if err != nil {
		log.GetLogger().Error("ffprobe环境准备失败", zap.Error(err))
		return err
	}
	err = checkAndDownloadYtDlp()
	if err != nil {
		log.GetLogger().Error("yt-dlp环境准备失败", zap.Error(err))
		return err
	}
	return nil
}

func CheckTranscriptionDependency() error {
	if resourcepath.Offline() {
		return configurePackagedTranscriptionDependency()
	}
	var err error
	provider := config.Snapshot().Transcribe.Provider
	if provider == "fasterwhisper" {
		err = checkFasterWhisper()
		if err != nil {
			log.GetLogger().Error("fasterwhisper环境准备失败", zap.Error(err))
			return err
		}
		err = checkModel("fasterwhisper")
		if err != nil {
			log.GetLogger().Error("本地模型环境准备失败", zap.Error(err))
			return err
		}
	}
	if provider == "whisperkit" {
		if err = checkWhisperKit(); err != nil {
			log.GetLogger().Error("whisperkit环境准备失败", zap.Error(err))
			return err
		}
		err = checkModel("whisperkit")
		if err != nil {
			log.GetLogger().Error("本地模型环境准备失败", zap.Error(err))
			return err
		}
	}
	if provider == "whisperx" {
		err = checkWhisperX()
		if err != nil {
			log.GetLogger().Error("whisperx环境准备失败", zap.Error(err))
			return err
		}
		err = checkModel("whisperx")
		if err != nil {
			log.GetLogger().Error("本地模型环境准备失败", zap.Error(err))
			return err
		}
	}
	if provider == "whispercpp" {
		if err = checkWhispercpp(); err != nil {
			log.GetLogger().Error("whispercpp环境准备失败", zap.Error(err))
			return err
		}
		err = checkModel("whispercpp")
		if err != nil {
			log.GetLogger().Error("whispercpp本地模型环境准备失败", zap.Error(err))
			return err
		}
	}
	return nil
}

func CheckTTSDependency() error {
	if config.Snapshot().Tts.Provider == "edge-tts" {
		if err := checkEdgeTts(); err != nil {
			log.GetLogger().Error("edge-tts环境准备失败", zap.Error(err))
			return err
		}
	}
	return nil
}

func configurePackagedCoreDependencies() error {
	var err error
	if storage.FfmpegPath, err = packagedExecutable("ffmpeg"); err != nil {
		return err
	}
	if storage.FfprobePath, err = packagedExecutable("ffprobe"); err != nil {
		return err
	}
	storage.YtdlpPrefixArgs = nil
	if command := os.Getenv("OPENCREATOR_YT_DLP_COMMAND"); command != "" {
		var args []string
		if err := json.Unmarshal([]byte(command), &args); err != nil || len(args) == 0 || !filepath.IsAbs(args[0]) {
			return fmt.Errorf("invalid OPENCREATOR_YT_DLP_COMMAND")
		}
		info, err := os.Stat(args[0])
		if err != nil || !info.Mode().IsRegular() {
			return fmt.Errorf("yt-dlp interpreter is unavailable: %s", args[0])
		}
		storage.YtdlpPath = args[0]
		storage.YtdlpPrefixArgs = append([]string{}, args[1:]...)
		return nil
	}
	if storage.YtdlpPath, err = packagedExecutable("yt-dlp"); err != nil {
		return err
	}
	return nil
}

func configurePackagedTranscriptionDependency() error {
	var err error
	snap := config.Snapshot()
	switch snap.Transcribe.Provider {
	case "fasterwhisper":
		name := "faster-whisper"
		if runtime.GOOS == "windows" {
			name += ".exe"
		}
		if storage.FasterwhisperPath, err = resourcepath.RequireFile("bin", name); err != nil {
			return err
		}
		if _, err = resourcepath.RequireDir("models", "fasterwhisper", fmt.Sprintf("faster-whisper-%s", snap.Transcribe.Fasterwhisper.Model)); err != nil {
			return err
		}
	case "whispercpp":
		name := "whisper-cli"
		if runtime.GOOS == "windows" {
			name += ".exe"
		}
		if storage.WhispercppPath, err = resourcepath.RequireFile("bin", "whispercpp", name); err != nil {
			return err
		}
		if _, err = resourcepath.RequireFile("models", "whispercpp", fmt.Sprintf("ggml-%s.bin", snap.Transcribe.Whispercpp.Model)); err != nil {
			return err
		}
	case "whisperkit":
		if storage.WhisperKitPath, err = packagedExecutable("whisperkit-cli"); err != nil {
			return err
		}
		if _, err = resourcepath.RequireDir(
			"models",
			"whisperkit",
			fmt.Sprintf("openai_whisper-%s", snap.Transcribe.Whisperkit.Model),
		); err != nil {
			return err
		}
	}
	return nil
}

func packagedExecutable(name string) (string, error) {
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return resourcepath.RequireFile("bin", name)
}

// 检测并安装ffmpeg
func checkAndDownloadFfmpeg() error {
	// 检查ffmpeg是否已经安装
	_, err := exec.LookPath("ffmpeg")
	if err == nil {
		log.GetLogger().Info("已找到ffmpeg")
		storage.FfmpegPath = "ffmpeg"
		return nil
	}

	ffmpegBinFilePath := "./bin/ffmpeg"
	if runtime.GOOS == "windows" {
		ffmpegBinFilePath += ".exe"
	}
	// 先前下载过的
	if _, err = os.Stat(ffmpegBinFilePath); err == nil {
		log.GetLogger().Info("已找到ffmpeg")
		storage.FfmpegPath = ffmpegBinFilePath
		return nil
	}

	log.GetLogger().Info("没有找到ffmpeg，即将开始自动安装")
	// 确保./bin目录存在
	err = os.MkdirAll("./bin", 0755)
	if err != nil {
		log.GetLogger().Error("创建./bin目录失败", zap.Error(err))
		return err
	}

	var ffmpegURL string
	if runtime.GOOS == "linux" {
		ffmpegURL = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffmpeg-6.1-linux-64.zip"
	} else if runtime.GOOS == "darwin" {
		ffmpegURL = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffmpeg-6.1-macos-64.zip"
	} else if runtime.GOOS == "windows" {
		ffmpegURL = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffmpeg-6.1-win-64.zip"
	} else {
		log.GetLogger().Error("不支持你当前的操作系统", zap.String("当前系统", runtime.GOOS))
		return fmt.Errorf("unsupported OS: %s", runtime.GOOS)
	}

	// 下载
	ffmpegDownloadPath := "./bin/ffmpeg.zip"
	err = downloadPinnedDependency(ffmpegURL, ffmpegDownloadPath, config.Snapshot().App.Proxy)
	if err != nil {
		log.GetLogger().Error("下载ffmpeg失败", zap.Error(err))
		return err
	}
	err = util.Unzip(ffmpegDownloadPath, "./bin")
	if err != nil {
		log.GetLogger().Error("解压ffmpeg失败", zap.Error(err))
		return err
	}
	log.GetLogger().Info("ffmpeg解压成功")

	if runtime.GOOS != "windows" {
		err = os.Chmod(ffmpegBinFilePath, 0755)
		if err != nil {
			log.GetLogger().Error("设置文件权限失败", zap.Error(err))
			return err
		}
	}

	storage.FfmpegPath = ffmpegBinFilePath
	log.GetLogger().Info("ffmpeg安装完成", zap.String("路径", ffmpegBinFilePath))

	return nil
}

// 检测并安装ffprobe
func checkAndDownloadFfprobe() error {
	// 检查检测并安装ffprobe是否已经安装
	_, err := exec.LookPath("ffprobe")
	if err == nil {
		log.GetLogger().Info("已找到ffprobe")
		storage.FfprobePath = "ffprobe"
		return nil
	}

	ffprobeBinFilePath := "./bin/ffprobe"
	if runtime.GOOS == "windows" {
		ffprobeBinFilePath += ".exe"
	}
	// 先前下载过的
	if _, err = os.Stat(ffprobeBinFilePath); err == nil {
		log.GetLogger().Info("已找到ffprobe")
		storage.FfprobePath = ffprobeBinFilePath
		return nil
	}

	log.GetLogger().Info("没有找到ffprobe，即将开始自动安装")
	// 确保./bin目录存在
	err = os.MkdirAll("./bin", 0755)
	if err != nil {
		log.GetLogger().Error("创建./bin目录失败", zap.Error(err))
		return err
	}

	var ffprobeURL string
	if runtime.GOOS == "linux" {
		ffprobeURL = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffprobe-6.1-linux-64.zip"
	} else if runtime.GOOS == "darwin" {
		ffprobeURL = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffprobe-6.1-macos-64.zip"
	} else if runtime.GOOS == "windows" {
		ffprobeURL = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/ffprobe-6.1-win-64.zip"
	} else {
		log.GetLogger().Error("不支持你当前的操作系统", zap.String("当前系统", runtime.GOOS))
		return fmt.Errorf("unsupported OS: %s", runtime.GOOS)
	}

	// 下载
	ffprobeDownloadPath := "./bin/ffprobe.zip"
	err = downloadPinnedDependency(ffprobeURL, ffprobeDownloadPath, config.Snapshot().App.Proxy)
	if err != nil {
		log.GetLogger().Error("下载ffprobe失败", zap.Error(err))
		return err
	}
	err = util.Unzip(ffprobeDownloadPath, "./bin")
	if err != nil {
		log.GetLogger().Error("解压ffprobe失败", zap.Error(err))
		return err
	}
	log.GetLogger().Info("ffprobe解压成功")

	if runtime.GOOS != "windows" {
		err = os.Chmod(ffprobeBinFilePath, 0755)
		if err != nil {
			log.GetLogger().Error("设置文件权限失败", zap.Error(err))
			return err
		}
	}

	storage.FfprobePath = ffprobeBinFilePath
	log.GetLogger().Info("ffprobe安装完成", zap.String("路径", ffprobeBinFilePath))

	return nil
}

// 检测并安装yt-dlp
func checkAndDownloadYtDlp() error {
	path, err := resolveYtDlpDependency(defaultYtDlpDependencyEnv())
	if err != nil {
		return err
	}
	storage.YtdlpPath = path
	return nil
}

type ytdlpDependencyEnv struct {
	goos            string
	goarch          string
	proxy           string
	lastCheckPath   string
	allowSelfUpdate bool
	now             func() time.Time
	lookPath        func(string) (string, error)
	stat            func(string) (os.FileInfo, error)
	mkdirAll        func(string, os.FileMode) error
	downloadFile    func(string, string, string) error
	chmod           func(string, os.FileMode) error
	runCommand      func(string, ...string) ([]byte, error)
}

func defaultYtDlpDependencyEnv() ytdlpDependencyEnv {
	return ytdlpDependencyEnv{
		goos:            runtime.GOOS,
		goarch:          runtime.GOARCH,
		proxy:           config.Snapshot().App.Proxy,
		lastCheckPath:   filepath.Join("bin", ".yt-dlp-last-check"),
		allowSelfUpdate: os.Getenv("KRILLINAI_ALLOW_YTDLP_SELF_UPDATE") == "1",
		now:             time.Now,
		lookPath:        exec.LookPath,
		stat:            os.Stat,
		mkdirAll:        os.MkdirAll,
		downloadFile:    downloadPinnedDependency,
		chmod:           os.Chmod,
		runCommand: func(name string, args ...string) ([]byte, error) {
			return exec.Command(name, args...).CombinedOutput()
		},
	}
}

func resolveYtDlpDependency(env ytdlpDependencyEnv) (string, error) {
	if path, err := env.lookPath("yt-dlp"); err == nil {
		log.GetLogger().Info("已找到yt-dlp")
		if !env.allowSelfUpdate || recentlyCheckedYtDlp(env) {
			return "yt-dlp", nil
		}
		if err = updateYtDlpBinary(env, path); err != nil {
			log.GetLogger().Warn("系统yt-dlp自更新失败，将下载固定版本到本地bin", zap.Error(err))
			ytdlpBinFilePath := ytDlpBundledPath(env.goos)
			if err = env.mkdirAll("./bin", 0755); err != nil {
				log.GetLogger().Error("创建./bin目录失败", zap.Error(err))
				return "", err
			}
			if err = downloadLatestYtDlp(env, ytdlpBinFilePath); err != nil {
				return "", err
			}
			markYtDlpChecked(env)
			return ytdlpBinFilePath, nil
		}
		markYtDlpChecked(env)
		return "yt-dlp", nil
	}

	ytdlpBinFilePath := ytDlpBundledPath(env.goos)
	if _, err := env.stat(ytdlpBinFilePath); err == nil {
		log.GetLogger().Info("已找到ytdlp")
		if !env.allowSelfUpdate || recentlyCheckedYtDlp(env) {
			return ytdlpBinFilePath, nil
		}
		if err := updateYtDlpBinary(env, ytdlpBinFilePath); err != nil {
			log.GetLogger().Warn("yt-dlp自更新失败，将下载固定版本覆盖", zap.Error(err))
			if err = downloadLatestYtDlp(env, ytdlpBinFilePath); err != nil {
				return "", err
			}
		}
		markYtDlpChecked(env)
		return ytdlpBinFilePath, nil
	}

	log.GetLogger().Info("没有找到yt-dlp，即将开始自动安装")
	if err := env.mkdirAll("./bin", 0755); err != nil {
		log.GetLogger().Error("创建./bin目录失败", zap.Error(err))
		return "", err
	}
	if err := downloadLatestYtDlp(env, ytdlpBinFilePath); err != nil {
		return "", err
	}
	markYtDlpChecked(env)
	return ytdlpBinFilePath, nil
}

func updateYtDlpBinary(env ytdlpDependencyEnv, path string) error {
	args := []string{"--update-to", "stable"}
	if env.proxy != "" {
		args = append(args, "--proxy", env.proxy)
	}
	output, err := env.runCommand(path, args...)
	if err != nil {
		log.GetLogger().Warn("yt-dlp更新到stable失败", zap.String("path", path), zap.String("output", string(output)), zap.Error(err))
		return err
	}
	log.GetLogger().Info("yt-dlp已更新到stable通道", zap.String("path", path), zap.String("output", string(output)))
	return nil
}

func recentlyCheckedYtDlp(env ytdlpDependencyEnv) bool {
	if env.lastCheckPath == "" || env.now == nil {
		return false
	}
	data, err := os.ReadFile(env.lastCheckPath)
	if err != nil {
		return false
	}
	last, err := time.Parse(time.RFC3339, strings.TrimSpace(string(data)))
	if err != nil {
		return false
	}
	return env.now().Sub(last) < 24*time.Hour
}

func markYtDlpChecked(env ytdlpDependencyEnv) {
	if env.lastCheckPath == "" || env.now == nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(env.lastCheckPath), 0755); err != nil {
		log.GetLogger().Warn("创建yt-dlp更新时间缓存目录失败", zap.Error(err))
		return
	}
	if err := os.WriteFile(env.lastCheckPath, []byte(env.now().UTC().Format(time.RFC3339)), 0644); err != nil {
		log.GetLogger().Warn("写入yt-dlp更新时间缓存失败", zap.Error(err))
	}
}

func downloadLatestYtDlp(env ytdlpDependencyEnv, path string) error {
	ytDlpURL, err := latestYtDlpStableURL(env.goos, env.goarch)
	if err != nil {
		log.GetLogger().Error("不支持你当前的操作系统", zap.String("当前系统", env.goos), zap.String("当前架构", env.goarch))
		return err
	}
	if err = env.downloadFile(ytDlpURL, path, env.proxy); err != nil {
		log.GetLogger().Error("下载yt-dlp失败", zap.Error(err))
		return err
	}
	if env.goos != "windows" {
		if err = env.chmod(path, 0755); err != nil {
			log.GetLogger().Error("设置文件权限失败", zap.Error(err))
			return err
		}
	}
	log.GetLogger().Info("yt-dlp安装完成", zap.String("路径", path))
	return nil
}

func ytDlpBundledPath(goos string) string {
	if goos == "windows" {
		return "./bin/yt-dlp.exe"
	}
	return "./bin/yt-dlp"
}

func latestYtDlpStableURL(goos, goarch string) (string, error) {
	const base = "https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/download/" + pinnedYtDlpVersion + "/"
	switch goos {
	case "linux":
		if goarch == "arm64" {
			return base + "yt-dlp_linux_aarch64", nil
		}
		if goarch == "amd64" || goarch == "" {
			return base + "yt-dlp_linux", nil
		}
	case "darwin":
		return base + "yt-dlp_macos", nil
	case "windows":
		if goarch == "arm64" {
			return base + "yt-dlp_arm64.exe", nil
		}
		return base + "yt-dlp.exe", nil
	}
	return "", fmt.Errorf("unsupported OS or architecture: %s/%s", goos, goarch)
}

// 检测faster whisper
func checkFasterWhisper() error {
	var (
		filePath string
		err      error
	)
	if runtime.GOOS == "windows" {
		filePath = "./bin/faster-whisper/Faster-Whisper-XXL/faster-whisper-xxl.exe"
	} else if runtime.GOOS == "linux" {
		filePath = "./bin/faster-whisper/Whisper-Faster-XXL/whisper-faster-xxl"
	} else {
		return fmt.Errorf("fasterwhisper不支持你当前的操作系统: %s，请选择其它transcription provider", runtime.GOOS)
	}
	if _, err = os.Stat(filePath); os.IsNotExist(err) {
		log.GetLogger().Info("没有找到faster-whisper，即将开始自动下载，文件较大请耐心等待")
		err = os.MkdirAll("./bin", 0755)
		if err != nil {
			log.GetLogger().Error("创建./bin目录失败", zap.Error(err))
			return err
		}
		var downloadUrl string
		if runtime.GOOS == "windows" {
			downloadUrl = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/Faster-Whisper-XXL_r194.5_windows.zip"
		} else {
			downloadUrl = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/Faster-Whisper-XXL_r192.3.1_linux.zip"
		}
		err = downloadPinnedDependency(downloadUrl, "./bin/faster-whisper.zip", config.Snapshot().App.Proxy)
		if err != nil {
			log.GetLogger().Error("下载faster-whisper失败", zap.Error(err))
			return err
		}
		log.GetLogger().Info("开始解压faster-whisper")
		err = util.Unzip("./bin/faster-whisper.zip", "./bin/faster-whisper/")
		if err != nil {
			log.GetLogger().Error("解压faster-whisper失败", zap.Error(err))
			return err
		}
	}
	if runtime.GOOS != "windows" {
		err = os.Chmod(filePath, 0755)
		if err != nil {
			log.GetLogger().Error("设置文件权限失败", zap.Error(err))
			return err
		}
	}
	storage.FasterwhisperPath = filePath
	log.GetLogger().Info("faster-whisper检查完成", zap.String("路径", filePath))
	return nil
}

// 检测whisperkit
func checkWhisperKit() error {
	cmd := exec.Command("which", "whisperkit-cli")
	err := cmd.Run()
	if err != nil {
		log.GetLogger().Info("没有找到whisperkit-cli，即将开始自动安装")
		cmd = exec.Command("brew", "install", "whisperkit-cli")
		output, err := cmd.CombinedOutput()
		if err != nil {
			log.GetLogger().Error("whisperkit-cli 安装失败", zap.String("info", string(output)), zap.Error(err))
			return err
		}
		log.GetLogger().Info("whisperkit-cli 安装成功")
	}
	storage.WhisperKitPath = "whisperkit-cli"
	log.GetLogger().Info("检测到whisperkit-cli已安装")
	return nil
}

// 检测whisperx
func checkWhisperX() error {
	var (
		filePath  string
		_filePath string
		err       error
	)
	if runtime.GOOS == "windows" {
		filePath = "whisperx"
		_filePath = ".\\bin\\whisperx\\.venv\\Scripts\\whisperx.exe"
	} else if runtime.GOOS == "linux" {
		filePath = "./bin/whisperx/.venv/bin/whisperx"
		_filePath = "./bin/whisperx/.venv/bin/whisperx"
	} else {
		return fmt.Errorf("WhisperX不支持你当前的操作系统: %s，请选择WhisperKit", runtime.GOOS)
	}

	if _, err = os.Stat(_filePath); os.IsNotExist(err) {
		var cmd *exec.Cmd
		// TODO: 下载压缩包
		// log.GetLogger().Info("没有找到WhisperX，即将开始自动下载，文件较大请耐心等待")
		// err = os.MkdirAll("./bin", 0755)
		// if err != nil {
		// 	log.GetLogger().Error("创建./bin目录失败", zap.Error(err))
		// 	return err
		// }
		// var downloadUrl string
		// if runtime.GOOS == "windows" {
		// 	downloadUrl = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/WhisperX_win.zip"
		// } else if runtime.GOOS == "darwin" {
		// 	downloadUrl = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/WhisperX_linux.zip"
		// } else {
		// 	downloadUrl = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/WhisperX_mac.zip"
		// }
		// err = util.DownloadFile(downloadUrl, "./bin/WhisperX.zip", config.Conf.App.Proxy)
		// if err != nil {
		// 	log.GetLogger().Error("下载WhisperX失败", zap.Error(err))
		// 	return err
		// }
		log.GetLogger().Info("开始解压WhisperX")
		err = util.Unzip("./bin/WhisperX.zip", "./bin/whisperx/")
		if err != nil {
			log.GetLogger().Error("解压WhisperX失败", zap.Error(err))
			return err
		}
		if runtime.GOOS == "windows" {
			cmd = exec.Command(".\\bin\\whisperx\\python\\python.exe", "-m", "venv", ".\\bin\\whisperx\\.venv")
			output, err := cmd.CombinedOutput()
			if err != nil {
				log.GetLogger().Error("创建python虚拟环境失败", zap.String("info", string(output)), zap.Error(err))
				return err
			}
			cmd = exec.Command(".\\bin\\whisperx\\.venv\\Scripts\\activate", "&&", "pip", "install", "-r", ".\\bin\\whisperx\\requirements_win.txt")
			cmd.CombinedOutput()
		} else {
			os.Chmod("./bin/whisperx/python/bin/python3.12", 0755)
			os.Chmod("./bin/whisperx/install.sh", 0755)
			log.GetLogger().Info("开始安装WhisperX")
			cmd = exec.Command("bash", "./bin/whisperx/install.sh")
			output, err := cmd.CombinedOutput()
			if err != nil {
				log.GetLogger().Error("WhisperX 安装失败", zap.String("info", string(output)), zap.Error(err))
				return err
			}
		}
		log.GetLogger().Info("WhisperX 安装成功")
	}

	storage.WhisperXPath = filePath
	log.GetLogger().Info("WhisperX检查完成", zap.String("路径", _filePath))
	return nil
}

// 检测whispercpp
func checkWhispercpp() error {
	var (
		filePath string
		err      error
	)
	if runtime.GOOS == "windows" {
		filePath = filepath.Join("bin", "whispercpp", "whisper-cli.exe")
	} else {
		return fmt.Errorf("whisper.cpp不支持你当前的操作系统: %s，请选择其它transcription provider", runtime.GOOS)
	}
	if _, err = os.Stat(filePath); os.IsNotExist(err) {
		log.GetLogger().Info("没有找到whispercpp，即将开始自动下载，文件较大请耐心等待")
		err = os.MkdirAll("bin", 0755)
		if err != nil {
			log.GetLogger().Error("创建./bin目录失败", zap.Error(err))
			return err
		}
		var downloadUrl string
		if runtime.GOOS == "windows" {
			downloadUrl = "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/whispercpp-windows-cuda.zip"
		}
		zipFilePath := filepath.Join("bin", "whispercpp-windows-cuda.zip")
		err = downloadPinnedDependency(downloadUrl, zipFilePath, config.Snapshot().App.Proxy)
		if err != nil {
			log.GetLogger().Error("下载whispercpp失败", zap.Error(err))
			return err
		}
		log.GetLogger().Info("开始解压whispercpp")
		err = util.Unzip(zipFilePath, filepath.Join("bin", "whispercpp")+string(filepath.Separator))
		if err != nil {
			log.GetLogger().Error("解压whispercpp失败", zap.Error(err))
			return err
		}
	}
	if runtime.GOOS != "windows" {
		err = os.Chmod(filePath, 0755)
		if err != nil {
			log.GetLogger().Error("设置文件权限失败", zap.Error(err))
			return err
		}
	}
	storage.WhispercppPath = filePath
	log.GetLogger().Info("whispercpp检查完成", zap.String("路径", filePath))
	return nil
}

// 检测本地模型
func checkModel(whisperType string) error {
	var err error
	if _, err = os.Stat("./models/whisperkit"); os.IsNotExist(err) {
		err = os.MkdirAll("./models/whisperkit", 0755)
		if err != nil {
			log.GetLogger().Error("创建./models目录失败", zap.Error(err))
			return err
		}
	}
	// 模型文件
	var model string
	var modelPath string // cli中使用的model path
	snap := config.Snapshot()
	switch whisperType {
	case "fasterwhisper":
		model = snap.Transcribe.Fasterwhisper.Model
		modelPath = fmt.Sprintf("./models/faster-whisper-%s/model.bin", model)
		if _, err = os.Stat(modelPath); os.IsNotExist(err) {
			// 下载
			log.GetLogger().Info(fmt.Sprintf("没有找到模型文件%s,即将开始自动下载", modelPath))
			downloadUrl := fmt.Sprintf("https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/faster-whisper-%s.zip", model)
			err = downloadPinnedDependency(downloadUrl, fmt.Sprintf("./models/faster-whisper-%s.zip", model), snap.App.Proxy)
			if err != nil {
				log.GetLogger().Error("下载fasterwhisper模型失败", zap.Error(err))
				return err
			}
			err = util.Unzip(fmt.Sprintf("./models/faster-whisper-%s.zip", model), fmt.Sprintf("./models/faster-whisper-%s/", model))
			if err != nil {
				log.GetLogger().Error("解压模型失败", zap.Error(err))
				return err
			}
			log.GetLogger().Info("模型下载完成", zap.String("路径", modelPath))
		}
	//case "whisperx":
	//	// TODO: upload models
	//	model = config.Conf.Transcribe.Whisperx.Model
	//	modelDir := fmt.Sprintf("./models/whisperx/models--Systran--faster-whisper-%s", model)
	//	if _, err = os.Stat(modelDir); os.IsNotExist(err) {
	//		log.GetLogger().Info(fmt.Sprintf("没有找到WhisperX模型%s,即将开始自动下载", modelDir))
	//		// downloadUrl := fmt.Sprintf("https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/WhisperX_models_%s.zip", model)
	//		// err = util.DownloadFile(downloadUrl, fmt.Sprintf("./models/WhisperX_models_%s.zip", model), config.Conf.App.Proxy)
	//		// if err != nil {
	//		// 	log.GetLogger().Info("下载WhisperX模型失败", zap.Error(err))
	//		// 	return err
	//		// }
	//		err = util.Unzip(fmt.Sprintf("./models/WhisperX_models_%s.zip", model), "./models/whisperx/")
	//		if err != nil {
	//			log.GetLogger().Error("解压模型失败", zap.Error(err))
	//			return err
	//		}
	//		log.GetLogger().Info("WhisperX模型下载完成", zap.String("路径", modelDir))
	//	}
	case "whispercpp":
		model = snap.Transcribe.Whispercpp.Model
		modelPath = fmt.Sprintf("./models/whispercpp/ggml-%s.bin", model)
		if _, err = os.Stat(modelPath); os.IsNotExist(err) {
			log.GetLogger().Info(fmt.Sprintf("没有找到whisper.cpp模型%s,即将开始自动下载", modelPath))
			downloadUrl := fmt.Sprintf("https://gitcode.com/hf_mirrors/ai-gitcode/whisper.cpp/blob/main/ggml-%s.bin", model)
			err = downloadPinnedDependency(downloadUrl, fmt.Sprintf("./models/whispercpp/ggml-%s.bin", model), snap.App.Proxy)
			if err != nil {
				log.GetLogger().Info("下载whisper.cpp模型失败", zap.Error(err))
				return err
			}
			log.GetLogger().Info("whisper.cpp模型下载完成", zap.String("路径", modelPath))
		}
	case "whisperkit":
		model = snap.Transcribe.Whisperkit.Model
		modelPath = fmt.Sprintf("./models/whisperkit/openai_whisper-%s", model)
		files, _ := os.ReadDir(modelPath)
		if len(files) == 0 {
			log.GetLogger().Info("没有找到whisperkit模型，即将开始自动下载")
			downloadUrl := "https://modelscope.cn/models/Maranello/KrillinAI_dependency_cn/resolve/master/whisperkit-large-v2.zip"
			err = downloadPinnedDependency(downloadUrl, "./models/whisperkit/openai_whisper-large-v2.zip", snap.App.Proxy)
			if err != nil {
				log.GetLogger().Info("下载whisperkit模型失败", zap.Error(err))
				return err
			}
			err = util.Unzip("./models/whisperkit/openai_whisper-large-v2.zip", "./models/whisperkit/")
			if err != nil {
				log.GetLogger().Error("解压whisperkit模型失败", zap.Error(err))
				return err
			}
			log.GetLogger().Info("whisperkit模型下载完成", zap.String("路径", modelPath))
		}
	}

	log.GetLogger().Info("模型检查完成", zap.String("路径", modelPath))
	return nil
}

func checkEdgeTts() error {
	// 检查edge-tts是否已经安装
	_, err := exec.LookPath("edge-tts")
	if err == nil {
		log.GetLogger().Info("已找到edge-tts")
		storage.EdgeTtsPath = "edge-tts"
		return nil
	}

	EdgeTtsBinFilePath := "./bin/edge-tts"
	if runtime.GOOS == "windows" {
		EdgeTtsBinFilePath += ".exe"
	}
	// 先前下载过的
	if _, err = os.Stat(EdgeTtsBinFilePath); err == nil {
		log.GetLogger().Info("已找到edge-tts")
		storage.EdgeTtsPath = EdgeTtsBinFilePath
		return nil
	}
	log.GetLogger().Info("没有找到edge-tts，即将开始自动安装")
	// 确保./bin目录存在
	err = os.MkdirAll("./bin", 0755)
	if err != nil {
		log.GetLogger().Error("创建./bin目录失败", zap.Error(err))
	}

	var downloadUrl string
	if runtime.GOOS == "windows" {
		downloadUrl = "https://github.com/puji4810/edge-tts-pkg/releases/download/v0.0.1/edge-tts-windows.exe"
	} else if runtime.GOOS == "linux" {
		if runtime.GOARCH == "amd64" {
			downloadUrl = "https://github.com/puji4810/edge-tts-pkg/releases/download/v0.0.1/edge-tts-linux-amd64"
		} else if runtime.GOARCH == "arm64" {
			downloadUrl = "https://github.com/puji4810/edge-tts-pkg/releases/download/v0.0.1/edge-tts-linux-arm64"
		} else {
			log.GetLogger().Error("不支持你当前的操作系统", zap.String("当前系统", runtime.GOOS))
			return fmt.Errorf("unsupported OS: %s", runtime.GOOS)
		}
	} else if runtime.GOOS == "darwin" {
		if runtime.GOARCH == "amd64" {
			downloadUrl = "https://github.com/puji4810/edge-tts-pkg/releases/download/v0.0.1/edge-tts-macos-intel"
		} else if runtime.GOARCH == "arm64" {
			downloadUrl = "https://github.com/puji4810/edge-tts-pkg/releases/download/v0.0.1/edge-tts-macos-apple"
		} else {
			log.GetLogger().Error("不支持你当前的操作系统", zap.String("当前系统", runtime.GOOS))
			return fmt.Errorf("unsupported OS: %s", runtime.GOOS)
		}
	} else {
		log.GetLogger().Error("不支持你当前的操作系统", zap.String("当前系统", runtime.GOOS))
		return fmt.Errorf("unsupported OS: %s", runtime.GOOS)
	}
	err = downloadPinnedDependency(downloadUrl, EdgeTtsBinFilePath, config.Snapshot().App.Proxy)
	if err != nil {
		log.GetLogger().Error("下载edge-tts失败", zap.Error(err))
		return err
	}
	storage.EdgeTtsPath = EdgeTtsBinFilePath
	log.GetLogger().Info("edge-tts安装完成", zap.String("路径", EdgeTtsBinFilePath))
	return nil
}
