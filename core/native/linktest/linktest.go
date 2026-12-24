// Package linktest creates the links that tests need. Only tests import it.
package linktest

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// Junction creates a directory junction. Windows creates it even when the target does not exist.
func Junction(t *testing.T, link, target string) {
	t.Helper()
	// The contained test environment's PATH holds only the toolchain, so cmd.exe is named through SystemRoot.
	shell := filepath.Join(os.Getenv("SystemRoot"), "System32", "cmd.exe")
	if output, err := exec.Command(shell, "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J failed: %v %s", err, output)
	}
}
