package handler

import (
	"krillin-ai/internal/service"
	"sync"
)

type Handler struct {
	mu           sync.RWMutex
	depsMu       sync.Mutex
	configGen    uint64
	serviceDirty bool
	depsDirty    bool
	Service      *service.Service
}

func NewHandler() *Handler {
	return &Handler{
		Service: service.NewService(),
	}
}
