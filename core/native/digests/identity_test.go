package digests

import (
	"testing"
	"time"
)

func TestSavesOfOneDomainHaveAnOrder(t *testing.T) {
	base := Identity{DomainID: "a", SaveFile: "s-b.zip", SavedAt: "2020-01-01T10:00:00.0000001Z"}
	for _, test := range []struct {
		other      Identity
		order      int
		comparable bool
	}{
		{base, 0, true},
		{Identity{"a", "s-b.zip", "2020-01-01T10:00:00.0000002Z"}, -1, true},
		{Identity{"a", "s-z.zip", "2020-01-01T10:00:00.0000000Z"}, 1, true},
		{Identity{"a", "s-c.zip", base.SavedAt}, -1, true},
		// Uppercase letters come before lowercase ones.
		{Identity{"a", "s-B.zip", base.SavedAt}, 1, true},
		{Identity{"A", "s-b.zip", "2020-01-01T10:00:00.0000002Z"}, 0, false},
	} {
		order, comparable := base.Compare(test.other)
		if order != test.order || comparable != test.comparable || base.Precedes(test.other) != (test.comparable && test.order < 0) {
			t.Errorf("%+v gives %d, %v", test.other, order, comparable)
		}
	}
}

func TestATimestampHasTheFixedForm(t *testing.T) {
	zone := time.FixedZone("east", 2*60*60)
	if got := Timestamp(time.Date(2020, 1, 1, 1, 2, 3, 199, zone)); got != "2019-12-31T23:02:03.0000001Z" {
		t.Errorf("the time is %s", got)
	}
}
