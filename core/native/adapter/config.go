// Package adapter resolves the configuration of a game's adapter and runs the adapter's commands. It is the only part of
// the core that reaches an adapter, and it does so only through adapter.json and the installed package.
package adapter

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"math"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
)

// Reason is why a configuration cannot be used, in the words of the diagnostic protocol.
type Reason string

func (r Reason) Error() string { return string(r) }

// The reasons that Resolve reports.
const (
	ResolutionFailed Reason = "adapter-resolution-failed"
	ConfigInvalid    Reason = "adapter-config-invalid"
	ReleaseCorrupt   Reason = "adapter-release-corrupt"
	RootTooLong      Reason = "companion-root-too-long"
)

const (
	configurationFile = "adapter.json"
	// Section 8 of the state extraction design sets both limits, counted in UTF-16 units. Windows starts no process in a
	// longer working directory. Go can start a program from a longer path, but some other launchers cannot.
	maximumExecutableLength       = 259
	maximumWorkingDirectoryLength = 258
	artifactRoot                  = "artifactRoot"
)

var vocabulary = []string{"game", "adapterVersion", "saveDirectory", "saveGlob", "maxSourceBytes", "dumpCommand", "dumpEntrypointIndex",
	"digestCommand", "digestEntrypointIndex", "validatorCommand", "validatorEntrypointIndex", "diffExcludePaths", "ambientExtraPaths"}

var (
	validatorPlaceholders = []string{artifactRoot}
	dumpPlaceholders      = []string{artifactRoot, "save", "dump"}
	digestPlaceholders    = []string{artifactRoot, "dump", "digest", "adapterVersion", "sourceDomainId", "saveName", "savedAt", "sourceLength", "sourceSha256"}
	knownPlaceholders     = append([]string{"save"}, digestPlaceholders...)
)

// Config is a resolved adapter configuration. It owns a running digest validator, which Close ends.
type Config struct {
	AdapterName      string
	AdapterDirectory string
	Game             string
	AdapterVersion   int64
	SaveDirectory    string
	SaveGlob         string
	SourceDomainID   string
	DiffExcludePaths []string
	// Receipt is the SHA-256 digest of the bytes of adapter.json.
	Receipt string
	// Acquisition holds what only the processing of saves needs. It is nil in a configuration that ResolveForState returns.
	Acquisition *Acquisition

	companionRoot string
	validator     *validator
}

// Acquisition is the part of a configuration that the processing of saves needs.
type Acquisition struct {
	MaxSourceBytes    int64
	AmbientExtraPaths []string
	// WalkPolicyID identifies the rules that decide whether a diff is eventful.
	WalkPolicyID string

	artifactRoot  string
	dumpCommand   []string
	digestCommand []string
}

// ResolveForState resolves the parts of a configuration that the reading of existing state needs.
func ResolveForState(companionRoot, adapterName string) (*Config, error) {
	return resolve(context.Background(), companionRoot, adapterName, false, nil)
}

// Resolve resolves a complete configuration. If the context ends while the validator starts, it ends the validator and
// returns the reason why the context ended.
func Resolve(ctx context.Context, companionRoot, adapterName string) (*Config, error) {
	return resolve(ctx, companionRoot, adapterName, true, nil)
}

// Renew resolves the complete configuration of the same adapter again. If the package still names the same validator, the
// new configuration takes over the running one, and the old configuration can no longer admit digests. After a failure
// the old configuration is as it was. The caller closes both. The end of the context has the same effect as in Resolve.
func (c *Config) Renew(ctx context.Context) (*Config, error) {
	return resolve(ctx, c.companionRoot, c.AdapterName, true, c)
}

