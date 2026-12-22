// Command install builds the Disco Elysium adapter from source and installs it as an immutable package. Run it from the
// adapter's module folder:
//
//	go run -C adapters/disco_elysium/native ./install
//
// The package folder appears only as a complete unit, and an existing package is never changed.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/options"
	"companion-core/validation"
	"disco-elysium-adapter/internal/semantics"
)

const (
	adapterExecutable = "adapter.exe"
	dumpExecutable    = "dedump.exe"
	referenceFolder   = "game_data"
)

func main() {
	given, err := options.Parse(os.Args[1:], []string{"CompanionRoot"}, nil)
	if err != nil {
		fail(err)
	}
	module, err := os.Getwd()
	if err != nil {
		fail(err)
	}
	adapter := filepath.Dir(module)
	target := adapter
	if root, ok := given.Lookup("CompanionRoot"); ok {
		target = filepath.Join(root, "adapters", filepath.Base(adapter))
	}
	installed, err := install(adapter, target)
	if err != nil {
		fail(err)
	}
	fmt.Println("installed " + installed)
}

func fail(err error) {
	fmt.Fprintf(os.Stderr, "install: %s\n", err)
	os.Exit(1)
}

// install builds the package from the sources in the adapter folder and installs it in the adapter folder target, which
// is the same folder unless the caller installs into another companion root. It returns the package folder.
func install(adapter, target string) (string, error) {
	if err := requireVersion(filepath.Join(target, "adapter.json")); err != nil {
		return "", err
	}
	releases := filepath.Join(target, "releases", strconv.Itoa(semantics.AdapterVersion))
	name := fmt.Sprintf("schema-%d-native", digests.SchemaVersion)
	installed := filepath.Join(releases, name)
	if _, err := os.Lstat(installed); err == nil {
		return "", fmt.Errorf("the package %s exists already and is never overwritten", installed)
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	token := make([]byte, 16)
	if _, err := rand.Read(token); err != nil {
		return "", err
	}
	staged := filepath.Join(releases, "."+name+"."+hex.EncodeToString(token))
	if err := os.MkdirAll(staged, 0o755); err != nil {
		return "", err
	}
	err := assemble(adapter, staged)
	if err == nil {
		// The rename fails when another run installed the package meanwhile.
		err = os.Rename(staged, installed)
	}
	if err != nil {
		return "", errors.Join(err, os.RemoveAll(staged))
	}
	return installed, nil
}

// requireVersion refuses an adapter configuration that declares another adapter version than the one that these sources
// build, because the core would look for that version's package and the executable would refuse its digests.
func requireVersion(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	config, err := j.Parse(data, j.Config)
	if err != nil {
		return fmt.Errorf("%s is not valid", path)
	}
	version, err := j.AnyInteger(config.Get("adapterVersion"))
	if err != nil {
		return fmt.Errorf("%s has no adapterVersion", path)
	}
	if version != semantics.AdapterVersion {
		return fmt.Errorf("%s declares adapterVersion %d, but these sources build version %d", path, version, semantics.AdapterVersion)
	}
	return nil
}

// assemble fills a new folder with the package and checks that its validator starts.
func assemble(adapter, folder string) error {
	if err := build(filepath.Join(adapter, "native"), filepath.Join(folder, adapterExecutable)); err != nil {
		return err
	}
	if err := build(filepath.Join(adapter, "dump-tool"), filepath.Join(folder, dumpExecutable)); err != nil {
		return err
	}
	if err := os.CopyFS(filepath.Join(folder, referenceFolder), os.DirFS(filepath.Join(adapter, referenceFolder))); err != nil {
		return err
	}
	return checkValidator(filepath.Join(folder, adapterExecutable))
}

// build compiles the main package of one module without reading the user's Go settings.
func build(module, output string) error {
	command := exec.Command("go", "build", "-buildvcs=false", "-trimpath", "-ldflags=-buildid=", "-o", output, ".")
	command.Dir = module
	command.Env = append(os.Environ(), "GOENV=off", "GOFLAGS=", "GOWORK=off", "GOOS=windows", "GOARCH=amd64", "CGO_ENABLED=0")
	if message, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("go build in %s: %w\n%s", module, err, message)
	}
	return nil
}

// checkValidator completes the handshake that the core requires and lets the validator end.
func checkValidator(executable string) error {
	command := exec.Command(executable, "validate")
	in, err := command.StdinPipe()
	if err != nil {
		return err
	}
	out, err := command.StdoutPipe()
	if err != nil {
		return err
	}
	if err := command.Start(); err != nil {
		return err
	}
	_, handshake := validation.Connect(out, in)
	return errors.Join(handshake, in.Close(), command.Wait())
}
