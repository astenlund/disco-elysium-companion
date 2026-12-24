package pipeline

import (
	"errors"
	"slices"
	"unicode"
	"unicode/utf16"
)

var errGlob = errors.New("the save glob is malformed")

// glob matches file names against a PowerShell wildcard pattern: * matches any text, ? one UTF-16 unit, and [a-z] one unit
// of a set. A backtick takes the special meaning from the character after it. Letter case does not matter.
type glob []globPart

// globPart is a run of any text, or one unit that lies in one of the ranges.
type globPart struct {
	anyText bool
	ranges  []unitRange
}

type unitRange struct{ low, high uint16 }

// admits reports whether a range holds the unit or another case of the same letter. SimpleFold steps through all the cases
// of a letter and then starts again.
func (p globPart) admits(unit uint16) bool {
	if p.holds(rune(unit)) {
		return true
	}
	for other := unicode.SimpleFold(rune(unit)); other != rune(unit); other = unicode.SimpleFold(other) {
		if p.holds(other) {
			return true
		}
	}
	return false
}

func (p globPart) holds(char rune) bool {
	return slices.ContainsFunc(p.ranges, func(r unitRange) bool { return rune(r.low) <= char && char <= rune(r.high) })
}

// unitsOf splits a text into UTF-16 units. The two halves of a letter that needs two units have no case, so such a letter
// becomes a small letter first.
func unitsOf(text string) []uint16 {
	letters := []rune(text)
	for index, letter := range letters {
		if letter > 0xffff {
			letters[index] = unicode.ToLower(letter)
		}
	}
	return utf16.Encode(letters)
}

func parseGlob(pattern string) (glob, error) {
	var result glob
	units := unitsOf(pattern)
	literal := func(unit uint16) { result = append(result, globPart{ranges: []unitRange{{unit, unit}}}) }
	for at := 0; at < len(units); at++ {
		switch unit := units[at]; unit {
		case '*':
			result = append(result, globPart{anyText: true})
		case '?':
			result = append(result, globPart{ranges: []unitRange{{0, 0xffff}}})
		case '[':
			set, end, err := parseSet(units, at+1)
			if err != nil {
				return nil, err
			}
			result = append(result, globPart{ranges: set})
			at = end
		case '`':
			if at+1 < len(units) {
				at++
			}
			literal(units[at])
		default:
			literal(unit)
		}
	}
	return result, nil
}

// parseSet reads the set that starts at a position, and returns the position of its closing bracket. A closing bracket at
// the start is a member of the set.
func parseSet(units []uint16, at int) ([]unitRange, int, error) {
	var members []uint16
	var isDash []bool
	for start := at; at < len(units) && (units[at] != ']' || at == start); at++ {
		escaped := units[at] == '`' && at+1 < len(units)
		if escaped {
			at++
		}
		members = append(members, units[at])
		isDash = append(isDash, units[at] == '-' && !escaped)
	}
	if at == len(units) {
		return nil, 0, errGlob
	}
	var set []unitRange
	for i := 0; i < len(members); i++ {
		if i+2 < len(members) && isDash[i+1] {
			if members[i] > members[i+2] {
				return nil, 0, errGlob
			}
			set = append(set, unitRange{members[i], members[i+2]})
			i += 2
			continue
		}
		set = append(set, unitRange{members[i], members[i]})
	}
	return set, at, nil
}

func (g glob) matches(name string) bool {
	units := unitsOf(name)
	part, at := 0, 0
	// After a mismatch the latest run of any text takes one unit more.
	retryPart, retryAt := -1, 0
	for at < len(units) {
		switch {
		case part < len(g) && g[part].anyText:
			retryPart, retryAt = part, at
			part++
		case part < len(g) && g[part].admits(units[at]):
			part++
			at++
		case retryPart >= 0:
			retryAt++
			part, at = retryPart+1, retryAt
		default:
			return false
		}
	}
	return !slices.ContainsFunc(g[part:], func(p globPart) bool { return !p.anyText })
}
