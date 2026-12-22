// Package validation is the protocol between the core and the digest validator of an adapter. The validator is a child
// process: it writes a handshake line, then answers one digest at a time from stdin until stdin closes. A request is a
// line with the digest's length in bytes, followed by the digest. A reply is one line that states the verdict.
package validation

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"

	j "companion-core/jsondoc"
)

const (
	handshake = "companion-digest-validator 1"
	accepted  = "accepted"
	rejected  = "rejected"
	failed    = "failed"
	// maximumLine bounds every line of the protocol, its line feed included.
	maximumLine = 64
)

// ErrProtocol marks bytes that do not follow the protocol. The core treats it, like every other error of a Client, as
// a failure of the validator and never as a rejected digest.
var ErrProtocol = errors.New("digest validator protocol failure")

// Serve answers requests until in closes between two requests. judge reports whether a digest satisfies the adapter's
// rules, and returns an error when it could not decide.
func Serve(in io.Reader, out io.Writer, judge func(digest []byte) (bool, error)) error {
	reader := bufio.NewReader(in)
	if err := writeLine(out, handshake); err != nil {
		return err
	}
	for {
		line, err := readLine(reader)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		length, err := strconv.Atoi(line)
		if err != nil || length < 0 || length > j.Digest.Bytes || strconv.Itoa(length) != line {
			return fmt.Errorf("%w: request length", ErrProtocol)
		}
		digest := make([]byte, length)
		if _, err := io.ReadFull(reader, digest); err != nil {
			return fmt.Errorf("%w: incomplete request", ErrProtocol)
		}
		reply := failed
		if valid, err := judge(digest); err == nil && valid {
			reply = accepted
		} else if err == nil {
			reply = rejected
		}
		if err := writeLine(out, reply); err != nil {
			return err
		}
	}
}

// Client is the core's side of the protocol. It is not safe for concurrent use, and it sets no deadline of its own.
type Client struct {
	in  *bufio.Reader
	out io.Writer
}

// Connect reads the handshake of a validator that writes to in and reads from out.
func Connect(in io.Reader, out io.Writer) (*Client, error) {
	client := &Client{in: bufio.NewReader(in), out: out}
	if line, err := readLine(client.in); err != nil || line != handshake {
		return nil, fmt.Errorf("%w: handshake", ErrProtocol)
	}
	return client, nil
}

// Accepts asks the validator about one digest. After an error, the client must not be used again.
func (c *Client) Accepts(digest []byte) (bool, error) {
	if err := writeLine(c.out, strconv.Itoa(len(digest))); err != nil {
		return false, err
	}
	if _, err := c.out.Write(digest); err != nil {
		return false, err
	}
	line, err := readLine(c.in)
	switch {
	case err != nil:
		return false, fmt.Errorf("%w: no reply", ErrProtocol)
	case line == accepted:
		return true, nil
	case line == rejected:
		return false, nil
	case line == failed:
		return false, errors.New("the digest validator could not check the digest")
	}
	return false, fmt.Errorf("%w: unknown reply", ErrProtocol)
}

func writeLine(out io.Writer, line string) error {
	_, err := io.WriteString(out, line+"\n")
	return err
}

// readLine returns a line without its line feed. It returns io.EOF only when the input ends before the line starts.
func readLine(reader *bufio.Reader) (string, error) {
	var line strings.Builder
	for line.Len() < maximumLine {
		c, err := reader.ReadByte()
		if err == io.EOF && line.Len() == 0 {
			return "", io.EOF
		}
		if err != nil {
			return "", fmt.Errorf("%w: incomplete line", ErrProtocol)
		}
		if c == '\n' {
			return line.String(), nil
		}
		line.WriteByte(c)
	}
	return "", fmt.Errorf("%w: line too long", ErrProtocol)
}
