package drive

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strings"
	"sync"
)

// rootAlias is Drive's literal root folder alias. Under the drive.file scope
// GET /files/root answers 404, but list/create calls still accept the alias as
// a parent and normalise it to the canonical root ID in responses.
const rootAlias = "root"

// rootCacheKey is the cache slot of the resolved My Drive root folder ID.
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

	mu       sync.Mutex
	cache    map[string]string
	inflight map[string]*folderCall
}

// folderCall is the shared outcome of one in-flight folder lookup/create for a
// cache key. Concurrent callers for the same key wait on done instead of
// issuing a second Drive request, so parallel upload workers can never create
// duplicate same-name folders.
type folderCall struct {
	done  chan struct{}
	id    string
	found bool
	err   error
}

// NewPathResolver returns a resolver backed by client.
func NewPathResolver(client FolderClient) *PathResolver {
	return &PathResolver{
		client:   client,
		cache:    make(map[string]string),
		inflight: make(map[string]*folderCall),
	}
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
		childID, found, resolveErr := r.resolveSegment(stopCtx, forceCtx, key, parentID, segment, createMissing)
		if resolveErr != nil {
			return "", false, resolveErr
		}
		if !found {
			return "", false, nil
		}
		parentID = childID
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
	if rootFolderID == "" {
		return "", false, errors.New("drive: EnsureParentDirs requires a root folder ID")
	}
	// rootAlias is accepted as the My Drive anchor when the drive.file scope
	// refuses GET /files/root; children below it still resolve to canonical IDs.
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
		childID, found, resolveErr := r.resolveSegment(stopCtx, forceCtx, key, parentID, segment, createMissing)
		if resolveErr != nil {
			return "", false, resolveErr
		}
		if !found {
			return "", false, nil
		}
		parentID = childID
	}
	return parentID, true, nil
}

// resolveSegment resolves one cached folder segment, collapsing concurrent
// lookups for the same key into a single Drive request. A waiter that needs to
// create a missing folder after a lookup-only leader found nothing retries and
// becomes the leader itself.
func (r *PathResolver) resolveSegment(stopCtx, forceCtx context.Context, key, parentID, segment string, createMissing bool) (string, bool, error) {
	for {
		if cached, ok := r.lookup(key); ok {
			return cached, true, nil
		}
		r.mu.Lock()
		if cached, ok := r.cache[key]; ok {
			r.mu.Unlock()
			return cached, true, nil
		}
		if call, ok := r.inflight[key]; ok {
			r.mu.Unlock()
			select {
			case <-call.done:
				if call.err != nil {
					return "", false, call.err
				}
				if call.found {
					return call.id, true, nil
				}
				if !createMissing {
					return "", false, nil
				}
				continue
			case <-stopCtx.Done():
				return "", false, ErrOperationInterrupted
			}
		}
		call := &folderCall{done: make(chan struct{})}
		r.inflight[key] = call
		r.mu.Unlock()

		id, found, err := r.locateOrCreateSegment(stopCtx, forceCtx, parentID, segment, createMissing)
		if err == nil && found && id != "" {
			r.store(key, id)
		}
		call.id, call.found, call.err = id, found, err
		r.mu.Lock()
		delete(r.inflight, key)
		r.mu.Unlock()
		close(call.done)
		return id, found, err
	}
}

// locateOrCreateSegment performs the actual lookup/create request of one
// folder segment.
func (r *PathResolver) locateOrCreateSegment(stopCtx, forceCtx context.Context, parentID, segment string, createMissing bool) (string, bool, error) {
	child, findErr := r.client.FindChildByName(stopCtx, forceCtx, parentID, segment, true)
	if findErr != nil {
		return "", false, findErr
	}
	if child != nil && child.ID != "" {
		return child.ID, true, nil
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
	return createdID, true, nil
}

// rootFolderID resolves and caches the My Drive root folder ID. A readable
// root returns its canonical ID; when Drive hides root metadata (404 under the
// drive.file scope) the literal root alias is used as the parent anchor instead.
func (r *PathResolver) rootFolderID(stopCtx, forceCtx context.Context) (string, error) {
	if cached, ok := r.lookup(rootCacheKey); ok {
		return cached, nil
	}
	if stopCtx.Err() != nil {
		return "", ErrOperationInterrupted
	}
	root, err := r.client.GetFile(stopCtx, forceCtx, rootAlias)
	if err != nil {
		return "", err
	}
	if root == nil {
		r.store(rootCacheKey, rootAlias)
		return rootAlias, nil
	}
	if root.ID == "" || root.ID == rootAlias {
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
