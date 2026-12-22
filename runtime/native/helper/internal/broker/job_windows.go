package broker

import (
	"errors"
	"os"
	"strings"
	"sync"
	"syscall"

	"companion-core/containment"
)

const (
	parentAccess = 0x00100000 | 0x1000
	waitTimeout  = 0x102
	parentPollMs = 100
)

var errOwnership = errors.New("native process ownership unavailable")

var jobKernel = syscall.NewLazyDLL("kernel32.dll")
var closeJobHandle = jobKernel.NewProc("CloseHandle")
var openParentProcess = jobKernel.NewProc("OpenProcess")
var waitForProcess = jobKernel.NewProc("WaitForSingleObject")

type parentGuard struct {
	mu       sync.Mutex
	stopOnce sync.Once
	handle   uintptr
	stop     chan struct{}
	done     chan struct{}
}

var processRoles = map[string]bool{
	"core": true, "provider": true, "watcher": true,
}

func validJobName(name string) bool {
	prefix := "Global" + string(rune(92)) + "game-companion-process-"
	if !strings.HasPrefix(name, prefix) {
		return false
	}
	tail := strings.TrimPrefix(name, prefix)
	if len(tail) < 34 || tail[32] != '-' || !processRoles[tail[33:]] {
		return false
	}
	for index := range 32 {
		digit := tail[index]
		if digit < '0' || digit > '9' && (digit < 'a' || digit > 'f') {
			return false
		}
	}
	return true
}

func claimCurrentJob(name string) (*containment.Job, error) {
	if !validJobName(name) {
		return nil, errOwnership
	}
	job, err := containment.JoinNewJob(name)
	if err != nil {
		return nil, errOwnership
	}
	return job, nil
}

func admitParent(pid int32, expectedCreated string) (*parentGuard, error) {
	if pid < 1 || pid == int32(os.Getpid()) || expectedCreated == "" {
		return nil, errOwnership
	}
	handle, _, _ := openParentProcess.Call(parentAccess, 0, uintptr(pid))
	if handle == 0 {
		return nil, errOwnership
	}
	created, err := containment.CreationTime(syscall.Handle(handle))
	if err == nil && created == expectedCreated {
		state, _, _ := waitForProcess.Call(handle, 0)
		if state == waitTimeout {
			guard := &parentGuard{handle: handle, stop: make(chan struct{}), done: make(chan struct{})}
			go guard.monitor()
			return guard, nil
		}
	}
	closeJobHandle.Call(handle)
	return nil, errOwnership
}

func (parent *parentGuard) monitor() {
	defer close(parent.done)
	for {
		select {
		case <-parent.stop:
			return
		default:
		}
		state, _, _ := waitForProcess.Call(parent.handle, parentPollMs)
		if state == waitTimeout {
			continue
		}
		select {
		case <-parent.stop:
			return
		default:
			os.Exit(125)
		}
	}
}

func (parent *parentGuard) Alive() bool {
	if parent == nil {
		return false
	}
	parent.mu.Lock()
	defer parent.mu.Unlock()
	if parent.handle == 0 {
		return false
	}
	state, _, _ := waitForProcess.Call(parent.handle, 0)
	return state == waitTimeout
}

func (parent *parentGuard) Close() error {
	if parent == nil {
		return errOwnership
	}
	parent.stopOnce.Do(func() { close(parent.stop) })
	<-parent.done
	parent.mu.Lock()
	defer parent.mu.Unlock()
	if parent.handle == 0 {
		return nil
	}
	ok, _, _ := closeJobHandle.Call(parent.handle)
	if ok == 0 {
		return errOwnership
	}
	parent.handle = 0
	return nil
}
