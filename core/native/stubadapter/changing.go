package stubadapter

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"
)

// WhenWaiting returns a context that does something whenever a caller starts to wait for its end. A test uses it to change
// the world during a wait without a second program that a busy machine could delay.
func WhenWaiting(t testing.TB, action func()) context.Context {
	return &whenWaiting{Context: t.Context(), action: action}
}

type whenWaiting struct {
	context.Context
	mutex  sync.Mutex
	action func()
}

func (w *whenWaiting) Done() <-chan struct{} {
	w.mutex.Lock()
	defer w.mutex.Unlock()
	w.action()
	return w.Context.Done()
}

// WhileChanging returns a context during whose waits a file gets a later time, as if the game were still writing it.
func WhileChanging(t testing.TB, path string) context.Context {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	at := info.ModTime()
	return WhenWaiting(t, func() {
		at = at.Add(time.Second)
		if err := os.Chtimes(path, at, at); err != nil {
			t.Error(err)
		}
	})
}
