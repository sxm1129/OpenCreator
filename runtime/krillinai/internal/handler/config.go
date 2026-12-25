package handler

import (
	"krillin-ai/config"
	"krillin-ai/internal/response"
	"krillin-ai/log"
	"net/http"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
)

const redactedSecretSentinel = "[REDACTED]"

func maskSecret(value string) string {
	if value == "" {
		return ""
	}
	return redactedSecretSentinel
}

func preserveIfRedacted(incoming, existing string) string {
	if incoming == redactedSecretSentinel {
		return existing
	}
	return incoming
}

// ConfigRequest 定义前端发送的配置数据结构
type ConfigRequest struct {
	App struct {
		SegmentDuration       int    `json:"segmentDuration"`
		TranscribeParallelNum int    `json:"transcribeParallelNum"`
		TranslateParallelNum  int    `json:"translateParallelNum"`
		TranscribeMaxAttempts int    `json:"transcribeMaxAttempts"`
		TranslateMaxAttempts  int    `json:"translateMaxAttempts"`
		MaxSentenceLength     int    `json:"maxSentenceLength"`
		Proxy                 string `json:"proxy"`
	} `json:"app"`
	Server struct {
		Host string `json:"host"`
		Port int    `json:"port"`
	} `json:"server"`
	Llm struct {
		BaseUrl string `json:"baseUrl"`
		ApiKey  string `json:"apiKey"`
		Model   string `json:"model"`
	} `json:"llm"`
	Transcribe struct {
		Provider              string `json:"provider"`
		EnableGpuAcceleration bool   `json:"enableGpuAcceleration"`
		Openai                struct {
			BaseUrl string `json:"baseUrl"`
			ApiKey  string `json:"apiKey"`
			Model   string `json:"model"`
		} `json:"openai"`
		Fasterwhisper struct {
			Model string `json:"model"`
		} `json:"fasterwhisper"`
		Whisperkit struct {
			Model string `json:"model"`
		} `json:"whisperkit"`
		Whispercpp struct {
			Model string `json:"model"`
		} `json:"whispercpp"`
		Aliyun struct {
			Oss struct {
				AccessKeyId     string `json:"accessKeyId"`
				AccessKeySecret string `json:"accessKeySecret"`
				Bucket          string `json:"bucket"`
			} `json:"oss"`
			Speech struct {
				AccessKeyId     string `json:"accessKeyId"`
				AccessKeySecret string `json:"accessKeySecret"`
				AppKey          string `json:"appKey"`
			} `json:"speech"`
		} `json:"aliyun"`
	} `json:"transcribe"`
	Tts struct {
		Provider string `json:"provider"`
		Openai   struct {
			BaseUrl string `json:"baseUrl"`
			ApiKey  string `json:"apiKey"`
			Model   string `json:"model"`
		} `json:"openai"`
		Aliyun struct {
			Oss struct {
				AccessKeyId     string `json:"accessKeyId"`
				AccessKeySecret string `json:"accessKeySecret"`
				Bucket          string `json:"bucket"`
			} `json:"oss"`
			Speech struct {
				AccessKeyId     string `json:"accessKeyId"`
				AccessKeySecret string `json:"accessKeySecret"`
				AppKey          string `json:"appKey"`
			} `json:"speech"`
		} `json:"aliyun"`
	} `json:"tts"`
}

