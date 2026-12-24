package nativefs

import (
	"io"
	"os"
	"syscall"
	"time"
	"unsafe"
)

// FullPath returns the absolute form of a path as Windows spells it.
func FullPath(path string) (string, error) { return fullPath(path) }

// IsFullyQualified reports a path that does not depend on a current directory or drive.
func IsFullyQualified(path string) bool {
	if len(path) >= 2 && os.IsPathSeparator(path[0]) {
		return path[1] == '?' || os.IsPathSeparator(path[1])
	}
	return len(path) >= 3 && asciiLetter(path[0]) && path[1] == ':' && os.IsPathSeparator(path[2])
}

// Entry describes one file or directory.
type Entry struct {
	Name       string
	Size       int64
	Modified   time.Time
	attributes uint32
}

// IsFile reports an entry that is not a directory. A link to a file counts as a file.
func (e Entry) IsFile() bool { return e.attributes&directoryAttribute == 0 }

// IsOrdinaryFile reports a file that is not a link.
func (e Entry) IsOrdinaryFile() bool { return e.attributes&(directoryAttribute|reparseAttribute) == 0 }

// IsOrdinaryDirectory reports a directory that is not a link.
func (e Entry) IsOrdinaryDirectory() bool {
	return e.attributes&(directoryAttribute|reparseAttribute) == directoryAttribute
}

// Lookup describes a path without following a link at its end.
func Lookup(path string) (Entry, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return Entry{}, err
	}
	return entryOf(info), nil
}

func entryOf(info os.FileInfo) Entry {
	entry := Entry{Name: info.Name(), Size: info.Size(), Modified: info.ModTime().UTC()}
	if data, ok := info.Sys().(*syscall.Win32FileAttributeData); ok {
		entry.attributes = data.FileAttributes
	}
	return entry
}

// IsFile reports whether a path names an existing file.
func IsFile(path string) bool {
	entry, err := Lookup(path)
	return err == nil && entry.IsFile()
}

// IsDirectory reports whether a path names an existing directory. A link to a directory counts only while that directory
// exists.
func IsDirectory(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// Entries lists a directory in the order of the file system, with the metadata that the directory holds. It returns
// ErrTooLarge for a directory with more entries, or with more bytes of UTF-8 in their names, than the caller allows.
func Entries(path string, maximumCount, maximumNameBytes int) ([]Entry, error) {
	directory, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer directory.Close()
	// One entry more than the limit is enough to see that the directory exceeds it.
	infos, err := directory.Readdir(maximumCount + 1)
	if err != nil && err != io.EOF {
		return nil, err
	}
	if len(infos) > maximumCount {
		return nil, ErrTooLarge
	}
	entries := make([]Entry, 0, len(infos))
	nameBytes := 0
	for _, info := range infos {
		if nameBytes += len(info.Name()); nameBytes > maximumNameBytes {
			return nil, ErrTooLarge
		}
		entries = append(entries, entryOf(info))
	}
	return entries, nil
}

// Hold opens or creates a file for this process alone. Closing the file lets others open it again.
func Hold(path string) (*os.File, error) {
	return open(path, genericRead|genericWrite, 0, syscall.OPEN_ALWAYS)
}

// HoldExisting is Hold for a file that must exist.
func HoldExisting(path string) (*os.File, error) {
	return open(path, genericRead|genericWrite, 0, syscall.OPEN_EXISTING)
}

// HoldNew is Hold for a file that must not exist.
func HoldNew(path string) (*os.File, error) {
	return open(path, genericRead|genericWrite, 0, syscall.CREATE_NEW)
}

// HoldForReading opens an existing file for reading and lets others open it only for reading.
func HoldForReading(path string) (*os.File, error) {
	return open(path, genericRead, shareRead, syscall.OPEN_EXISTING)
}

// OpenShared opens an existing file for reading and lets others read, write and delete it meanwhile.
func OpenShared(path string) (*os.File, error) {
	return open(path, genericRead, shareRead|shareWrite|shareDelete, syscall.OPEN_EXISTING)
}

func open(path string, access, share, disposition uint32) (*os.File, error) {
	full, err := FullPath(path)
	if err != nil {
		return nil, err
	}
	name, err := extended(full)
	if err != nil {
		return nil, err
	}
	handle, _, callError := procCreateFileW.Call(uintptr(unsafe.Pointer(name)), uintptr(access), uintptr(share), 0, uintptr(disposition), normalAttribute, 0)
	if syscall.Handle(handle) == syscall.InvalidHandle {
		return nil, callError
	}
	return os.NewFile(handle, path), nil
}

// ReadUpTo reads a file that OpenShared can open. It returns ErrTooLarge for a file with more than maximum bytes, and
// otherwise the error of the operating system, so a caller can tell an absent file from an unreadable one.
func ReadUpTo(path string, maximum int) ([]byte, error) {
	file, err := OpenShared(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, int64(maximum)+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maximum {
		return nil, ErrTooLarge
	}
	return data, nil
}
