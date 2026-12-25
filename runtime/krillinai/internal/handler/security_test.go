package handler

import (
	"bytes"
	"encoding/json"
	"io"
	"krillin-ai/config"
	"krillin-ai/internal/response"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
)

func withTempWorkdir(t *testing.T) string {
	t.Helper()
	origDir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	tmp := t.TempDir()
	if err := os.Chdir(tmp); err != nil {
		t.Fatalf("chdir: %v", err)
	}
	t.Cleanup(func() {
		_ = os.Chdir(origDir)
	})
	return tmp
}

func withConfigSnapshot(t *testing.T) {
	t.Helper()
	prevConf := config.Conf
	prevBackup := config.ConfigBackup
	t.Cleanup(func() {
		config.Conf = prevConf
		config.ConfigBackup = prevBackup
	})
}

func buildMultipartUpload(t *testing.T, fieldName, fileName string, content []byte) (*bytes.Buffer, string) {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile(fieldName, fileName)
	if err != nil {
		t.Fatalf("create form file: %v", err)
	}
	if _, err := part.Write(content); err != nil {
		t.Fatalf("write form file: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close writer: %v", err)
	}
	return &body, writer.FormDataContentType()
}

func TestUploadFileRejectsPathTraversalAndSavesInsideUploads(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tmp := withTempWorkdir(t)
	if err := os.MkdirAll("config", 0o700); err != nil {
		t.Fatalf("mkdir config: %v", err)
	}
	cfgPath := filepath.Join(tmp, "config", "config.toml")
	if err := os.WriteFile(cfgPath, []byte("original-secret"), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}

	h := NewHandler()
	r := gin.New()
	r.POST("/api/file", h.UploadFile)

	// Traversal must be rejected and must not overwrite config/config.toml.
	body, contentType := buildMultipartUpload(t, "file", "../config/config.toml", []byte("overwritten"))
	req := httptest.NewRequest(http.MethodPost, "/api/file", body)
	req.Header.Set("Content-Type", contentType)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	gotCfg, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	if string(gotCfg) != "original-secret" {
		t.Fatalf("path traversal overwrote config/config.toml with %q", string(gotCfg))
	}
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for traversal upload, got %d body=%s", rec.Code, rec.Body.String())
	}
	var rejResp response.Response
	if err := json.Unmarshal(rec.Body.Bytes(), &rejResp); err != nil {
		t.Fatalf("decode rejection response: %v", err)
	}
	if rejResp.Error == 0 {
		t.Fatalf("expected non-zero error for traversal upload: %s", rec.Body.String())
	}

	// Safe upload must land strictly inside ./uploads with restricted mode.
	goodBody, goodCT := buildMultipartUpload(t, "file", "sample.mp4", []byte("video-bytes"))
	goodReq := httptest.NewRequest(http.MethodPost, "/api/file", goodBody)
	goodReq.Header.Set("Content-Type", goodCT)
	goodRec := httptest.NewRecorder()
	r.ServeHTTP(goodRec, goodReq)

	if goodRec.Code != http.StatusOK {
		t.Fatalf("expected valid upload 200, got %d: %s", goodRec.Code, goodRec.Body.String())
	}
	var goodResp struct {
		Error int `json:"error"`
		Data  struct {
			FilePath []string `json:"file_path"`
		} `json:"data"`
	}
	if err := json.Unmarshal(goodRec.Body.Bytes(), &goodResp); err != nil {
		t.Fatalf("decode upload response: %v", err)
	}
	if goodResp.Error != 0 || len(goodResp.Data.FilePath) != 1 {
		t.Fatalf("unexpected upload response: %s", goodRec.Body.String())
	}
	savedRef := strings.TrimPrefix(goodResp.Data.FilePath[0], "local:")
	realUploads, err := filepath.EvalSymlinks(filepath.Join(tmp, "uploads"))
	if err != nil {
		t.Fatalf("eval uploads: %v", err)
	}
	absSaved, err := filepath.Abs(savedRef)
	if err != nil {
		t.Fatalf("abs saved file %q: %v", savedRef, err)
	}
	realSaved, err := filepath.EvalSymlinks(absSaved)
	if err != nil {
		t.Fatalf("eval saved file %q: %v", absSaved, err)
	}
	if !strings.HasPrefix(realSaved, realUploads+string(os.PathSeparator)) {
		t.Fatalf("saved file %q escaped uploads dir %q", realSaved, realUploads)
	}
	if filepath.Ext(realSaved) != ".mp4" {
		t.Fatalf("expected .mp4 extension, got %q", realSaved)
	}
	savedInfo, err := os.Stat(realSaved)
	if err != nil {
		t.Fatalf("stat saved file: %v", err)
	}
	if savedInfo.Mode().Perm() != 0o600 {
		t.Fatalf("expected uploaded file mode 0600, got %04o", savedInfo.Mode().Perm())
	}
}

