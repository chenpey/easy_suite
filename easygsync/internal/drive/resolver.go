package drive

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strings"
	"sync"
)

// rootCacheKey is the cache slot of the canonical My Drive root folder ID.
const rootCacheKey = "abs:/"

// FolderClient is the minimal Drive surface folder resolution needs. Both
// *drive.Client and engine.DriveAPI satisfy it without signature changes.
type FolderClient interface {
	GetFile(stopCtx, forceCtx context.Context, fileID string) (*RemoteFile, error)
	FindChildByName(stopCtx, forceCtx context.Context, parentID, name string, wantFolder bool) (*RemoteFile, error)
	CreateFolder(stopCtx, forceCtx context.Context, parentID, name string) (string, error)
}

// PathResolver maps remote directory paths onto Drive folder IDs for the
// lifetime of one run.
//
// The cache is process-local by contract: a folder can be trashed or moved in
// the Drive UI at any time, so the mapping is never persisted and is rebuilt on
// the next run. Cloud paths always use the path package, never filepath.
type PathResolver struct {
	client FolderClient

	mu    sync.Mutex
	cache map[string]string
}

// NewPathResolver returns a resolver backed by client.
func NewPathResolver(client FolderClient) *PathResolver {
	return &PathResolver{client: client, cache: make(map[string]string)}
}

// Reset drops every cached folder ID.
func (r *PathResolver) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.cache = make(map[string]string)
}

// ResolveDir resolves remoteDir ("/" for My Drive) into a canonical folder ID.
// found is false when createMissing is false and any path segment is absent.
func (r *PathResolver) ResolveDir(stopCtx, forceCtx context.Context, remoteDir string, createMissing bool) (folderID string, found bool, err error) {
	if r.client == nil {
		return "", false, errors.New("drive: PathResolver requires a folder client")
	}
	clean := cleanRemoteDir(remoteDir)
	rootID, err := r.rootFolderID(stopCtx, forceCtx)
	if err != nil {
		return "", false, err
	}
	if clean == "/" {
		return rootID, true, nil
	}
	parentID := rootID
	var built string
	for _, segment := range strings.Split(strings.TrimPrefix(clean, "/"), "/") {
		if stopCtx.Err() != nil {
			return "", false, ErrOperationInterrupted
		}
		built = path.Join(built, segment)
		key := absolutePathKey(built)
		if cached, ok := r.lookup(key); ok {
			parentID = cached
			continue
		}
		child, findErr := r.client.FindChildByName(stopCtx, forceCtx, parentID, segment, true)
		if findErr != nil {
			return "", false, findErr
		}
		if child != nil && child.ID != "" {
			r.store(key, child.ID)
			parentID = child.ID
			continue
		}
		if !createMissing {
			return "", false, nil
		}
		createdID, createErr := r.client.CreateFolder(stopCtx, forceCtx, parentID, segment)
		if createErr != nil {
			return "", false, createErr
		}
		if createdID == "" {
			return "", false, fmt.Errorf("drive: created folder %q returned no ID", segment)
		}
		r.store(key, createdID)
		parentID = createdID
	}
	return parentID, true, nil
}

// EnsureParentDirs resolves the parent directory of relSlashPath under the
// already resolved canonical rootFolderID, creating missing segments when
// createMissing is set. It returns rootFolderID unchanged for top-level files.
func (r *PathResolver) EnsureParentDirs(stopCtx, forceCtx context.Context, rootFolderID, relSlashPath string, createMissing bool) (parentID string, found bool, err error) {
	if r.client == nil {
		return "", false, errors.New("drive: PathResolver requires a folder client")
	}
	if rootFolderID == "" || rootFolderID == "root" {
		// The literal "root" alias is never used as a parent folder ID: the
		// canonical My Drive ID must be resolved once per run by ResolveDir.
		return "", false, fmt.Errorf("drive: EnsureParentDirs requires the canonical root folder ID, got %q", rootFolderID)
	}
	dir := path.Dir(path.Clean("/" + strings.TrimPrefix(strings.TrimSpace(relSlashPath), "/")))
	dir = strings.TrimPrefix(dir, "/")
	if dir == "" || dir == "." {
		return rootFolderID, true, nil
	}
	parentID = rootFolderID
	var built string
	for _, segment := range strings.Split(dir, "/") {
		if segment == "" || segment == "." {
			continue
		}
		if stopCtx.Err() != nil {
			return "", false, ErrOperationInterrupted
		}
		built = path.Join(built, segment)
		key := relativePathKey(rootFolderID, built)
		if cached, ok := r.lookup(key); ok {
			parentID = cached
			continue
		}
		child, findErr := r.client.FindChildByName(stopCtx, forceCtx, parentID, segment, true)
		if findErr != nil {
			return "", false, findErr
		}
		if child != nil && child.ID != "" {
			r.store(key, child.ID)
			parentID = child.ID
			continue
		}
		if !createMissing {
			return "", false, nil
		}
		createdID, createErr := r.client.CreateFolder(stopCtx, forceCtx, parentID, segment)
		if createErr != nil {
			return "", false, createErr
		}
		if createdID == "" {
			return "", false, fmt.Errorf("drive: created folder %q returned no ID", segment)
		}
		r.store(key, createdID)
		parentID = createdID
	}
	return parentID, true, nil
}

// rootFolderID resolves and caches the canonical My Drive root folder ID. The
// "root" alias is only accepted as a lookup key, never as a parent ID.
func (r *PathResolver) rootFolderID(stopCtx, forceCtx context.Context) (string, error) {
	if cached, ok := r.lookup(rootCacheKey); ok {
		return cached, nil
	}
	if stopCtx.Err() != nil {
		return "", ErrOperationInterrupted
	}
	root, err := r.client.GetFile(stopCtx, forceCtx, "root")
	if err != nil {
		return "", err
	}
	if root == nil || root.ID == "" || root.ID == "root" {
		return "", errors.New("drive: My Drive root folder ID is unavailable")
	}
	r.store(rootCacheKey, root.ID)
	return root.ID, nil
}

func (r *PathResolver) lookup(key string) (string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	value, ok := r.cache[key]
	return value, ok
}

func (r *PathResolver) store(key, value string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.cache[key] = value
}

// absolutePathKey namespaces cache entries resolved from My Drive downwards.
func absolutePathKey(cleanPath string) string {
	return "abs:" + cleanPath
}

// relativePathKey namespaces cache entries resolved below a configured
// remote_dir root. The root ID is part of the key: one resolver may serve
// several remote_dir bindings and their subdirectories must never alias.
func relativePathKey(rootFolderID, relPath string) string {
	return "rel:" + rootFolderID + ":" + relPath
}

// cleanRemoteDir normalises a configured remote_dir into an absolute
// slash-separated cloud path.
func cleanRemoteDir(remoteDir string) string {
	trimmed := strings.TrimSpace(remoteDir)
	if trimmed == "" {
		return "/"
	}
	return path.Clean("/" + strings.TrimPrefix(trimmed, "/"))
}
