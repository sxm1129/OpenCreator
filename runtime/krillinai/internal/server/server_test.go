package server

import (
	"krillin-ai/config"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestNewHTTPServerSetsTimeoutsAndHeaderLimits(t *testing.T) {
	srv := NewHTTPServer("127.0.0.1:0", http.NotFoundHandler())
	if srv.ReadHeaderTimeout <= 0 || srv.ReadHeaderTimeout > 15*time.Second {
		t.Fatalf("unexpected ReadHeaderTimeout: %v", srv.ReadHeaderTimeout)
	}
	if srv.ReadTimeout <= 0 {
		t.Fatalf("ReadTimeout must be set")
	}
	if srv.WriteTimeout <= 0 {
		t.Fatalf("WriteTimeout must be set")
	}
	if srv.IdleTimeout <= 0 {
		t.Fatalf("IdleTimeout must be set")
	}
	if srv.MaxHeaderBytes <= 0 || srv.MaxHeaderBytes > 2<<20 {
		t.Fatalf("unexpected MaxHeaderBytes: %d", srv.MaxHeaderBytes)
	}
}

func TestStartBackendRefusesUnauthenticatedNonLoopbackAndEmptyHost(t *testing.T) {
	prev := config.Snapshot()
	t.Cleanup(func() { config.Commit(prev) })
	t.Setenv("KRILLINAI_SERVER_TOKEN", "")

	for _, host := range []string{"0.0.0.0", ""} {
		t.Run("host="+host, func(t *testing.T) {
			next := prev
			next.Server.Host = host
			next.Server.Port = 0
			next.Server.AuthToken = ""
			config.Commit(next)

			done := make(chan error, 1)
			go func() {
				done <- StartBackend()
			}()

			select {
			case err := <-done:
				if err == nil {
					t.Fatalf("expected StartBackend to refuse unauthenticated host=%q bind", host)
				}
				if !strings.Contains(strings.ToLower(err.Error()), "auth") && !strings.Contains(strings.ToLower(err.Error()), "token") {
					t.Fatalf("expected error mentioning auth token, got %v", err)
				}
			case <-time.After(500 * time.Millisecond):
				_ = StopBackend()
				<-done
				t.Fatalf("StartBackend bound host=%q without authentication instead of failing closed", host)
			}
		})
	}
}

func TestIsLoopbackHostContract(t *testing.T) {
	if config.IsLoopbackHost("") {
		t.Fatalf("empty host must not be treated as loopback")
	}
	for _, valid := range []string{"127.0.0.1", "localhost", "::1", "[::1]"} {
		if !config.IsLoopbackHost(valid) {
			t.Fatalf("expected %q to be treated as loopback", valid)
		}
	}
}
