package walk

import (
	"errors"
	"os"
	"testing"
	"time"

	j "companion-core/jsondoc"
	"companion-core/paritytest"
	"companion-core/pipeline"
	"companion-core/state"
	"companion-core/stubadapter"
	"companion-core/warnings"
)

func TestMain(m *testing.M) {
	stubadapter.ServeIfAsked()
	pipeline.StabilityDelay = time.Millisecond
	os.Exit(m.Run())
}

func TestTheAgeLimitIsExactToTheTick(t *testing.T) {
	newest := time.Date(2020, 1, 2, 0, 0, 0, 500, time.UTC)
	for _, test := range []struct {
		age   time.Duration
		hours int64
		want  bool
	}{
		{24 * time.Hour, 24, false},
		{24*time.Hour + 100*time.Nanosecond, 24, true},
		{24*time.Hour - 100*time.Nanosecond, 24, false},
		{0, 1, false},
		// The largest limit exceeds what a Duration holds.
		{200 * 365 * 24 * time.Hour, 2147483647, false},
	} {
		if got := olderThan(newest.Add(-test.age), newest, test.hours); got != test.want {
			t.Errorf("an age of %v with a limit of %d hours gives %v", test.age, test.hours, got)
		}
	}
}

func TestTheBoundsAreCheckedInTheirOrder(t *testing.T) {
	at := func(hours ...int) (saves []pipeline.Save) {
		for _, hour := range hours {
			saves = append(saves, pipeline.Save{Modified: time.Date(2020, 1, 10, 0, 0, 0, 0, time.UTC).Add(-time.Duration(hour) * time.Hour)})
		}
		return saves
	}
	for _, test := range []struct {
		saves  []pipeline.Save
		index  int
		limits Limits
		want   string
	}{
		{at(0, 1), 1, Limits{MaxSaves: 2, MaxAgeHours: 1}, ""},
		{at(0, 1), 2, Limits{MaxSaves: 2, MaxAgeHours: 1}, boundExhausted},
		{at(0, 1, 9), 2, Limits{MaxSaves: 2, MaxAgeHours: 1}, boundSaves},
		{at(0, 1, 9), 2, Limits{MaxSaves: 3, MaxAgeHours: 1}, boundAge},
	} {
		if got := boundOf(test.saves, test.index, test.limits); got != test.want {
			t.Errorf("index %d with %+v gives %q", test.index, test.limits, got)
		}
	}
}

func TestAWalkNeedsAStableNewestSave(t *testing.T) {
	root := stubadapter.NewRoot(t)
	config := root.Config()
	root.Save("saves/s-a.zip", 0)
	root.Save("saves/s-b.zip", 5)
	store := state.At(root.Path)
	limits := Limits{MaxSaves: 8, MaxAgeHours: 72}
	if document, err := Find(t.Context(), store, config, limits, warnings.NewSink(warnings.Walk)); err != nil || len(document) == 0 {
		t.Fatalf("a quiet folder gives %v", err)
	}

	document, err := Find(stubadapter.WhileChanging(t, root.File("saves/s-b.zip")), store, config, limits, warnings.NewSink(warnings.Walk))

	if err != Unstable || document != nil {
		t.Errorf("the walk gives %q, %v", document, err)
	}
}

func TestTheWalkPassesIdleSaves(t *testing.T) {
	root := stubadapter.NewRoot(t)
	config := root.Config()
	progress, later := paritytest.Set("/character/xp", "20"), paritytest.Set("/session/time", `"08:30"`)
	root.Save("saves/s-a.zip", 0)
	root.Save("saves/s-b.zip", 5, progress)
	root.Save("saves/s-c.zip", 10, progress, later)
	root.Save("saves/s-d.zip", 15, progress, later, paritytest.Set("/session/day", "2"))
	root.Save("saves/s-e.zip", 20, progress, later, paritytest.Set("/session/day", "2"), paritytest.Set("/session/location", `"church"`))

	document, err := Find(t.Context(), state.At(root.Path), config, Limits{MaxSaves: 8, MaxAgeHours: 72}, warnings.NewSink(warnings.Walk))

	if err != nil {
		t.Fatal(err)
	}
	result, err := j.Parse(document, j.WalkResult)
	if err != nil {
		t.Fatal(err)
	}
	span := result.Get("span")
	if from, to := span.Get("from").Get("saveFile").Str, span.Get("to").Get("saveFile").Str; from != "s-a.zip" || to != "s-b.zip" {
		t.Errorf("the walk ends between %q and %q", from, to)
	}
}

func TestAFailureOfThePipelineKeepsItsPhase(t *testing.T) {
	other := errors.New("cancelled")
	for _, test := range []struct{ err, want error }{
		{&pipeline.Failure{Phase: pipeline.PhaseSource, Reason: "source-vanished"}, Copy},
		{&pipeline.Failure{Phase: pipeline.PhaseDump, Reason: "command-timeout"}, Failure(pipeline.PhaseDump)},
		{&pipeline.Failure{Phase: pipeline.PhaseDigest, Reason: "document-invalid"}, Failure(pipeline.PhaseDigest)},
		{other, other},
	} {
		if got := failureOf(test.err); got != test.want {
			t.Errorf("%v gives %v", test.err, got)
		}
	}
}
