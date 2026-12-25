package router

import (
	"krillin-ai/config"
	"krillin-ai/internal/handler"
	"krillin-ai/static"
	"net/http"

	"github.com/gin-gonic/gin"
)

const maxMultipartMemoryBytes = 32 << 20

// SetupRouter registers routes using the configured server auth token.
// Unconfigured tokens fail closed with 401 on all /api routes.
func SetupRouter(r *gin.Engine) {
	SetupRouterWithToken(r, "")
}

// SetupRouterWithToken registers routes with an explicit API bearer token.
// When authToken is empty, config.ResolveServerAuthToken() is consulted dynamically.
func SetupRouterWithToken(r *gin.Engine, authToken string) {
	r.MaxMultipartMemory = maxMultipartMemoryBytes

	tokenProvider := func() string {
		if authToken != "" {
			return authToken
		}
		return config.ResolveServerAuthToken()
	}
	hostProvider := config.ServerHost

	api := r.Group("/api")
	api.Use(handler.RequireAPIAuth(tokenProvider, hostProvider))

	hdl := handler.NewHandler()
	{
		api.POST("/capability/subtitleTask", hdl.StartSubtitleTask)
		api.GET("/capability/subtitleTask", hdl.GetSubtitleTask)
		api.POST("/file", hdl.UploadFile)
		api.GET("/file/*filepath", hdl.DownloadFile)
		api.HEAD("/file/*filepath", hdl.DownloadFile)
		api.GET("/config", hdl.GetConfig)
		api.POST("/config", hdl.UpdateConfig)
	}

	r.GET("/", func(c *gin.Context) {
		c.Redirect(http.StatusMovedPermanently, "/static")
	})
	r.StaticFS("/static", http.FS(static.EmbeddedFiles))
}
