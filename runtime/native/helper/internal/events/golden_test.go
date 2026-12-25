package events

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "companion-core/jsondoc"
)

// The testdata outputs were captured from the C# PayloadCodec and RuntimeCodec for the shared synthetic payload sample
// before those sources were removed; matching them byte for byte keeps stored journals and their digests compatible.
// The description of a source is never stored, and describe-source.json has gained baselineIdentitySha256 since then.

func golden(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func requireBytes(t *testing.T, label string, actual []byte, err error, expected []byte) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s failed: %v", label, err)
	}
	if !bytes.Equal(actual, expected) {
		t.Fatalf("%s differs from the C# output:\n got %s\nwant %s", label, actual, expected)
	}
}

func TestCodecMatchesCSharpOutputs(t *testing.T) {
	// Arrange
	source := golden(t, "source.json")
	pending := golden(t, "metadata-pending.json")
	accepted := golden(t, "metadata-accepted.json")
	compact := golden(t, "metadata-compact.json")

	// Act
	created, createErr := CreateEvent(source, pending)
	binding, bindingErr := Verify(golden(t, "event-created.json"))
	rewritten, rewriteErr := RewriteEvent(golden(t, "event-created.json"), accepted, false)
	compacted, compactErr := RewriteEvent(golden(t, "event-accepted.json"), compact, true)
	reconstructed, reconstructErr := ReconstructEvent(source, accepted, strings.TrimSpace(string(golden(t, "binding.txt"))))

	// Assert
	requireBytes(t, "created event", created, createErr, golden(t, "event-created.json"))
	requireBytes(t, "binding", []byte(binding), bindingErr, golden(t, "binding.txt"))
	requireBytes(t, "accepted rewrite", rewritten, rewriteErr, golden(t, "event-accepted.json"))
	requireBytes(t, "compacted rewrite", compacted, compactErr, golden(t, "event-compacted.json"))
	requireBytes(t, "reconstructed event", reconstructed, reconstructErr, golden(t, "event-reconstructed.json"))
}

func TestDescriptionsMatchCSharpOutputs(t *testing.T) {
	// Arrange
	cases := []struct {
		input, expected string
		source          bool
		sequence        int64
	}{
		{"source.json", "describe-source.json", true, 1},
		{"event-accepted.json", "describe-accepted.json", false, 0},
		{"event-compacted.json", "describe-compacted.json", false, 0},
	}
	for _, c := range cases {
		// Act
		description, err := InspectFrozen(golden(t, c.input), c.source, c.sequence)

		// Assert
		requireBytes(t, c.expected, description, err, golden(t, c.expected))
	}
}

func TestPayloadValuesSurviveWithoutReserialization(t *testing.T) {
	// Arrange
	created := golden(t, "event-created.json")

	// Act
	root, err := j.Parse(created, j.StateEvent)

	// Assert
	if err != nil {
		t.Fatal(err)
	}
	state := string(root.Get("payload").Get("state").Raw)
	for _, literal := range []string{"9007199254740993", "0.123456789012345678901", "-0", "1e400", `a`, "2026-10-07T01:23:45.1234567Z"} {
		if !strings.Contains(state, literal) {
			t.Fatalf("state lost raw token %s", literal)
		}
	}
}

func TestVerifyRejectsChangedPayloadAndDamagedMetadata(t *testing.T) {
	// Arrange
	accepted := string(golden(t, "event-accepted.json"))
	damaged := []string{
		strings.Replace(accepted, "9007199254740993", "9007199254740994", 1),
		strings.Replace(accepted, `"sequence":1,`, `"sequence":0,`, 1),
		strings.Replace(accepted, `"sequence":1,`, `"sequence":9007199254740992,`, 1),
		strings.Replace(accepted, `"sequence":1,`, `"sequence":1.5,`, 1),
		strings.Replace(accepted, `"occurredAt":"2026-10-07T01:23:45.1234567Z"`, `"occurredAt":"2026-02-30T01:23:45.1234567Z"`, 1),
		strings.Replace(accepted, `"settlement":"accepted"`, `"settlement":"done"`, 1),
	}
	for index, document := range damaged {
		if document == accepted {
			t.Fatalf("mutation %d did not apply", index)
		}

		// Act
		_, err := Verify([]byte(document))

		// Assert
		if err == nil {
			t.Fatalf("mutation %d was accepted", index)
		}
	}
}

func TestCompactedEventCannotRestoreItsPayload(t *testing.T) {
	// Arrange
	compacted := golden(t, "event-compacted.json")
	accepted := golden(t, "metadata-accepted.json")

	// Act
	_, err := RewriteEvent(compacted, accepted, false)

	// Assert
	if err == nil {
		t.Fatal("a compacted event regained a payload")
	}
}

