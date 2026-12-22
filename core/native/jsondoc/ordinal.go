package jsondoc

import (
	"cmp"
	"slices"
	"unicode/utf8"
)

const firstSupplementary = 0x10000

// CompareOrdinal orders strings by UTF-16 code units, as .NET string.CompareOrdinal does. Byte order differs for
// characters above U+FFFF relative to those in U+E000 through U+FFFF.
func CompareOrdinal(left, right string) int {
	for left != "" && right != "" {
		a, width := utf8.DecodeRuneInString(left)
		b, _ := utf8.DecodeRuneInString(right)
		if a != b {
			if (a >= firstSupplementary) != (b >= firstSupplementary) {
				return cmp.Compare(firstUnit(a), firstUnit(b))
			}
			return cmp.Compare(a, b)
		}
		left, right = left[width:], right[width:]
	}
	return cmp.Compare(len(left), len(right))
}

func firstUnit(r rune) rune {
	if r < firstSupplementary {
		return r
	}
	return 0xd800 + (r-firstSupplementary)>>10
}

// SortOrdinal sorts strings in place by CompareOrdinal.
func SortOrdinal(values []string) { slices.SortFunc(values, CompareOrdinal) }

// AppendCompact appends a value the way JsonElement.WriteTo does with a compact writer: strings and names are escaped
// again by AppendString, numbers keep their source text and members keep their order.
func AppendCompact(out []byte, v *Value) []byte {
	switch v.Kind {
	case String:
		return AppendString(out, v.Str)
	case Array:
		out = append(out, '[')
		for index, item := range v.Items {
			if index > 0 {
				out = append(out, ',')
			}
			out = AppendCompact(out, item)
		}
		return append(out, ']')
	case Object:
		out = append(out, '{')
		for index, member := range v.Members {
			if index > 0 {
				out = append(out, ',')
			}
			out = append(AppendString(out, member.Name), ':')
			out = AppendCompact(out, member.Value)
		}
		return append(out, '}')
	}
	return append(out, v.Raw...)
}

// Compact is AppendCompact into new bytes.
func Compact(v *Value) []byte { return AppendCompact(nil, v) }
