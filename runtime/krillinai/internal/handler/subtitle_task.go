package handler

import (
	"errors"
	"io"
	"krillin-ai/internal/deps"
	"krillin-ai/internal/dto"
	"krillin-ai/internal/response"
	"krillin-ai/internal/service"
	"krillin-ai/log"
	"krillin-ai/pkg/util"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
)

const (
	maxUploadFiles          = 10
	maxUploadFileBytes      = 2 << 30 // 2 GiB
	maxMultipartBodyBytes   = int64(maxUploadFiles)*maxUploadFileBytes + (64 << 20)
	maxConfigReloadAttempts = 8
)

var allowedUploadExtensions = map[string]bool{
	".mp4":  true,
	".mov":  true,
	".mkv":  true,
	".avi":  true,
	".webm": true,
	".m4v":  true,
	".mp3":  true,
	".wav":  true,
	".m4a":  true,
	".flac": true,
	".aac":  true,
	".ogg":  true,
	".opus": true,
	".srt":  true,
	".vtt":  true,
	".ass":  true,
	".png":  true,
	".jpg":  true,
	".jpeg": true,
	".webp": true,
}

func (h *Handler) currentService(checkDeps bool) (*service.Service, error) {
	for attempt := 0; attempt < maxConfigReloadAttempts; attempt++ {
		h.mu.RLock()
		needDeps := checkDeps && h.depsDirty
		needService := h.serviceDirty || h.Service == nil
		svc := h.Service
		h.mu.RUnlock()

		if !needDeps && !needService {
			return svc, nil
		}

		if needDeps {
			h.depsMu.Lock()
			h.mu.RLock()
			stillNeedDeps := h.depsDirty
			depsGen := h.configGen
			h.mu.RUnlock()
			var depErr error
			if stillNeedDeps {
				log.GetLogger().Info("checking dependencies after configuration update")
				depErr = deps.CheckDependency()
				if depErr == nil {
					h.mu.Lock()
					if h.configGen == depsGen {
						h.depsDirty = false
					}
					h.mu.Unlock()
				}
			}
			h.depsMu.Unlock()
			if depErr != nil {
				return nil, depErr
			}
			continue
		}

		// Hold h.mu.RLock while constructing the service so config.Commit cannot
		// race with legacy config.Conf reads inside service.NewService().
		h.mu.RLock()
		if checkDeps && h.depsDirty {
			h.mu.RUnlock()
			continue
		}
		if !h.serviceDirty && h.Service != nil {
			svc = h.Service
			h.mu.RUnlock()
			return svc, nil
		}
		gen := h.configGen
		log.GetLogger().Info("reinitializing service after configuration update")
		newSvc := service.NewService()
		h.mu.RUnlock()

		if newSvc == nil {
			return nil, errors.New("service initialization failed")
		}

		h.mu.Lock()
		if h.configGen == gen {
			h.Service = newSvc
			h.serviceDirty = false
			h.mu.Unlock()
			return newSvc, nil
		}
		h.mu.Unlock()
	}
	return nil, errors.New("configuration changed repeatedly during service initialization")
}

func (h *Handler) StartSubtitleTask(c *gin.Context) {
	var req dto.StartVideoSubtitleTaskReq
	if err := c.ShouldBindJSON(&req); err != nil {
		log.GetLogger().Error("StartSubtitleTask ShouldBindJSON err", zap.Error(err))
		response.R(c, response.Response{
			Error: -1,
			Msg:   "Invalid parameters",
			Data:  nil,
		})
		return
	}

	svc, err := h.currentService(true)
	if err != nil {
		c.JSON(http.StatusInternalServerError, response.Response{
			Error: -1,
			Msg:   "Failed to initialize task service",
			Data:  nil,
		})
		return
	}
	data, err := svc.StartSubtitleTask(req)
	if err != nil {
		response.R(c, response.Response{
			Error: -1,
			Msg:   err.Error(),
			Data:  nil,
		})
		return
	}
	response.R(c, response.Response{
		Error: 0,
		Msg:   "ok",
		Data:  data,
	})
}