func resolve(ctx context.Context, companionRoot, adapterName string, forAcquisition bool, previous *Config) (*Config, error) {
	directory, err := locate(companionRoot, adapterName)
	if err != nil {
		return nil, ResolutionFailed
	}
	data, err := nativefs.ReadUpTo(filepath.Join(directory, configurationFile), j.Config.Bytes)
	if errors.Is(err, nativefs.ErrTooLarge) {
		return nil, ConfigInvalid
	}
	if err != nil {
		return nil, ResolutionFailed
	}
	root, err := j.Parse(data, j.Config)
	if err != nil {
		return nil, ConfigInvalid
	}
	r := &reader{root: root}
	r.vocabulary()
	config := &Config{
		AdapterName:      filepath.Base(directory),
		AdapterDirectory: directory,
		Game:             r.text("game"),
		AdapterVersion:   r.integer("adapterVersion", math.MinInt64),
		SaveDirectory:    r.saveDirectory(),
		SaveGlob:         r.text("saveGlob"),
		DiffExcludePaths: r.pointers("diffExcludePaths"),
		Receipt:          sha256Hex(data),
		companionRoot:    companionRoot,
	}
	config.SourceDomainID = sha256Hex([]byte(config.SaveDirectory + "\x00" + config.SaveGlob))
	r.artifactRoot = filepath.Join(directory, "releases", strconv.FormatInt(config.AdapterVersion, 10), "schema-"+strconv.Itoa(digests.SchemaVersion)+"-native")
	validatorCommand := r.command("validatorCommand", "validatorEntrypointIndex", validatorPlaceholders, validatorPlaceholders)
	// The adapter's commands start in the adapter's folder, so a folder that is too long refuses before any of them runs.
	r.require(utf16Length(directory) <= maximumWorkingDirectoryLength, RootTooLong)
	if forAcquisition {
		config.Acquisition = r.acquisition(config)
	}
	if r.err != nil {
		return nil, r.err
	}
	validatorCommand = expand(validatorCommand, map[string]string{artifactRoot: r.artifactRoot})
	if previous != nil && previous.validator.runs(validatorCommand, directory) {
		config.validator, previous.validator = previous.validator, nil
		return config, nil
	}
	// The validator starts last, so an invalid configuration never leaves a process behind.
	if config.validator, err = startValidator(ctx, validatorCommand, directory); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ReleaseCorrupt
	}
	return config, nil
}

// Close ends the validator, unless another configuration has taken it over.
func (c *Config) Close() {
	if c.validator != nil {
		c.validator.close()
		c.validator = nil
	}
}

// Unchanged reports whether adapter.json still holds the bytes that this configuration was resolved from.
func (c *Config) Unchanged() (bool, error) {
	data, err := nativefs.ReadUpTo(filepath.Join(c.AdapterDirectory, configurationFile), j.Config.Bytes)
	if errors.Is(err, nativefs.ErrTooLarge) {
		return false, nil
	}
	return err == nil && sha256Hex(data) == c.Receipt, err
}

// locate finds the folder of the named adapter, or of the only adapter when no name is given.
func locate(companionRoot, name string) (string, error) {
	if !nativefs.IsFullyQualified(companionRoot) {
		return "", errors.New("the companion root is not a complete path")
	}
	root, err := nativefs.FullPath(filepath.Join(companionRoot, "adapters"))
	if err != nil {
		return "", err
	}
	if name == "." || name == ".." || strings.ContainsAny(name, `\/`) {
		return "", errors.New("the adapter name is a path")
	}
	entries, err := nativefs.Entries(root, math.MaxInt32, math.MaxInt)
	if err != nil {
		return "", err
	}
	found := ""
	for _, entry := range entries {
		if entry.IsFile() || name != "" && !nativefs.EqualOrdinalIgnoreCase(entry.Name, name) {
			continue
		}
		if found != "" {
			return "", errors.New("more than one adapter matches")
		}
		found = entry.Name
	}
	directory := filepath.Join(root, found)
	if found == "" || !nativefs.IsFile(filepath.Join(directory, configurationFile)) {
		return "", errors.New("no adapter matches")
	}
	return directory, nil
}

// reader reads the members of adapter.json and keeps the first failure.
type reader struct {
	root         *j.Value
	artifactRoot string
	err          error
}

func (r *reader) require(condition bool, reason Reason) {
	if r.err == nil && !condition {
		r.err = reason
	}
}

func (r *reader) valid(condition bool) { r.require(condition, ConfigInvalid) }

func (r *reader) vocabulary() {
	r.valid(r.root.Kind == j.Object)
	for _, member := range r.root.Members {
		r.valid(slices.Contains(vocabulary, member.Name))
	}
}

func (r *reader) text(name string) string {
	text, err := j.Text(r.root.Get(name))
	r.valid(err == nil)
	return text
}

func (r *reader) integer(name string, minimum int64) int64 {
	value, err := j.Integer(r.root.Get(name), minimum, math.MaxInt64)
	r.valid(err == nil)
	return value
}

func (r *reader) saveDirectory() string {
	path := r.text("saveDirectory")
	r.valid(nativefs.IsFullyQualified(path))
	full, err := nativefs.FullPath(path)
	r.valid(err == nil)
	return full
}

