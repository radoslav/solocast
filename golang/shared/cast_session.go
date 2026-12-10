//go:build nolibopusfile

package shared

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"sync"
	"time"
)

type CastState string

const (
	StateIdle       CastState = "idle"
	StateConnecting CastState = "connecting"
	StateCasting    CastState = "casting"
	StateFinishing  CastState = "finishing"
	StateDone       CastState = "done"
)

type CastPeer interface {
	GatherOffer(ctx context.Context) (string, error)
	SetAnswer(ctx context.Context, sdp string) error
	WaitConnected(ctx context.Context) error
	StopSending()
	Close() error
}

type CastSender interface {
	Open() bool
	Send(raw []byte) error
}

type FinishOptions struct {
	Hold      bool
	Seq       *int
	Timestamp *int
	Finalize  func(context.Context) error
}

type CastSession struct {
	peer           CastPeer
	sender         CastSender
	volume         *int
	codec          CodecName
	opusProfile    string
	ids            SessionID
	answerTimeout  time.Duration
	connectTimeout time.Duration
	finishTimeout  time.Duration
	hold           time.Duration

	mu         sync.Mutex
	state      CastState
	replaced   bool
	generation int
	failure    error
	waiters    []*waiter
	cached     []Message
	done       chan struct{}
}

type waiter struct {
	test func(Message) bool
	ch   chan Message
}

func NewCastSession(peer CastPeer, sender CastSender, codec CodecName, volume *int, opusProfile string) *CastSession {
	return &CastSession{
		peer: peer, sender: sender, codec: codec, volume: volume, opusProfile: opusProfile,
		ids:            SessionID{SessionID: newUUID(), OfferID: newUUID()},
		answerTimeout:  ConnectTimeout,
		connectTimeout: ConnectTimeout,
		finishTimeout:  FinishTimeout,
		hold:           EOSHold,
		state:          StateIdle,
		done:           make(chan struct{}),
	}
}

func (s *CastSession) SetIDs(id SessionID) {
	s.ids = id
}

func (s *CastSession) SetTimeouts(answer, connect, finish, hold time.Duration) {
	s.answerTimeout = answer
	s.connectTimeout = connect
	s.finishTimeout = finish
	s.hold = hold
}

func (s *CastSession) State() CastState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

func (s *CastSession) Replaced() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.replaced
}

func (s *CastSession) Failure() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.failure
}

func (s *CastSession) Done() <-chan struct{} {
	return s.done
}

func (s *CastSession) IDs() SessionID {
	return s.ids
}

func (s *CastSession) OnMessage(message Message) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state == StateDone || (message.V != 0 && message.V != 1) {
		return
	}
	if message.Type == "error" {
		if !message.Fatal || (message.SessionID != "" && (message.SessionID != s.ids.SessionID || message.OfferID != s.ids.OfferID)) {
			return
		}
		text := message.Text
		if text == "" {
			text = message.Code
		}
		sig := NewSignalError(message.Code, text, true)
		sig.Profile = message.Profile
		s.cutLocked(sig)
		return
	}
	if message.Type == "replaced" {
		if message.SessionID != s.ids.SessionID || message.OfferID != s.ids.OfferID {
			return
		}
		s.replaced = true
		s.cutLocked(errors.New("replaced"))
		return
	}
	if !isSessionMessage(message) || message.SessionID != s.ids.SessionID || message.OfferID != s.ids.OfferID {
		return
	}
	for i, item := range s.waiters {
		if item.test(message) {
			s.waiters = append(s.waiters[:i], s.waiters[i+1:]...)
			select {
			case item.ch <- message:
			default:
			}
			return
		}
	}
	s.cached = append(s.cached, message)
	if len(s.cached) > 12 {
		s.cached = s.cached[1:]
	}
}

func (s *CastSession) Start(ctx context.Context) error {
	s.mu.Lock()
	if s.state != StateIdle {
		s.mu.Unlock()
		return errors.New("already started")
	}
	s.state = StateConnecting
	gen := s.generation + 1
	s.generation = gen
	s.mu.Unlock()

	if err := s.runStart(ctx, gen); err != nil {
		s.fail(gen, err)
		return err
	}
	return nil
}

