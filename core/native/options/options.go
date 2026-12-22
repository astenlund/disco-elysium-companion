// Package options reads the command-line options of the core and its adapters. The options keep the form that their
// PowerShell predecessors had: a name such as -CompanionRoot in any letter case, followed by its value.
package options

import (
	"fmt"
	"strings"
)

// Set holds the options that a command line gave.
type Set struct {
	values   map[string]string
	switches map[string]bool
}

// Parse reads arguments that may name each of the given value options and switches at most once.
func Parse(arguments, values, switches []string) (Set, error) {
	result := Set{values: map[string]string{}, switches: map[string]bool{}}
	for index := 0; index < len(arguments); index++ {
		argument := arguments[index]
		if name, ok := match(argument, switches); ok {
			if result.switches[name] {
				return Set{}, fmt.Errorf("-%s is given twice", name)
			}
			result.switches[name] = true
			continue
		}
		name, ok := match(argument, values)
		if !ok {
			return Set{}, fmt.Errorf("unknown argument %q", argument)
		}
		if _, given := result.values[name]; given {
			return Set{}, fmt.Errorf("-%s is given twice", name)
		}
		index++
		if index == len(arguments) {
			return Set{}, fmt.Errorf("-%s has no value", name)
		}
		result.values[name] = arguments[index]
	}
	return result, nil
}

func match(argument string, names []string) (string, bool) {
	given, ok := strings.CutPrefix(argument, "-")
	if !ok {
		return "", false
	}
	for _, name := range names {
		if strings.EqualFold(given, name) {
			return name, true
		}
	}
	return "", false
}

// Value returns the value of an option, or the empty string when the command line did not give it.
func (s Set) Value(name string) string { return s.values[name] }

// Lookup returns the value of an option and whether the command line gave it.
func (s Set) Lookup(name string) (string, bool) {
	value, given := s.values[name]
	return value, given
}

// Switch reports whether the command line gave a switch.
func (s Set) Switch(name string) bool { return s.switches[name] }

// RequireAll fails when one of the named options is missing or empty.
func (s Set) RequireAll(names ...string) error {
	for _, name := range names {
		if s.values[name] == "" {
			return fmt.Errorf("-%s is required", name)
		}
	}
	return nil
}
