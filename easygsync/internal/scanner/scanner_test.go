package scanner

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"
)

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestNormalizeRelPath(t *testing.T) {
	root := t.TempDir()
	absPath := filepath.Join(root, "sub", "dir", "file.txt")

	relPath, err := NormalizeRelPath(root, absPath)
	if err != nil {
		t.Fatalf("NormalizeRelPath() error = %v", err)
	}
	if relPath != "sub/dir/file.txt" {
		t.Errorf("NormalizeRelPath() = %q, want %q", relPath, "sub/dir/file.txt")
	}
	if strings.Contains(relPath, string(filepath.Separator)) && filepath.Separator != '/' {
		t.Errorf("NormalizeRelPath() = %q must not contain the OS separator", relPath)
	}

	windowsStyle := filepath.ToSlash(`sub\dir\file.txt`)
	if runtime.GOOS == "windows" && windowsStyle != "sub/dir/file.txt" {
		t.Errorf("filepath.ToSlash(%q) = %q, want %q", `sub\dir\file.txt`, windowsStyle, "sub/dir/file.txt")
	}
	if runtime.GOOS != "windows" && windowsStyle != `sub\dir\file.txt` {
		t.Errorf("on %s a backslash is an ordinary filename byte, got %q", runtime.GOOS, windowsStyle)
	}
}

