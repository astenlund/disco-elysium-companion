package pipeline

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"

	"companion-core/adapter"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/state"
	"companion-core/warnings"
)

// CycleWork names the work files of the pipeline. WalkWork names those of the walk through older saves.
const CycleWork = "work-cycle"

// WalkWork names the work files for one save of the walk.
func WalkWork(index int) string { return "work-walk-" + strconv.Itoa(index) }

// DigestSave runs the adapter's commands on a private copy of a save and returns the digest that the adapter admits. An
// error is a Failure, or the reason why the context ended. The work files are gone when it returns, unless a warning says
// otherwise.
func DigestSave(ctx context.Context, store state.Store, config *adapter.Config, save Save, work string, sink *warnings.Sink) (*j.Value, error) {
	base, err := workBase(store, work)
	if err != nil {
		return nil, sourceFailure(errUnreadable)
	}
	// The open lease tells the reaper of another process that these files are in use.
	lease, err := nativefs.HoldNew(base + ".lease")
	if err != nil {
		return nil, sourceFailure(errUnreadable)
	}
	copied := adapter.SaveCopy{Path: base + "-save.zip", DumpPath: base + "-dump.json", DigestPath: base + "-digest.json"}
	defer func() {
		for _, path := range []string{copied.Path, copied.DumpPath, copied.DigestPath} {
			removeWork(path, sink)
		}
		_ = lease.Close()
		removeWork(base+".lease", sink)
	}()
	if err := copySave(ctx, &copied, save, config.Acquisition.MaxSourceBytes); err != nil {
		return nil, err
	}
	if err := config.Dump(ctx, copied); err != nil {
		return nil, commandFailure(PhaseDump, err)
	}
	if err := config.Digest(ctx, copied); err != nil {
		return nil, commandFailure(PhaseDigest, err)
	}
	return readDigest(config, copied)
}

func workBase(store state.Store, work string) (string, error) {
	token := make([]byte, 16)
	if _, err := rand.Read(token); err != nil {
		return "", err
	}
	directory := store.WorkDirectory()
	return filepath.Join(directory, work+"-"+hex.EncodeToString(token)), os.MkdirAll(directory, 0o777)
}

func removeWork(path string, sink *warnings.Sink) {
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		sink.Add(warnings.CleanupDegraded, "")
	}
}

var (
	errUnreadable = errors.New("the save cannot be copied")
	errLimit      = errors.New("the save exceeds the size limit")
)

// copySave copies a save and proves that the copy holds what the save held during the whole copy. An error is a Failure, or
// the reason why the context ended.
func copySave(ctx context.Context, target *adapter.SaveCopy, save Save, maximum int64) error {
	before, err := observe(save.Path, save.Identity.DomainID)
	if err != nil {
		return sourceFailure(err)
	}
	if before.Size > maximum {
		return &Failure{PhaseSource, "source-size-limit-exceeded"}
	}
	read, err := copyFile(ctx, target.Path, save.Path, maximum)
	var copied, again content
	if err == nil {
		copied, err = hashFile(ctx, target.Path, maximum)
	}
	if err == nil {
		again, err = hashFile(ctx, save.Path, maximum)
	}
	if ended := ctx.Err(); ended != nil {
		return ended
	}
	if errors.Is(err, errLimit) {
		return &Failure{PhaseSource, "source-size-limit-exceeded"}
	}
	if err != nil {
		return sourceFailure(err)
	}
	after, err := observe(save.Path, save.Identity.DomainID)
	if err != nil {
		return sourceFailure(err)
	}
	if after.Size > maximum {
		return &Failure{PhaseSource, "source-size-limit-exceeded"}
	}
	if !before.SameAs(after) || read != copied || read != again {
		return &Failure{PhaseSource, reasonChanged}
	}
	target.Identity, target.Length, target.SHA256 = before.Identity, read.length, read.sha256
	return nil
}

// content identifies the bytes of a file.
type content struct {
	length int64
	sha256 string
}

func copyFile(ctx context.Context, target, source string, maximum int64) (content, error) {
	// The copy is a new file, so its own time starts the age that the reaper judges.
	output, err := nativefs.HoldNew(target)
	if err != nil {
		return content{}, errUnreadable
	}
	read, err := transfer(ctx, output, source, maximum)
	return read, errors.Join(err, output.Close())
}

func hashFile(ctx context.Context, path string, maximum int64) (content, error) {
	return transfer(ctx, io.Discard, path, maximum)
}

// untilEnd stops a long read between two chunks when the context ends.
type untilEnd struct {
	ctx   context.Context
	input io.Reader
}

func (u untilEnd) Read(chunk []byte) (int, error) {
	if err := u.ctx.Err(); err != nil {
		return 0, err
	}
	return u.input.Read(chunk)
}

// transfer writes a file to a writer and identifies the bytes that it read.
func transfer(ctx context.Context, output io.Writer, source string, maximum int64) (content, error) {
	input, err := nativefs.OpenShared(source)
	if err != nil {
		return content{}, err
	}
	defer input.Close()
	hash := sha256.New()
	length, err := io.Copy(io.MultiWriter(output, hash), io.LimitReader(untilEnd{ctx, input}, maximum+1))
	if err != nil {
		return content{}, err
	}
	if length > maximum {
		return content{}, errLimit
	}
	return content{length: length, sha256: hex.EncodeToString(hash.Sum(nil))}, nil
}

func commandFailure(phase string, err error) error {
	var failure *adapter.CommandFailure
	if errors.As(err, &failure) {
		return &Failure{phase, failure.Reason}
	}
	return err
}

// readDigest admits the adapter's digest and requires that it describes the copied save.
func readDigest(config *adapter.Config, work adapter.SaveCopy) (*j.Value, error) {
	invalid := &Failure{PhaseDigest, "document-invalid"}
	data, err := nativefs.ReadUpTo(work.DigestPath, j.Digest.Bytes)
	if err != nil {
		return nil, invalid
	}
	digest, err := digests.ReadDigest(data)
	if err != nil {
		return nil, invalid
	}
	if err := config.Admit(digest); errors.Is(err, adapter.ErrRejected) {
		return nil, invalid
	} else if err != nil {
		return nil, &Failure{PhaseDigest, "adapter-validator-infrastructure-failed"}
	}
	source := digest.Get("source")
	length, err := j.AnyInteger(source.Get("byteLength"))
	if err != nil || length != work.Length || digests.IdentityOf(source) != work.Identity || source.Get("contentSha256").Str != work.SHA256 {
		return nil, invalid
	}
	return digest, nil
}
