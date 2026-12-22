package nativefs

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPublishNewCreatesTheFileAndNeverReplacesOne(t *testing.T) {
	directory := t.TempDir()
	target := filepath.Join(directory, "digest.json")
	if err := PublishNew(target, []byte("first")); err != nil {
		t.Fatal(err)
	}
	if err := PublishNew(target, []byte("second")); err == nil {
		t.Error("an existing file was replaced")
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "first" {
		t.Errorf("data = %q, err = %v", data, err)
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 1 {
		t.Errorf("the folder holds %v, err = %v", entries, err)
	}
	if err := PublishNew(filepath.Join(directory, "absent", "digest.json"), nil); err == nil {
		t.Error("a file was published in an absent folder")
	}
}
