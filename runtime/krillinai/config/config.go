package config

import (
	"errors"
	"krillin-ai/log"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/BurntSushi/toml"
	"go.uber.org/zap"
)

var (
	confMu       sync.RWMutex
	ConfigBackup Config // 用于在开始任务之前，检测配置是否更新，更新后要重启服务端
)

type App struct {
	SegmentDuration       int      `toml:"segment_duration"`
	TranscribeParallelNum int      `toml:"transcribe_parallel_num"`
	TranslateParallelNum  int      `toml:"translate_parallel_num"`
	TranscribeMaxAttempts int      `toml:"transcribe_max_attempts"`
	TranslateMaxAttempts  int      `toml:"translate_max_attempts"`
	MaxSentenceLength     int      `toml:"max_sentence_length"` // 原译每行字符目标；60时验收至65，其他值为硬上限；包含空格和标点
	EnableBlockVttBatch   bool     `toml:"enable_block_vtt_batch"`
	VttBatchSize          int      `toml:"vtt_batch_size"`
	TargetLanguageFirst   bool     `toml:"target_language_first"`    // 双语字幕中目标语言是否在上
	ShortSubtitleMaxChars int      `toml:"short_subtitle_max_chars"` // 短字幕原文按词分组的字符长度，独立于普通字幕的目标语言长度
	Proxy                 string   `toml:"proxy"`
	ParsedProxy           *url.URL `toml:"-"`
}

type Server struct {
	Host      string `toml:"host"`
	Port      int    `toml:"port"`
	AuthToken string `toml:"auth_token,omitempty"`
}

type OpenaiCompatibleConfig struct {
	BaseUrl       string `toml:"base_url"`
	ApiKey        string `toml:"api_key"`
	Model         string `toml:"model"`
	ModelName     string `toml:"model_name"`
	OfficialModel string `toml:"official_model"`
}

type LocalModelConfig struct {
	Model string `toml:"model"`
}

type AliyunSpeechConfig struct {
	AccessKeyId     string `toml:"access_key_id"`
	AccessKeySecret string `toml:"access_key_secret"`
	AppKey          string `toml:"app_key"`
}

type AliyunOssConfig struct {
	AccessKeyId     string `toml:"access_key_id"`
	AccessKeySecret string `toml:"access_key_secret"`
	Bucket          string `toml:"bucket"`
	Region          string `toml:"region"`
	Endpoint        string `toml:"endpoint"`
}

type AliyunTranscribeConfig struct {
	Oss    AliyunOssConfig    `toml:"oss"`
	Speech AliyunSpeechConfig `toml:"speech"`
}

// VolcengineAsrConfig holds Doubao Voice / OpenSpeech console credentials.
// AccessToken carries either a newer-console API Key or an older-console
// Access Token. An empty AppId selects the single X-Api-Key form; a non-empty
// AppId sends the App ID plus Access Token pair.
type VolcengineAsrConfig struct {
	AppId       string `toml:"app_id"`
	AccessToken string `toml:"access_token"`
	ResourceId  string `toml:"resource_id"`
	BaseUrl     string `toml:"base_url"`
}

// VolcengineTtsConfig uses the same console Access Token as ASR.
// V1 sends it as Authorization: Bearer;<token> and JSON app.token.
// V3 sends it as X-Api-Access-Key.
type VolcengineTtsConfig struct {
	AppId          string `toml:"app_id"`
	AccessToken    string `toml:"access_token"`
	Cluster        string `toml:"cluster"`
	DefaultVoiceId string `toml:"default_voice_id"`
	BaseUrl        string `toml:"base_url"`
}

type FunASRConfig struct {
	BaseUrl   string `toml:"base_url"`
	ApiKey    string `toml:"api_key"`
	Model     string `toml:"model"`
	TimeoutMs int    `toml:"timeout_ms"`
}

type Transcribe struct {
	Provider              string                 `toml:"provider"`
	EnableGpuAcceleration bool                   `toml:"enable_gpu_acceleration"`
	Openai                OpenaiCompatibleConfig `toml:"openai"`
	Fasterwhisper         LocalModelConfig       `toml:"fasterwhisper"`
	Whisperkit            LocalModelConfig       `toml:"whisperkit"`
	Whispercpp            LocalModelConfig       `toml:"whispercpp"`
	Aliyun                AliyunTranscribeConfig `toml:"aliyun"`
	Volcengine            VolcengineAsrConfig    `toml:"volcengine"`
	FunASR                FunASRConfig           `toml:"funasr"`
}

