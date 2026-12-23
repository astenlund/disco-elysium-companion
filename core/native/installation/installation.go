// Package installation proves that the running executable is the one that the checkout pins. An executable that a merge
// has outdated must not work on the state.
package installation

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"

	j "companion-core/jsondoc"
	"companion-core/nativefs"
)

// ManifestFile is the release manifest, as a path from the root of the checkout.
const ManifestFile = "runtime/native/compiled-images.json"

// ErrMismatch refuses an executable. Its text is the line that the executable prints. It names the remedy, because no
// other part of the system can tell the user about it.
var ErrMismatch = errors.New("[installation] companion-core.exe does not match " + ManifestFile + ": nothing was read or consumed; build it again with the go command in README.md")

// Verify compares the running executable with the manifest of its checkout and returns the root of the checkout. The
// executable lies in the folder core of the checkout.
func Verify() (root string, err error) {
	executable, err := os.Executable()
	if err != nil {
		return "", ErrMismatch
	}
	root = filepath.Dir(filepath.Dir(executable))
	if !Pinned(executable, root) {
		return "", ErrMismatch
	}
	return root, nil
}

// Pinned reports whether an executable is the core that the manifest of a checkout names.
func Pinned(executable, root string) bool {
	return matches(executable, filepath.Join(root, filepath.FromSlash(ManifestFile)))
}

func matches(executable, manifest string) bool {
	data, err := nativefs.ReadUpTo(manifest, j.Config.Bytes)
	if err != nil {
		return false
	}
	pins, err := j.Parse(data, j.Config)
	if err != nil {
		return false
	}
	expected, err := j.Hex(pins.Get("core").Get("sha256"), 2*sha256.Size)
	if err != nil {
		return false
	}
	file, err := nativefs.OpenShared(executable)
	if err != nil {
		return false
	}
	defer file.Close()
	hash := sha256.New()
	_, err = io.Copy(hash, file)
	return err == nil && hex.EncodeToString(hash.Sum(nil)) == expected
}
