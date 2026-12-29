package winproc

import (
	"strings"
	"syscall"
	"unsafe"
)

// maximumNamed bounds how many running processes of one program a request may report.
const maximumNamed = 64

// Named lists the running processes whose program file has the name, compared without regard to case. A process that ends
// during the observation is left out. A process whose identity cannot be read makes the whole observation unavailable,
// because leaving it out would report a running program as absent.
func Named(program string) ([]Identity, error) {
	listed, err := programs(program)
	if err != nil || len(listed) == 0 {
		return []Identity{}, err
	}
	return identify(program, listed)
}

// identify reads the identities of the listed processes that still run and still have the name.
func identify(program string, listed map[int]bool) ([]Identity, error) {
	if len(listed) > maximumNamed {
		return nil, ErrUnavailable
	}
	identities := make([]Identity, 0, len(listed))
	for pid := range listed {
		handle, created, err := pin(pid)
		if err != nil {
			return nil, err
		}
		if handle == 0 {
			continue
		}
		defer syscall.CloseHandle(handle)
		identities = append(identities, Identity{PID: pid, Created: created})
	}
	// An open handle keeps its process identifier from being reused, so a second listing proves that each opened process
	// is the one that has the name, and not a process that took over the identifier after the first listing.
	confirmed, err := programs(program)
	if err != nil {
		return nil, err
	}
	running := make([]Identity, 0, len(identities))
	for _, identity := range identities {
		if confirmed[identity.PID] {
			running = append(running, identity)
		}
	}
	return running, nil
}

// programs returns the identifiers of the listed processes whose program file has the name.
func programs(program string) (map[int]bool, error) {
	snapshot, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, ErrUnavailable
	}
	defer syscall.CloseHandle(snapshot)
	found := map[int]bool{}
	var entry syscall.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = syscall.Process32First(snapshot, &entry); err == nil; err = syscall.Process32Next(snapshot, &entry) {
		if strings.EqualFold(syscall.UTF16ToString(entry.ExeFile[:]), program) {
			found[int(entry.ProcessID)] = true
		}
	}
	if err != syscall.ERROR_NO_MORE_FILES {
		return nil, ErrUnavailable
	}
	return found, nil
}