func TestUnseenBaselineStaysWithItsEvent(t *testing.T) {
	// Arrange
	mark := func(name string) []byte {
		return bytes.Replace(golden(t, name), []byte(`"compacted":`), []byte(`"unseenBaseline":true,"compacted":`), 1)
	}
	source := golden(t, "source.json")

	// Act
	created, createErr := CreateEvent(source, mark("metadata-pending.json"))
	accepted, acceptErr := RewriteEvent(created, mark("metadata-accepted.json"), false)
	compacted, compactErr := RewriteEvent(accepted, mark("metadata-compact.json"), true)
	reconstructed, reconstructErr := ReconstructEvent(source, mark("metadata-accepted.json"), strings.TrimSpace(string(golden(t, "binding.txt"))))
	_, dropErr := RewriteEvent(created, golden(t, "metadata-accepted.json"), false)
	_, addErr := RewriteEvent(golden(t, "event-created.json"), mark("metadata-accepted.json"), false)

	// Assert
	if createErr != nil || acceptErr != nil || compactErr != nil || reconstructErr != nil {
		t.Fatalf("a marked event failed: %v %v %v %v", createErr, acceptErr, compactErr, reconstructErr)
	}
	requireBytes(t, "reconstructed event", reconstructed, nil, accepted)
	for _, event := range [][]byte{created, accepted, compacted} {
		description, err := InspectFrozen(event, false, 0)
		if err != nil || !bytes.Contains(description, []byte(`"unseenBaseline":true`)) {
			t.Fatalf("the description lost the mark: %v %s", err, description)
		}
	}
	if dropErr == nil || addErr == nil {
		t.Fatal("a rewrite changed the mark")
	}
}

func TestUnseenBaselineIsOnlyTrueAndNeverOnAResync(t *testing.T) {
	// Arrange
	accepted := golden(t, "metadata-accepted.json")
	marked := bytes.Replace(accepted, []byte(`"compacted":`), []byte(`"unseenBaseline":true,"compacted":`), 1)
	resync := bytes.Replace(accepted, []byte(`"type":"state.consumed"`), []byte(`"type":"state.resync"`), 1)
	resync = bytes.Replace(resync, []byte(`"coreRepairOperationId":null`), []byte(`"coreRepairOperationId":"core-repair"`), 1)
	cases := map[string]struct {
		metadata []byte
		valid    bool
	}{
		"mark":          {marked, true},
		"false mark":    {bytes.Replace(marked, []byte(`"unseenBaseline":true`), []byte(`"unseenBaseline":false`), 1), false},
		"resync":        {resync, true},
		"marked resync": {bytes.Replace(resync, []byte(`"compacted":`), []byte(`"unseenBaseline":true,"compacted":`), 1), false},
	}
	for name, c := range cases {
		root, err := j.Parse(c.metadata, j.StateEvent)
		if err != nil {
			t.Fatal(err)
		}

		// Act
		err = ValidateMetadata(root, false)

		// Assert
		if (err == nil) != c.valid {
			t.Fatalf("%s: got %v", name, err)
		}
	}
}

func TestSourceDescriptionNamesItsBaselineLikeATarget(t *testing.T) {
	// Arrange: a snapshot starts from its own state, so both identities are the same.
	source := string(golden(t, "source.json"))
	parsed, err := j.Parse([]byte(source), j.StateEvent)
	if err != nil {
		t.Fatal(err)
	}
	state := parsed.Get("state")
	baseline := `{"generatedAt":` + string(state.Get("generatedAt").Raw) + `,"source":` + string(state.Get("source").Raw) + `}`
	for _, replacement := range [][2]string{{`"kind":"consumed"`, `"kind":"snapshot"`}, {`"baseline":null`, `"baseline":` + baseline},
		{`"baselineReset":true`, `"baselineReset":false`}, {`"baselineGeneratedAt":null`, `"baselineGeneratedAt":` + string(state.Get("generatedAt").Raw)}} {
		if strings.Count(source, replacement[0]) != 1 {
			t.Fatalf("fixture member %s is not unique", replacement[0])
		}
		source = strings.Replace(source, replacement[0], replacement[1], 1)
	}

	// Act
	described, err := describe([]byte(source), true)

	// Assert
	if err != nil {
		t.Fatal(err)
	}
	description, err := j.Parse(described, j.StateEvent)
	if err != nil {
		t.Fatal(err)
	}
	identity := description.Get("baselineIdentitySha256")
	if !j.IsHex(identity.Str, 64) || identity.Str != description.Get("targetIdentitySha256").Str {
		t.Fatalf("baseline identity %q differs from the target", identity.Str)
	}
}