type AliyunTtsConfig struct {
	BaseUrl string             `toml:"base_url"`
	ApiKey  string             `toml:"api_key"`
	Model   string             `toml:"model"`
	Oss     AliyunOssConfig    `toml:"oss"`
	Speech  AliyunSpeechConfig `toml:"speech"`
}

type Tts struct {
	Provider   string                 `toml:"provider"`
	Openai     OpenaiCompatibleConfig `toml:"openai"`
	Aliyun     AliyunTtsConfig        `toml:"aliyun"`
	Minimax    OpenaiCompatibleConfig `toml:"minimax"`
	Volcengine VolcengineTtsConfig    `toml:"volcengine"`
}

type Dubbing struct {
	MinSubtitleDuration   float64 `toml:"min_subtitle_duration"`
	MaxChunkSize          int     `toml:"max_chunk_size"`
	MaxSubtitleChars      int     `toml:"max_subtitle_chars"`
	GapTolerance          float64 `toml:"gap_tolerance"`
	SpeedMin              float64 `toml:"speed_min"`
	SpeedAccept           float64 `toml:"speed_accept"`
	SpeedMax              float64 `toml:"speed_max"`
	MaxTimingOverrunRatio float64 `toml:"max_timing_overrun_ratio"`
	EnableTextRewrite     bool    `toml:"enable_text_rewrite"`
	RewriteMaxAttempts    int     `toml:"rewrite_max_attempts"`
	Estimator             string  `toml:"estimator"`
}

type Image struct {
	Provider string                 `toml:"provider"`
	Openai   OpenaiCompatibleConfig `toml:"openai"`
}

type OpenAiWhisper struct {
	BaseUrl string `toml:"base_url"`
	ApiKey  string `toml:"api_key"`
}

type Config struct {
	App        App                    `toml:"app"`
	Server     Server                 `toml:"server"`
	Llm        OpenaiCompatibleConfig `toml:"llm"`
	Transcribe Transcribe             `toml:"transcribe"`
	Tts        Tts                    `toml:"tts"`
	Dubbing    Dubbing                `toml:"dubbing"`
	Image      Image                  `toml:"image"`
}

var Conf = Config{
	App: App{
		SegmentDuration:       5,
		TranslateParallelNum:  3,
		TranscribeParallelNum: 1,
		TranscribeMaxAttempts: 3,
		TranslateMaxAttempts:  3,
		MaxSentenceLength:     60,
		EnableBlockVttBatch:   false,
		VttBatchSize:          10,
	},
	Server: Server{
		Host: "127.0.0.1",
		Port: 8888,
	},
	Llm: OpenaiCompatibleConfig{
		Model: "gpt-4o-mini",
	},
	Transcribe: Transcribe{
		Provider:              "openai",
		EnableGpuAcceleration: false, // 默认不开启GPU加速
		Openai: OpenaiCompatibleConfig{
			Model: "whisper-1",
		},
		Fasterwhisper: LocalModelConfig{
			Model: "large-v2",
		},
		Whisperkit: LocalModelConfig{
			Model: "large-v2",
		},
		Whispercpp: LocalModelConfig{
			Model: "large-v2",
		},
		FunASR: FunASRConfig{BaseUrl: "http://127.0.0.1:8000/v1", Model: "sensevoice", TimeoutMs: 120000},
		Volcengine: VolcengineAsrConfig{
			ResourceId: "volc.seedasr.auc",
			BaseUrl:    "https://openspeech.bytedance.com",
		},
	},
	Tts: Tts{
		Provider: "openai",
		Openai: OpenaiCompatibleConfig{
			Model: "gpt-4o-mini-tts",
		},
		Aliyun: AliyunTtsConfig{
			BaseUrl: "https://dashscope.aliyuncs.com/api/v1",
			Model:   "qwen3-tts-flash",
		},
		Minimax: OpenaiCompatibleConfig{
			BaseUrl: "https://api.minimax.io",
			Model:   "speech-2.8-hd",
		},
		Volcengine: VolcengineTtsConfig{
			BaseUrl:        "https://openspeech.bytedance.com",
			Cluster:        "volcano_tts",
			DefaultVoiceId: "BV001_streaming",
		},
	},
	Dubbing: Dubbing{
		MinSubtitleDuration:   3.0,
		MaxChunkSize:          5,
		MaxSubtitleChars:      70,
		GapTolerance:          1.5,
		SpeedMin:              0.90,
		SpeedAccept:           1.05,
		SpeedMax:              1.10,
		MaxTimingOverrunRatio: 0.10,
		EnableTextRewrite:     true,
		RewriteMaxAttempts:    2,
		Estimator:             "statistical",
	},
	Image: Image{
		Provider: "openai-compatible",
		Openai: OpenaiCompatibleConfig{
			Model: "gpt-image-1",
		},
	},
}

func parseProxyURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(raw)
	if err != nil {
		// Never return raw url.Parse errors, which may include proxy credentials.
		return nil, errors.New("invalid proxy URL")
	}
	return parsed, nil
}

func validateTranscriptionConfig(cfg Config) error {
	switch cfg.Transcribe.Provider {
	case "openai":
		if cfg.Transcribe.Openai.ApiKey == "" {
			return errors.New("OpenAI transcription requires an API key")
		}
	case "fasterwhisper":
		if cfg.Transcribe.Fasterwhisper.Model != "tiny" && cfg.Transcribe.Fasterwhisper.Model != "medium" && cfg.Transcribe.Fasterwhisper.Model != "large-v2" {
			return errors.New("invalid fasterwhisper model selection")
		}
	case "whisperkit":
		if runtime.GOOS != "darwin" {
			log.GetLogger().Error("whisperkit only supports macOS", zap.String("os", runtime.GOOS))
			return errors.New("whisperkit only supports macOS")
		}
		if cfg.Transcribe.Whisperkit.Model != "large-v2" {
			return errors.New("invalid whisperkit model selection")
		}
	case "whispercpp":
		if runtime.GOOS != "windows" {
			log.GetLogger().Error("whispercpp only support windows", zap.String("current os", runtime.GOOS))
			return errors.New("whispercpp only support windows")
		}
		if cfg.Transcribe.Whispercpp.Model != "tiny" && cfg.Transcribe.Whispercpp.Model != "medium" && cfg.Transcribe.Whispercpp.Model != "large-v2" && cfg.Transcribe.Whispercpp.Model != "large-v3-turbo" {
			return errors.New("invalid whisper.cpp model selection")
		}
	case "aliyun":
		if cfg.Transcribe.Aliyun.Speech.AccessKeyId == "" || cfg.Transcribe.Aliyun.Speech.AccessKeySecret == "" || cfg.Transcribe.Aliyun.Speech.AppKey == "" {
			return errors.New("Aliyun transcription requires speech credentials")
		}
	case "funasr":
		if cfg.Transcribe.FunASR.BaseUrl == "" || cfg.Transcribe.FunASR.Model == "" {
			return errors.New("FunASR transcription requires base URL and model")
		}
	case "volcengine":
		if cfg.Transcribe.Volcengine.AccessToken == "" {
			return errors.New("Volcengine transcription requires an API key or access token")
		}
	default:
		return errors.New("unsupported transcription provider")
	}
	return nil
}

// ValidateTranscriptionConfig checks the selected transcription provider only
// when a workflow is about to use speech recognition.
func ValidateTranscriptionConfig() error {
	return validateTranscriptionConfig(Snapshot())
}

func ValidateTTSConfig() error {
	switch Conf.Tts.Provider {
	case "openai":
		if Conf.Tts.Openai.ApiKey == "" {
			return errors.New("使用 OpenAI 配音服务需要配置 API Key")
		}
	case "aliyun":
		if Conf.Tts.Aliyun.ApiKey == "" {
			return errors.New("使用阿里云百炼配音服务需要配置 API Key")
		}
	case "minimax":
		if Conf.Tts.Minimax.ApiKey == "" {
			return errors.New("使用 MiniMax 配音服务需要配置 API Key")
		}
	case "volcengine":
		if Conf.Tts.Volcengine.AccessToken == "" {
			return errors.New("使用火山引擎配音服务需要配置 API Key 或 Access Token")
		}
		if !strings.HasPrefix(Conf.Tts.Volcengine.Cluster, "seed-") && Conf.Tts.Volcengine.AppId == "" {
			return errors.New("使用旧版火山引擎配音服务需要配置 App ID")
		}
	case "edge-tts":
		return nil
	default:
		return errors.New("不支持的配音提供商")
	}
	return nil
}

