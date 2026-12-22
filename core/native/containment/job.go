// Package containment ties processes to Windows job objects, so that no process outlives the one that answers for it.
package containment

import (
	"errors"
	"strconv"
	"syscall"
	"unsafe"
)

// ErrUnavailable marks a containment operation that Windows refused.
var ErrUnavailable = errors.New("process containment unavailable")

const (
	extendedLimitsClass = 9
	killOnJobClose      = 0x2000
	errorAlreadyExists  = syscall.Errno(183)
)

var (
	kernel32             = syscall.NewLazyDLL("kernel32.dll")
	procCreateJobObjectW = kernel32.NewProc("CreateJobObjectW")
	procSetJob           = kernel32.NewProc("SetInformationJobObject")
	procAssignProcess    = kernel32.NewProc("AssignProcessToJobObject")
	procIsProcessInJob   = kernel32.NewProc("IsProcessInJob")
	procTerminateJob     = kernel32.NewProc("TerminateJobObject")
)

type basicLimits struct {
	processTime, jobTime int64
	flags                uint32
	minimumWorkingSet    uintptr
	maximumWorkingSet    uintptr
	activeLimit          uint32
	affinity             uintptr
	priority             uint32
	scheduling           uint32
}

type extendedLimits struct {
	basic                                          basicLimits
	io                                             [6]uint64
	processMemory, jobMemory, peakProcess, peakJob uintptr
}

// Job is a job object that ends its processes when its last handle closes.
type Job struct{ handle syscall.Handle }

// NewJob creates a job that did not exist before. An empty name creates a job without a name.
func NewJob(name string) (*Job, error) {
	var wide *uint16
	if name != "" {
		var err error
		if wide, err = syscall.UTF16PtrFromString(name); err != nil {
			return nil, ErrUnavailable
		}
	}
	handle, _, callError := procCreateJobObjectW.Call(0, uintptr(unsafe.Pointer(wide)))
	if handle == 0 {
		return nil, ErrUnavailable
	}
	job := &Job{handle: syscall.Handle(handle)}
	limits := extendedLimits{basic: basicLimits{flags: killOnJobClose}}
	if callError != errorAlreadyExists {
		if ok, _, _ := procSetJob.Call(handle, extendedLimitsClass, uintptr(unsafe.Pointer(&limits)), unsafe.Sizeof(limits)); ok != 0 {
			return job, nil
		}
	}
	_ = job.Close()
	return nil, ErrUnavailable
}

// JoinNewJob creates a job and puts the current process in it. The caller keeps the job reachable for the life of the
// process, because closing its last handle ends the process.
func JoinNewJob(name string) (*Job, error) {
	job, err := NewJob(name)
	if err != nil {
		return nil, err
	}
	process, err := syscall.GetCurrentProcess()
	if err == nil {
		err = job.Assign(process)
	}
	if err != nil {
		_ = job.Close()
		return nil, ErrUnavailable
	}
	return job, nil
}

// Assign puts a process in the job. Processes that it starts afterwards belong to the job too.
func (job *Job) Assign(process syscall.Handle) error {
	if ok, _, _ := procAssignProcess.Call(uintptr(job.handle), uintptr(process)); ok == 0 {
		return ErrUnavailable
	}
	return nil
}

// Contains reports whether a process belongs to the job.
func (job *Job) Contains(process syscall.Handle) (bool, error) {
	var member int32
	if ok, _, _ := procIsProcessInJob.Call(uintptr(process), uintptr(job.handle), uintptr(unsafe.Pointer(&member))); ok == 0 {
		return false, ErrUnavailable
	}
	return member != 0, nil
}

// Terminate ends every process in the job with the given exit code.
func (job *Job) Terminate(code uint32) error {
	if ok, _, _ := procTerminateJob.Call(uintptr(job.handle), uintptr(code)); ok == 0 {
		return ErrUnavailable
	}
	return nil
}

// Close closes the handle, which ends every process that is still in the job.
func (job *Job) Close() error { return syscall.CloseHandle(job.handle) }

// CreationTime returns when a process was created, as the decimal FILETIME that identifies the process together with
// its process identifier.
func CreationTime(process syscall.Handle) (string, error) {
	var created, exited, kernelTime, userTime syscall.Filetime
	if err := syscall.GetProcessTimes(process, &created, &exited, &kernelTime, &userTime); err != nil {
		return "", ErrUnavailable
	}
	value := uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime)
	if value == 0 {
		return "", ErrUnavailable
	}
	return strconv.FormatUint(value, 10), nil
}
