package installation

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOnlyThePinnedExecutableMatches(t *testing.T) {
	// Arrange
	folder := t.TempDir()
	executable, manifest := filepath.Join(folder, "core.exe"), filepath.Join(folder, "pins.json")
	write := func(path, content string) {
		if err := os.WriteFile(path, []byte(content), 0o666); err != nil {
			t.Fatal(err)
		}
	}
	const content = "an executable"
	write(executable, content)
	sum := sha256.Sum256([]byte(content))
	hash := hex.EncodeToString(sum[:])
	good := `{"helper":{"sha256":"x"},"core":{"sha256":"` + hash + `"}}`

	for text, want := range map[string]bool{
		good: true,
		`{"core":{"sha256":"` + strings.Repeat("0", 64) + `"}}`: false,
		`{"core":{"sha256":"` + strings.ToUpper(hash) + `"}}`:   false,
		`{"core":{"sha256":1}}`:                                 false,
		`{"helper":{"sha256":"` + hash + `"}}`:                  false,
		`{"core":{"sha256":"` + hash + `"}`:                     false,
	} {
		write(manifest, text)

		// Act and assert
		if got := matches(executable, manifest); got != want {
			t.Errorf("%s: matches = %v", text, got)
		}
	}
	write(manifest, good)
	if matches(executable, manifest+".absent") || matches(executable+".absent", manifest) {
		t.Error("an absent file matches")
	}
}

func TestAnExecutableOutsideACheckoutIsRefused(t *testing.T) {
	// The test executable lies in a temporary folder without a manifest.
	if root, err := Verify(); !errors.Is(err, ErrMismatch) || root != "" {
		t.Errorf("the root is %q, %v", root, err)
	}
}
