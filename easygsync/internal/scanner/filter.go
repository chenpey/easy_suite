package scanner

import (
	"fmt"
	"path"
	"path/filepath"
	"strings"
)

// Filter decides whether a path of the backup source tree is excluded.
//
// Patterns use the zero-dependency segment matcher described in the design:
// '*' and '?' and '[...]' match within one path segment (path.Match, never
// filepath.Match), while a '**' segment matches zero or more segments, so
// ".git/**" and "**/foo/*.log" work. A pattern without any '/' is matched
// against the file name at any depth, like .gitignore. A leading '/' anchors the
// pattern at the top of local_dir, so "/.git" only matches the top-level
// directory and "/build/**" only matches build trees at the root.
type Filter struct {
	patterns []excludePattern
}

type excludePattern struct {
	raw      string
	segments []string
	dirOnly  bool
	// nameMatch marks a single-segment pattern that is matched against the file
	// name at any depth; a root-anchored pattern never is.
	nameMatch bool
}

// NewFilter compiles exclude patterns together with the builtin rules.
// Patterns are validated eagerly so an invalid glob fails at config load time
// rather than silently never matching.
func NewFilter(excludePatterns []string) (*Filter, error) {
	filter := &Filter{}
	for _, raw := range excludePatterns {
		pattern := strings.TrimSpace(raw)
		if pattern == "" {
			return nil, fmt.Errorf("exclude pattern must not be empty")
		}
		if strings.ContainsRune(pattern, 0) {
			return nil, fmt.Errorf("exclude pattern %q must not contain NUL bytes", raw)
		}
		dirOnly := strings.HasSuffix(pattern, "/")
		if dirOnly {
			pattern = strings.TrimSuffix(pattern, "/")
			if pattern == "" {
				return nil, fmt.Errorf("exclude pattern %q is empty after removing the trailing '/'", raw)
			}
		}
		// A leading '/' anchors the pattern at the top of local_dir.
		anchored := strings.HasPrefix(pattern, "/")
		if anchored {
			pattern = strings.TrimPrefix(pattern, "/")
			if pattern == "" {
				return nil, fmt.Errorf("exclude pattern %q is empty after removing the leading '/'", raw)
			}
		}
		segments := strings.Split(pattern, "/")
		for _, segment := range segments {
			if segment == "**" {
				continue
			}
			if segment == "" {
				return nil, fmt.Errorf("exclude pattern %q has an empty segment", raw)
			}
			if _, err := path.Match(segment, ""); err != nil {
				return nil, fmt.Errorf("exclude pattern %q is not a valid glob: %w", raw, err)
			}
		}
		filter.patterns = append(filter.patterns, excludePattern{
			raw:       raw,
			segments:  segments,
			dirOnly:   dirOnly,
			nameMatch: len(segments) == 1 && !anchored,
		})
	}
	return filter, nil
}

// ShouldExclude reports whether relSlashPath (a '/' separated path relative to
// local_dir) is excluded. A leading "./" or "/" is tolerated.
func (f *Filter) ShouldExclude(relSlashPath string, isDir bool) bool {
	cleaned := strings.TrimPrefix(path.Clean("/"+filepath.ToSlash(relSlashPath)), "/")
	if cleaned == "" || cleaned == "." {
		return false
	}
	name := path.Base(cleaned)
	for _, builtin := range BuiltinExcludedNames {
		if name == builtin {
			return true
		}
	}
	if f == nil {
		return false
	}
	segments := strings.Split(cleaned, "/")
	for _, pattern := range f.patterns {
		if pattern.dirOnly {
			if pattern.nameMatch {
				// "cache/" is not anchored: like .gitignore it excludes every
				// directory of that name at any depth, so "a/b/cache" and everything
				// below it are excluded too.
				for index, segment := range segments {
					if index == len(segments)-1 && !isDir {
						continue
					}
					if matched, err := path.Match(pattern.segments[0], segment); err == nil && matched {
						return true
					}
				}
				continue
			}
			// "cache/" ignores the directory itself and everything below it, but a
			// plain file that happens to be named "cache" is kept. A "**" segment
			// matches zero or more path segments, so the matched prefix length is not
			// len(pattern.segments): every prefix has to be tried.
			for length := 1; length <= len(segments); length++ {
				if length < len(segments) || isDir {
					if matchSegments(pattern.segments, segments[:length]) {
						return true
					}
				}
			}
			continue
		}
		if pattern.nameMatch {
			if matched, err := path.Match(pattern.segments[0], name); err == nil && matched {
				return true
			}
		}
		if matchSegments(pattern.segments, segments) {
			return true
		}
	}
	return false
}

// matchSegments matches pattern segments against path segments, letting a "**"
// segment swallow zero or more segments. The match is memoised on the
// (pattern, path) position pair, so a pattern with several "**" segments stays
// polynomial instead of backtracking exponentially over a deep path.
func matchSegments(patterns, segments []string) bool {
	const (
		unknown  int8 = 0
		matched  int8 = 1
		mismatch int8 = 2
	)
	memo := make([]int8, (len(patterns)+1)*(len(segments)+1))
	var match func(patternIndex, segmentIndex int) bool
	match = func(patternIndex, segmentIndex int) bool {
		key := patternIndex*(len(segments)+1) + segmentIndex
		switch memo[key] {
		case matched:
			return true
		case mismatch:
			return false
		}
		result := false
		switch {
		case patternIndex == len(patterns):
			result = segmentIndex == len(segments)
		case patterns[patternIndex] == "**":
			// "**" consumes nothing, or swallows one segment and stays.
			result = match(patternIndex+1, segmentIndex) ||
				(segmentIndex < len(segments) && match(patternIndex, segmentIndex+1))
		case segmentIndex == len(segments):
			result = false
		default:
			segmentMatched, err := path.Match(patterns[patternIndex], segments[segmentIndex])
			result = err == nil && segmentMatched && match(patternIndex+1, segmentIndex+1)
		}
		if result {
			memo[key] = matched
			return true
		}
		memo[key] = mismatch
		return false
	}
	return match(0, 0)
}
