//go:build nolibopusfile

package main

import (
	"slices"
	"testing"
)

func TestParseKeysSteps(t *testing.T) {
	var state keyState
	keys := parseKeys(&state, []byte("-=[]"))
	if len(keys) != 4 || keys[0].kind != keyDown || keys[1].kind != keyUp || keys[2].kind != keyNone || keys[3].kind != keyNone {
		t.Fatalf("%+v", keys)
	}
	keys = parseKeys(&state, []byte{'+', 'q', 0x03})
	if len(keys) != 3 || keys[0].kind != keyNone || keys[1].kind != keyQuit || keys[2].kind != keyQuit {
		t.Fatalf("%+v", keys)
	}
	keys = parseKeys(&state, []byte{0x1b})
	if len(keys) != 0 || len(state.pending) != 1 {
		t.Fatalf("%+v pending %q", keys, state.pending)
	}
	keys = parseKeys(&state, []byte{'[', 'C'})
	if len(keys) != 1 || keys[0].kind != keyUp {
		t.Fatalf("%+v", keys)
	}
}

func TestRenderVolume(t *testing.T) {
	unknown := renderVolume(nil, "")
	if unknown != "Volume: -- [--------------------]" {
		t.Fatalf("%q", unknown)
	}
	zero := 0
	if got := renderVolume(&zero, ""); got != "Volume: 0% [--------------------]" {
		t.Fatalf("%q", got)
	}
	level := 48
	if got := renderVolume(&level, ""); got != "Volume: 48% [######--------------]" {
		t.Fatalf("%q", got)
	}
	full := 150
	if got := renderVolume(&full, "9"); got != "Volume: 9 [####################]" {
		t.Fatalf("%q", got)
	}
	if volumeHelp != "Volume Control\n\n  - / ← / ↓    Decrease volume (-1)\n  = / → / ↑    Increase volume (+1)\n\n  0-9          Set volume directly\n  Enter        Confirm\n  Backspace    Delete digit\n\n  q / Ctrl+C   Quit\n\n" {
		t.Fatalf("%q", volumeHelp)
	}
}

func TestClampVolume(t *testing.T) {
	if clampVolume(0, -1) != 0 || clampVolume(150, 1) != 150 || clampVolume(40, 10) != 50 {
		t.Fatal("clamp")
	}
	if _, ok := volumeDraft("151"); ok {
		t.Fatal("151 accepted")
	}
	if _, ok := volumeDraft("40.0"); ok {
		t.Fatal("40.0 accepted")
	}
	if n, ok := volumeDraft("0"); !ok || n != 0 {
		t.Fatalf("%d %v", n, ok)
	}
}

type volumeCommand struct {
	level int
	seq   int
}

func newVolumeSliderHarness(level int) (*volumeSlider, *[]volumeCommand) {
	sent := new([]volumeCommand)
	slider := &volumeSlider{
		send: func(level, seq int) { *sent = append(*sent, volumeCommand{level: level, seq: seq}) },
	}
	slider.reset(&level, 0, 1)
	return slider, sent
}

func requireVolumeLevel(t *testing.T, slider *volumeSlider, want int) {
	t.Helper()
	slider.mu.Lock()
	defer slider.mu.Unlock()
	if slider.level == nil || *slider.level != want {
		t.Fatalf("level = %v, want %d", slider.level, want)
	}
}

func requireVolumeSent(t *testing.T, sent *[]volumeCommand, want ...volumeCommand) {
	t.Helper()
	if !slices.Equal(*sent, want) {
		t.Fatalf("sent = %v, want %v", *sent, want)
	}
}

func requireVolumeSync(t *testing.T, slider *volumeSlider, revision, nextSeq, pendingSeq int) {
	t.Helper()
	slider.mu.Lock()
	defer slider.mu.Unlock()
	if slider.lastRevision != revision || slider.nextSeq != nextSeq || slider.pendingSeq != pendingSeq {
		t.Fatalf("revision = %d, nextSeq = %d, pendingSeq = %d; want %d, %d, %d", slider.lastRevision, slider.nextSeq, slider.pendingSeq, revision, nextSeq, pendingSeq)
	}
}

func TestVolumeSeqRevisionAckSequence(t *testing.T) {
	slider, sent := newVolumeSliderHarness(40)
	slider.nudge(1)
	requireVolumeLevel(t, slider, 41)
	requireVolumeSent(t, sent, volumeCommand{level: 41, seq: 1})
	requireVolumeSync(t, slider, 0, 2, 1)

	slider.nudge(1)
	requireVolumeLevel(t, slider, 42)
	requireVolumeSent(t, sent, volumeCommand{level: 41, seq: 1}, volumeCommand{level: 42, seq: 2})
	requireVolumeSync(t, slider, 0, 3, 2)

	slider.setRemote(40, 0, nil)
	requireVolumeLevel(t, slider, 42)
	ack := 1
	slider.setRemote(41, 1, &ack)
	requireVolumeLevel(t, slider, 42)
	requireVolumeSync(t, slider, 1, 3, 2)
	ack = 2
	slider.setRemote(42, 2, &ack)
	requireVolumeLevel(t, slider, 42)
	requireVolumeSync(t, slider, 2, 3, 0)
	requireVolumeSent(t, sent, volumeCommand{level: 41, seq: 1}, volumeCommand{level: 42, seq: 2})
}

