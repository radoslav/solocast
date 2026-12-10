//go:build nolibopusfile

package main

import (
	"context"
	"errors"
	"strings"
	"testing"

	"io.github.radoslav/solocast/shared"
)

func TestHandshakeKeepsUnsupportedProfile(t *testing.T) {
	handshake := NewClientHandshake(shared.CodecOpus, true)
	go func() {
		handshake.OnMessage(shared.Message{
			V: 1, Type: "error", Code: "unsupported_profile", Fatal: true,
			Text: "Opus profile is not supported by the client", Profile: "10-120",
		})
	}()
	_, err := handshake.Start(context.Background(), func([]byte) error { return nil }, "")
	var sig *shared.SignalError
	if !errors.As(err, &sig) || sig.Code != "unsupported_profile" || sig.Profile != "10-120" {
		t.Fatalf("%v", err)
	}
	if strings.Contains(sig.Error(), "10") {
		t.Fatalf("frame size parsed from message: %s", sig.Error())
	}
}

func TestHandshakeKeepsNewestVolumeState(t *testing.T) {
	handshake := NewClientHandshake(shared.CodecOpus, true)
	handshake.ready = true
	level, revision := 40, 0
	handshake.OnMessage(shared.Message{Type: "snapshot", Level: &level, Revision: &revision})
	level, revision = 41, 1
	ack := 1
	handshake.OnMessage(shared.Message{V: 1, Type: "volume", Level: &level, Revision: &revision, Ack: &ack})
	level, revision = 39, 0
	handshake.OnMessage(shared.Message{V: 1, Type: "volume", Level: &level, Revision: &revision})

	volume, ok := handshake.LastVolume()
	if !ok || volume.Level == nil || *volume.Level != 41 || volume.Revision == nil || *volume.Revision != 1 || volume.Ack == nil || *volume.Ack != 1 {
		t.Fatalf("%+v %v", volume, ok)
	}
}

func TestHandshakeForwardsErrorAfterReady(t *testing.T) {
	handshake := NewClientHandshake(shared.CodecOpus, true)
	handshake.ready = true
	handled := handshake.OnMessage(shared.Message{
		V: 1, Type: "error", Fatal: true, Code: "media_failed", Text: "decoder failed",
	})
	if handled {
		t.Fatal("fatal error after ready was consumed by handshake")
	}
}
