package jsondoc

// Checker applies a sequence of document rules and keeps the first failure, so a rule set reads as a list of
// requirements. After a failure every method returns a harmless zero value, and Property returns a null value.
type Checker struct{ err error }

// Err returns ErrInvalid when any rule has failed.
func (c *Checker) Err() error { return c.err }

// Failed reports whether any rule has failed.
func (c *Checker) Failed() bool { return c.err != nil }

// Accept records a rule's failure, whatever its error is, as an invalid document.
func (c *Checker) Accept(err error) {
	if err != nil {
		c.err = ErrInvalid
	}
}

// Require records a failure unless condition holds.
func (c *Checker) Require(condition bool) { c.Accept(Require(condition)) }

// Fields requires an object with exactly the named members.
func (c *Checker) Fields(v *Value, fields ...string) { c.Accept(Fields(v, fields...)) }

// Property returns a required member.
func (c *Checker) Property(v *Value, name string) *Value {
	member, err := Property(v, name)
	c.Accept(err)
	if err != nil {
		return &Value{Kind: Null}
	}
	return member
}

// Kind requires a value of the given kind.
func (c *Checker) Kind(v *Value, kind Kind) *Value {
	c.Require(v.Kind == kind)
	return v
}

func checked[T any](c *Checker, value T, err error) T {
	c.Accept(err)
	return value
}

// Text requires a non-empty string.
func (c *Checker) Text(v *Value) string {
	value, err := Text(v)
	return checked(c, value, err)
}

// Integer requires a canonical integer within the bounds.
func (c *Checker) Integer(v *Value, minimum, maximum int64) int64 {
	value, err := Integer(v, minimum, maximum)
	return checked(c, value, err)
}

// AnyInteger requires a canonical signed 64-bit integer.
func (c *Checker) AnyInteger(v *Value) int64 {
	value, err := AnyInteger(v)
	return checked(c, value, err)
}

// Decimal requires a number that fits a .NET decimal.
func (c *Checker) Decimal(v *Value) Decimal {
	value, ok := ParseDecimal(v)
	c.Require(ok)
	return value
}

// Boolean requires true or false.
func (c *Checker) Boolean(v *Value) bool {
	value, err := Boolean(v)
	return checked(c, value, err)
}

// Hex requires lowercase hexadecimal text of an exact length.
func (c *Checker) Hex(v *Value, length int) string {
	value, err := Hex(v, length)
	return checked(c, value, err)
}

// Token requires a bounded text token.
func (c *Checker) Token(v *Value) string {
	value, err := Token(v)
	return checked(c, value, err)
}

// Utc requires a round-trip UTC timestamp.
func (c *Checker) Utc(v *Value) string {
	value, err := Utc(v)
	return checked(c, value, err)
}

// Choice requires one of the given strings.
func (c *Checker) Choice(v *Value, choices ...string) string {
	value, err := Choice(v, choices...)
	return checked(c, value, err)
}