func (h *Handler) GetSubtitleTask(c *gin.Context) {
	var req dto.GetVideoSubtitleTaskReq
	if err := c.ShouldBindQuery(&req); err != nil {
		response.R(c, response.Response{
			Error: -1,
			Msg:   "Invalid parameters",
			Data:  nil,
		})
		return
	}

	svc, err := h.currentService(false)
	if err != nil {
		c.JSON(http.StatusInternalServerError, response.Response{
			Error: -1,
			Msg:   "Failed to initialize task service",
			Data:  nil,
		})
		return
	}
	data, err := svc.GetTaskStatus(req)
	if err != nil {
		response.R(c, response.Response{
			Error: -1,
			Msg:   err.Error(),
			Data:  nil,
		})
		return
	}
	response.R(c, response.Response{
		Error: 0,
		Msg:   "ok",
		Data:  data,
	})
}

func validateUploadFilename(raw string) (string, bool) {
	if raw == "" || strings.ContainsRune(raw, '\x00') {
		return "", false
	}
	if strings.ContainsAny(raw, `/\`) || raw == "." || raw == ".." || strings.Contains(raw, "..") {
		return "", false
	}
	ext := strings.ToLower(filepath.Ext(raw))
	if !allowedUploadExtensions[ext] {
		return "", false
	}
	return ext, true
}

func (h *Handler) UploadFile(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxMultipartBodyBytes)
	form, err := c.MultipartForm()
	if err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			c.JSON(http.StatusRequestEntityTooLarge, response.Response{
				Error: -1,
				Msg:   "Upload request exceeds size limit",
				Data:  nil,
			})
			return
		}
		c.JSON(http.StatusBadRequest, response.Response{
			Error: -1,
			Msg:   "Failed to parse multipart form",
			Data:  nil,
		})
		return
	}
	defer func() {
		_ = form.RemoveAll()
	}()

	files := form.File["file"]
	if len(files) == 0 {
		c.JSON(http.StatusBadRequest, response.Response{
			Error: -1,
			Msg:   "No files uploaded",
			Data:  nil,
		})
		return
	}
	if len(files) > maxUploadFiles {
		c.JSON(http.StatusBadRequest, response.Response{
			Error: -1,
			Msg:   "Too many files uploaded",
			Data:  nil,
		})
		return
	}

	const uploadsRelDir = "uploads"
	if err := os.MkdirAll(uploadsRelDir, 0o700); err != nil {
		c.JSON(http.StatusInternalServerError, response.Response{
			Error: -1,
			Msg:   "Failed to prepare upload directory",
			Data:  nil,
		})
		return
	}
	absUploadsDir, err := filepath.Abs(uploadsRelDir)
	if err != nil {
		c.JSON(http.StatusInternalServerError, response.Response{
			Error: -1,
			Msg:   "Failed to resolve upload directory",
			Data:  nil,
		})
		return
	}
	realUploadsDir, err := filepath.EvalSymlinks(absUploadsDir)
	if err != nil {
		c.JSON(http.StatusInternalServerError, response.Response{
			Error: -1,
			Msg:   "Failed to resolve upload directory",
			Data:  nil,
		})
		return
	}
	uploadsPrefix := realUploadsDir + string(os.PathSeparator)

	var savedFiles []string
	var createdPaths []string
	cleanupCreated := func() {
		for _, p := range createdPaths {
			_ = os.Remove(p)
		}
	}
	for _, file := range files {
		ext, ok := validateUploadFilename(file.Filename)
		if !ok {
			cleanupCreated()
			c.JSON(http.StatusBadRequest, response.Response{
				Error: -1,
				Msg:   "Invalid or unsupported upload filename",
				Data:  nil,
			})
			return
		}
		if file.Size > maxUploadFileBytes {
			cleanupCreated()
			c.JSON(http.StatusRequestEntityTooLarge, response.Response{
				Error: -1,
				Msg:   "Uploaded file exceeds size limit",
				Data:  nil,
			})
			return
		}

		safeName := util.GenerateID() + ext
		savePath := filepath.Join(uploadsRelDir, safeName)
		absTarget := filepath.Join(realUploadsDir, safeName)
		if !strings.HasPrefix(absTarget, uploadsPrefix) {
			cleanupCreated()
			c.JSON(http.StatusBadRequest, response.Response{
				Error: -1,
				Msg:   "Invalid upload path",
				Data:  nil,
			})
			return
		}

		src, err := file.Open()
		if err != nil {
			cleanupCreated()
			c.JSON(http.StatusInternalServerError, response.Response{
				Error: -1,
				Msg:   "Failed to open uploaded file",
				Data:  nil,
			})
			return
		}
		dst, err := os.OpenFile(absTarget, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			_ = src.Close()
			cleanupCreated()
			c.JSON(http.StatusInternalServerError, response.Response{
				Error: -1,
				Msg:   "Failed to save uploaded file",
				Data:  nil,
			})
			return
		}
		written, copyErr := io.Copy(dst, io.LimitReader(src, maxUploadFileBytes+1))
		closeErr := dst.Close()
		_ = src.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(absTarget)
			cleanupCreated()
			c.JSON(http.StatusInternalServerError, response.Response{
				Error: -1,
				Msg:   "Failed to save uploaded file",
				Data:  nil,
			})
			return
		}
		if written > maxUploadFileBytes {
			_ = os.Remove(absTarget)
			cleanupCreated()
			c.JSON(http.StatusRequestEntityTooLarge, response.Response{
				Error: -1,
				Msg:   "Uploaded file exceeds size limit",
				Data:  nil,
			})
			return
		}
		createdPaths = append(createdPaths, absTarget)
		savedFiles = append(savedFiles, "local:./"+filepath.ToSlash(savePath))
	}

	response.R(c, response.Response{
		Error: 0,
		Msg:   "Upload succeeded",
		Data:  gin.H{"file_path": savedFiles},
	})
}

func (h *Handler) DownloadFile(c *gin.Context) {
	requestedFile := c.Param("filepath")
	if requestedFile == "" || strings.ContainsRune(requestedFile, '\x00') {
		c.JSON(http.StatusBadRequest, response.Response{
			Error: -1,
			Msg:   "Invalid file path",
			Data:  nil,
		})
		return
	}

	localFilePath := filepath.Clean(filepath.Join(".", filepath.FromSlash(strings.TrimPrefix(requestedFile, "/"))))

	// Restrict downloads to the canonical tasks output directory to prevent
	// arbitrary file reads (including symlink escapes to config/config.toml).
	tasksDir, err := filepath.Abs("tasks")
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
		return
	}
	absPath, err := filepath.Abs(localFilePath)
	if err != nil || !strings.HasPrefix(absPath, tasksDir+string(os.PathSeparator)) {
		c.JSON(http.StatusForbidden, gin.H{"error": "forbidden"})
		return
	}

	realTasksDir, err := filepath.EvalSymlinks(tasksDir)
	if err != nil {
		if os.IsNotExist(err) {
			c.JSON(http.StatusNotFound, response.Response{
				Error: -1,
				Msg:   "File not found",
				Data:  nil,
			})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
		return
	}
	realTarget, err := filepath.EvalSymlinks(absPath)
	if err != nil {
		if os.IsNotExist(err) {
			c.JSON(http.StatusNotFound, response.Response{
				Error: -1,
				Msg:   "File not found",
				Data:  nil,
			})
			return
		}
		c.JSON(http.StatusForbidden, gin.H{"error": "forbidden"})
		return
	}
	if !strings.HasPrefix(realTarget, realTasksDir+string(os.PathSeparator)) {
		c.JSON(http.StatusForbidden, gin.H{"error": "forbidden"})
		return
	}

	info, err := os.Stat(realTarget)
	if err != nil || !info.Mode().IsRegular() {
		c.JSON(http.StatusForbidden, gin.H{"error": "forbidden"})
		return
	}
	c.Header("X-Content-Type-Options", "nosniff")
	c.FileAttachment(realTarget, filepath.Base(realTarget))
}
