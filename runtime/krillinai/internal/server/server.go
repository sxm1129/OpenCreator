package server

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"krillin-ai/config"
	"krillin-ai/internal/router"
	"krillin-ai/log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
)

const (
	defaultReadHeaderTimeout = 10 * time.Second
	defaultReadTimeout       = 5 * time.Minute
	defaultWriteTimeout      = 5 * time.Minute
	defaultIdleTimeout       = 120 * time.Second
	defaultMaxHeaderBytes    = 1 << 20 // 1 MiB
	defaultShutdownTimeout   = 15 * time.Second
)

var (
	serverMu sync.Mutex
	BackEnd  *http.Server
)

func NewHTTPServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: defaultReadHeaderTimeout,
		ReadTimeout:       defaultReadTimeout,
		WriteTimeout:      defaultWriteTimeout,
		IdleTimeout:       defaultIdleTimeout,
		MaxHeaderBytes:    defaultMaxHeaderBytes,
	}
}

func generateEphemeralToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func StartBackend() error {
	snap := config.Snapshot()
	host := strings.Trim(strings.TrimSpace(snap.Server.Host), "[]")
	authToken := config.ResolveServerAuthToken()
	if authToken == "" {
		if !config.IsLoopbackHost(host) {
			return errors.New("refusing to start KrillinAI server on non-loopback or empty host without auth token (set KRILLINAI_SERVER_TOKEN or server.auth_token)")
		}
		var err error
		authToken, err = generateEphemeralToken()
		if err != nil {
			return fmt.Errorf("failed to generate ephemeral server auth token: %w", err)
		}
		fmt.Fprintf(os.Stderr, "KrillinAI server auth token (send as Authorization: Bearer <token>): %s\n", authToken)
	}

	gin.SetMode(gin.ReleaseMode)
	engine := gin.Default()
	router.SetupRouterWithToken(engine, authToken)

	srv := NewHTTPServer(net.JoinHostPort(host, strconv.Itoa(snap.Server.Port)), engine)
	serverMu.Lock()
	BackEnd = srv
	serverMu.Unlock()

	log.GetLogger().Info("server starting", zap.String("host", host), zap.Int("port", snap.Server.Port))
	err := srv.ListenAndServe()
	if err != nil && err != http.ErrServerClosed {
		serverMu.Lock()
		if BackEnd == srv {
			BackEnd = nil
		}
		serverMu.Unlock()
		log.GetLogger().Error("server failed to start", zap.Error(err))
		return err
	}
	log.GetLogger().Info("server stopped")
	return nil
}

func StopBackend() error {
	serverMu.Lock()
	srv := BackEnd
	serverMu.Unlock()
	if srv == nil {
		return nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), defaultShutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		log.GetLogger().Error("server shutdown failed", zap.Error(err))
		return err
	}

	serverMu.Lock()
	if BackEnd == srv {
		BackEnd = nil
	}
	serverMu.Unlock()
	log.GetLogger().Info("server stopped cleanly")
	return nil
}
