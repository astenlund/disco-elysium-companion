// Package stubadapter is an adapter for the tests of the core. A test binary that calls ServeIfAsked is also the program of
// this adapter, so the tests run real commands and a real validator without a build of their own.
package stubadapter

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	j "companion-core/jsondoc"
	"companion-core/options"
	"companion-core/validation"
)

// The commands of the adapter. A save of this adapter is a digest without its source. The member "fault" tells which step
// goes wrong, and "during" lists files that appear under the companion root during the dump.
const (
	Dump     = "fake-dump"
	Digest   = "fake-digest"
	Validate = "fake-validate"
)

// Announcement is the file that the validator writes into the folder of the adapter for a digest with the verdict "announced".
// The core has read that digest by then.
const Announcement = "validated"

// ServeIfAsked runs a command of the adapter and ends the program, if the command line names one. A test binary calls it
// before anything else.
func ServeIfAsked() {
	if len(os.Args) < 2 {
		return
	}
	command, ok := map[string]func([]string) error{Dump: dump, Digest: digest, Validate: validate}[os.Args[1]]
	if !ok {
		return
	}
	if err := command(os.Args[2:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(3)
	}
	os.Exit(0)
}

func faultOf(document *j.Value) string {
	if fault := document.Get("fault"); fault != nil {
		return fault.Str
	}
	return ""
}

var errFault = errors.New("the save asks for this failure")

func dump(arguments []string) error {
	data, err := os.ReadFile(arguments[0])
	if err != nil {
		return err
	}
	save, err := j.Parse(data, j.Dump)
	if err != nil {
		return err
	}
	if during := save.Get("during"); during != nil {
		root := filepath.Dir(filepath.Dir(arguments[0]))
		for _, change := range during.Items {
			if err := appear(root, change.Items[0].Str, change.Items[1].Str); err != nil {
				return err
			}
		}
	}
	switch faultOf(save) {
	case "dump-exit":
		return errFault
	case "dump-missing":
		return nil
	case "dump-hang":
		time.Sleep(time.Minute)
	}
	return os.WriteFile(arguments[1], data, 0o666)
}

// appear puts a prepared file with its time into place, or removes the target if there is no prepared file.
func appear(root, from, to string) error {
	source, target := filepath.Join(root, from), filepath.Join(root, to)
	if from == "" {
		return os.RemoveAll(target)
	}
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	data, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	if err := os.WriteFile(target, data, 0o666); err != nil {
		return err
	}
	return os.Chtimes(target, info.ModTime(), info.ModTime())
}

func digest(arguments []string) error {
	given, err := options.Parse(arguments, []string{"DumpPath", "OutPath", "AdapterVersion", "SourceDomainId", "SaveName", "SavedAt", "SourceLength", "SourceSha256"}, nil)
	if err != nil {
		return err
	}
	data, err := os.ReadFile(given.Value("DumpPath"))
	if err != nil {
		return err
	}
	content, err := j.Parse(data, j.Dump)
	if err != nil {
		return err
	}
	name := given.Value("SaveName")
	switch faultOf(content) {
	case "digest-exit":
		return errFault
	case "digest-missing":
		return nil
	case "digest-garbage":
		return os.WriteFile(given.Value("OutPath"), []byte("{"), 0o666)
	case "digest-other-save":
		name = "other.zip"
	}
	source := j.NewObject().String("domainId", given.Value("SourceDomainId")).String("saveFile", name).String("savedAt", given.Value("SavedAt")).
		Raw("byteLength", []byte(given.Value("SourceLength"))).String("contentSha256", given.Value("SourceSha256")).Bytes()
	result := j.NewObject()
	for _, member := range content.Members {
		switch member.Name {
		case "fault", "during":
		case "adapterVersion":
			result.Raw(member.Name, []byte(given.Value("AdapterVersion")))
		case "source":
			result.Raw(member.Name, source)
		default:
			result.Raw(member.Name, member.Value.Raw)
		}
	}
	return os.WriteFile(given.Value("OutPath"), result.Bytes(), 0o666)
}

func validate([]string) error {
	return validation.Serve(os.Stdin, os.Stdout, func(digest []byte) (bool, error) {
		document, err := j.Parse(digest, j.Digest)
		if err != nil {
			return false, err
		}
		verdict := document.Get("extra").Get("verdict")
		if verdict == nil {
			return true, nil
		}
		switch verdict.Str {
		case "undecided":
			return false, errFault
		case "slow":
			time.Sleep(100 * time.Millisecond)
		case "announced":
			return true, os.WriteFile(Announcement, nil, 0o666)
		}
		return verdict.Str != "rejected", nil
	})
}