func TestDownloadFileRejectsSymlinkEscape(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tmp := withTempWorkdir(t)
	if err := os.MkdirAll("config", 0o700); err != nil {
		t.Fatalf("mkdir config: %v", err)
	}
	if err := os.MkdirAll(filepath.Join("tasks", "t1"), 0o700); err != nil {
		t.Fatalf("mkdir tasks: %v", err)
	}
	secretPath := filepath.Join(tmp, "config", "config.toml")
	if err := os.WriteFile(secretPath, []byte("top-secret-api-key"), 0o600); err != nil {
		t.Fatalf("write secret: %v", err)
	}
	linkPath := filepath.Join(tmp, "tasks", "t1", "leak.txt")
	if err := os.Symlink(secretPath, linkPath); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	h := NewHandler()
	r := gin.New()
	r.GET("/api/file/*filepath", h.DownloadFile)

	req := httptest.NewRequest(http.MethodGet, "/api/file/tasks/t1/leak.txt", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for symlink escape, got %d body=%q", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "top-secret-api-key") {
		t.Fatalf("response leaked secret file content")
	}

	// Regular file under tasks must still download cleanly with nosniff.
	normalPath := filepath.Join(tmp, "tasks", "t1", "out.srt")
	if err := os.WriteFile(normalPath, []byte("1\n00:00:00,000 --> 00:00:01,000\nhello\n"), 0o600); err != nil {
		t.Fatalf("write normal file: %v", err)
	}
	okReq := httptest.NewRequest(http.MethodGet, "/api/file/tasks/t1/out.srt", nil)
	okRec := httptest.NewRecorder()
	r.ServeHTTP(okRec, okReq)
	if okRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for regular task file, got %d", okRec.Code)
	}
	if okRec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("expected X-Content-Type-Options: nosniff, got %q", okRec.Header().Get("X-Content-Type-Options"))
	}
}

func TestGetConfigRedactsSecretsAndUpdateConfigValidatesSafely(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tmp := withTempWorkdir(t)
	withConfigSnapshot(t)
	t.Setenv("KRILLINAI_SERVER_TOKEN", "")

	config.Conf.Server.Host = "127.0.0.1"
	config.Conf.Server.Port = 8888
	config.Conf.Llm.ApiKey = "sk-llm-secret"
	config.Conf.Transcribe.Provider = "openai"
	config.Conf.Transcribe.Openai.ApiKey = "sk-transcribe-secret"
	config.Conf.Transcribe.Aliyun.Oss.AccessKeySecret = "oss-secret"
	config.Conf.Transcribe.Aliyun.Speech.AccessKeySecret = "speech-secret"
	config.Conf.Tts.Openai.ApiKey = "sk-tts-secret"
	config.Conf.Tts.Aliyun.Oss.AccessKeySecret = "tts-oss-secret"
	config.Conf.Tts.Aliyun.Speech.AccessKeySecret = "tts-speech-secret"

	h := NewHandler()
	r := gin.New()
	r.GET("/api/config", h.GetConfig)
	r.POST("/api/config", h.UpdateConfig)

	getReq := httptest.NewRequest(http.MethodGet, "/api/config", nil)
	getRec := httptest.NewRecorder()
	r.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET /api/config status %d", getRec.Code)
	}
	if getRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("expected Cache-Control: no-store, got %q", getRec.Header().Get("Cache-Control"))
	}
	raw := getRec.Body.String()
	for _, secret := range []string{
		"sk-llm-secret",
		"sk-transcribe-secret",
		"oss-secret",
		"speech-secret",
		"sk-tts-secret",
		"tts-oss-secret",
		"tts-speech-secret",
	} {
		if strings.Contains(raw, secret) {
			t.Fatalf("GET /api/config leaked plaintext secret %q", secret)
		}
	}

	// Round-tripping the redacted payload must keep existing secrets and write 0600 config.toml.
	var cfgResp struct {
		Data ConfigRequest `json:"data"`
	}
	if err := json.Unmarshal(getRec.Body.Bytes(), &cfgResp); err != nil {
		t.Fatalf("unmarshal config response: %v", err)
	}
	payload, _ := json.Marshal(cfgResp.Data)
	postReq := httptest.NewRequest(http.MethodPost, "/api/config", bytes.NewReader(payload))
	postReq.Header.Set("Content-Type", "application/json")
	postRec := httptest.NewRecorder()
	r.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusOK {
		t.Fatalf("POST /api/config status %d body=%s", postRec.Code, postRec.Body.String())
	}
	after := config.Snapshot()
	if after.Llm.ApiKey != "sk-llm-secret" ||
		after.Transcribe.Openai.ApiKey != "sk-transcribe-secret" ||
		after.Transcribe.Aliyun.Oss.AccessKeySecret != "oss-secret" ||
		after.Transcribe.Aliyun.Speech.AccessKeySecret != "speech-secret" ||
		after.Tts.Openai.ApiKey != "sk-tts-secret" ||
		after.Tts.Aliyun.Oss.AccessKeySecret != "tts-oss-secret" ||
		after.Tts.Aliyun.Speech.AccessKeySecret != "tts-speech-secret" {
		t.Fatalf("redacted round-trip wiped one or more existing secrets")
	}
	info, err := os.Stat(filepath.Join(tmp, "config", "config.toml"))
	if err != nil {
		t.Fatalf("stat config.toml: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected config.toml perm 0600, got %04o", info.Mode().Perm())
	}

	// Reject switching to non-loopback or empty host without auth token, leaving config untouched.
	for _, badHost := range []string{"0.0.0.0", ""} {
		bad := cfgResp.Data
		bad.Server.Host = badHost
		badPayload, _ := json.Marshal(bad)
		badReq := httptest.NewRequest(http.MethodPost, "/api/config", bytes.NewReader(badPayload))
		badReq.Header.Set("Content-Type", "application/json")
		badRec := httptest.NewRecorder()
		r.ServeHTTP(badRec, badReq)
		if badRec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for host=%q without auth token, got %d body=%s", badHost, badRec.Code, badRec.Body.String())
		}
		var badResp response.Response
		bodyBytes, _ := io.ReadAll(badRec.Body)
		if err := json.Unmarshal(bodyBytes, &badResp); err != nil {
			t.Fatalf("decode bad host response: %v", err)
		}
		if badResp.Error == 0 {
			t.Fatalf("expected non-zero error for host=%q", badHost)
		}
		if config.ServerHost() != "127.0.0.1" {
			t.Fatalf("failed update mutated Server.Host to %q", config.ServerHost())
		}
	}

	// Reject invalid proxy URL without echoing proxy credentials.
	badProxy := cfgResp.Data
	badProxy.App.Proxy = "http://alice:my-secret-pass@bad host:8080"
	proxyPayload, _ := json.Marshal(badProxy)
	proxyReq := httptest.NewRequest(http.MethodPost, "/api/config", bytes.NewReader(proxyPayload))
	proxyReq.Header.Set("Content-Type", "application/json")
	proxyRec := httptest.NewRecorder()
	r.ServeHTTP(proxyRec, proxyReq)
	if proxyRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid proxy URL, got %d", proxyRec.Code)
	}
	if strings.Contains(proxyRec.Body.String(), "my-secret-pass") || strings.Contains(proxyRec.Body.String(), "alice") {
		t.Fatalf("invalid proxy error leaked credentials: %s", proxyRec.Body.String())
	}

	// Concurrent reads and failing updates must remain race-free and never expose transient host.
	t.Setenv("KRILLINAI_SERVER_TOKEN", "race-token")
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, "/api/config", nil)
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, req)
			if config.ServerHost() != "127.0.0.1" {
				t.Errorf("observed uncommitted host %q", config.ServerHost())
			}
		}()
		go func() {
			defer wg.Done()
			failCfg := cfgResp.Data
			failCfg.Server.Host = "0.0.0.0"
			failCfg.Transcribe.Provider = "unsupported-provider"
			b, _ := json.Marshal(failCfg)
			req := httptest.NewRequest(http.MethodPost, "/api/config", bytes.NewReader(b))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, req)
		}()
	}
	wg.Wait()
}