func (s *CastSession) runStart(ctx context.Context, gen int) error {
	s.mu.Lock()
	volume := s.volume
	s.mu.Unlock()
	if volume != nil {
		raw, err := EncodeVolume(*volume, 1)
		if err != nil {
			return err
		}
		if err := s.sender.Send(raw); err != nil {
			return err
		}
	}
	sdp, err := s.peer.GatherOffer(ctx)
	if err != nil {
		return err
	}
	if err := s.ensure(gen); err != nil {
		return err
	}
	profile, err := ValidateOfferSDP(s.codec, sdp, s.opusProfile)
	if err != nil {
		return err
	}
	answer, err := s.waitFor(ctx, s.answerTimeout, "answer timeout", func(message Message) bool {
		return message.Type == "answer" && message.SessionID == s.ids.SessionID && message.OfferID == s.ids.OfferID
	}, func() error {
		raw, err := EncodeOffer(s.ids, s.codec, sdp, s.opusProfile)
		if err != nil {
			return err
		}
		return s.sender.Send(raw)
	})
	if err != nil {
		return err
	}
	if err := s.ensure(gen); err != nil {
		return err
	}
	if answer.Codec != s.codec {
		return NewSignalError("invalid_answer", "answer codec does not match offer", true)
	}
	if s.codec == CodecOpus && answer.Profile != s.opusProfile {
		return NewSignalError("invalid_answer", "answer Opus profile does not match offer", true)
	}
	if _, err := ValidateAnswerSDP(s.codec, profile, answer.SDP); err != nil {
		return err
	}
	if err := s.peer.SetAnswer(ctx, answer.SDP); err != nil {
		return err
	}
	if err := s.ensure(gen); err != nil {
		return err
	}
	errCh := make(chan error, 2)
	go func() {
		errCh <- s.peer.WaitConnected(ctx)
	}()
	go func() {
		_, err := s.waitFor(ctx, s.connectTimeout, "active timeout", func(message Message) bool {
			return message.Type == "active" && message.SessionID == s.ids.SessionID && message.OfferID == s.ids.OfferID
		}, nil)
		errCh <- err
	}()
	for i := 0; i < 2; i++ {
		if err := <-errCh; err != nil {
			return err
		}
	}
	if err := s.ensure(gen); err != nil {
		return err
	}
	s.mu.Lock()
	if s.state == StateDone || s.generation != gen {
		err := s.failure
		s.mu.Unlock()
		if err == nil {
			err = errors.New("cast ended")
		}
		return err
	}
	s.state = StateCasting
	s.mu.Unlock()
	return nil
}

func (s *CastSession) Finish(ctx context.Context, options FinishOptions) error {
	s.mu.Lock()
	if s.state != StateCasting {
		s.mu.Unlock()
		err := errors.New("not casting")
		s.cutLocked(err)
		return err
	}
	s.state = StateFinishing
	gen := s.generation + 1
	s.generation = gen
	s.mu.Unlock()

	finishCtx, cancel := context.WithTimeout(ctx, s.finishTimeout)
	defer cancel()
	err := s.runFinish(finishCtx, gen, options)
	if err != nil {
		if errors.Is(finishCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil {
			err = errors.New("finished timeout")
		}
		s.fail(gen, err)
		return err
	}
	s.mu.Lock()
	if s.state != StateDone {
		s.state = StateDone
		s.generation++
	}
	s.mu.Unlock()
	return nil
}

func (s *CastSession) runFinish(ctx context.Context, gen int, options FinishOptions) error {
	if s.codec == CodecOpus {
		s.peer.StopSending()
		if options.Hold {
			timer := time.NewTimer(s.hold)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-s.done:
				timer.Stop()
				return s.Failure()
			}
		}
	}
	done := make(chan error, 1)
	go func() {
		_, err := s.waitFor(ctx, s.finishTimeout, "finished timeout", func(message Message) bool {
			return message.Type == "finished" && message.SessionID == s.ids.SessionID && message.OfferID == s.ids.OfferID
		}, nil)
		done <- err
	}()
	if options.Finalize != nil {
		if err := options.Finalize(ctx); err != nil {
			return err
		}
		if err := s.ensure(gen); err != nil {
			return err
		}
	}
	if s.codec == CodecOpus {
		if (options.Seq == nil) != (options.Timestamp == nil) {
			return NewSignalError("invalid_message", "invalid eos", true)
		}
		raw, err := EncodeEos(s.ids, options.Seq, options.Timestamp)
		if err != nil {
			return err
		}
		if err := s.sender.Send(raw); err != nil {
			return err
		}
	} else if options.Finalize == nil {
		return errors.New("missing FLAC finalizer")
	}
	select {
	case err := <-done:
		if err != nil {
			return err
		}
	case <-ctx.Done():
		return ctx.Err()
	case <-s.done:
		if err := s.Failure(); err != nil {
			return err
		}
		return errors.New("cast ended")
	}
	return s.ensure(gen)
}