// GetConfig returns the current configuration with all secret values masked.
func (h *Handler) GetConfig(c *gin.Context) {
	log.GetLogger().Info("fetching configuration")

	h.mu.RLock()
	snap := config.Snapshot()
	h.mu.RUnlock()

	var configResponse ConfigRequest
	configResponse.App.SegmentDuration = snap.App.SegmentDuration
	configResponse.App.TranscribeParallelNum = snap.App.TranscribeParallelNum
	configResponse.App.TranslateParallelNum = snap.App.TranslateParallelNum
	configResponse.App.TranscribeMaxAttempts = snap.App.TranscribeMaxAttempts
	configResponse.App.TranslateMaxAttempts = snap.App.TranslateMaxAttempts
	configResponse.App.MaxSentenceLength = snap.App.MaxSentenceLength
	configResponse.App.Proxy = snap.App.Proxy

	configResponse.Server.Host = snap.Server.Host
	configResponse.Server.Port = snap.Server.Port

	configResponse.Llm.BaseUrl = snap.Llm.BaseUrl
	configResponse.Llm.ApiKey = maskSecret(snap.Llm.ApiKey)
	configResponse.Llm.Model = snap.Llm.Model

	configResponse.Transcribe.Provider = snap.Transcribe.Provider
	configResponse.Transcribe.EnableGpuAcceleration = snap.Transcribe.EnableGpuAcceleration
	configResponse.Transcribe.Openai.BaseUrl = snap.Transcribe.Openai.BaseUrl
	configResponse.Transcribe.Openai.ApiKey = maskSecret(snap.Transcribe.Openai.ApiKey)
	configResponse.Transcribe.Openai.Model = snap.Transcribe.Openai.Model
	configResponse.Transcribe.Fasterwhisper.Model = snap.Transcribe.Fasterwhisper.Model
	configResponse.Transcribe.Whisperkit.Model = snap.Transcribe.Whisperkit.Model
	configResponse.Transcribe.Whispercpp.Model = snap.Transcribe.Whispercpp.Model
	configResponse.Transcribe.Aliyun.Oss.AccessKeyId = snap.Transcribe.Aliyun.Oss.AccessKeyId
	configResponse.Transcribe.Aliyun.Oss.AccessKeySecret = maskSecret(snap.Transcribe.Aliyun.Oss.AccessKeySecret)
	configResponse.Transcribe.Aliyun.Oss.Bucket = snap.Transcribe.Aliyun.Oss.Bucket
	configResponse.Transcribe.Aliyun.Speech.AccessKeyId = snap.Transcribe.Aliyun.Speech.AccessKeyId
	configResponse.Transcribe.Aliyun.Speech.AccessKeySecret = maskSecret(snap.Transcribe.Aliyun.Speech.AccessKeySecret)
	configResponse.Transcribe.Aliyun.Speech.AppKey = snap.Transcribe.Aliyun.Speech.AppKey

	configResponse.Tts.Provider = snap.Tts.Provider
	configResponse.Tts.Openai.BaseUrl = snap.Tts.Openai.BaseUrl
	configResponse.Tts.Openai.ApiKey = maskSecret(snap.Tts.Openai.ApiKey)
	configResponse.Tts.Openai.Model = snap.Tts.Openai.Model
	configResponse.Tts.Aliyun.Oss.AccessKeyId = snap.Tts.Aliyun.Oss.AccessKeyId
	configResponse.Tts.Aliyun.Oss.AccessKeySecret = maskSecret(snap.Tts.Aliyun.Oss.AccessKeySecret)
	configResponse.Tts.Aliyun.Oss.Bucket = snap.Tts.Aliyun.Oss.Bucket
	configResponse.Tts.Aliyun.Speech.AccessKeyId = snap.Tts.Aliyun.Speech.AccessKeyId
	configResponse.Tts.Aliyun.Speech.AccessKeySecret = maskSecret(snap.Tts.Aliyun.Speech.AccessKeySecret)
	configResponse.Tts.Aliyun.Speech.AppKey = snap.Tts.Aliyun.Speech.AppKey

	c.Header("Cache-Control", "no-store")
	response.R(c, response.Response{
		Error: 0,
		Msg:   "Configuration loaded",
		Data:  configResponse,
	})
}

