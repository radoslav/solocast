//go:build nolibopusfile

package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/term"
	"io.github.radoslav/solocast/shared"
)

const volumeHelp = "Volume Control\n\n  - / ← / ↓    Decrease volume (-1)\n  = / → / ↑    Increase volume (+1)\n\n  0-9          Set volume directly\n  Enter        Confirm\n  Backspace    Delete digit\n\n  q / Ctrl+C   Quit\n\n"

type keyKind int

const (
	keyNone keyKind = iota
	keyDown
	keyUp
	keyDigit
	keyEnter
	keyBackspace
	keyQuit
)

type key struct {
	kind  keyKind
	digit byte
}

type keyState struct {
	pending []byte
}

func parseKeys(state *keyState, chunk []byte) []key {
	state.pending = append(state.pending, chunk...)
	var keys []key
	for len(state.pending) > 0 {
		if state.pending[0] == 0x1b {
			kind, n, ok := takeArrow(state.pending)
			if !ok {
				return keys
			}
			if n == 0 {
				state.pending = state.pending[1:]
				continue
			}
			state.pending = state.pending[n:]
			if kind != keyNone {
				keys = append(keys, key{kind: kind})
			}
			continue
		}
		keys = append(keys, keyFromByte(state.pending[0]))
		state.pending = state.pending[1:]
	}
	return keys
}

func takeArrow(buf []byte) (keyKind, int, bool) {
	if len(buf) < 2 {
		return keyNone, 0, false
	}
	if buf[1] != '[' && buf[1] != 'O' {
		return keyNone, 0, true
	}
	if len(buf) < 3 {
		return keyNone, 0, false
	}
	switch buf[2] {
	case 'A', 'C':
		return keyUp, 3, true
	case 'B', 'D':
		return keyDown, 3, true
	default:
		return keyNone, 3, true
	}
}

func keyFromByte(b byte) key {
	switch b {
	case '-':
		return key{kind: keyDown}
	case '=':
		return key{kind: keyUp}
	case '\r', '\n':
		return key{kind: keyEnter}
	case 0x7f, 0x08:
		return key{kind: keyBackspace}
	case 'q', 'Q', 0x03:
		return key{kind: keyQuit}
	}
	if b >= '0' && b <= '9' {
		return key{kind: keyDigit, digit: b}
	}
	return key{}
}

func volumeDraft(draft string) (int, bool) {
	n, err := strconv.Atoi(draft)
	if err != nil || n < 0 || n > 150 {
		return 0, false
	}
	return n, true
}

func clampVolume(level, delta int) int {
	next := level + delta
	if next < 0 {
		return 0
	}
	if next > 150 {
		return 150
	}
	return next
}

func renderVolume(level *int, draft string) string {
	filled := 0
	label := "--"
	if level != nil {
		filled = *level * 20 / 150
		label = strconv.Itoa(*level) + "%"
	}
	if draft != "" {
		label = draft
	}
	bar := strings.Repeat("#", filled) + strings.Repeat("-", 20-filled)
	return fmt.Sprintf("Volume: %s [%s]", label, bar)
}

type remoteVolume struct {
	level    int
	revision int
}

type volumeSlider struct {
	mu            sync.Mutex
	level         *int
	draft         string
	send          func(level, seq int)
	abort         func()
	restore       func()
	lastRevision  int
	nextSeq       int
	pendingSeq    int
	pendingRemote *remoteVolume
	drawMu        sync.Mutex
}

func startVolumeSlider(initial *int, revision, nextSeq int, send func(level, seq int), abort func()) *volumeSlider {
	fd := int(os.Stdin.Fd())
	if !term.IsTerminal(fd) {
		return nil
	}
	fmt.Fprint(os.Stderr, volumeHelp)
	state, err := term.MakeRaw(fd)
	if err != nil {
		return nil
	}
	slider := &volumeSlider{
		send:    send,
		abort:   abort,
		restore: func() { _ = term.Restore(fd, state) },
	}
	slider.reset(initial, revision, nextSeq)
	slider.draw()
	go slider.loop()
	return slider
}

func (s *volumeSlider) loop() {
	buf := make([]byte, 32)
	var keys keyState
	for {
		n, err := os.Stdin.Read(buf)
		if n > 0 {
			for _, item := range parseKeys(&keys, buf[:n]) {
				if !s.handle(item) {
					return
				}
			}
		}
		if err != nil {
			return
		}
	}
}

