package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const adapterFolder = "../.."

// newTarget is the adapter folder of a companion root that holds nothing but the adapter's configuration.
func newTarget(t *testing.T) string {
	t.Helper()
	target := t.TempDir()
	if err := os.WriteFile(filepath.Join(target, "adapter.json"), []byte(`{"adapterVersion":3}`), 0o600); err != nil {
		t.Fatal(err)
	}
	return target
}

func files(t *testing.T, folder string) []string {
	t.Helper()
	var result []string
	err := filepath.WalkDir(folder, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && !entry.IsDir() {
			relative, _ := filepath.Rel(folder, path)
			result = append(result, filepath.ToSlash(relative))
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return result
}

func TestInstallCreatesACompletePackageOnce(t *testing.T) {
	adapter, err := filepath.Abs(adapterFolder)
	if err != nil {
		t.Fatal(err)
	}
	target := newTarget(t)
	installed, err := install(adapter, target)
	if err != nil {
		t.Fatal(err)
	}
	if expected := filepath.Join(target, "releases", "3", "schema-2-native"); installed != expected {
		t.Errorf("installed %s, expected %s", installed, expected)
	}
	expected := []string{"adapter.json", "releases/3/schema-2-native/adapter.exe", "releases/3/schema-2-native/dedump.exe",
		"releases/3/schema-2-native/game_data/skill_key_map.json", "releases/3/schema-2-native/game_data/variables_reputation.json"}
	if actual := files(t, target); !slices.Equal(actual, expected) {
		t.Errorf("files = %v", actual)
	}
	if _, err := install(adapter, target); err == nil || !strings.Contains(err.Error(), "exists already and is never overwritten") {
		t.Errorf("err = %v", err)
	}
}

func TestInstallRefusesARootThatDeclaresAnotherAdapterVersion(t *testing.T) {
	adapter, err := filepath.Abs(adapterFolder)
	if err != nil {
		t.Fatal(err)
	}
	target := newTarget(t)
	config := filepath.Join(target, "adapter.json")
	if err := os.WriteFile(config, []byte(`{"adapterVersion":4}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := install(adapter, target); err == nil || err.Error() != config+" declares adapterVersion 4, but these sources build version 3" {
		t.Errorf("err = %v", err)
	}
	if entries, err := os.ReadDir(target); err != nil || len(entries) != 1 {
		t.Errorf("the adapter folder holds %v, err = %v", entries, err)
	}
}

func TestAFailedInstallLeavesNoPackage(t *testing.T) {
	target := newTarget(t)
	if _, err := install(t.TempDir(), target); err == nil || !strings.Contains(err.Error(), "go build in ") {
		t.Errorf("err = %v", err)
	}
	if actual := files(t, target); !slices.Equal(actual, []string{"adapter.json"}) {
		t.Errorf("files = %v", actual)
	}
	entries, err := os.ReadDir(filepath.Join(target, "releases", "3"))
	if err != nil || len(entries) != 0 {
		t.Errorf("the release folder holds %v, err = %v", entries, err)
	}
}
