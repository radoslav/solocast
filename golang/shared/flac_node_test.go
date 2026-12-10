//go:build nolibopusfile

package shared

import (
	"bytes"
	"testing"
)

func TestFlacEncoderInit(t *testing.T) {
	enc, err := NewFlacEncoder()
	if err != nil {
		t.Fatal(err)
	}
	defer enc.Close()
	init := enc.Init()
	if err := ValidateNativeFlacInit(init.Payload); err != nil {
		t.Fatal(err)
	}
	pcm := bytes.Repeat([]byte{0, 0, 0, 0}, 960)
	blocks, err := enc.Encode(pcm)
	if err != nil {
		t.Fatal(err)
	}
	tail, err := enc.Finish()
	if err != nil {
		t.Fatal(err)
	}
	if len(blocks)+len(tail) == 0 {
		t.Fatal("expected audio block")
	}
	if enc.SampleIndex() != 960 {
		t.Fatalf("sample index %d", enc.SampleIndex())
	}
}
