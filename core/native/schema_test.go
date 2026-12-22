package main_test

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

var sectionHeading = regexp.MustCompile(`(?m)^###? [0-9]+\.`)

// section returns the text between a heading and the next numbered heading.
func section(t *testing.T, path, heading string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	_, rest, found := strings.Cut(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n"+heading)
	if !found {
		t.Fatalf("%s has no section %q", path, heading)
	}
	_, body, _ := strings.Cut(rest, "\n")
	if end := sectionHeading.FindStringIndex(body); end != nil {
		body = body[:end[0]]
	}
	return strings.TrimRight(body, "\n")
}

// TestTheSchemaDocumentMirrorsTheDesign keeps the two descriptions of the documents from drifting apart.
func TestTheSchemaDocumentMirrorsTheDesign(t *testing.T) {
	for _, heading := range []string{"### 6.1 Digest schema", "### 7.2 Diff shape"} {
		design := section(t, "../../.nightshift/features/state-extraction.md", heading)
		if design == "" || section(t, "../digest-schema.md", heading) != design {
			t.Errorf("core/digest-schema.md does not repeat the section %q of the design", heading)
		}
	}
}
