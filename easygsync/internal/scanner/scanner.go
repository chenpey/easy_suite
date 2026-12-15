// Package scanner walks a local backup source tree in strictly read-only mode
// and decides which files participate in a backup.
//
// The package never creates, modifies, renames or deletes anything; the AST
// guard test in this package enforces that invariant.
package scanner

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
)

// BuiltinExcludedNames are OS metadata files that are never backed up.
var BuiltinExcludedNames = []string{".DS_Store", "Thumbs.db", "desktop.ini"}

// LocalFile describes one candidate file of a backup source tree.
type LocalFile struct {
	RelPath string // '/' separated path relative to local_dir
	AbsPath string
	Size    int64
	MtimeNS int64 // Unix nanoseconds
}

// UnreadableEntry is one path ScanDir could not read. The walk continues past it
// so the rest of the tree is still backed up, but the caller has to know that
// this run did not see the whole tree: the entry (and, for a directory, every
// path below it) is missing from the returned file list.
type UnreadableEntry struct {
	RelPath string // '/' separated path relative to local_dir
	IsDir   bool   // true when the entry is a directory, so its whole subtree is missing
	Err     error
}

// ScanDir walks localDir and returns every regular file that survives the
// builtin and custom exclude rules, plus the entries it could not read.
// Directory traversal, per-entry checks and symlink skips all observe stopCtx.
// Only an unreadable local_dir is fatal: an unreadable subdirectory or an entry
// whose metadata cannot be read is logged, skipped and reported back so the
// caller can refuse to treat the missing paths as deleted.
func ScanDir(stopCtx context.Context, localDir string, filter *Filter, logger *slog.Logger) ([]LocalFile, []UnreadableEntry, error) {
	root := filepath.Clean(localDir)
	if filter == nil {
		// The builtin exclude rules are never optional.
		filter = &Filter{}
	}
	var files []LocalFile
	var unreadable []UnreadableEntry

	err := filepath.WalkDir(root, func(absPath string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if absPath == root {
				// An unreadable local_dir is fatal: an empty tree would look like a
				// deleted one.
				return walkErr
			}
			// A single unreadable entry (permissions, a vanished file) is skipped:
			// the rest of the tree is still backed up and the event is reported.
			if logger != nil {
				logger.Warn("skipping unreadable entry", "path", absPath, "error", walkErr)
			}
			// The relative path is what the caller matches cloud files against, so a
			// path that cannot be expressed relative to the root fails the scan:
			// dropping it would hide an unreadable subtree from the deletion guard.
			relPath, relErr := NormalizeRelPath(root, absPath)
			if relErr != nil {
				return relErr
			}
			isDir := entry == nil || entry.IsDir()
			unreadable = append(unreadable, UnreadableEntry{RelPath: relPath, IsDir: isDir, Err: walkErr})
			// SkipDir is only safe for a known directory: WalkDir treats it as "skip
			// the rest of the parent listing" for anything that is not one, which would
			// silently drop siblings that then look deleted to delete_extra.
			if entry != nil && entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if err := stopCtx.Err(); err != nil {
			return err
		}
		if absPath == root {
			return nil
		}
		relPath, err := NormalizeRelPath(root, absPath)
		if err != nil {
			return err
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			// filepath.WalkDir never follows symlinks, so skipping is enough.
			if logger != nil {
				logger.Warn("skipping symbolic link", "rel_path", relPath, "path", absPath)
			}
			return nil
		}
		if filter.ShouldExclude(relPath, entry.IsDir()) {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			if logger != nil {
				logger.Warn("skipping entry without metadata", "rel_path", relPath, "path", absPath, "error", err)
			}
			unreadable = append(unreadable, UnreadableEntry{RelPath: relPath, Err: err})
			return nil
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		files = append(files, LocalFile{
			RelPath: relPath,
			AbsPath: absPath,
			Size:    info.Size(),
			MtimeNS: info.ModTime().UnixNano(),
		})
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	return files, unreadable, nil
}

// StatFile returns the current size and mtime (Unix nanoseconds) of absPath.
func StatFile(absPath string) (size int64, mtimeNS int64, err error) {
	info, err := os.Stat(absPath)
	if err != nil {
		return 0, 0, fmt.Errorf("scanner: stat %s: %w", absPath, err)
	}
	return info.Size(), info.ModTime().UnixNano(), nil
}

// ComputeFileMD5 streams absPath through MD5 and reports the lowercase hex
// digest along with the number of bytes read. The read loop observes readCtx so
// a cancelled scan stops promptly on large files.
func ComputeFileMD5(readCtx context.Context, absPath string) (md5Hex string, size int64, err error) {
	file, err := os.Open(absPath)
	if err != nil {
		return "", 0, fmt.Errorf("scanner: open %s: %w", absPath, err)
	}
	defer file.Close()

	hasher := md5.New()
	buf := make([]byte, 256*1024)
	for {
		if err := readCtx.Err(); err != nil {
			return "", 0, err
		}
		n, readErr := file.Read(buf)
		if n > 0 {
			if _, err := hasher.Write(buf[:n]); err != nil {
				return "", 0, fmt.Errorf("scanner: hash %s: %w", absPath, err)
			}
			size += int64(n)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return "", 0, fmt.Errorf("scanner: read %s: %w", absPath, readErr)
		}
	}
	return hex.EncodeToString(hasher.Sum(nil)), size, nil
}

// NormalizeRelPath converts an absolute path into the '/' separated path
// relative to rootDir that is stored in state.db and matched against exclude
// patterns.
func NormalizeRelPath(rootDir, absPath string) (string, error) {
	relPath, err := filepath.Rel(rootDir, absPath)
	if err != nil {
		return "", fmt.Errorf("scanner: relative path of %s under %s: %w", absPath, rootDir, err)
	}
	return filepath.ToSlash(relPath), nil
}
