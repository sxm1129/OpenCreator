package router

import (
	"krillin-ai/config"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestSetupRouterRequiresAuthAndBlocksCrossOriginAndRebinding(t *testing.T) {
	gin.SetMode(gin.TestMode)
	prev := config.Conf
	t.Cleanup(func() { config.Conf = prev })

	config.Conf.Server.Host = "127.0.0.1"
	config.Conf.Server.Port = 8888
	t.Setenv("KRILLINAI_SERVER_TOKEN", "test-secret-token")

	engine := gin.New()
	SetupRouter(engine)

	for _, tc := range []struct {
		name   string
		method string
		path   string
		host   string
		origin string
		auth   string
		sec    string
		want   int
	}{
		{"unauth get config", http.MethodGet, "/api/config", "127.0.0.1:8888", "", "", "", http.StatusUnauthorized},
		{"unauth post file", http.MethodPost, "/api/file", "127.0.0.1:8888", "", "", "", http.StatusUnauthorized},
		{"unauth head file", http.MethodHead, "/api/file/tasks/t1/out.srt", "127.0.0.1:8888", "", "", "", http.StatusUnauthorized},
		{"wrong bearer token", http.MethodGet, "/api/config", "127.0.0.1:8888", "", "Bearer wrong-token", "", http.StatusUnauthorized},
		{"dns rebinding host", http.MethodGet, "/api/config", "evil.example:8888", "", "Bearer test-secret-token", "", http.StatusForbidden},
		{"empty host header", http.MethodGet, "/api/config", "", "", "Bearer test-secret-token", "", http.StatusForbidden},
		{"cross origin header", http.MethodGet, "/api/config", "127.0.0.1:8888", "https://evil.example", "Bearer test-secret-token", "", http.StatusForbidden},
		{"cross port origin header", http.MethodGet, "/api/config", "127.0.0.1:8888", "http://127.0.0.1:3000", "Bearer test-secret-token", "", http.StatusForbidden},
		{"scheme mismatch origin header", http.MethodGet, "/api/config", "127.0.0.1:8888", "https://127.0.0.1:8888", "Bearer test-secret-token", "", http.StatusForbidden},
		{"null origin header", http.MethodGet, "/api/config", "127.0.0.1:8888", "null", "Bearer test-secret-token", "", http.StatusForbidden},
		{"cross site fetch metadata", http.MethodGet, "/api/config", "127.0.0.1:8888", "", "Bearer test-secret-token", "cross-site", http.StatusForbidden},
		{"same site fetch metadata", http.MethodGet, "/api/config", "127.0.0.1:8888", "", "Bearer test-secret-token", "same-site", http.StatusForbidden},
		{"authorized loopback", http.MethodGet, "/api/config", "127.0.0.1:8888", "http://127.0.0.1:8888", "Bearer test-secret-token", "same-origin", http.StatusOK},
		{"authorized ipv6 loopback", http.MethodGet, "/api/config", "[::1]:8888", "http://[::1]:8888", "Bearer test-secret-token", "same-origin", http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, nil)
			req.Host = tc.host
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.auth != "" {
				req.Header.Set("Authorization", tc.auth)
			}
			if tc.sec != "" {
				req.Header.Set("Sec-Fetch-Site", tc.sec)
			}
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("got status %d, want %d (body=%s)", rec.Code, tc.want, rec.Body.String())
			}
		})
	}

	// Fail closed even when no token is configured.
	t.Setenv("KRILLINAI_SERVER_TOKEN", "")
	config.Conf.Server.AuthToken = ""
	unconfigured := gin.New()
	SetupRouter(unconfigured)
	req := httptest.NewRequest(http.MethodGet, "/api/config", nil)
	req.Host = "127.0.0.1:8888"
	rec := httptest.NewRecorder()
	unconfigured.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 when auth token is unset, got %d", rec.Code)
	}
}
