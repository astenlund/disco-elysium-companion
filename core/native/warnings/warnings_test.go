package warnings

import (
	"testing"

	j "companion-core/jsondoc"
)

func TestASinkKeepsEachWarningOnceAndInOrder(t *testing.T) {
	sink := NewSink(Cycle)
	sink.Add(ExcludePathUnused, "/extra/b")
	sink.Add(CleanupDegraded, "")
	sink.Add(ExcludePathUnused, "/extra/a")
	sink.Add(CleanupDegraded, "")

	got := string(JSON(sink.List()))

	want := `[{"code":"diff-exclude-path-unused","detail":"/extra/a"},{"code":"diff-exclude-path-unused","detail":"/extra/b"},{"code":"pipeline-cleanup-degraded","detail":null}]`
	if got != want {
		t.Errorf("the warnings are %s", got)
	}
	if again := string(JSON(Sorted(sink.List()[2:], sink.List()[:2]))); again != want {
		t.Errorf("the merged warnings are %s", again)
	}
}

func TestASinkRefusesAWarningOfAnotherProfile(t *testing.T) {
	for _, warning := range []Warning{{CacheFallback, ""}, {CleanupDegraded, "detail"}, {ReaperLimitExceeded, ""}, {ReaperLimitExceeded, "adapters"}, {ExcludePathUnused, "extra"}} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%v was accepted", warning)
				}
			}()
			NewSink(Cycle).Add(warning.Code, warning.Detail)
		}()
	}
}

func TestCheckRequiresTheOrderAndTheProfile(t *testing.T) {
	item := func(code, detail string) string { return `{"code":"` + code + `","detail":` + detail + `}` }
	cleanup, reaper := item(CleanupDegraded, "null"), item(ReaperLimitExceeded, `"state"`)
	for text, want := range map[string]bool{
		"[]":                                     true,
		"[" + cleanup + "," + reaper + "]":       true,
		"[" + reaper + "," + cleanup + "]":       false,
		"[" + cleanup + "," + cleanup + "]":      false,
		"[" + item(CacheFallback, "null") + "]":  false,
		"[" + item(CleanupDegraded, `""`) + "]":  false,
		"[" + item(CleanupDegraded, `"x"`) + "]": false,
		"[" + item(CleanupDegraded, "1") + "]":   false,
		`[{"code":"` + CleanupDegraded + `"}]`:   false,
		`[{"code":1,"detail":null}]`:             false,
		"null":                                   false,
		"{}":                                     false,
	} {
		value, err := j.Parse([]byte(text), j.Config)
		if err != nil {
			t.Fatal(err)
		}
		if got := Check(value, TurnOperational) == nil; got != want {
			t.Errorf("%s: accepted = %v", text, got)
		}
	}
	if Check(nil, TurnOperational) == nil {
		t.Error("an absent list was accepted")
	}
}