func (s *volumeSlider) handle(item key) bool {
	switch item.kind {
	case keyQuit:
		s.abort()
		return false
	case keyDown:
		s.nudge(-1)
	case keyUp:
		s.nudge(1)
	case keyDigit:
		s.mu.Lock()
		s.draft += string(item.digit)
		s.mu.Unlock()
		s.draw()
	case keyBackspace:
		s.mu.Lock()
		if s.draft != "" {
			s.draft = s.draft[:len(s.draft)-1]
		}
		s.mu.Unlock()
		s.draw()
	case keyEnter:
		s.commit()
	}
	return true
}

func (s *volumeSlider) reset(initial *int, revision, nextSeq int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.level = nil
	if initial != nil {
		n := *initial
		s.level = &n
	}
	s.draft = ""
	s.lastRevision = revision
	s.nextSeq = nextSeq
	s.pendingSeq = 0
	s.pendingRemote = nil
}

func (s *volumeSlider) nudge(delta int) {
	s.mu.Lock()
	cur := 0
	if s.level != nil {
		cur = *s.level
	}
	next := clampVolume(cur, delta)
	seq, changed := s.prepareLocalLocked(next)
	s.mu.Unlock()
	s.draw()
	if changed {
		s.send(next, seq)
	}
}

func (s *volumeSlider) commit() {
	s.mu.Lock()
	draft := s.draft
	s.draft = ""
	s.mu.Unlock()
	if draft == "" {
		s.draw()
		return
	}
	n, ok := volumeDraft(draft)
	if !ok {
		s.note("invalid volume")
		return
	}
	s.mu.Lock()
	seq, changed := s.prepareLocalLocked(n)
	s.mu.Unlock()
	s.draw()
	if changed {
		s.send(n, seq)
	}
}

func (s *volumeSlider) prepareLocalLocked(next int) (int, bool) {
	s.draft = ""
	if (s.level != nil && next == *s.level) || s.nextSeq < 1 || s.nextSeq > shared.MaxSafeInt {
		return 0, false
	}
	seq := s.nextSeq
	s.nextSeq++
	s.pendingSeq = seq
	s.pendingRemote = nil
	s.level = &next
	return seq, true
}

func (s *volumeSlider) setRemote(level, revision int, ack *int) {
	s.mu.Lock()
	newer := revision > s.lastRevision
	if newer {
		s.lastRevision = revision
	}
	if ack != nil {
		if s.pendingSeq == 0 || *ack != s.pendingSeq {
			s.mu.Unlock()
			return
		}
		s.pendingSeq = 0
		if s.pendingRemote != nil && s.pendingRemote.revision > revision {
			level = s.pendingRemote.level
			s.pendingRemote = nil
			s.level = &level
			s.mu.Unlock()
			s.draw()
			return
		}
		s.pendingRemote = nil
		if !newer {
			s.mu.Unlock()
			return
		}
		s.level = &level
		s.mu.Unlock()
		s.draw()
		return
	}
	if !newer {
		s.mu.Unlock()
		return
	}
	if s.pendingSeq != 0 {
		s.pendingRemote = &remoteVolume{level: level, revision: revision}
		s.mu.Unlock()
		return
	}
	s.pendingRemote = nil
	s.level = &level
	s.mu.Unlock()
	s.draw()
}

func (s *volumeSlider) note(text string) {
	s.drawMu.Lock()
	fmt.Fprintf(os.Stderr, "\r\x1b[K%s\r\n", text)
	s.drawMu.Unlock()
	s.draw()
}

func (s *volumeSlider) draw() {
	s.mu.Lock()
	line := renderVolume(s.level, s.draft)
	s.mu.Unlock()
	s.drawMu.Lock()
	fmt.Fprintf(os.Stderr, "\r\x1b[K%s", line)
	s.drawMu.Unlock()
}

func (s *volumeSlider) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.pendingSeq = 0
	s.pendingRemote = nil
	s.mu.Unlock()

	s.drawMu.Lock()
	defer s.drawMu.Unlock()
	if s.restore == nil {
		return
	}
	s.restore()
	s.restore = nil
	fmt.Fprint(os.Stderr, "\r\n")
}
