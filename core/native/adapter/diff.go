package adapter

import (
	"errors"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/warnings"
)

// Diff compares two digests under the configuration's excluded paths, and warns about an excluded path that names nothing. It
// returns a diff only after a second comparison of the digests gave the same one.
func (c *Config) Diff(baseline, target *j.Value, sink *warnings.Sink) (*j.Value, error) {
	diff, unusedPaths, err := digests.Compare(baseline, target, c.DiffExcludePaths)
	for _, path := range unusedPaths {
		sink.Add(warnings.ExcludePathUnused, path)
	}
	if err != nil {
		return nil, err
	}
	return diff, digests.RequireSemantics(diff, baseline, target, c.DiffExcludePaths)
}

// DiffReason names why Diff failed, in the words of the diagnostic protocol.
func DiffReason(err error) string {
	if errors.Is(err, digests.ErrIncompatible) {
		return "diff-compatibility-failed"
	}
	if errors.Is(err, digests.ErrSemantics) {
		return "diff-validation-failed"
	}
	return "diff-compute-failed"
}
