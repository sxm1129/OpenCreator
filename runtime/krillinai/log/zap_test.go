package log

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestInitLoggerCreatesPrivateAppLog(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX file mode check")
	}
	tmp := t.TempDir()
	origDir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	prevLogger := Logger
	t.Cleanup(func() {
		if Logger != nil && Logger != prevLogger {
			_ = Logger.Sync()
		}
		Logger = prevLogger
		_ = os.Chdir(origDir)
	})
	if err := os.Chdir(tmp); err != nil {
		t.Fatalf("chdir: %v", err)
	}

	logPath := filepath.Join(tmp, "app.log")
	if err := os.WriteFile(logPath, []byte("preexisting\n"), 0o644); err != nil {
		t.Fatalf("seed app.log: %v", err)
	}
	if err := os.Chmod(logPath, 0o644); err != nil {
		t.Fatalf("chmod seed app.log: %v", err)
	}

	InitLogger()
	info, err := os.Stat(logPath)
	if err != nil {
		t.Fatalf("stat app.log: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected app.log mode 0600, got %04o", perm)
	}

	symDir := t.TempDir()
	target := filepath.Join(symDir, "target.txt")
	if err := os.WriteFile(target, []byte("keep\n"), 0o644); err != nil {
		t.Fatalf("seed target: %v", err)
	}
	if err := os.Chmod(target, 0o644); err != nil {
		t.Fatalf("chmod target: %v", err)
	}
	if err := os.Symlink(target, filepath.Join(symDir, "app.log")); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if err := os.Chdir(symDir); err != nil {
		t.Fatalf("chdir symDir: %v", err)
	}
	if _, err := openPrivateLogFile("app.log"); err == nil {
		t.Fatalf("expected openPrivateLogFile to reject symlink app.log")
	}
	targetInfo, err := os.Stat(target)
	if err != nil {
		t.Fatalf("stat target: %v", err)
	}
	if perm := targetInfo.Mode().Perm(); perm != 0o644 {
		t.Fatalf("symlink target permissions mutated to %04o", perm)
	}
}