func TestPathNormalizationAndExclude(t *testing.T) {
	root := t.TempDir()
	files := []string{
		"a.txt",
		"b.tmp",
		"sub/c.tmp",
		"sub/keep.txt",
		"sub/foo/x.log",
		"sub/foo/y.txt",
		".DS_Store",
		"Thumbs.db",
		"desktop.ini",
		".git/config",
		".git/objects/ab/cdef",
	}
	for _, name := range files {
		writeFile(t, filepath.Join(root, filepath.FromSlash(name)), "content of "+name)
	}

	linkPath := filepath.Join(root, "link.txt")
	symlinkCreated := os.Symlink(filepath.Join(root, "a.txt"), linkPath) == nil

	filter, err := NewFilter([]string{"*.tmp", ".git/**", "**/foo/*.log"})
	if err != nil {
		t.Fatalf("NewFilter() error = %v", err)
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))

	scanned, _, err := ScanDir(context.Background(), root, filter, logger)
	if err != nil {
		t.Fatalf("ScanDir() error = %v", err)
	}

	var got []string
	for _, file := range scanned {
		got = append(got, file.RelPath)
		if strings.Contains(file.RelPath, `\`) {
			t.Errorf("RelPath %q must use '/' separators", file.RelPath)
		}
	}
	sort.Strings(got)

	want := []string{"a.txt", "sub/foo/y.txt", "sub/keep.txt"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("ScanDir() kept %v, want %v", got, want)
	}

	for _, file := range scanned {
		if file.Size != int64(len("content of "+file.RelPath)) {
			t.Errorf("%s Size = %d, want %d", file.RelPath, file.Size, len("content of "+file.RelPath))
		}
		if file.MtimeNS == 0 {
			t.Errorf("%s MtimeNS = 0, want the file mtime", file.RelPath)
		}
		if !strings.HasPrefix(file.AbsPath, root) {
			t.Errorf("%s AbsPath = %q, want a path below %q", file.RelPath, file.AbsPath, root)
		}
	}

	if symlinkCreated {
		if !strings.Contains(logBuf.String(), "skipping symbolic link") {
			t.Errorf("symlink skip must be logged at WARN, got: %s", logBuf.String())
		}
		if !strings.Contains(logBuf.String(), "link.txt") {
			t.Errorf("symlink WARN must name the skipped path, got: %s", logBuf.String())
		}
		for _, file := range scanned {
			if file.RelPath == "link.txt" {
				t.Error("symbolic links must never be scanned")
			}
		}
	}
}

func TestFilterShouldExclude(t *testing.T) {
	filter, err := NewFilter([]string{"*.tmp", ".git/**", "**/foo/*.log", "cache/"})
	if err != nil {
		t.Fatalf("NewFilter() error = %v", err)
	}

	tests := []struct {
		relPath string
		isDir   bool
		want    bool
	}{
		{relPath: "a.txt", want: false},
		{relPath: "sub/keep.txt", want: false},
		{relPath: "b.tmp", want: true},
		{relPath: "nested/deep/file.tmp", want: true},
		{relPath: ".DS_Store", want: true},
		{relPath: "nested/.DS_Store", want: true},
		{relPath: "Thumbs.db", want: true},
		{relPath: "desktop.ini", want: true},
		{relPath: ".git", isDir: true, want: true},
		{relPath: ".git/config", want: true},
		{relPath: ".git/objects/ab/cdef", want: true},
		{relPath: "sub/foo/x.log", want: true},
		{relPath: "sub/foo/nested/deep.log", want: false},
		{relPath: "sub/foo/x.txt", want: false},
		{relPath: "cache", isDir: true, want: true},
		{relPath: "cache", isDir: false, want: false},
		{relPath: "cache/nested/file.bin", want: true},
		{relPath: "./b.tmp", want: true},
		{relPath: "", want: false},
	}

	for _, test := range tests {
		if got := filter.ShouldExclude(test.relPath, test.isDir); got != test.want {
			t.Errorf("ShouldExclude(%q, isDir=%v) = %v, want %v", test.relPath, test.isDir, got, test.want)
		}
	}
}

func TestNewFilterRejectsInvalidPatterns(t *testing.T) {
	for _, pattern := range []string{"", "   ", "[abc", "a//b", "/"} {
		if _, err := NewFilter([]string{pattern}); err == nil {
			t.Errorf("NewFilter(%q) must fail", pattern)
		}
	}

	if _, err := NewFilter(nil); err != nil {
		t.Errorf("NewFilter(nil) error = %v, want nil", err)
	}
}

func TestScanDirStopsOnCancelledContext(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "a.txt"), "a")
	writeFile(t, filepath.Join(root, "b.txt"), "b")

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	files, _, err := ScanDir(ctx, root, nil, nil)
	if err == nil {
		t.Fatal("ScanDir() with a cancelled context must fail")
	}
	if len(files) != 0 {
		t.Errorf("ScanDir() returned %d files after cancellation, want 0", len(files))
	}
}

func TestScanReadOnlyDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no POSIX read-only directory semantics")
	}

	root := t.TempDir()
	writeFile(t, filepath.Join(root, "a.txt"), "a")
	writeFile(t, filepath.Join(root, "nested", "b.txt"), "b")

	if err := os.Chmod(root, 0o555); err != nil {
		t.Fatalf("chmod root: %v", err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(root, 0o755)
		_ = os.Chmod(filepath.Join(root, "nested"), 0o755)
	})

	files, unreadable, err := ScanDir(context.Background(), root, nil, nil)
	if err != nil {
		t.Fatalf("ScanDir() on a 0555 directory error = %v", err)
	}
	if len(files) != 2 {
		t.Errorf("ScanDir() returned %d files, want 2", len(files))
	}
	if len(unreadable) != 0 {
		t.Errorf("ScanDir() reported %v unreadable, want none", unreadable)
	}
}

func TestScanDirMissingRoot(t *testing.T) {
	if _, _, err := ScanDir(context.Background(), filepath.Join(t.TempDir(), "absent"), nil, nil); err == nil {
		t.Fatal("ScanDir() on a missing directory must fail")
	}
}

func TestStatFileAndComputeFileMD5(t *testing.T) {
	root := t.TempDir()
	content := "streamed md5 payload"
	path := filepath.Join(root, "payload.bin")
	writeFile(t, path, content)

	size, mtimeNS, err := StatFile(path)
	if err != nil {
		t.Fatalf("StatFile() error = %v", err)
	}
	if size != int64(len(content)) {
		t.Errorf("StatFile() size = %d, want %d", size, len(content))
	}
	if mtimeNS == 0 {
		t.Error("StatFile() mtime = 0, want a real mtime")
	}

	digest, readSize, err := ComputeFileMD5(context.Background(), path)
	if err != nil {
		t.Fatalf("ComputeFileMD5() error = %v", err)
	}
	sum := md5.Sum([]byte(content))
	if want := hex.EncodeToString(sum[:]); digest != want {
		t.Errorf("ComputeFileMD5() = %q, want %q", digest, want)
	}
	if readSize != int64(len(content)) {
		t.Errorf("ComputeFileMD5() size = %d, want %d", readSize, len(content))
	}

	// A multi-megabyte file exercises the streaming loop and must produce the
	// same digest as a single-shot hash.
	large := bytes.Repeat([]byte("0123456789abcdef"), 200*1024)
	largePath := filepath.Join(root, "large.bin")
	if err := os.WriteFile(largePath, large, 0o644); err != nil {
		t.Fatalf("write large file: %v", err)
	}
	largeDigest, largeSize, err := ComputeFileMD5(context.Background(), largePath)
	if err != nil {
		t.Fatalf("ComputeFileMD5(large) error = %v", err)
	}
	largeSum := md5.Sum(large)
	if largeDigest != hex.EncodeToString(largeSum[:]) || largeSize != int64(len(large)) {
		t.Errorf("ComputeFileMD5(large) = (%q, %d), want (%q, %d)", largeDigest, largeSize, hex.EncodeToString(largeSum[:]), len(large))
	}

	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err := ComputeFileMD5(cancelled, largePath); err == nil {
		t.Error("ComputeFileMD5() with a cancelled context must fail")
	}

	if _, _, err := ComputeFileMD5(context.Background(), filepath.Join(root, "absent.bin")); err == nil {
		t.Error("ComputeFileMD5() on a missing file must fail")
	}
	if _, _, err := StatFile(filepath.Join(root, "absent.bin")); err == nil {
		t.Error("StatFile() on a missing file must fail")
	}
}

// TestScannerPackageHasNoFileSystemWrites enforces the read-only local
// invariant: no production file of this package may call a write, rename,
// chmod or delete API.
func TestScannerPackageHasNoFileSystemWrites(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read package directory: %v", err)
	}
	var violations []string
	checked := 0
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		violations = append(violations, forbiddenCalls(t, name, nil)...)
		checked++
	}
	if checked == 0 {
		t.Fatal("no production source files were inspected; the guard would pass vacuously")
	}
	if len(violations) > 0 {
		t.Fatalf("internal/scanner must stay read-only, found: %s", strings.Join(violations, "; "))
	}
}

// TestASTGuardDetectsViolations proves the guard above actually fires on write
// and delete calls instead of passing for any input.
func TestASTGuardDetectsViolations(t *testing.T) {
	src := []byte(`package scanner

import (
	"os"
	"io/ioutil"
)

func bad(path string) {
	os.Remove(path)
	os.WriteFile(path, nil, 0o644)
	os.Rename(path, path)
	os.MkdirAll(path, 0o755)
	os.Chmod(path, 0o644)
	os.OpenFile(path, os.O_WRONLY, 0o644)
	os.Create(path)
	ioutil.WriteFile(path, nil, 0o644)
}

func good(path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	return file.Close()
}
`)
	violations := forbiddenCalls(t, "guard_fixture.go", src)
	if len(violations) != 8 {
		t.Fatalf("guard detected %d violations (%v), want 8", len(violations), violations)
	}
}

// forbiddenCalls parses name (or src when provided) and returns every call to a
// filesystem mutating API.
func forbiddenCalls(t *testing.T, name string, src []byte) []string {
	t.Helper()

	forbidden := map[string]map[string]bool{
		"os": {
			"Create": true, "WriteFile": true, "Remove": true, "RemoveAll": true,
			"Rename": true, "Mkdir": true, "MkdirAll": true, "Chmod": true,
			"Chown": true, "Chtimes": true, "Truncate": true, "OpenFile": true,
			"CreateTemp": true, "MkdirTemp": true, "Symlink": true, "Link": true,
		},
		"ioutil": {
			"WriteFile": true, "TempFile": true, "TempDir": true,
		},
	}

	fset := token.NewFileSet()
	// src is typed any by parser.ParseFile, so a nil []byte must be passed as an
	// untyped nil to make the parser read from disk.
	var source any
	if src != nil {
		source = src
	}
	file, err := parser.ParseFile(fset, name, source, 0)
	if err != nil {
		t.Fatalf("parse %s: %v", name, err)
	}

	var violations []string
	ast.Inspect(file, func(node ast.Node) bool {
		call, ok := node.(*ast.CallExpr)
		if !ok {
			return true
		}
		selector, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		pkgIdent, ok := selector.X.(*ast.Ident)
		if !ok {
			return true
		}
		if forbidden[pkgIdent.Name][selector.Sel.Name] {
			violations = append(violations, fset.Position(call.Pos()).String()+" "+pkgIdent.Name+"."+selector.Sel.Name)
		}
		return true
	})
	return violations
}

// TestFilterDirOnlyWithDoubleStar covers the trailing-slash directory rules when
// "**" is involved: a "**" segment matches zero or more path segments, so the
// excluded prefix is not simply the pattern length.
func TestFilterDirOnlyWithDoubleStar(t *testing.T) {
	cases := []struct {
		pattern string
		relPath string
		isDir   bool
		want    bool
	}{
		// "**/cache/" excludes the cache directory and its content at any depth.
		{pattern: "**/cache/", relPath: "cache", isDir: true, want: true},
		{pattern: "**/cache/", relPath: "cache", isDir: false, want: false},
		{pattern: "**/cache/", relPath: "a/b/cache", isDir: true, want: true},
		{pattern: "**/cache/", relPath: "a/b/cache", isDir: false, want: false},
		{pattern: "**/cache/", relPath: "a/b/cache/x.txt", want: true},
		{pattern: "**/cache/", relPath: "a/b/keeper.txt", want: false},

		// "a/**/cache/" only matches below a.
		{pattern: "a/**/cache/", relPath: "cache", isDir: true, want: false},
		{pattern: "a/**/cache/", relPath: "a/cache", isDir: true, want: true},
		{pattern: "a/**/cache/", relPath: "a/b/cache", isDir: true, want: true},
		{pattern: "a/**/cache/", relPath: "a/b/cache/x.txt", want: true},
		{pattern: "a/**/cache/", relPath: "b/a/cache", isDir: true, want: false},
		{pattern: "a/**/cache/", relPath: "a/b/keep.txt", want: false},

		// "a/**/" excludes everything below a, including a itself as a directory.
		{pattern: "a/**/", relPath: "a", isDir: true, want: true},
		{pattern: "a/**/", relPath: "a", isDir: false, want: false},
		{pattern: "a/**/", relPath: "a/b", want: true},
		{pattern: "a/**/", relPath: "a/b/c", isDir: true, want: true},
		{pattern: "a/**/", relPath: "a/b/c.txt", want: true},
		{pattern: "a/**/", relPath: "b/a/c.txt", want: false},

		// A single-segment directory rule without a leading '/' is unanchored, so
		// like .gitignore it matches a directory of that name at any depth.
		{pattern: "cache/", relPath: "cache", isDir: true, want: true},
		{pattern: "cache/", relPath: "cache", isDir: false, want: false},
		{pattern: "cache/", relPath: "a/b/cache", isDir: true, want: true},
		{pattern: "cache/", relPath: "a/b/cache", isDir: false, want: false},
		{pattern: "cache/", relPath: "a/b/cache/x.txt", want: true},
		{pattern: "cache/", relPath: "a/b/keep.txt", want: false},
		{pattern: "/cache/", relPath: "a/b/cache", isDir: true, want: false},
	}
	for _, testCase := range cases {
		t.Run(testCase.pattern+"|"+testCase.relPath, func(t *testing.T) {
			filter, err := NewFilter([]string{testCase.pattern})
			if err != nil {
				t.Fatalf("NewFilter(%q): %v", testCase.pattern, err)
			}
			if got := filter.ShouldExclude(testCase.relPath, testCase.isDir); got != testCase.want {
				t.Fatalf("ShouldExclude(%q, isDir=%v) with %q = %v, want %v",
					testCase.relPath, testCase.isDir, testCase.pattern, got, testCase.want)
			}
		})
	}
}

// TestScanDirSkipsUnreadableSubdirectory covers the per-entry tolerance: one
// subdirectory without read permission is logged and skipped, the rest of the
// tree is still returned, and only an unreadable root is fatal.
func TestScanDirSkipsUnreadableSubdirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no POSIX read-only directory semantics")
	}
	if os.Geteuid() == 0 {
		t.Skip("root ignores the 0000 permission bits")
	}

	root := t.TempDir()
	writeFile(t, filepath.Join(root, "keep.txt"), "keep")
	writeFile(t, filepath.Join(root, "nested", "deep.txt"), "deep")
	blocked := filepath.Join(root, "blocked")
	if err := os.MkdirAll(blocked, 0o755); err != nil {
		t.Fatalf("create blocked dir: %v", err)
	}
	writeFile(t, filepath.Join(blocked, "hidden.txt"), "hidden")
	if err := os.Chmod(blocked, 0o000); err != nil {
		t.Fatalf("chmod blocked dir: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(blocked, 0o755) })

	logs := &bytes.Buffer{}
	files, unreadable, err := ScanDir(context.Background(), root, nil,
		slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelWarn})))
	if err != nil {
		t.Fatalf("ScanDir() error = %v, want the unreadable subdirectory to be skipped", err)
	}
	var got []string
	for _, file := range files {
		got = append(got, file.RelPath)
	}
	sort.Strings(got)
	if len(got) != 2 || got[0] != "keep.txt" || got[1] != "nested/deep.txt" {
		t.Fatalf("ScanDir() returned %v, want [keep.txt nested/deep.txt]", got)
	}
	if !strings.Contains(logs.String(), "unreadable entry") {
		t.Fatalf("scan did not warn about the unreadable directory:\n%s", logs.String())
	}
	// The skipped directory has to be reported: without it the engine cannot tell
	// a deleted local file from one it merely could not read.
	if len(unreadable) != 1 || unreadable[0].RelPath != "blocked" || !unreadable[0].IsDir {
		t.Fatalf("ScanDir() reported unreadable %#v, want one directory named blocked", unreadable)
	}

	// The root itself stays fatal.
	if err := os.Chmod(root, 0o000); err != nil {
		t.Fatalf("chmod root: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(root, 0o755) })
	if _, _, err := ScanDir(context.Background(), root, nil, nil); err == nil {
		t.Fatal("ScanDir() on an unreadable root must fail")
	}
}

// TestFilterLeadingSlashAnchors covers root-anchored patterns: a leading '/'
// matches from the top of local_dir only, so a deep file of the same name is
// still backed up.
func TestFilterLeadingSlashAnchors(t *testing.T) {
	filter, err := NewFilter([]string{"/.git", "/build/**"})
	if err != nil {
		t.Fatalf("NewFilter() error = %v", err)
	}
	cases := []struct {
		relPath string
		isDir   bool
		want    bool
	}{
		// "/.git" names the top-level directory itself; the walk prunes its
		// subtree, and "/.git/**" is the form that also matches the children.
		{relPath: ".git", isDir: true, want: true},
		{relPath: "sub/.git", isDir: true, want: false},
		{relPath: "sub/.git/config", want: false},
		{relPath: "build", isDir: true, want: true},
		{relPath: "build/out.bin", want: true},
		{relPath: "build/deep/out.bin", want: true},
		{relPath: "sub/build", isDir: true, want: false},
		{relPath: "sub/build/out.bin", want: false},
	}
	for _, testCase := range cases {
		if got := filter.ShouldExclude(testCase.relPath, testCase.isDir); got != testCase.want {
			t.Errorf("ShouldExclude(%q, isDir=%v) = %v, want %v", testCase.relPath, testCase.isDir, got, testCase.want)
		}
	}

	// The subtree form stays anchored as well.
	subtree, err := NewFilter([]string{"/.git/**"})
	if err != nil {
		t.Fatalf("NewFilter() error = %v", err)
	}
	if !subtree.ShouldExclude(".git/config", false) {
		t.Error("ShouldExclude(\".git/config\") with \"/.git/**\" = false, want true")
	}
	if subtree.ShouldExclude("sub/.git/config", false) {
		t.Error("ShouldExclude(\"sub/.git/config\") with \"/.git/**\" = true, want false")
	}

	// A bare "/" stays invalid.
	if _, err := NewFilter([]string{"/"}); err == nil {
		t.Error("NewFilter(\"/\") must fail: it has no segment")
	}
}

// TestMatchSegmentsDoesNotBacktrackExponentially covers the memoised matcher: a
// pattern with several "**" segments on a deep path must finish immediately
// instead of exploring an exponential number of splits.
func TestMatchSegmentsDoesNotBacktrackExponentially(t *testing.T) {
	segments := make([]string, 30)
	for index := range segments {
		segments[index] = fmt.Sprintf("level-%02d", index)
	}
	filter, err := NewFilter([]string{"**/a/**/b/**/c"})
	if err != nil {
		t.Fatalf("NewFilter() error = %v", err)
	}
	// The path never contains a/b/c, the worst case for the old backtracking
	// matcher.
	relPath := strings.Join(segments, "/")

	done := make(chan bool, 1)
	go func() { done <- filter.ShouldExclude(relPath, false) }()
	select {
	case excluded := <-done:
		if excluded {
			t.Fatalf("ShouldExclude(%q) = true, want false", relPath)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("matchSegments did not return within 5s: exponential backtracking")
	}
}
