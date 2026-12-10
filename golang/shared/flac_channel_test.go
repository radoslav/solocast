//go:build nolibopusfile

package shared

import "testing"

func TestFlacFrameRoundTrip(t *testing.T) {
	initPayload := []byte("fLaC")
	initPayload = append(initPayload, make([]byte, 40)...)
	frame := FlacFrame{Type: "init", Payload: initPayload}
	raw, err := EncodeFlacFrame(frame)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) != FlacHeaderBytes+len(initPayload) {
		t.Fatalf("len %d", len(raw))
	}
	decoded, err := DecodeFlacFrame(raw)
	if err != nil || decoded.Type != "init" || decoded.SampleIndex != 0 {
		t.Fatalf("%+v %v", decoded, err)
	}
	audio := FlacFrame{Type: "audio", SampleIndex: 960, SampleCount: 960, Payload: []byte{1, 2, 3}}
	raw, err = EncodeFlacFrame(audio)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err = DecodeFlacFrame(raw)
	if err != nil || decoded.SampleCount != 960 || decoded.SampleIndex != 960 {
		t.Fatalf("%+v %v", decoded, err)
	}
	if _, err := EncodeFlacFrame(FlacFrame{Type: "audio", SampleCount: FlacBlockSamples + 1, Payload: []byte{1}}); err == nil {
		t.Fatal("accepted oversized block")
	}
	end := FlacFrame{Type: "end", SampleIndex: 1920}
	raw, err = EncodeFlacFrame(end)
	if err != nil || len(raw) != FlacHeaderBytes {
		t.Fatalf("%d %v", len(raw), err)
	}
	big := FlacFrame{Type: "audio", SampleCount: 1, Payload: make([]byte, FlacMaxMessageBytes)}
	if _, err := EncodeFlacFrame(big); err == nil {
		t.Fatal("accepted oversized message")
	}
}
