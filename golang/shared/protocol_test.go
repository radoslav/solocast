//go:build nolibopusfile

package shared

import (
	"strings"
	"testing"
)

func TestEncodeHelloOmitsEmptyToken(t *testing.T) {
	raw, err := EncodeHello(CodecOpus, true, "")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "token") {
		t.Fatalf("%s", raw)
	}
	msg, ok, err := ParseServerMessage(strings.TrimRight(string(raw), "\n"))
	if err != nil || !ok || msg.Type != "hello" || !HasCodec(msg.Capabilities, CodecOpus) {
		t.Fatalf("%+v %v %v", msg, ok, err)
	}
	if len(msg.Capabilities.Opus.Features) != 2 || msg.Capabilities.Opus.Features[0] != "nack" {
		t.Fatalf("%v", msg.Capabilities.Opus.Features)
	}
	if msg.Capabilities.Opus == nil || len(msg.Capabilities.Opus.FrameSizes) != 3 || msg.Capabilities.Opus.FrameSizes[0] != 20 || msg.Capabilities.Opus.FrameSizes[2] != 5 {
		t.Fatalf("%+v", msg.Capabilities.Opus)
	}
	if !strings.Contains(string(raw), `"frameSizes":[20,10,5]`) {
		t.Fatalf("%s", raw)
	}
	flac, err := EncodeHello(CodecFLAC, false, "")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(flac), "opus") || strings.Contains(string(flac), "frameSizes") {
		t.Fatalf("%s", flac)
	}
}

func TestParseReadyLimit(t *testing.T) {
	_, ok, err := ParseServerMessage(`{"v":1,"type":"ready","capabilities":{"codecs":["opus"],"opus":{"profile":"20-280","features":[]}},"maxMessageBytes":1}`)
	if err == nil || ok {
		t.Fatal("accepted bad limit")
	}
	msg, ok, err := ParseServerMessage(`{"v":1,"type":"ready","capabilities":{"codecs":["flac"]},"maxMessageBytes":65536}`)
	if err != nil || !ok || !HasCodec(msg.Capabilities, CodecFLAC) {
		t.Fatalf("%+v %v", msg, err)
	}
}

func TestRejectLegacyFeaturesWithoutNestedOpusFeatures(t *testing.T) {
	_, _, err := ParseServerMessage(`{"v":1,"type":"ready","capabilities":{"codecs":["opus"],"features":["nack","fec"],"opus":{"profile":"20-280"}},"maxMessageBytes":65536}`)
	if err == nil {
		t.Fatal("accepted legacy features without nested Opus features")
	}
}

func TestParseEosPair(t *testing.T) {
	id := SessionID{SessionID: "11111111-1111-1111-1111-111111111111", OfferID: "22222222-2222-2222-2222-222222222222"}
	raw, err := EncodeEos(id, nil, nil)
	if err != nil || strings.Contains(string(raw), "lastSeq") {
		t.Fatalf("%s %v", raw, err)
	}
	seq, ts := 7, 960
	raw, err = EncodeEos(id, &seq, &ts)
	if err != nil || !strings.Contains(string(raw), `"lastSeq":7`) || !strings.Contains(string(raw), `"lastTimestamp":960`) {
		t.Fatalf("%s %v", raw, err)
	}
	_, _, err = ParseServerMessage(`{"v":1,"type":"eos","sessionId":"11111111-1111-1111-1111-111111111111","offerId":"22222222-2222-2222-2222-222222222222","lastSeq":1}`)
	if err == nil {
		t.Fatal("accepted one-sided eos")
	}
}

func TestVolumeWireProtocol(t *testing.T) {
	raw, err := EncodeVolume(40, 1)
	if err != nil || string(raw) != "{\"v\":1,\"type\":\"volume\",\"level\":40,\"seq\":1}\n" {
		t.Fatalf("%s %v", raw, err)
	}
	command, ok, err := ParseServerMessage(strings.TrimSuffix(string(raw), "\n"))
	if err != nil || !ok || command.Seq == nil || *command.Seq != 1 || command.Revision != nil || command.Ack != nil {
		t.Fatalf("%+v %v %v", command, ok, err)
	}
	state, ok, err := ParseServerMessage(`{"v":1,"type":"volume","level":42,"revision":2,"ack":1}`)
	if err != nil || !ok || state.Level == nil || *state.Level != 42 || state.Revision == nil || *state.Revision != 2 || state.Ack == nil || *state.Ack != 1 || state.Seq != nil {
		t.Fatalf("%+v %v %v", state, ok, err)
	}
	for _, invalid := range []string{
		`{"v":1,"type":"volume","level":40}`,
		`{"v":1,"type":"volume","level":40,"seq":0}`,
		`{"v":1,"type":"volume","level":40,"seq":1.5}`,
		`{"v":1,"type":"volume","level":40,"seq":9007199254740992}`,
		`{"v":1,"type":"volume","level":40,"revision":-1}`,
		`{"v":1,"type":"volume","level":40,"revision":9007199254740992}`,
		`{"v":1,"type":"volume","level":40,"seq":1,"revision":1}`,
		`{"v":1,"type":"volume","level":40,"seq":1,"ack":1}`,
		`{"v":1,"type":"volume","level":40,"revision":1,"ack":0}`,
	} {
		if _, _, err := ParseServerMessage(invalid); err == nil {
			t.Fatalf("accepted %s", invalid)
		}
	}
	for _, seq := range []int{0, -1, MaxSafeInt + 1} {
		if _, err := EncodeVolume(40, seq); err == nil {
			t.Fatalf("encoded seq %d", seq)
		}
	}
}

func TestSnapshotVolumeRevision(t *testing.T) {
	withoutVolume, ok, err := ParseServerMessage(`{"type":"snapshot","lines":[]}`)
	if err != nil || !ok || withoutVolume.Level != nil || withoutVolume.Revision != nil {
		t.Fatalf("%+v %v %v", withoutVolume, ok, err)
	}
	withVolume, ok, err := ParseServerMessage(`{"type":"snapshot","lines":[],"level":40,"revision":0}`)
	if err != nil || !ok || withVolume.Level == nil || *withVolume.Level != 40 || withVolume.Revision == nil || *withVolume.Revision != 0 || withVolume.Ack != nil {
		t.Fatalf("%+v %v %v", withVolume, ok, err)
	}
	for _, invalid := range []string{
		`{"type":"snapshot","lines":[],"level":40}`,
		`{"type":"snapshot","lines":[],"revision":0}`,
		`{"type":"snapshot","lines":[],"level":40,"revision":-1}`,
		`{"type":"snapshot","lines":[],"level":40,"revision":9007199254740992}`,
	} {
		if _, _, err := ParseServerMessage(invalid); err == nil {
			t.Fatalf("accepted %s", invalid)
		}
	}
}

func TestIgnoreUnknownAndRejectUTF8(t *testing.T) {
	_, ok, err := ParseServerMessage(`{"v":1,"type":"future"}`)
	if err != nil || ok {
		t.Fatalf("unknown %v %v", ok, err)
	}
	var buf LineBuffer
	_, err = buf.Push([]byte{0xff, '\n'})
	if err == nil {
		t.Fatal("accepted invalid utf-8")
	}
}

func TestCRBeforeLimit(t *testing.T) {
	body := strings.Repeat("a", MaxMessageBytes)
	var buf LineBuffer
	lines, err := buf.Push([]byte(body + "\r\n"))
	if err != nil || len(lines) != 1 || lines[0] != body {
		t.Fatalf("%d %v %v", len(lines), err, len(body))
	}
}
