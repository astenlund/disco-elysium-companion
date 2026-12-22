package reply

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"companion-core/digests"
)

type corpusEntry struct {
	Name      string `json:"name"`
	Operation string `json:"operation"`
	ExitCode  int64  `json:"exitCode"`
	Stdout    string `json:"stdout"`
	Stderr    string `json:"stderr"`
	Envelope  bool   `json:"envelope"`
}

type vector struct {
	Name  string          `json:"name"`
	Reply json.RawMessage `json:"reply"`
}

func readJSON(t *testing.T, name string, target any) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "parity", name))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, target); err != nil {
		t.Fatal(err)
	}
}

// decode reads a reply as a JSON value, keeping numbers as their text so the comparison is exact.
func decode(t *testing.T, data []byte) any {
	t.Helper()
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		t.Fatalf("reply is not JSON: %v", err)
	}
	return value
}

// The reference vectors are what the PowerShell Convert-CoreReply returned for the synthetic corpus before its removal.
func TestValidateMatchesConvertCoreReplyVectors(t *testing.T) {
	// Arrange
	var corpus []corpusEntry
	var vectors []vector
	readJSON(t, "corpus.json", &corpus)
	readJSON(t, "vectors.json", &vectors)
	if len(corpus) != len(vectors) || len(corpus) == 0 {
		t.Fatalf("corpus has %d entries and vectors %d", len(corpus), len(vectors))
	}
	admitted := 0

	for index, entry := range corpus {
		expected := vectors[index]
		if expected.Name != entry.Name {
			t.Fatalf("vector %d names %s, corpus entry %s", index, expected.Name, entry.Name)
		}

		// Act
		reply, err := Validate(entry.Operation, entry.ExitCode, entry.Stdout, entry.Stderr)

		// Assert
		if string(expected.Reply) == "null" {
			if err == nil {
				t.Errorf("%s: admitted a reply that Convert-CoreReply refused: %s", entry.Name, reply)
			}
			continue
		}
		admitted++
		if err != nil {
			t.Errorf("%s: refused a reply that Convert-CoreReply admitted", entry.Name)
			continue
		}
		if !reflect.DeepEqual(decode(t, reply), decode(t, expected.Reply)) {
			t.Errorf("%s: reply differs\n got: %s\nwant: %s", entry.Name, reply, expected.Reply)
		}
	}
	if admitted == 0 {
		t.Fatal("the vectors admit no reply")
	}
}

func TestValidateEnforcesStreamBounds(t *testing.T) {
	// Arrange
	settled := `{"outcome":"settled","logicalOutboxId":"cccccccccccccccccccccccccccccccc-7"}`
	atBound := settled + strings.Repeat(" ", streamByteCap-len(settled))
	failure := "[state-event:config] {}\n"

	// Act
	_, atBoundErr := Validate("Settlement", 0, atBound, "")
	_, overStdoutErr := Validate("Settlement", 0, atBound+" ", "")
	_, overStderrErr := Validate("Publish", 1, "", failure+strings.Repeat("x", streamByteCap))
	_, invalidUtf8Err := Validate("Settlement", 0, settled+"\xff", "")

	// Assert
	if atBoundErr != nil {
		t.Error("a stdout of exactly 65,536 bytes was refused")
	}
	if overStdoutErr == nil || overStderrErr == nil {
		t.Error("a stream over 65,536 bytes was admitted")
	}
	if invalidUtf8Err == nil {
		t.Error("a stream that is not UTF-8 was admitted")
	}
}

func TestARefusedReceiptSaysWhetherTheChangeWasConsumed(t *testing.T) {
	source := &digests.Identity{DomainID: strings.Repeat("a", 64), SaveFile: "save.zip", SavedAt: "2026-10-07T01:23:45.1234567Z"}
	for consumption, admitted := range map[string]bool{Consumed: true, None: true, NotConsumed: false, Unknown: false} {
		text := Publish.Line(Diagnostic{Class: Protocol, Consumption: consumption, Source: source, Generation: source.SavedAt, Reason: "receipt-invalid"})

		// Line replaces a diagnostic that breaks a rule.
		if strings.Contains(text, `"receipt-invalid"`) != admitted {
			t.Errorf("%s gives %s", consumption, text)
		}
		if _, err := Validate("Publish", 1, "", text); err != nil {
			t.Errorf("%s gives a line that nobody accepts: %v", consumption, err)
		}
	}
	unknown := Turn.Line(Diagnostic{Class: Protocol, Consumption: Unknown, Reason: ResultInvalid})
	if text := Turn.Line(Diagnostic{Class: Protocol, Consumption: Consumed, Reason: "envelope-invalid"}); text != unknown {
		t.Errorf("a consumed turn without a source gives %s", text)
	}
}

func TestValidateRefusesUnknownOperationAndExitCodes(t *testing.T) {
	// Arrange
	settled := `{"outcome":"settled","logicalOutboxId":"cccccccccccccccccccccccccccccccc-7"}`

	// Act
	_, operationErr := Validate("settlement", 0, settled, "")
	_, exitErr := Validate("Settlement", 2, settled, "")

	// Assert
	if operationErr == nil {
		t.Error("an operation name that is not ordinal Publish, Settlement or Consumer was admitted")
	}
	if exitErr == nil {
		t.Error("an exit code other than 0 or 1 was admitted")
	}
}
