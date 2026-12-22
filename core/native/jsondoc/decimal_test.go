package jsondoc

import (
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

// decimalVectors holds results captured from .NET: divisions of integers as decimals, and number text read with
// JsonElement.TryGetDecimal and written back.
type decimalVectors struct {
	Divisions []struct{ Minor, Unit, Text string }
	Parses    []struct {
		Text  string
		Ok    bool
		Value *string
	}
}

func readDecimalVectors(t *testing.T) decimalVectors {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "decimal.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vectors decimalVectors
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	if len(vectors.Divisions) == 0 || len(vectors.Parses) == 0 {
		t.Fatal("the vectors are empty")
	}
	return vectors
}

func numberValue(text string) *Value { return &Value{Kind: Number, Raw: []byte(text)} }

func TestDecimalQuotientMatchesDotNet(t *testing.T) {
	for _, vector := range readDecimalVectors(t).Divisions {
		dividend, _ := new(big.Int).SetString(vector.Minor, 10)
		divisor, err := strconv.ParseInt(vector.Unit, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		if actual := DecimalQuotient(dividend, divisor).String(); actual != vector.Text {
			t.Errorf("%s/%s = %s, expected %s", vector.Minor, vector.Unit, actual, vector.Text)
		}
	}
}

func TestParseDecimalMatchesDotNet(t *testing.T) {
	for _, vector := range readDecimalVectors(t).Parses {
		value, ok := ParseDecimal(numberValue(vector.Text))
		if ok != vector.Ok {
			t.Errorf("%s: ok = %v, expected %v", vector.Text, ok, vector.Ok)
		} else if ok && value.String() != *vector.Value {
			t.Errorf("%s = %s, expected %s", vector.Text, value, *vector.Value)
		}
	}
}

func TestParseDecimalBoundsHugeExponents(t *testing.T) {
	for text, expected := range map[string]bool{"1e99999999999999999999": false, "1e-99999999999999999999": true, "0e99999999999999999999": true} {
		value, ok := ParseDecimal(numberValue(text))
		if ok != expected || ok && !value.IsZero() {
			t.Errorf("%s = %s, %v", text, value, ok)
		}
	}
}

func TestDecimalEqualIgnoresScale(t *testing.T) {
	parse := func(text string) Decimal {
		value, ok := ParseDecimal(numberValue(text))
		if !ok {
			t.Fatal(text)
		}
		return value
	}
	for _, pair := range [][2]string{{"1.5", "1.50"}, {"0", "-0.00"}, {"-2", "-2.0"}} {
		if !parse(pair[0]).Equal(parse(pair[1])) {
			t.Errorf("%s and %s differ", pair[0], pair[1])
		}
	}
	for _, pair := range [][2]string{{"1.5", "-1.5"}, {"0", "0.0000000000000000000000000001"}, {"15", "1.5"}} {
		if parse(pair[0]).Equal(parse(pair[1])) {
			t.Errorf("%s and %s are equal", pair[0], pair[1])
		}
	}
	if !(Decimal{}).Equal(parse("0.0")) || (Decimal{}).String() != "0" {
		t.Error("the zero Decimal is not 0")
	}
}