func TestVolumeStaleRevisionsAndNewerRemote(t *testing.T) {
	slider, sent := newVolumeSliderHarness(40)
	slider.setRemote(44, 1, nil)
	requireVolumeLevel(t, slider, 44)
	slider.setRemote(99, 1, nil)
	slider.setRemote(45, 0, nil)
	requireVolumeLevel(t, slider, 44)

	slider.draft = "50"
	slider.commit()
	requireVolumeSent(t, sent, volumeCommand{level: 50, seq: 1})
	slider.setRemote(60, 2, nil)
	slider.setRemote(61, 3, nil)
	requireVolumeLevel(t, slider, 50)
	slider.mu.Lock()
	pending := slider.pendingRemote
	slider.mu.Unlock()
	if pending == nil || pending.level != 61 || pending.revision != 3 {
		t.Fatalf("pending remote = %+v", pending)
	}

	ack := 99
	slider.setRemote(62, 4, &ack)
	requireVolumeLevel(t, slider, 50)
	requireVolumeSync(t, slider, 4, 2, 1)
	ack = 1
	slider.setRemote(50, 5, &ack)
	requireVolumeLevel(t, slider, 50)
	requireVolumeSync(t, slider, 5, 2, 0)
	slider.setRemote(63, 6, nil)
	requireVolumeLevel(t, slider, 63)

	slider.nudge(1)
	slider.setRemote(70, 7, nil)
	slider.nudge(1)
	ack = 2
	slider.setRemote(64, 8, &ack)
	requireVolumeLevel(t, slider, 65)
	requireVolumeSync(t, slider, 8, 4, 3)
	ack = 3
	slider.setRemote(65, 9, &ack)
	requireVolumeLevel(t, slider, 65)
	requireVolumeSync(t, slider, 9, 4, 0)
	requireVolumeSent(t, sent, volumeCommand{level: 50, seq: 1}, volumeCommand{level: 64, seq: 2}, volumeCommand{level: 65, seq: 3})
}

func TestVolumeNewerPendingRemoteWinsOverOlderMatchingAck(t *testing.T) {
	slider, _ := newVolumeSliderHarness(40)
	slider.nudge(1)
	slider.setRemote(50, 2, nil)
	ack := 1
	slider.setRemote(41, 1, &ack)

	requireVolumeLevel(t, slider, 50)
	requireVolumeSync(t, slider, 2, 2, 0)
}

func TestVolumeDuplicateAndOutOfOrderAcks(t *testing.T) {
	slider, sent := newVolumeSliderHarness(40)
	slider.nudge(1)
	slider.nudge(1)
	ack := 2
	slider.setRemote(42, 2, &ack)
	requireVolumeLevel(t, slider, 42)
	requireVolumeSync(t, slider, 2, 3, 0)

	slider.setRemote(42, 2, &ack)
	ack = 1
	slider.setRemote(41, 1, &ack)
	requireVolumeLevel(t, slider, 42)
	slider.setRemote(43, 3, nil)
	requireVolumeLevel(t, slider, 43)

	ack = 99
	slider.setRemote(100, 4, &ack)
	requireVolumeLevel(t, slider, 43)
	slider.setRemote(44, 5, nil)
	requireVolumeLevel(t, slider, 44)
	requireVolumeSent(t, sent, volumeCommand{level: 41, seq: 1}, volumeCommand{level: 42, seq: 2})
}

func TestVolumeNoopDoesNotCreatePendingAck(t *testing.T) {
	for _, test := range []struct {
		name   string
		level  int
		delta  int
		remote int
	}{
		{name: "minimum", level: 0, delta: -1, remote: 10},
		{name: "maximum", level: 150, delta: 1, remote: 140},
	} {
		t.Run(test.name, func(t *testing.T) {
			slider, sent := newVolumeSliderHarness(test.level)
			slider.nudge(test.delta)
			requireVolumeSent(t, sent)
			requireVolumeSync(t, slider, 0, 1, 0)
			slider.setRemote(test.remote, 1, nil)
			requireVolumeLevel(t, slider, test.remote)
			requireVolumeSent(t, sent)
		})
	}

	slider, sent := newVolumeSliderHarness(40)
	slider.draft = "40"
	slider.commit()
	requireVolumeSent(t, sent)
	requireVolumeSync(t, slider, 0, 1, 0)
	slider.setRemote(45, 1, nil)
	requireVolumeLevel(t, slider, 45)
}

func TestVolumeReset(t *testing.T) {
	slider, sent := newVolumeSliderHarness(40)
	slider.nudge(1)
	slider.setRemote(60, 1, nil)
	slider.reset(nil, -1, 1)
	requireVolumeSync(t, slider, -1, 1, 0)
	slider.mu.Lock()
	level := slider.level
	pendingRemote := slider.pendingRemote
	slider.mu.Unlock()
	if level != nil || pendingRemote != nil {
		t.Fatalf("level = %v, pending remote = %+v", level, pendingRemote)
	}

	slider.setRemote(40, 0, nil)
	requireVolumeLevel(t, slider, 40)
	slider.nudge(1)
	requireVolumeLevel(t, slider, 41)
	requireVolumeSent(t, sent, volumeCommand{level: 41, seq: 1}, volumeCommand{level: 41, seq: 1})
}
