package paritytest

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	j "companion-core/jsondoc"
)

// Change replaces the member or item at a JSON pointer with raw JSON text, or removes it when the text is absent.
type Change struct {
	Path string
	Raw  *string
}

// Set is the change that puts raw JSON text at a pointer.
func Set(path, raw string) Change { return Change{Path: path, Raw: &raw} }

// Describe names changes in a test's message.
func Describe(changes []Change) string {
	var parts []string
	for _, item := range changes {
		raw := "removed"
		if item.Raw != nil {
			raw = *item.Raw
		}
		parts = append(parts, item.Path+" = "+raw)
	}
	return strings.Join(parts, ", ")
}

// Read decodes a committed vector file from the calling package's testdata folder.
func Read(t *testing.T, name string, target any) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, target); err != nil {
		t.Fatal(err)
	}
}

// Build applies changes to a base document and returns the compact result.
func Build(t *testing.T, base []byte, changes []Change) []byte {
	t.Helper()
	root, err := j.Parse(base, j.Dump)
	if err != nil {
		t.Fatal(err)
	}
	unescape := strings.NewReplacer("~1", "/", "~0", "~")
	for _, item := range changes {
		tokens := strings.Split(item.Path, "/")[1:]
		for index := range tokens {
			tokens[index] = unescape.Replace(tokens[index])
		}
		apply(t, root, tokens, item.Raw)
	}
	return j.Compact(root)
}

// apply makes one change. A replacement is held as a number value, whose raw text is written unchanged.
func apply(t *testing.T, node *j.Value, tokens []string, raw *string) {
	t.Helper()
	index := slices.IndexFunc(node.Members, func(member j.Member) bool { return member.Name == tokens[0] })
	if node.Kind == j.Array {
		index, _ = strconv.Atoi(tokens[0])
	}
	if len(tokens) > 1 {
		child := node
		if node.Kind == j.Array {
			child = node.Items[index]
		} else {
			child = node.Members[index].Value
		}
		apply(t, child, tokens[1:], raw)
		return
	}
	switch {
	case raw == nil && node.Kind == j.Array:
		node.Items = slices.Delete(node.Items, index, index+1)
	case raw == nil:
		node.Members = slices.Delete(node.Members, index, index+1)
	case node.Kind == j.Array:
		node.Items[index] = &j.Value{Kind: j.Number, Raw: []byte(*raw)}
	case index < 0:
		node.Members = append(node.Members, j.Member{Name: tokens[0], Value: &j.Value{Kind: j.Number, Raw: []byte(*raw)}})
	default:
		node.Members[index].Value = &j.Value{Kind: j.Number, Raw: []byte(*raw)}
	}
}
