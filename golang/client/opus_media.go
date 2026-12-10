//go:build nolibopusfile

package main

import (
	"context"
	"fmt"

	"github.com/hraban/opus"

	"io.github.radoslav/solocast/shared"
)

type OpusMedia struct {
	peer         *shared.Peer
	encoder      *opus.Encoder
	source       *pcmSource
	frames       int
	closed       bool
	frameBytes   int
	frameSamples int
	samples      []int16
	packet       []byte
	pad          []byte
}

func NewOpusMedia(source *pcmSource, profile shared.LatencyProfile) (*OpusMedia, error) {
	peer, err := shared.NewAudioPeer(profile.Name)
	if err != nil {
		return nil, err
	}
	enc, err := shared.NewOpusEncoder(profile.FrameMs)
	if err != nil {
		_ = peer.Close()
		return nil, err
	}
	media := &OpusMedia{
		peer: peer, encoder: enc, source: source,
		frameBytes:   profile.FrameSamples * shared.BytesPerSampleFrame,
		frameSamples: profile.FrameSamples,
		samples:      make([]int16, profile.FrameSamples*shared.FrameChannels),
		packet:       make([]byte, 4000),
	}
	peer.SetStop(source.Stop)
	return media, nil
}

func (m *OpusMedia) Codec() shared.CodecName { return shared.CodecOpus }

func (m *OpusMedia) Peer() shared.CastPeer { return m.peer }

func (m *OpusMedia) SendPCM(ctx context.Context, frame []byte) error {
	if m.closed || ctx.Err() != nil {
		return ctx.Err()
	}
	if len(frame) > m.frameBytes || len(frame)%shared.BytesPerSampleFrame != 0 {
		return fmt.Errorf("Opus PCM input must be at most %d bytes and a multiple of 4", m.frameBytes)
	}
	pcm := frame
	if len(frame) != m.frameBytes {
		if cap(m.pad) < m.frameBytes {
			m.pad = make([]byte, m.frameBytes)
		}
		pcm = m.pad[:m.frameBytes]
		clear(pcm)
		copy(pcm, frame)
	}
	samples := m.samples[:len(pcm)/2]
	for i := range samples {
		samples[i] = int16(pcm[i*2]) | int16(pcm[i*2+1])<<8
	}
	n, err := m.encoder.Encode(samples, m.packet)
	if err != nil {
		return err
	}
	if err := m.peer.WriteOpus(m.packet[:n]); err != nil {
		return err
	}
	m.frames++
	return nil
}

func (m *OpusMedia) SkipDroppedFrames(count int) {
	if count <= 0 || m.closed {
		return
	}
	m.frames += count
	m.peer.SkipTimestamp(uint32(count) * uint32(m.frameSamples))
}

func (m *OpusMedia) LastRTP() (int, int, bool) { return m.peer.LastRTP() }

func (m *OpusMedia) Finalize(context.Context) error { return nil }

func (m *OpusMedia) Close() error {
	if m.closed {
		return nil
	}
	m.closed = true
	return m.peer.Close()
}
