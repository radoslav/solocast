//go:build nolibopusfile

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"time"

	"io.github.radoslav/solocast/shared"
)

type ClientRunner struct {
	options RunOptions
}

func NewClientRunner(options RunOptions) *ClientRunner {
	return &ClientRunner{options: options}
}

func (r *ClientRunner) Run(ctx context.Context) ClientExit {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	opts := r.options
	if opts.AuthToken != "" && len(opts.AuthToken) > 256 {
		return ClientExit{Code: 1, Error: errors.New("invalid token")}
	}
	live := opts.File == ""
	var source *pcmSource
	defer func() {
		if source != nil {
			_ = source.Close()
		}
	}()
	var err error
	if opts.File != "" {
		source, err = openFileSource(opts.File)
	} else if opts.Codec == shared.CodecFLAC {
		source, err = openCapture(false, shared.FrameMS)
	}
	if err != nil {
		return ClientExit{Code: 1, Error: err}
	}

	conn, err := shared.DialTCP(ctx, opts.Host, opts.Port, shared.ConnectTimeout)
	if err != nil {
		return ClientExit{Code: 1, Error: err}
	}
	defer func() {
		_ = conn.Close()
		time.Sleep(500 * time.Millisecond)
	}()

	handshake := NewClientHandshake(opts.Codec, opts.Codec == shared.CodecOpus)
	slot := &sessionSlot{}
	volumes := &volumeApply{}
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		readLoop(conn, handshake, slot, volumes)
	}()

	ready, err := handshake.Start(ctx, conn.Send, opts.AuthToken)
	if err != nil {
		_ = conn.Close()
		<-readDone
		return ClientExit{Code: 1, Error: err}
	}
	var profile shared.LatencyProfile
	if opts.Codec == shared.CodecOpus {
		name := ""
		if ready.Capabilities.Opus != nil {
			name = ready.Capabilities.Opus.Profile
		}
		parsed, ok := shared.LookupLatencyProfile(name)
		if !ok {
			_ = conn.Close()
			<-readDone
			return ClientExit{Code: 1, Error: shared.NewSignalError("invalid_message", "missing Opus profile in ready", true)}
		}
		profile = parsed
		if live {
			source, err = openMonitorSource(true, profile.FrameMs)
			if err != nil {
				_ = conn.Close()
				<-readDone
				return ClientExit{Code: 1, Error: err}
			}
		} else {
			source.SetFrameSize(profile.FrameMs)
		}
	}

	var media ClientMedia
	if opts.Codec == shared.CodecFLAC {
		media, err = NewFlacMedia(source, live)
	} else {
		media, err = NewOpusMedia(source, profile)
	}
	if err != nil {
		_ = conn.Close()
		<-readDone
		return ClientExit{Code: 1, Error: err}
	}
	defer func() { _ = media.Close() }()

	gatherCtx, gatherCancel := context.WithCancel(ctx)
	defer gatherCancel()
	gatherDone := make(chan error, 1)
	go func() {
		_, err := media.Peer().GatherOffer(gatherCtx)
		gatherDone <- err
	}()

	if opts.Volume != nil {
		raw, err := shared.EncodeVolume(*opts.Volume, 1)
		if err == nil {
			err = conn.Send(raw)
		}
		if err != nil {
			_ = conn.Close()
			<-readDone
			return ClientExit{Code: 1, Error: err}
		}
	}
	session := shared.NewCastSession(media.Peer(), conn, opts.Codec, nil, profile.Name)
	slot.Set(session)

	initialVolume := opts.Volume
	initialRevision := -1
	if volume, ok := handshake.LastVolume(); ok {
		initialRevision = *volume.Revision
		if initialVolume == nil {
			level := *volume.Level
			initialVolume = &level
		}
	}
	nextSeq := 1
	if opts.Volume != nil {
		nextSeq = 2
	}
	slider := startVolumeSlider(initialVolume, initialRevision, nextSeq, func(level, seq int) {
		raw, err := shared.EncodeVolume(level, seq)
		if err != nil || !conn.Open() {
			return
		}
		_ = conn.Send(raw)
	}, cancel)
	if slider != nil {
		volumes.Bind(slider.setRemote)
	}
	defer func() {
		if slider != nil {
			slider.Close()
		}
	}()

	if err := session.Start(ctx); err != nil {
		if errors.Is(err, context.Canceled) {
			return ClientExit{Code: 0}
		}
		return exitFrom(session, err)
	}
	frames := 0
	sendErr := runPcmSendLoop(ctx, source, media, func() bool {
		select {
		case <-session.Done():
			return false
		default:
			return ctx.Err() == nil
		}
	}, func() { frames++ })
	if ctx.Err() != nil {
		session.Abort()
		return ClientExit{Code: 0}
	}
	if session.Replaced() {
		return ClientExit{Code: 2, Error: errors.New("replaced")}
	}
	if err := session.Failure(); err != nil && session.State() == shared.StateDone {
		return exitFrom(session, err)
	}
	if sendErr != nil && !errors.Is(sendErr, io.EOF) {
		session.Abort()
		return ClientExit{Code: 1, Error: sendErr}
	}
	if session.State() == shared.StateCasting {
		var finish shared.FinishOptions
		if opts.Codec == shared.CodecOpus {
			seq, ts, ok := media.LastRTP()
			finish.Hold = frames > 0
			if ok {
				finish.Seq = &seq
				finish.Timestamp = &ts
			}
		} else {
			finish.Finalize = media.Finalize
		}
		if err := session.Finish(ctx, finish); err != nil {
			return exitFrom(session, err)
		}
	}
	fmt.Fprintf(os.Stderr, "sent %d frames\n", frames)
	select {
	case <-gatherDone:
	default:
	}
	return ClientExit{Code: 0}
}

