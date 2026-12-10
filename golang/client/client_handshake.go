//go:build nolibopusfile

package main

import (
	"context"
	"errors"
	"sync"
	"time"
	"unicode/utf8"

	"io.github.radoslav/solocast/shared"
)

type ClientHandshake struct {
	codec        shared.CodecName
	nack         bool
	ready        bool
	failure      error
	mu           sync.Mutex
	lastVolume   *shared.Message
	lastRevision int
	readyCh      chan shared.Message
	errCh        chan error
}

func NewClientHandshake(codec shared.CodecName, nack bool) *ClientHandshake {
	return &ClientHandshake{
		codec:        codec,
		nack:         nack,
		lastRevision: -1,
		readyCh:      make(chan shared.Message, 1),
		errCh:        make(chan error, 1),
	}
}

func (h *ClientHandshake) Start(ctx context.Context, send func([]byte) error, token string) (shared.Message, error) {
	if token != "" && (!utf8.ValidString(token) || len(token) > 256) {
		return shared.Message{}, errors.New("invalid token")
	}
	raw, err := shared.EncodeHello(h.codec, h.nack, token)
	if err != nil {
		return shared.Message{}, err
	}
	if err := send(raw); err != nil {
		return shared.Message{}, err
	}
	timer := time.NewTimer(shared.HelloTimeout)
	defer timer.Stop()
	select {
	case msg := <-h.readyCh:
		if msg.MaxMessageBytes != shared.MaxMessageBytes {
			return shared.Message{}, shared.NewSignalError("invalid_message", "invalid ready message limit", true)
		}
		if !shared.HasCodec(msg.Capabilities, h.codec) {
			return shared.Message{}, shared.NewSignalError("unsupported_codec", "unsupported codec", true)
		}
		if h.codec == shared.CodecOpus {
			profile := ""
			if msg.Capabilities.Opus != nil {
				profile = msg.Capabilities.Opus.Profile
			}
			if !shared.IsLatencyProfileName(profile) {
				return shared.Message{}, shared.NewSignalError("invalid_message", "missing Opus profile in ready", true)
			}
		}
		return msg, nil
	case err := <-h.errCh:
		return shared.Message{}, err
	case <-timer.C:
		return shared.Message{}, errors.New("ready timeout")
	case <-ctx.Done():
		return shared.Message{}, ctx.Err()
	}
}

func (h *ClientHandshake) OnMessage(message shared.Message) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.failure != nil {
		return false
	}
	if !h.ready {
		if message.Type == "error" {
			text := message.Text
			if text == "" {
				text = message.Code
			}
			sig := shared.NewSignalError(message.Code, text, message.Fatal)
			sig.Profile = message.Profile
			h.failLocked(sig)
			return true
		}
		if message.Type == "ready" {
			h.ready = true
			select {
			case h.readyCh <- message:
			default:
				h.failLocked(errors.New("duplicate ready"))
			}
			return true
		}
		h.failLocked(errors.New("message before ready"))
		return true
	}
	if message.Type == "ready" {
		h.failLocked(errors.New("duplicate ready"))
		return true
	}
	if (message.Type == "volume" || message.Type == "snapshot") && message.Level != nil && message.Revision != nil {
		revision := *message.Revision
		if h.lastVolume == nil || revision > h.lastRevision {
			level := *message.Level
			volume := shared.Message{V: message.V, Type: message.Type, Level: &level, Revision: &revision}
			if message.Ack != nil {
				ack := *message.Ack
				volume.Ack = &ack
			}
			h.lastVolume = &volume
			h.lastRevision = revision
		}
	}
	return false
}

func (h *ClientHandshake) LastVolume() (shared.Message, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.lastVolume == nil {
		return shared.Message{}, false
	}
	volume := *h.lastVolume
	level := *volume.Level
	revision := *volume.Revision
	volume.Level = &level
	volume.Revision = &revision
	if volume.Ack != nil {
		ack := *volume.Ack
		volume.Ack = &ack
	}
	return volume, true
}

func (h *ClientHandshake) Fail(err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.failLocked(err)
}

func (h *ClientHandshake) failLocked(err error) {
	if h.failure != nil {
		return
	}
	h.failure = err
	select {
	case h.errCh <- err:
	default:
	}
}
