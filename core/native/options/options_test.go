package options

import "testing"

func TestParseReadsNamesInAnyCaseAndTakesValuesVerbatim(t *testing.T) {
	set, err := Parse([]string{"-companionroot", "-Peek", "-PEEK", "-MaxSaves", ""}, []string{"CompanionRoot", "MaxSaves", "Adapter"}, []string{"Peek"})
	if err != nil {
		t.Fatal(err)
	}
	if set.Value("CompanionRoot") != "-Peek" || !set.Switch("Peek") {
		t.Errorf("set = %+v", set)
	}
	if value, given := set.Lookup("MaxSaves"); !given || value != "" {
		t.Errorf("MaxSaves = %q, given = %v", value, given)
	}
	if _, given := set.Lookup("Adapter"); given {
		t.Error("an absent option is reported as given")
	}
	if err := set.RequireAll("CompanionRoot"); err != nil {
		t.Error(err)
	}
	if err := set.RequireAll("CompanionRoot", "MaxSaves"); err == nil || err.Error() != "-MaxSaves is required" {
		t.Errorf("err = %v", err)
	}
}

func TestParseRefusesArgumentsItDoesNotKnow(t *testing.T) {
	for expected, arguments := range map[string][]string{
		`unknown argument "-Other"`: {"-Other", "1"},
		`unknown argument "Name"`:   {"Name", "1"},
		"-Name is given twice":      {"-Name", "1", "-name", "2"},
		"-Name has no value":        {"-Name"},
		"-Peek is given twice":      {"-Peek", "-Peek"},
	} {
		if _, err := Parse(arguments, []string{"Name"}, []string{"Peek"}); err == nil || err.Error() != expected {
			t.Errorf("%v: err = %v, expected %s", arguments, err, expected)
		}
	}
}
