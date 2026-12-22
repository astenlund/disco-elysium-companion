package nativefs

import (
	"crypto/rand"
	"encoding/hex"
)

// PublishNew writes a complete new file at target, which must not exist: it stages the bytes in a sibling with a
// unique name, flushes them and moves the sibling into place without replacement. A failure leaves no sibling behind
// unless the sibling cannot be deleted. Unlike PublishValidated it does not admit the folders on the way, so the caller
// answers for the path.
func PublishNew(target string, data []byte) error {
	target, err := fullPath(target)
	if err != nil {
		return err
	}
	token := make([]byte, 16)
	if _, err := rand.Read(token); err != nil {
		return err
	}
	staged := target + "." + hex.EncodeToString(token) + ".tmp"
	if err := writeNew(staged, data); err != nil {
		if err == errCreated {
			_ = DeleteFile(staged)
		}
		return err
	}
	if err := moveNoReplace(staged, target); err != nil {
		_ = DeleteFile(staged)
		return err
	}
	return nil
}
