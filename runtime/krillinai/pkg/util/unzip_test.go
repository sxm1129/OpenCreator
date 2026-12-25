package util

import (
	"archive/zip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func createTestZip(t *testing.T, path string, entries []struct {
	name string
	body string
	mode os.FileMode
}) {
	t.Helper()
	f, err := os.Create(path)
	if err != nil {
		t.Fatalf("create zip: %v", err)
	}
	defer f.Close()
	zw := zip.NewWriter(f)
	for _, entry := range entries {
		hdr := &zip.FileHeader{
			Name:   entry.name,
			Method: zip.Deflate,
		}
		if entry.mode != 0 {
			hdr.SetMode(entry.mode)
		} else {
			hdr.SetMode(0o644)
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatalf("create header %q: %v", entry.name, err)
		}
		if _, err := w.Write([]byte(entry.body)); err != nil {
			t.Fatalf("write entry %q: %v", entry.name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
}

func TestUnzipRejectsZipSlipAndSymlinks(t *testing.T) {
	root := t.TempDir()
	dest := filepath.Join(root, "out")
	slipZip := filepath.Join(root, "slip.zip")
	createTestZip(t, slipZip, []struct {
		name string
		body string
		mode os.FileMode
	}{
		{name: "../escaped.txt", body: "pwned", mode: 0o644},
	})

	if err := Unzip(slipZip, dest); err == nil {
		t.Fatalf("expected Zip-Slip archive to fail")
	}
	if _, err := os.Stat(filepath.Join(root, "escaped.txt")); !os.IsNotExist(err) {
		t.Fatalf("Zip-Slip wrote file outside destDir")
	}

	linkZip := filepath.Join(root, "symlink.zip")
	createTestZip(t, linkZip, []struct {
		name string
		body string
		mode os.FileMode
	}{
		{name: "badlink", body: "/etc/passwd", mode: os.ModeSymlink | 0o777},
	})
	if err := Unzip(linkZip, dest); err == nil {
		t.Fatalf("expected symlink zip entry to be rejected")
	}

	absZip := filepath.Join(root, "abs.zip")
	createTestZip(t, absZip, []struct {
		name string
		body string
		mode os.FileMode
	}{
		{name: "/tmp/should-not-exist", body: "bad", mode: 0o644},
	})
	if err := Unzip(absZip, dest); err == nil {
		t.Fatalf("expected absolute path zip entry to be rejected")
	}
}

func TestUnzipCreatesMissingParentDirectories(t *testing.T) {
	root := t.TempDir()
	dest := filepath.Join(root, "out")
	zipPath := filepath.Join(root, "nested.zip")
	createTestZip(t, zipPath, []struct {
		name string
		body string
		mode os.FileMode
	}{
		{name: "sub/dir/hello.txt", body: "hello-zip", mode: 0o644},
	})

	if err := Unzip(zipPath, dest); err != nil {
		t.Fatalf("expected nested entry without dir record to succeed, got %v", err)
	}
	data, err := os.ReadFile(filepath.Join(dest, "sub", "dir", "hello.txt"))
	if err != nil {
		t.Fatalf("read extracted file: %v", err)
	}
	if strings.TrimSpace(string(data)) != "hello-zip" {
		t.Fatalf("unexpected content: %q", string(data))
	}
}

func TestUnzipWithLimitsRejectsBombsAndBackslashTraversal(t *testing.T) {
	root := t.TempDir()
	dest := filepath.Join(root, "out")

	backslashZip := filepath.Join(root, "bs.zip")
	createTestZip(t, backslashZip, []struct {
		name string
		body string
		mode os.FileMode
	}{
		{name: `..\..\escape.txt`, body: "bad", mode: 0o644},
	})
	if err := UnzipWithLimits(backslashZip, dest, ZipLimits{MaxEntries: 10, MaxFileBytes: 1024, MaxTotalBytes: 1024}); err == nil {
		t.Fatalf("expected backslash traversal to fail")
	}

	largeZip := filepath.Join(root, "large.zip")
	createTestZip(t, largeZip, []struct {
		name string
		body string
		mode os.FileMode
	}{
		{name: "big.bin", body: strings.Repeat("A", 2048), mode: 0o644},
	})
	if err := UnzipWithLimits(largeZip, dest, ZipLimits{MaxEntries: 10, MaxFileBytes: 1024, MaxTotalBytes: 4096}); err == nil {
		t.Fatalf("expected oversized zip entry to fail")
	}
	if _, err := os.Stat(filepath.Join(dest, "big.bin")); !os.IsNotExist(err) {
		t.Fatalf("oversized partial file should have been removed")
	}

	manyZip := filepath.Join(root, "many.zip")
	createTestZip(t, manyZip, []struct {
		name string
		body string
		mode os.FileMode
	}{
		{name: "a.txt", body: "a", mode: 0o644},
		{name: "b.txt", body: "b", mode: 0o644},
		{name: "c.txt", body: "c", mode: 0o644},
	})
	if err := UnzipWithLimits(manyZip, dest, ZipLimits{MaxEntries: 2, MaxFileBytes: 1024, MaxTotalBytes: 4096}); err == nil {
		t.Fatalf("expected archive exceeding MaxEntries to fail")
	}

	totalZip := filepath.Join(root, "total.zip")
	createTestZip(t, totalZip, []struct {
		name string
		body string
		mode os.FileMode
	}{
		{name: "p1.bin", body: strings.Repeat("A", 700), mode: 0o644},
		{name: "p2.bin", body: strings.Repeat("B", 700), mode: 0o644},
	})
	if err := UnzipWithLimits(totalZip, filepath.Join(root, "total-out"), ZipLimits{MaxEntries: 10, MaxFileBytes: 1024, MaxTotalBytes: 1024}); err == nil {
		t.Fatalf("expected archive exceeding MaxTotalBytes to fail")
	}

	// Existing symlinks inside destDir must never allow escaping writes or truncation.
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	victim := filepath.Join(outside, "victim.txt")
	if err := os.WriteFile(victim, []byte("untouched"), 0o600); err != nil {
		t.Fatalf("write victim: %v", err)
	}
	symlinkDest := filepath.Join(root, "symlink-dest")
	if err := os.MkdirAll(symlinkDest, 0o700); err != nil {
		t.Fatalf("mkdir symlink-dest: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(symlinkDest, "sub")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := os.Symlink(victim, filepath.Join(symlinkDest, "direct.txt")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	viaDirZip := filepath.Join(root, "via-dir.zip")
	createTestZip(t, viaDirZip, []struct {
		name string
		body string
		mode os.FileMode
	}{
		{name: "sub/victim.txt", body: "overwritten-via-dir", mode: 0o644},
	})
	if err := Unzip(viaDirZip, symlinkDest); err == nil {
		t.Fatalf("expected extraction through existing directory symlink to fail")
	}
	viaFileZip := filepath.Join(root, "via-file.zip")
	createTestZip(t, viaFileZip, []struct {
		name string
		body string
		mode os.FileMode
	}{
		{name: "direct.txt", body: "overwritten-via-file", mode: 0o644},
	})
	if err := Unzip(viaFileZip, symlinkDest); err == nil {
		t.Fatalf("expected extraction through existing file symlink to fail")
	}
	gotVictim, err := os.ReadFile(victim)
	if err != nil {
		t.Fatalf("read victim: %v", err)
	}
	if string(gotVictim) != "untouched" {
		t.Fatalf("existing symlink allowed modifying outside file: %q", string(gotVictim))
	}
}
