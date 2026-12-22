// Package warnings collects the warnings of one operation and defines which warnings each kind of report may carry.
package warnings

import (
	"cmp"
	"slices"
	"strings"

	j "companion-core/jsondoc"
)

// The codes of all warnings.
const (
	BaselineAbsent         = "pipeline-baseline-absent"
	BaselineInvalid        = "pipeline-baseline-content-invalid"
	BaselineUnreadable     = "pipeline-baseline-unreadable"
	CleanupDegraded        = "pipeline-cleanup-degraded"
	ReaperLimitExceeded    = "pipeline-reaper-discovery-limit-exceeded"
	GuardDiscarded         = "pipeline-guard-discarded"
	CurrentSelfHealed      = "pipeline-current-self-healed"
	CacheDegraded          = "pipeline-cache-degraded"
	BookkeepingDegraded    = "pipeline-bookkeeping-degraded"
	ExcludePathUnused      = "diff-exclude-path-unused"
	CacheFallback          = "consume-cache-fallback"
	OutboxApplyDeferred    = "outbox-apply-deferred"
	OutboxLedgerRebuilt    = "outbox-ledger-rebuilt"
	OutboxQuarantineFailed = "outbox-quarantine-deferred"
	MaxSavesClamped        = "walk-max-saves-clamped"
	MaxAgeClamped          = "walk-max-age-hours-clamped"
)

// Profile lists the codes that one kind of report may carry.
type Profile []string

// The profiles of the reports.
var (
	Cycle           = Profile{BaselineAbsent, BaselineInvalid, BaselineUnreadable, CleanupDegraded, ReaperLimitExceeded, GuardDiscarded, CurrentSelfHealed, ExcludePathUnused}
	Diff            = Profile{BaselineAbsent, BaselineInvalid, CacheFallback, ExcludePathUnused}
	TurnAttempt     = Profile{CacheDegraded, BookkeepingDegraded, BaselineUnreadable, GuardDiscarded, CurrentSelfHealed, CacheFallback, ExcludePathUnused}
	TurnOperational = Profile{CleanupDegraded, ReaperLimitExceeded}
	Envelope        = append(slices.Clone(TurnAttempt), TurnOperational...)
	Receipt         = append(slices.Clone(TurnOperational), CacheFallback, OutboxApplyDeferred, OutboxLedgerRebuilt, OutboxQuarantineFailed)
	Walk            = Profile{CleanupDegraded, ReaperLimitExceeded, ExcludePathUnused, MaxSavesClamped, MaxAgeClamped}
)

// reaperRoots are the folders that a ReaperLimitExceeded warning may name.
var reaperRoots = []string{"tmp", "state"}

// Warning is one warning. An empty Detail means that the warning has none.
type Warning struct{ Code, Detail string }

func (w Warning) legal(profile Profile) bool {
	if !slices.Contains(profile, w.Code) {
		return false
	}
	switch w.Code {
	case ReaperLimitExceeded:
		return slices.Contains(reaperRoots, w.Detail)
	case ExcludePathUnused:
		return strings.HasPrefix(w.Detail, "/")
	}
	return w.Detail == ""
}

func compare(left, right Warning) int {
	return cmp.Or(j.CompareOrdinal(left.Code, right.Code), j.CompareOrdinal(left.Detail, right.Detail))
}

// Sink collects the warnings of one operation. A repeated warning counts once.
type Sink struct {
	profile  Profile
	warnings []Warning
}

// NewSink returns an empty sink for the warnings of a profile.
func NewSink(profile Profile) *Sink { return &Sink{profile: profile} }

// Add records a warning. A warning that the profile does not allow is a fault in the program.
func (s *Sink) Add(code, detail string) {
	warning := Warning{Code: code, Detail: detail}
	if !warning.legal(s.profile) {
		panic("illegal warning " + code + " " + detail)
	}
	if !slices.Contains(s.warnings, warning) {
		s.warnings = append(s.warnings, warning)
	}
}

// List returns the warnings so far in the order that every report uses.
func (s *Sink) List() []Warning { return Sorted(s.warnings) }

// Sorted returns the warnings of several operations in the order that every report uses.
func Sorted(lists ...[]Warning) []Warning {
	all := slices.Concat(lists...)
	slices.SortFunc(all, compare)
	return all
}

// JSON returns warnings as an array.
func JSON(list []Warning) []byte {
	out := j.NewArray()
	for _, warning := range list {
		item := j.NewObject().String("code", warning.Code)
		if warning.Detail == "" {
			item.Null("detail")
		} else {
			item.String("detail", warning.Detail)
		}
		out.Raw(item.Bytes())
	}
	return out.Bytes()
}

// Check requires an array of different warnings of a profile in their order.
func Check(array *j.Value, profile Profile) error {
	if array == nil || array.Kind != j.Array {
		return j.ErrInvalid
	}
	var previous Warning
	for index, item := range array.Items {
		if err := j.Fields(item, "code", "detail"); err != nil {
			return err
		}
		code, err := j.Text(item.Get("code"))
		if err != nil {
			return err
		}
		warning := Warning{Code: code}
		if detail := item.Get("detail"); detail.Kind != j.Null {
			if warning.Detail, err = j.Text(detail); err != nil {
				return err
			}
		}
		if !warning.legal(profile) || index > 0 && compare(previous, warning) >= 0 {
			return j.ErrInvalid
		}
		previous = warning
	}
	return nil
}
