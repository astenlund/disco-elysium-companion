package digests

import (
	"cmp"
	"time"

	j "companion-core/jsondoc"
)

// Timestamp returns a time in the fixed form of every document.
func Timestamp(at time.Time) string { return at.UTC().Format("2006-01-02T15:04:05.0000000Z") }

// Identity names a save: the domain that it belongs to, its file name and the time of its last change. SavedAt has the
// fixed form that jsondoc.IsUtc admits, so its text sorts by time.
type Identity struct{ DomainID, SaveFile, SavedAt string }

// IdentityOf reads the identity from an admitted source.
func IdentityOf(source *j.Value) Identity {
	return Identity{DomainID: source.Get("domainId").Str, SaveFile: source.Get("saveFile").Str, SavedAt: source.Get("savedAt").Str}
}

// Compare orders two saves of one domain by time and then by name. Saves of different domains have no order.
func (i Identity) Compare(other Identity) (order int, comparable bool) {
	if i.DomainID != other.DomainID {
		return 0, false
	}
	return cmp.Or(cmp.Compare(i.SavedAt, other.SavedAt), j.CompareOrdinal(i.SaveFile, other.SaveFile)), true
}

// Precedes reports that a save is older than another save of the same domain.
func (i Identity) Precedes(other Identity) bool {
	order, comparable := i.Compare(other)
	return comparable && order < 0
}

// JSON returns the identity as an object.
func (i Identity) JSON() []byte {
	return j.NewObject().String("domainId", i.DomainID).String("saveFile", i.SaveFile).String("savedAt", i.SavedAt).Bytes()
}
