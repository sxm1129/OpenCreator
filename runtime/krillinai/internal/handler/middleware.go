package handler

import (
	"crypto/subtle"
	"krillin-ai/config"
	"net"
	"net/http"
	"net/url"
	"strings"

	"github.com/gin-gonic/gin"
)

// RequireAPIAuth enforces Host/Origin checks (CSRF and DNS-rebinding protection)
// and fail-closed constant-time Bearer token authentication on all /api routes.
func RequireAPIAuth(tokenProvider func() string, allowedHostProvider func() string) gin.HandlerFunc {
	return func(c *gin.Context) {
		reqHost, reqPort := requestHostAndPort(c.Request.Host)
		allowedHost := ""
		if allowedHostProvider != nil {
			allowedHost = strings.Trim(strings.TrimSpace(allowedHostProvider()), "[]")
		}
		if !isAllowedRequestHost(reqHost, allowedHost) {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "forbidden host"})
			return
		}

		secFetchSite := strings.ToLower(strings.TrimSpace(c.GetHeader("Sec-Fetch-Site")))
		if secFetchSite != "" && secFetchSite != "same-origin" && secFetchSite != "none" {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "cross-site request blocked"})
			return
		}
		if origin := strings.TrimSpace(c.GetHeader("Origin")); origin != "" {
			parsed, err := url.Parse(origin)
			reqScheme := "http"
			if c.Request.TLS != nil {
				reqScheme = "https"
			}
			if err != nil ||
				!strings.EqualFold(parsed.Scheme, reqScheme) ||
				!strings.EqualFold(parsed.Hostname(), reqHost) ||
				normalizedPort(parsed.Scheme, parsed.Port()) != normalizedPort(reqScheme, reqPort) ||
				parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
				c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "cross-origin request blocked"})
				return
			}
		}

		expected := ""
		if tokenProvider != nil {
			expected = strings.TrimSpace(tokenProvider())
		}
		if expected == "" {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
			return
		}

		provided, ok := extractBearerToken(c.GetHeader("Authorization"))
		if !ok || subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) != 1 {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
			return
		}

		c.Next()
	}
}

func requestHostAndPort(rawHost string) (string, string) {
	trimmed := strings.TrimSpace(rawHost)
	if trimmed == "" {
		return "", ""
	}
	if host, port, err := net.SplitHostPort(trimmed); err == nil {
		return strings.Trim(host, "[]"), port
	}
	return strings.Trim(trimmed, "[]"), ""
}

func normalizedPort(scheme, port string) string {
	if port != "" {
		return port
	}
	if strings.EqualFold(scheme, "https") {
		return "443"
	}
	return "80"
}

func isAllowedRequestHost(reqHost, configuredHost string) bool {
	if reqHost == "" {
		return false
	}
	if config.IsLoopbackHost(reqHost) {
		return true
	}
	// Wildcard server binds still require Origin/Sec-Fetch-Site + bearer auth.
	if ip := net.ParseIP(configuredHost); ip != nil && ip.IsUnspecified() {
		return true
	}
	return configuredHost != "" && strings.EqualFold(reqHost, configuredHost)
}

func extractBearerToken(header string) (string, bool) {
	parts := strings.SplitN(strings.TrimSpace(header), " ", 2)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return "", false
	}
	token := strings.TrimSpace(parts[1])
	return token, token != ""
}