func TestValidateUploadFilenameRejectsTraversalAndUnsafeExtensions(t *testing.T) {
	for _, bad := range []string{"", "../evil.mp4", `..\evil.mp4`, "sub/clip.mp4", "config.toml", "shell.sh", "evil\x00.mp4", ".", ".."} {
		if _, ok := validateUploadFilename(bad); ok {
			t.Fatalf("expected filename %q to be rejected", bad)
		}
	}
	if ext, ok := validateUploadFilename("clip.MP4"); !ok || ext != ".mp4" {
		t.Fatalf("expected clip.MP4 to be accepted as .mp4, got (%q, %v)", ext, ok)
	}
}

func TestCurrentServiceRebuildsCleanlyUnderConcurrentConfigChanges(t *testing.T) {
	withConfigSnapshot(t)
	h := NewHandler()
	h.serviceDirty = true
	h.configGen = 1

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			svc, err := h.currentService(false)
			if err == nil && svc == nil {
				t.Errorf("currentService returned (nil, nil)")
			}
		}()
		go func(i int) {
			defer wg.Done()
			next := config.Snapshot()
			next.Llm.Model = "gpt-4o-mini"
			h.mu.Lock()
			config.Commit(next)
			h.configGen++
			h.serviceDirty = true
			h.mu.Unlock()
		}(i)
	}
	wg.Wait()

	// Once config settles, currentService must clear serviceDirty and return a valid instance.
	svc, err := h.currentService(false)
	if err != nil || svc == nil {
		t.Fatalf("expected settled currentService to succeed, got (%v, %v)", svc, err)
	}
	h.mu.RLock()
	dirty := h.serviceDirty
	h.mu.RUnlock()
	if dirty {
		t.Fatalf("expected serviceDirty to be cleared after settled rebuild")
	}
}