func (r *reader) acquisition(config *Config) *Acquisition {
	r.valid(nativefs.IsDirectory(config.SaveDirectory))
	result := &Acquisition{
		artifactRoot:   r.artifactRoot,
		MaxSourceBytes: r.integer("maxSourceBytes", 1),
		dumpCommand:    r.command("dumpCommand", "dumpEntrypointIndex", dumpPlaceholders, knownPlaceholders),
		digestCommand:  r.command("digestCommand", "digestEntrypointIndex", digestPlaceholders, knownPlaceholders),
	}
	// Reading stops one byte after the limit, so the largest integer leaves no room to notice a longer file.
	r.valid(result.MaxSourceBytes < math.MaxInt64)
	result.AmbientExtraPaths = r.pointers("ambientExtraPaths")
	result.WalkPolicyID = walkPolicyID(config.DiffExcludePaths, result.AmbientExtraPaths)
	return result
}

var numericToken = regexp.MustCompile("^[0-9]+$")

// pointers reads a list of JSON pointers to members below /extra. A token of digits only could also mean the index of
// an array, so it is refused.
func (r *reader) pointers(name string) []string {
	list := r.root.Get(name)
	if list == nil {
		return nil
	}
	r.valid(list.Kind == j.Array)
	var pointers []string
	for _, item := range list.Items {
		pointer, err := j.Text(item)
		r.valid(err == nil && digests.IsExtraPointer(pointer) && !slices.Contains(pointers, pointer))
		for token := range strings.SplitSeq(strings.TrimPrefix(pointer, "/extra/"), "/") {
			r.valid(!numericToken.MatchString(token))
		}
		pointers = append(pointers, pointer)
	}
	return pointers
}

var placeholder = regexp.MustCompile("[{]([^{}]*)[}]")

// command reads a command template. Its entry point is the program that the package holds: the executable itself, or
// the script that PowerShell runs.
func (r *reader) command(name, indexName string, required, allowed []string) []string {
	list := r.root.Get(name)
	r.valid(list != nil && list.Kind == j.Array && len(list.Items) > 0)
	index := r.integer(indexName, 0)
	if r.err != nil {
		return nil
	}
	var command []string
	present := map[string]bool{}
	for _, item := range list.Items {
		r.valid(item.Kind == j.String)
		for _, match := range placeholder.FindAllStringSubmatch(item.Str, -1) {
			r.valid(slices.Contains(allowed, match[1]))
			present[match[1]] = true
		}
		r.valid(!strings.ContainsAny(placeholder.ReplaceAllString(item.Str, ""), "{}"))
		command = append(command, item.Str)
	}
	for _, name := range required {
		r.valid(present[name])
	}
	r.entrypoint(command, index)
	return command
}

func (r *reader) entrypoint(command []string, index int64) {
	script := index == 3 && len(command) > 3 && slices.Equal(command[:3], []string{"pwsh", "-NoProfile", "-File"})
	r.valid(index == 0 || script)
	if r.err != nil {
		return
	}
	entry := command[index]
	r.valid(strings.Contains(entry, "{"+artifactRoot+"}"))
	path, err := nativefs.FullPath(strings.ReplaceAll(entry, "{"+artifactRoot+"}", r.artifactRoot))
	r.valid(err == nil && strings.HasPrefix(path, r.artifactRoot+string(filepath.Separator)))
	// PowerShell opens a script by any path, so the limit applies only to an executable.
	r.require(script || utf16Length(path) <= maximumExecutableLength, RootTooLong)
	r.require(nativefs.IsFile(path), ReleaseCorrupt)
	r.valid(!script || strings.HasSuffix(path, ".ps1"))
}

func expand(command []string, values map[string]string) []string {
	expanded := make([]string, len(command))
	for index, argument := range command {
		expanded[index] = placeholder.ReplaceAllStringFunc(argument, func(match string) string { return values[match[1:len(match)-1]] })
	}
	return expanded
}

func walkPolicyID(lists ...[]string) string {
	var data []byte
	number := func(value int) { data = binary.BigEndian.AppendUint32(data, uint32(value)) }
	text := func(value string) { number(len(value)); data = append(data, value...) }
	text("companion-walk-policy-v2")
	for _, list := range lists {
		sorted := slices.Clone(list)
		j.SortOrdinal(sorted)
		number(len(sorted))
		for _, pointer := range sorted {
			text(pointer)
		}
	}
	return sha256Hex(data)
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func utf16Length(text string) int { return len(utf16.Encode([]rune(text))) }
