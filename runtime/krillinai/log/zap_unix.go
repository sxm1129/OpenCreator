//go:build !windows

package log

import (
	"os"
	"syscall"
)

func openPrivateLogFile(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND|syscall.O_NOFOLLOW, 0o600)
}
