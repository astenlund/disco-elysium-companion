package jsondoc

import (
	"math/big"
	"strconv"
	"strings"
)

// maximumDecimalScale is the largest number of fractional digits a .NET decimal keeps.
const maximumDecimalScale = 28

var (
	maximumCoefficient = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 96), big.NewInt(1))
	bigTen             = big.NewInt(10)
)

// Decimal is a .NET decimal: a coefficient of at most 96 bits, a sign and a scale from 0 through 28. The scale is part of
// the value's text, so 1.5 and 1.50 are equal but are written differently. The zero Decimal is 0.
type Decimal struct {
	negative    bool
	coefficient *big.Int
	scale       int
}

// ParseDecimal reads number text the way JsonElement.TryGetDecimal does. It reports false when the value does not fit.
func ParseDecimal(v *Value) (Decimal, bool) {
	if v == nil || v.Kind != Number {
		return Decimal{}, false
	}
	text, negative := strings.CutPrefix(string(v.Raw), "-")
	exponent := 0
	if index := strings.IndexAny(text, "eE"); index >= 0 {
		// Atoi saturates at the int range on overflow, which is as far from zero as any exponent needs to be.
		exponent, _ = strconv.Atoi(text[index+1:])
		text = text[:index]
	}
	integer, fraction, _ := strings.Cut(text, ".")
	digits, _ := new(big.Int).SetString(integer+fraction, 10)
	if digits.Sign() != 0 {
		// Beyond these exponents the value cannot fit, or rounds to zero, whatever its digits are.
		limit := len(integer) + len(fraction) + 2*maximumDecimalScale
		exponent = min(max(exponent, -limit), limit)
	} else {
		exponent = min(max(exponent, -maximumDecimalScale), 0)
	}
	numerator, denominator, scale := digits, big.NewInt(1), len(fraction)-exponent
	if scale < 0 {
		numerator, scale = new(big.Int).Mul(digits, powerOfTen(-scale)), 0
	} else {
		denominator = powerOfTen(scale)
	}
	return roundedRatio(negative, numerator, denominator, min(scale, maximumDecimalScale))
}

// DecimalQuotient divides two integers the way decimal division does: it keeps as many digits as fit, rounds half to even
// and drops the trailing zeros. The caller guarantees a positive divisor and a dividend of at most 96 bits.
func DecimalQuotient(dividend *big.Int, divisor int64) Decimal {
	quotient, _ := roundedRatio(dividend.Sign() < 0, new(big.Int).Abs(dividend), big.NewInt(divisor), maximumDecimalScale)
	for quotient.scale > 0 {
		shorter, digit := new(big.Int).QuoRem(quotient.coefficient, bigTen, new(big.Int))
		if digit.Sign() != 0 {
			break
		}
		quotient.coefficient = shorter
		quotient.scale--
	}
	return quotient
}

// roundedRatio rounds numerator/denominator half to even at the largest scale, up to the given one, whose coefficient fits.
func roundedRatio(negative bool, numerator, denominator *big.Int, scale int) (Decimal, bool) {
	for ; scale >= 0; scale-- {
		coefficient, remainder := new(big.Int).QuoRem(new(big.Int).Mul(numerator, powerOfTen(scale)), denominator, new(big.Int))
		half := remainder.Lsh(remainder, 1).Cmp(denominator)
		if half > 0 || half == 0 && coefficient.Bit(0) == 1 {
			coefficient.Add(coefficient, big.NewInt(1))
		}
		if coefficient.Cmp(maximumCoefficient) <= 0 {
			return Decimal{negative: negative && coefficient.Sign() != 0, coefficient: coefficient, scale: scale}, true
		}
	}
	return Decimal{}, false
}

func powerOfTen(exponent int) *big.Int {
	return new(big.Int).Exp(bigTen, big.NewInt(int64(exponent)), nil)
}

// IsZero reports a zero of any scale.
func (d Decimal) IsZero() bool { return d.coefficient == nil || d.coefficient.Sign() == 0 }

// Equal compares by mathematical value, so the scale does not matter.
func (d Decimal) Equal(other Decimal) bool {
	if d.IsZero() || other.IsZero() {
		return d.IsZero() && other.IsZero()
	}
	left := new(big.Int).Mul(d.coefficient, powerOfTen(other.scale))
	right := new(big.Int).Mul(other.coefficient, powerOfTen(d.scale))
	return d.negative == other.negative && left.Cmp(right) == 0
}

// String is the text that Utf8JsonWriter writes for the decimal.
func (d Decimal) String() string {
	if d.coefficient == nil {
		return "0"
	}
	digits := d.coefficient.String()
	if d.scale > 0 {
		if missing := d.scale + 1 - len(digits); missing > 0 {
			digits = strings.Repeat("0", missing) + digits
		}
		point := len(digits) - d.scale
		digits = digits[:point] + "." + digits[point:]
	}
	if d.negative {
		return "-" + digits
	}
	return digits
}