func LoadConfig() bool {
	var err error
	configPath := "./config/config.toml"
	if _, err = os.Stat(configPath); os.IsNotExist(err) {
		log.GetLogger().Info("未找到配置文件")
		return false
	} else {
		log.GetLogger().Info("已找到配置文件，从配置文件中加载配置")
		if _, err = toml.DecodeFile(configPath, &Conf); err != nil {
			log.GetLogger().Error("加载配置文件失败", zap.Error(err))
			return false
		}
		return true
	}
}

// Snapshot returns a race-free copy of the active global configuration.
func Snapshot() Config {
	confMu.RLock()
	defer confMu.RUnlock()
	return Conf
}

// ServerHost returns the active server bind host under the config lock.
func ServerHost() string {
	confMu.RLock()
	defer confMu.RUnlock()
	return Conf.Server.Host
}

// Commit atomically replaces Conf and records the prior snapshot in ConfigBackup.
func Commit(next Config) {
	confMu.Lock()
	defer confMu.Unlock()
	ConfigBackup = Conf
	Conf = next
}

// ValidateConfig validates a candidate configuration copy without mutating Conf.
func ValidateConfig(cfg Config) (*url.URL, error) {
	parsedProxy, err := parseProxyURL(cfg.App.Proxy)
	if err != nil {
		return nil, err
	}
	if err := validateTranscriptionConfig(cfg); err != nil {
		return nil, err
	}
	return parsedProxy, nil
}

// 验证配置
func CheckConfig() error {
	if err := CheckBaseConfig(); err != nil {
		return err
	}
	return ValidateTranscriptionConfig()
}

// CheckBaseConfig validates configuration shared by all CLI stages. A stage
// that can finish with platform captions must not require ASR credentials up
// front.
func CheckBaseConfig() error {
	confMu.Lock()
	defer confMu.Unlock()
	parsed, err := parseProxyURL(Conf.App.Proxy)
	if err != nil {
		return err
	}
	Conf.App.ParsedProxy = parsed
	return nil
}

// ProxyForBaseURL keeps local API gateways reachable when a network proxy is configured.
func ProxyForBaseURL(baseURL, proxy string) string {
	endpoint, err := url.Parse(baseURL)
	if err == nil {
		host := endpoint.Hostname()
		ip := net.ParseIP(host)
		if strings.EqualFold(host, "localhost") || (ip != nil && ip.IsLoopback()) {
			return ""
		}
	}
	return proxy
}

// IsLoopbackHost reports whether host explicitly resolves to a loopback literal.
// Empty host is NOT treated as loopback because ":port" binds all interfaces.
func IsLoopbackHost(host string) bool {
	trimmed := strings.Trim(strings.TrimSpace(host), "[]")
	if trimmed == "" {
		return false
	}
	if strings.EqualFold(trimmed, "localhost") {
		return true
	}
	ip := net.ParseIP(trimmed)
	return ip != nil && ip.IsLoopback()
}

// ResolveServerAuthToken returns the configured API bearer token, preferring the
// KRILLINAI_SERVER_TOKEN environment variable over config.toml.
func ResolveServerAuthToken() string {
	if env := strings.TrimSpace(os.Getenv("KRILLINAI_SERVER_TOKEN")); env != "" {
		return env
	}
	confMu.RLock()
	defer confMu.RUnlock()
	return strings.TrimSpace(Conf.Server.AuthToken)
}

// SaveConfig 保存配置到文件
func SaveConfig() error {
	return SaveConfigValue(Snapshot())
}

// SaveConfigValue atomically persists cfg to config/config.toml with 0600 mode.
func SaveConfigValue(cfg Config) error {
	configPath := filepath.Join("config", "config.toml")
	configDir := filepath.Dir(configPath)

	if err := os.MkdirAll(configDir, 0o700); err != nil {
		return err
	}

	data, err := toml.Marshal(cfg)
	if err != nil {
		return err
	}

	tmp, err := os.CreateTemp(configDir, ".config-*.toml.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, configPath); err != nil {
		return err
	}
	cleanup = false

	return nil
}
