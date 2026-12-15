package drive

import (
	"context"
	"crypto/md5"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestPathResolverRootCanonicalID(t *testing.T) {
	ctx := context.Background()

	t.Run("root alias resolves to the canonical ID and is cached", func(t *testing.T) {
		fake := newFakeDrive(t)
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		resolver := NewPathResolver(client)

		rootID, found, err := resolver.ResolveDir(ctx, ctx, "/", false)
		if err != nil {
			t.Fatalf("ResolveDir(/) error = %v", err)
		}
		if !found || rootID != fakeRootID {
			t.Fatalf("ResolveDir(/) = (%q, %v), want (%q, true)", rootID, found, fakeRootID)
		}
		secondID, found, err := resolver.ResolveDir(ctx, ctx, "/", false)
		if err != nil || !found || secondID != fakeRootID {
			t.Fatalf("second ResolveDir(/) = (%q, %v, %v)", secondID, found, err)
		}
		if got := fake.countRequests("GET", "/drive/v3/files/root"); got != 1 {
			t.Fatalf("GET files/root requests = %d, want 1 (second call served from cache)", got)
		}

		// A top-level file needs no folder walk at all.
		parentID, found, err := resolver.EnsureParentDirs(ctx, ctx, rootID, "a.txt", false)
		if err != nil || !found || parentID != fakeRootID {
			t.Fatalf("EnsureParentDirs(a.txt) = (%q, %v, %v)", parentID, found, err)
		}
		if got := fake.countRequests("POST", "/drive/v3/files"); got != 0 {
			t.Fatalf("folder POST requests = %d, want 0", got)
		}
	})

	t.Run("nested remote_dir is created under the canonical root", func(t *testing.T) {
		fake := newFakeDrive(t)
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		resolver := NewPathResolver(client)

		workID, found, err := resolver.ResolveDir(ctx, ctx, "/Backups/Work", true)
		if err != nil || !found {
			t.Fatalf("ResolveDir(/Backups/Work) = (%q, %v, %v)", workID, found, err)
		}
		backups := fake.filesIn(fakeRootID)
		if len(backups) != 1 || backups[0].Name != "Backups" {
			t.Fatalf("root children = %+v, want one Backups folder", backups)
		}
		work := fake.filesIn(backups[0].ID)
		if len(work) != 1 || work[0].Name != "Work" || work[0].ID != workID {
			t.Fatalf("Backups children = %+v, want Work folder %q", work, workID)
		}

		requests := len(fake.requestsSnapshot())
		if _, _, err := resolver.ResolveDir(ctx, ctx, "/Backups/Work", true); err != nil {
			t.Fatalf("second ResolveDir error = %v", err)
		}

		// Directory segments below a configured remote_dir are resolved from
		// the canonical root and cached across calls.
		subID, found, err := resolver.EnsureParentDirs(ctx, ctx, workID, "sub/deep/file.txt", true)
		if err != nil || !found {
			t.Fatalf("EnsureParentDirs(sub/deep/file.txt) = (%q, %v, %v)", subID, found, err)
		}
		requests = len(fake.requestsSnapshot())
		if _, _, err := resolver.EnsureParentDirs(ctx, ctx, workID, "sub/deep/other.txt", true); err != nil {
			t.Fatalf("second EnsureParentDirs error = %v", err)
		}
		if got := len(fake.requestsSnapshot()); got != requests {
			t.Fatalf("EnsureParentDirs issued %d extra requests, want 0 (cache)", got-requests)
		}
		if got := fake.countRequests("POST", "/drive/v3/files"); got != 4 {
			t.Fatalf("folder POST requests = %d, want 4", got)
		}
	})

	t.Run("createMissing false reports missing directories without writing", func(t *testing.T) {
		fake := newFakeDrive(t)
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		resolver := NewPathResolver(client)

		folderID, found, err := resolver.ResolveDir(ctx, ctx, "/Backups/Work", false)
		if err != nil {
			t.Fatalf("ResolveDir error = %v", err)
		}
		if found || folderID != "" {
			t.Fatalf("ResolveDir = (%q, %v), want (\"\", false)", folderID, found)
		}
		if _, found, err := resolver.EnsureParentDirs(ctx, ctx, fakeRootID, "sub/a.txt", false); err != nil || found {
			t.Fatalf("EnsureParentDirs = (%v, %v), want found=false", found, err)
		}
		if got := fake.countRequests("POST", "/drive/v3/files"); got != 0 {
			t.Fatalf("folder POST requests = %d, want 0", got)
		}
	})

	t.Run("root alias fallback when files.get(root) is hidden", func(t *testing.T) {
		fake := newFakeDrive(t)
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		resolver := NewPathResolver(rootHiddenFolderClient{client})

		rootID, found, err := resolver.ResolveDir(ctx, ctx, "/", false)
		if err != nil || !found || rootID != rootAlias {
			t.Fatalf("ResolveDir(/) = (%q, %v, %v), want (%q, true, nil)", rootID, found, err, rootAlias)
		}

		workID, found, err := resolver.ResolveDir(ctx, ctx, "/Backups/Work", true)
		if err != nil || !found || workID == rootAlias || workID == "" {
			t.Fatalf("ResolveDir(/Backups/Work) = (%q, %v, %v), want a canonical folder ID", workID, found, err)
		}
		backups := fake.filesIn(fakeRootID)
		if len(backups) != 1 || backups[0].Name != "Backups" {
			t.Fatalf("root children = %+v, want one Backups folder", backups)
		}
		work := fake.filesIn(backups[0].ID)
		if len(work) != 1 || work[0].Name != "Work" || work[0].ID != workID {
			t.Fatalf("Backups children = %+v, want Work folder %q", work, workID)
		}

		subID, found, err := resolver.EnsureParentDirs(ctx, ctx, rootAlias, "sub/a.txt", true)
		if err != nil || !found {
			t.Fatalf("EnsureParentDirs(root, sub/a.txt) = (%q, %v, %v)", subID, found, err)
		}
		sub := fake.filesIn(fakeRootID)
		if len(sub) != 2 {
			t.Fatalf("root children = %+v, want Backups and sub", sub)
		}
		if !OwnsExpectedRemote(&RemoteFile{Name: "a.txt", MimeType: "text/plain", Parents: []string{fakeRootID}}, "a.txt", rootAlias) {
			t.Fatal("OwnsExpectedRemote rejected a file under the canonical root when the expected parent is the root alias")
		}
	})

	t.Run("Reset forces a fresh lookup", func(t *testing.T) {
		fake := newFakeDrive(t)
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		resolver := NewPathResolver(client)
		rootID, _, err := resolver.ResolveDir(ctx, ctx, "/Backups", true)
		if err != nil {
			t.Fatalf("ResolveDir error = %v", err)
		}
		resolver.Reset()
		again, _, err := resolver.ResolveDir(ctx, ctx, "/Backups", false)
		if err != nil {
			t.Fatalf("ResolveDir after Reset error = %v", err)
		}
		if again != rootID {
			t.Fatalf("ResolveDir after Reset = %q, want %q", again, rootID)
		}
	})

	t.Run("stopCtx is honoured before any request", func(t *testing.T) {
		fake := newFakeDrive(t)
		client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
		resolver := NewPathResolver(client)
		stopCtx, cancel := context.WithCancel(ctx)
		cancel()
		if _, _, err := resolver.ResolveDir(stopCtx, ctx, "/Backups", true); !errors.Is(err, ErrOperationInterrupted) {
			t.Fatalf("ResolveDir error = %v, want ErrOperationInterrupted", err)
		}
		if got := len(fake.requestsSnapshot()); got != 0 {
			t.Fatalf("HTTP requests = %d, want 0", got)
		}
	})
}

// rootHiddenFolderClient simulates the drive.file scope: Drive answers 404 for
// GET /files/root while still accepting the root alias as a parent in list and
// create calls.
type rootHiddenFolderClient struct{ FolderClient }

func (c rootHiddenFolderClient) GetFile(stopCtx, forceCtx context.Context, fileID string) (*RemoteFile, error) {
	if fileID == rootAlias {
		return nil, nil
	}
	return c.FolderClient.GetFile(stopCtx, forceCtx, fileID)
}

// TestUploadUnderRootAliasAdoptsCanonicalParent covers the write path under the
// drive.file fallback: a file created with the root alias is stored by Drive
// under the canonical root ID and must still verify as owned by the alias.
func TestUploadUnderRootAliasAdoptsCanonicalParent(t *testing.T) {
	fake := newFakeDrive(t)
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	content := []byte("hello root alias")
	path, _ := writeLocalFile(t, "alias.txt", content)
	sessions := newMemSessions()
	req := newUploadRequest(path, "alias.txt", 256*1024)
	req.ParentFolderID = rootAlias

	ctx := context.Background()
	result, err := client.UploadResumable(ctx, ctx, req, sessions)
	if err != nil {
		t.Fatalf("UploadResumable under root alias error = %v", err)
	}
	stored, ok := fake.fileByID(result.FileID)
	if !ok || len(stored.Parents) != 1 || stored.Parents[0] != fakeRootID {
		t.Fatalf("stored file parents = %+v, want [%s]", stored, fakeRootID)
	}
	remote, err := client.GetFile(ctx, ctx, result.FileID)
	if err != nil || remote == nil {
		t.Fatalf("GetFile(%s) = (%v, %v)", result.FileID, remote, err)
	}
	wantMD5 := fmt.Sprintf("%x", md5.Sum(content))
	if !MatchesExpectedRemote(remote, "alias.txt", rootAlias, int64(len(content)), wantMD5) {
		t.Fatalf("remote %+v was not adopted through the root alias", remote)
	}
}

// TestPathResolverRelativeCacheIsRootScoped covers the cache key: subdirectories
// resolved below one remote_dir root must never be reused for another root.
func TestPathResolverRelativeCacheIsRootScoped(t *testing.T) {
	fake := newFakeDrive(t)
	client := testClient(fake, testTokens(), fastRetryPolicyMust(t))
	resolver := NewPathResolver(client)
	ctx := context.Background()

	rootA, found, err := resolver.ResolveDir(ctx, ctx, "/A", true)
	if err != nil || !found {
		t.Fatalf("ResolveDir(/A) = (%q, %v, %v)", rootA, found, err)
	}
	rootB, found, err := resolver.ResolveDir(ctx, ctx, "/B", true)
	if err != nil || !found {
		t.Fatalf("ResolveDir(/B) = (%q, %v, %v)", rootB, found, err)
	}
	if rootA == rootB {
		t.Fatalf("both remote_dir roots resolved to %q", rootA)
	}

	subA, found, err := resolver.EnsureParentDirs(ctx, ctx, rootA, "sub/file.txt", true)
	if err != nil || !found {
		t.Fatalf("EnsureParentDirs below /A = (%q, %v, %v)", subA, found, err)
	}
	subB, found, err := resolver.EnsureParentDirs(ctx, ctx, rootB, "sub/file.txt", true)
	if err != nil || !found {
		t.Fatalf("EnsureParentDirs below /B = (%q, %v, %v)", subB, found, err)
	}
	if subA == subB {
		t.Fatalf("the relative cache key is not scoped to the root: both subdirectories resolved to %q", subA)
	}

	inA := fake.filesIn(rootA)
	if len(inA) != 1 || inA[0].Name != "sub" || inA[0].ID != subA {
		t.Fatalf("children of /A = %+v, want the sub folder %q", inA, subA)
	}
	inB := fake.filesIn(rootB)
	if len(inB) != 1 || inB[0].Name != "sub" || inB[0].ID != subB {
		t.Fatalf("children of /B = %+v, want the sub folder %q", inB, subB)
	}
}

// TestPathResolverConcurrentEnsureParentDirs creates each folder segment once.
// Parallel upload workers resolving the same directory path must share one
// lookup/create instead of producing duplicate same-name folders.
func TestPathResolverConcurrentEnsureParentDirs(t *testing.T) {
	ctx := context.Background()
	client := newBlockingFolderClient()
	resolver := NewPathResolver(client)

	const callers = 8
	type outcome struct {
		id    string
		found bool
		err   error
	}
	results := make([]outcome, callers)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			<-start
			id, found, err := resolver.EnsureParentDirs(ctx, ctx, "root-id", "nested/deep/file.txt", true)
			results[index] = outcome{id: id, found: found, err: err}
		}(i)
	}
	close(start)
	select {
	case <-client.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("the first folder lookup never started")
	}
	// Give the other callers time to queue behind the in-flight lookup before
	// letting the leader finish.
	time.Sleep(50 * time.Millisecond)
	close(client.release)
	wg.Wait()

	for i, result := range results {
		if result.err != nil || !result.found || result.id == "" {
			t.Fatalf("caller %d = (%q, %v, %v), want a folder ID", i, result.id, result.found, result.err)
		}
		if result.id != results[0].id {
			t.Fatalf("caller %d resolved %q, caller 0 resolved %q", i, result.id, results[0].id)
		}
	}
	if client.finds != 2 {
		t.Errorf("FindChildByName calls = %d, want 2 (nested and deep)", client.finds)
	}
	if client.creates != 2 {
		t.Errorf("CreateFolder calls = %d, want 2 (nested and deep)", client.creates)
	}
}

