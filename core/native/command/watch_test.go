package command

import (
	"bytes"
	"context"
	"testing"

	"companion-core/stubadapter"
)

func TestTheWatcherSaysThatItRaisedTheInterval(t *testing.T) {
	const note = "companion-core: -IntervalSeconds was raised to 2\n"
	for interval, want := range map[string]string{"-5": note, "1": note, "2": "", "2147483647": ""} {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		var stdout, stderr bytes.Buffer
		code := Run(ctx, []string{"watch", "-IntervalSeconds", interval}, stubadapter.NewRoot(t).Path, &stdout, &stderr)
		if code != 0 || stdout.Len() != 0 || stderr.String() != want {
			t.Errorf("an interval of %s gives %d, %q and %q", interval, code, &stdout, &stderr)
		}
	}
}
