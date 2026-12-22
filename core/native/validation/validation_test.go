package validation

import (
	"bytes"
	"errors"
	"io"
	"strconv"
	"strings"
	"testing"

	j "companion-core/jsondoc"
)

func judge(digest []byte) (bool, error) {
	switch string(digest) {
	case "good":
		return true, nil
	case "bad":
		return false, nil
	}
	return false, errors.New("undecided")
}

func TestClientReceivesTheVerdictOfEachDigest(t *testing.T) {
	requests, toServer := io.Pipe()
	fromServer, replies := io.Pipe()
	served := make(chan error, 1)
	go func() { served <- Serve(requests, replies, judge) }()
	client, err := Connect(fromServer, toServer)
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []struct {
		digest string
		valid  bool
		failed bool
	}{{"good", true, false}, {"bad", false, false}, {"undecidable", false, true}, {"good", true, false}} {
		valid, err := client.Accepts([]byte(expected.digest))
		if valid != expected.valid || (err != nil) != expected.failed || errors.Is(err, ErrProtocol) {
			t.Errorf("%q: valid = %v, err = %v", expected.digest, valid, err)
		}
	}
	toServer.Close()
	if err := <-served; err != nil {
		t.Errorf("the server ended with %v after its input closed", err)
	}
}

func TestServeRefusesMalformedRequests(t *testing.T) {
	for _, request := range []string{"x\n", "-1\n", "+4\ngood", "04\ngood", strconv.Itoa(j.Digest.Bytes+1) + "\n", "4\ngoo", "4", strings.Repeat("1", maximumLine) + "\n"} {
		var out bytes.Buffer
		if err := Serve(strings.NewReader(request), &out, judge); !errors.Is(err, ErrProtocol) {
			t.Errorf("%q: err = %v", request, err)
		}
		if out.String() != handshake+"\n" {
			t.Errorf("%q: the server replied %q", request, out.String())
		}
	}
}

func TestClientTreatsEveryOtherReplyAsAFailure(t *testing.T) {
	for _, output := range []string{"", "companion-digest-validator 2\n", handshake, handshake + " \n"} {
		if _, err := Connect(strings.NewReader(output), io.Discard); !errors.Is(err, ErrProtocol) {
			t.Errorf("handshake %q: err = %v", output, err)
		}
	}
	for _, output := range []string{"", "accepted", "Accepted\n", "accepted \n", "\n"} {
		client, err := Connect(strings.NewReader(handshake+"\n"+output), io.Discard)
		if err != nil {
			t.Fatal(err)
		}
		if valid, err := client.Accepts([]byte("good")); valid || !errors.Is(err, ErrProtocol) {
			t.Errorf("reply %q: valid = %v, err = %v", output, valid, err)
		}
	}
}