func (s *CastSession) SetVolume(level *int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.volume = level
}

func (s *CastSession) Fail(err error) {
	s.cut(err)
}

func (s *CastSession) Abort() {
	s.cut(errors.New("aborted"))
}

func (s *CastSession) OnSenderClose() {
	s.cut(errors.New("connection closed"))
}

func (s *CastSession) waitFor(ctx context.Context, timeout time.Duration, timeoutText string, test func(Message) bool, beforeWait func() error) (Message, error) {
	s.mu.Lock()
	for i, message := range s.cached {
		if test(message) {
			s.cached = append(s.cached[:i], s.cached[i+1:]...)
			s.mu.Unlock()
			if beforeWait != nil {
				if err := beforeWait(); err != nil {
					return Message{}, err
				}
			}
			return message, nil
		}
	}
	item := &waiter{test: test, ch: make(chan Message, 1)}
	s.waiters = append(s.waiters, item)
	s.mu.Unlock()
	if beforeWait != nil {
		if err := beforeWait(); err != nil {
			s.removeWaiter(item)
			return Message{}, err
		}
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case message := <-item.ch:
		return message, nil
	case <-timer.C:
		s.removeWaiter(item)
		return Message{}, errors.New(timeoutText)
	case <-ctx.Done():
		s.removeWaiter(item)
		return Message{}, ctx.Err()
	case <-s.done:
		s.removeWaiter(item)
		if err := s.Failure(); err != nil {
			return Message{}, err
		}
		return Message{}, errors.New("cast ended")
	}
}

func (s *CastSession) removeWaiter(item *waiter) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, current := range s.waiters {
		if current == item {
			s.waiters = append(s.waiters[:i], s.waiters[i+1:]...)
			return
		}
	}
}

func (s *CastSession) ensure(gen int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state == StateDone || s.generation != gen {
		if s.failure != nil {
			return s.failure
		}
		return errors.New("cast ended")
	}
	return nil
}

func (s *CastSession) fail(gen int, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state == StateDone {
		return
	}
	if s.generation != gen && s.failure != nil {
		return
	}
	s.cutLocked(err)
}

func (s *CastSession) cut(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cutLocked(err)
}

func (s *CastSession) cutLocked(err error) {
	if s.state == StateDone {
		return
	}
	s.state = StateDone
	s.generation++
	if s.failure == nil {
		s.failure = err
	}
	s.waiters = nil
	select {
	case <-s.done:
	default:
		close(s.done)
	}
	s.peer.StopSending()
}

func isSessionMessage(message Message) bool {
	return message.Type == "answer" || message.Type == "active" || message.Type == "finished"
}

func newUUID() string {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		panic(err)
	}
	raw[6] = (raw[6] & 0x0f) | 0x40
	raw[8] = (raw[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", raw[0:4], raw[4:6], raw[6:8], raw[8:10], raw[10:16])
}
