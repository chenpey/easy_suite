package engine

import "fmt"

// CheckCircuitBreaker decides whether a planned soft-delete set may proceed.
//
// plannedDeletes is D, remoteTotal is R (every non-trashed file under
// remote_dir before this run), maxCount is security.max_delete_count and
// maxRatio is security.max_delete_ratio. The breaker trips when
//
//	(maxCount > 0 && D > maxCount) || (maxRatio > 0 && R > 0 && D/R > maxRatio)
//
// Both limits are exclusive: a plan exactly at a threshold still runs. A limit
// of 0 disables that limit; a ratio limit is meaningless when R == 0 because
// there is nothing to delete.
func CheckCircuitBreaker(plannedDeletes, remoteTotal int, maxCount int, maxRatio float64) error {
	if maxCount > 0 && plannedDeletes > maxCount {
		return fmt.Errorf("%w: %d planned deletions exceed max_delete_count %d (%d remote files)",
			ErrCircuitBreakerTripped, plannedDeletes, maxCount, remoteTotal)
	}
	if maxRatio > 0 && remoteTotal > 0 && float64(plannedDeletes)/float64(remoteTotal) > maxRatio {
		return fmt.Errorf("%w: %d of %d remote files planned for deletion (%.4f) exceed max_delete_ratio %v",
			ErrCircuitBreakerTripped, plannedDeletes, remoteTotal,
			float64(plannedDeletes)/float64(remoteTotal), maxRatio)
	}
	return nil
}
