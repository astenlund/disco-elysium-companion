package digests

import (
	"slices"
	"strings"

	j "companion-core/jsondoc"
)

var (
	pointerEscape   = strings.NewReplacer("~", "~0", "/", "~1")
	pointerUnescape = strings.NewReplacer("~1", "/", "~0", "~")
)

// resolves reports whether a pointer names a member of the extra object of at least one digest. Every step before the
// last must reach an object on each side that still has a value.
func resolves(baseline, target *j.Value, pointer string) bool {
	if !IsExtraPointer(pointer) {
		return false
	}
	tokens := strings.Split(pointer, "/")[2:]
	sides := []*j.Value{baseline.Get("extra"), target.Get("extra")}
	for _, token := range tokens {
		name, found := pointerUnescape.Replace(token), false
		for index, side := range sides {
			if side != nil && side.Kind != j.Object {
				return false
			}
			sides[index] = side.Get(name)
			found = found || sides[index] != nil
		}
		if !found {
			return false
		}
	}
	return true
}

type extraChange struct {
	path     string
	from, to *j.Value
}

// extraWalk compares the extra objects of two digests member by member. An excluded path is compared as a whole and
// only sets excludedChanged.
type extraWalk struct {
	excluded        map[string]bool
	changes         []extraChange
	excludedChanged bool
}

func (w *extraWalk) visit(from, to *j.Value, path string) {
	if from != nil && to != nil && from.Kind == j.Object && to.Kind == j.Object && !w.excluded[path] {
		for _, member := range from.Members {
			w.visit(member.Value, to.Get(member.Name), path+"/"+pointerEscape.Replace(member.Name))
		}
		for _, member := range to.Members {
			if from.Get(member.Name) == nil {
				w.visit(nil, member.Value, path+"/"+pointerEscape.Replace(member.Name))
			}
		}
		return
	}
	if from != nil && to != nil && j.DeepEquals(from, to) {
		return
	}
	if w.excluded[path] {
		w.excludedChanged = true
		return
	}
	w.changes = append(w.changes, extraChange{path, from, to})
}

func (w *extraWalk) bytes() []byte {
	slices.SortFunc(w.changes, func(a, b extraChange) int { return j.CompareOrdinal(a.path, b.path) })
	out := j.NewArray()
	for _, change := range w.changes {
		out.Raw(j.NewObject().String("path", change.path).Bool("fromPresent", change.from != nil).Bool("toPresent", change.to != nil).
			Raw("from", compactOrNull(change.from)).Raw("to", compactOrNull(change.to)).Bytes())
	}
	return out.Bytes()
}

func compactOrNull(v *j.Value) []byte {
	if v == nil {
		return []byte("null")
	}
	return j.Compact(v)
}