// blockingFolderClient is a minimal FolderClient whose first FindChildByName
// blocks until release, so concurrent resolver callers overlap deterministically.
type blockingFolderClient struct {
	mu      sync.Mutex
	folders map[string]string
	finds   int
	creates int
	seq     int

	enteredOnce sync.Once
	entered     chan struct{}
	release     chan struct{}
}

func newBlockingFolderClient() *blockingFolderClient {
	return &blockingFolderClient{
		folders: make(map[string]string),
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
}

func (c *blockingFolderClient) GetFile(context.Context, context.Context, string) (*RemoteFile, error) {
	return &RemoteFile{ID: "root-id", Name: "My Drive", MimeType: FolderMimeType}, nil
}

func (c *blockingFolderClient) FindChildByName(_ context.Context, _ context.Context, parentID, name string, wantFolder bool) (*RemoteFile, error) {
	if !wantFolder {
		return nil, nil
	}
	key := parentID + "/" + name
	c.mu.Lock()
	c.finds++
	id, ok := c.folders[key]
	c.mu.Unlock()
	c.enteredOnce.Do(func() { close(c.entered) })
	<-c.release
	if !ok {
		return nil, nil
	}
	return &RemoteFile{ID: id, Name: name, MimeType: FolderMimeType}, nil
}

func (c *blockingFolderClient) CreateFolder(_ context.Context, _ context.Context, parentID, name string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.creates++
	c.seq++
	id := fmt.Sprintf("folder-%d", c.seq)
	c.folders[parentID+"/"+name] = id
	return id, nil
}