func readLoop(conn *shared.Conn, handshake *ClientHandshake, slot *sessionSlot, volumes *volumeApply) {
	var buf shared.LineBuffer
	scratch := make([]byte, 4096)
	for {
		n, err := conn.Read(scratch)
		if n > 0 {
			lines, pushErr := buf.Push(scratch[:n])
			if pushErr != nil {
				handshake.Fail(pushErr)
				slot.Fail(pushErr)
				return
			}
			if handleLines(lines, handshake, slot, volumes) {
				return
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				lines, finishErr := buf.Finish()
				if finishErr == nil {
					handleLines(lines, handshake, slot, volumes)
				}
			}
			slot.OnSenderClose()
			return
		}
	}
}

type sessionSlot struct {
	mu      sync.Mutex
	session *shared.CastSession
	pending []shared.Message
}

func (s *sessionSlot) Set(session *shared.CastSession) {
	s.mu.Lock()
	s.session = session
	pending := s.pending
	s.pending = nil
	s.mu.Unlock()
	for _, message := range pending {
		session.OnMessage(message)
	}
}

func (s *sessionSlot) OnMessage(message shared.Message) {
	s.mu.Lock()
	session := s.session
	if session == nil {
		s.pending = append(s.pending, message)
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	session.OnMessage(message)
}

func (s *sessionSlot) Fail(err error) {
	s.mu.Lock()
	session := s.session
	s.mu.Unlock()
	if session != nil {
		session.Fail(err)
	}
}

func (s *sessionSlot) OnSenderClose() {
	s.mu.Lock()
	session := s.session
	s.mu.Unlock()
	if session != nil {
		session.OnSenderClose()
	}
}

func handleLines(lines []string, handshake *ClientHandshake, slot *sessionSlot, volumes *volumeApply) bool {
	for _, line := range lines {
		message, ok, err := shared.ParseServerMessage(line)
		if err != nil {
			handshake.Fail(err)
			slot.Fail(err)
			return true
		}
		if !ok {
			continue
		}
		if handshake.OnMessage(message) {
			continue
		}
		if (message.Type == "volume" || message.Type == "snapshot") && message.Level != nil && message.Revision != nil {
			if volumes != nil {
				volumes.Push(*message.Level, *message.Revision, message.Ack)
			}
			if message.Type == "volume" {
				continue
			}
		}
		slot.OnMessage(message)
	}
	return false
}

type volumeUpdate struct {
	level    int
	revision int
	ack      *int
}

type volumeApply struct {
	mu      sync.Mutex
	fn      func(level, revision int, ack *int)
	pending *volumeUpdate
}

func (v *volumeApply) Push(level, revision int, ack *int) {
	update := volumeUpdate{level: level, revision: revision}
	if ack != nil {
		n := *ack
		update.ack = &n
	}
	v.mu.Lock()
	fn := v.fn
	if fn == nil {
		v.pending = &update
		v.mu.Unlock()
		return
	}
	v.mu.Unlock()
	fn(update.level, update.revision, update.ack)
}

func (v *volumeApply) Bind(fn func(level, revision int, ack *int)) {
	v.mu.Lock()
	v.fn = fn
	pending := v.pending
	v.pending = nil
	v.mu.Unlock()
	if pending != nil && fn != nil {
		fn(pending.level, pending.revision, pending.ack)
	}
}

func exitFrom(session *shared.CastSession, err error) ClientExit {
	if session.Replaced() || (err != nil && err.Error() == "replaced") {
		return ClientExit{Code: 2, Error: errors.New("replaced")}
	}
	if err == nil {
		err = session.Failure()
	}
	if err == nil {
		err = errors.New("cast failed")
	}
	return ClientExit{Code: 1, Error: err}
}