// UpdateConfig validates and atomically persists updated configuration.
func (h *Handler) UpdateConfig(c *gin.Context) {
	var req ConfigRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		log.GetLogger().Error("UpdateConfig ShouldBindJSON err", zap.Error(err))
		c.JSON(http.StatusBadRequest, response.Response{
			Error: -1,
			Msg:   "Invalid configuration payload",
			Data:  nil,
		})
		return
	}

	if req.Server.Port < 1 || req.Server.Port > 65535 {
		c.JSON(http.StatusBadRequest, response.Response{
			Error: -1,
			Msg:   "Server port must be between 1 and 65535",
			Data:  nil,
		})
		return
	}

	log.GetLogger().Info("updating configuration")

	h.mu.Lock()
	defer h.mu.Unlock()

	if !config.IsLoopbackHost(req.Server.Host) && config.ResolveServerAuthToken() == "" {
		c.JSON(http.StatusBadRequest, response.Response{
			Error: -1,
			Msg:   "Non-loopback server host requires KRILLINAI_SERVER_TOKEN or server.auth_token",
			Data:  nil,
		})
		return
	}

	prev := config.Snapshot()
	next := prev

	next.App.SegmentDuration = req.App.SegmentDuration
	next.App.TranscribeParallelNum = req.App.TranscribeParallelNum
	next.App.TranslateParallelNum = req.App.TranslateParallelNum
	next.App.TranscribeMaxAttempts = req.App.TranscribeMaxAttempts
	next.App.TranslateMaxAttempts = req.App.TranslateMaxAttempts
	next.App.MaxSentenceLength = req.App.MaxSentenceLength
	next.App.Proxy = req.App.Proxy

	next.Server.Host = req.Server.Host
	next.Server.Port = req.Server.Port

	next.Llm.BaseUrl = req.Llm.BaseUrl
	next.Llm.ApiKey = preserveIfRedacted(req.Llm.ApiKey, prev.Llm.ApiKey)
	next.Llm.Model = req.Llm.Model

	next.Transcribe.Provider = req.Transcribe.Provider
	next.Transcribe.EnableGpuAcceleration = req.Transcribe.EnableGpuAcceleration
	next.Transcribe.Openai.BaseUrl = req.Transcribe.Openai.BaseUrl
	next.Transcribe.Openai.ApiKey = preserveIfRedacted(req.Transcribe.Openai.ApiKey, prev.Transcribe.Openai.ApiKey)
	next.Transcribe.Openai.Model = req.Transcribe.Openai.Model
	next.Transcribe.Fasterwhisper.Model = req.Transcribe.Fasterwhisper.Model
	next.Transcribe.Whisperkit.Model = req.Transcribe.Whisperkit.Model
	next.Transcribe.Whispercpp.Model = req.Transcribe.Whispercpp.Model
	next.Transcribe.Aliyun.Oss.AccessKeyId = req.Transcribe.Aliyun.Oss.AccessKeyId
	next.Transcribe.Aliyun.Oss.AccessKeySecret = preserveIfRedacted(req.Transcribe.Aliyun.Oss.AccessKeySecret, prev.Transcribe.Aliyun.Oss.AccessKeySecret)
	next.Transcribe.Aliyun.Oss.Bucket = req.Transcribe.Aliyun.Oss.Bucket
	next.Transcribe.Aliyun.Speech.AccessKeyId = req.Transcribe.Aliyun.Speech.AccessKeyId
	next.Transcribe.Aliyun.Speech.AccessKeySecret = preserveIfRedacted(req.Transcribe.Aliyun.Speech.AccessKeySecret, prev.Transcribe.Aliyun.Speech.AccessKeySecret)
	next.Transcribe.Aliyun.Speech.AppKey = req.Transcribe.Aliyun.Speech.AppKey

	next.Tts.Provider = req.Tts.Provider
	next.Tts.Openai.BaseUrl = req.Tts.Openai.BaseUrl
	next.Tts.Openai.ApiKey = preserveIfRedacted(req.Tts.Openai.ApiKey, prev.Tts.Openai.ApiKey)
	next.Tts.Openai.Model = req.Tts.Openai.Model
	next.Tts.Aliyun.Oss.AccessKeyId = req.Tts.Aliyun.Oss.AccessKeyId
	next.Tts.Aliyun.Oss.AccessKeySecret = preserveIfRedacted(req.Tts.Aliyun.Oss.AccessKeySecret, prev.Tts.Aliyun.Oss.AccessKeySecret)
	next.Tts.Aliyun.Oss.Bucket = req.Tts.Aliyun.Oss.Bucket
	next.Tts.Aliyun.Speech.AccessKeyId = req.Tts.Aliyun.Speech.AccessKeyId
	next.Tts.Aliyun.Speech.AccessKeySecret = preserveIfRedacted(req.Tts.Aliyun.Speech.AccessKeySecret, prev.Tts.Aliyun.Speech.AccessKeySecret)
	next.Tts.Aliyun.Speech.AppKey = req.Tts.Aliyun.Speech.AppKey

	parsedProxy, err := config.ValidateConfig(next)
	if err != nil {
		log.GetLogger().Error("configuration validation failed", zap.Error(err))
		c.JSON(http.StatusBadRequest, response.Response{
			Error: -1,
			Msg:   "Configuration validation failed: " + err.Error(),
			Data:  nil,
		})
		return
	}
	next.App.ParsedProxy = parsedProxy

	if err := config.SaveConfigValue(next); err != nil {
		log.GetLogger().Error("configuration save failed", zap.Error(err))
		c.JSON(http.StatusInternalServerError, response.Response{
			Error: -1,
			Msg:   "Failed to save configuration",
			Data:  nil,
		})
		return
	}

	config.Commit(next)
	h.configGen++
	h.serviceDirty = true
	h.depsDirty = true

	log.GetLogger().Info("configuration updated")
	response.R(c, response.Response{
		Error: 0,
		Msg:   "Configuration updated",
		Data:  nil,
	})
}
