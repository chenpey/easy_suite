package cli

import (
	"fmt"
	"strings"
)

// syncConfigOptions describes the single sync job most CLI tests need.
type syncConfigOptions struct {
	jobName     string
	localDir    string
	remoteDir   string
	exclude     []string
	deleteExtra bool
	dryRun      bool
	maxDeletes  int
	deleteRatio float64
}

// render produces a valid config.toml with one sync job.
func (o syncConfigOptions) render() string {
	exclude := "[]"
	if len(o.exclude) > 0 {
		quoted := make([]string, 0, len(o.exclude))
		for _, pattern := range o.exclude {
			quoted = append(quoted, fmt.Sprintf("%q", pattern))
		}
		exclude = "[" + strings.Join(quoted, ", ") + "]"
	}
	return fmt.Sprintf(`version = 1

[schedule]
interval_minutes = 30

[security]
dry_run = %t
max_delete_count = %d
max_delete_ratio = %g
soft_delete = true
chunk_size_mb = 8

[[jobs]]
name = "%s"
local_dir = %q
remote_dir = %q
strategy = "sync"
exclude = %s

[jobs.sync_options]
delete_extra = %t
`, o.dryRun, o.maxDeletes, o.deleteRatio, o.jobName, o.localDir, o.remoteDir, exclude, o.deleteExtra)
}

// twoJobConfig renders a sync job and an archive job over the same local tree
// with disjoint remote_dir values, for the --job selection test.
func twoJobConfig(localDir string) string {
	return fmt.Sprintf(`version = 1

[schedule]
interval_minutes = 30

[security]
max_delete_count = 100
max_delete_ratio = 1.0
chunk_size_mb = 8

[[jobs]]
name = "docs"
local_dir = %q
remote_dir = "/Backups"
strategy = "sync"

[jobs.sync_options]
delete_extra = true

[[jobs]]
name = "snapshot"
local_dir = %q
remote_dir = "/Snapshots"
strategy = "archive"

[jobs.archive_options]
keep_versions = 3
`, localDir, localDir)
}
