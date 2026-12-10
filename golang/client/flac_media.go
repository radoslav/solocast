//go:build nolibopusfile

package main

import (
	"context"
	"fmt"

	"io.github.radoslav/solocast/shared"
)

type FlacMedia struct {
	peer     *shared.Peer
	encoder  *shared.FlacEncoder
	source   *pcmSource
	writer   *shared.DataChannelWriter
	inited   bool
	closed   bool
	closeErr error
}

func NewFlacMedia(source *pcmSource, live bool) (*FlacMedia, error) {
	peer, _, err := shared.NewDataPeer(live)
	if err != nil {
		return nil, err
	}
	enc, err := shared.NewFlacEncoder()
	if err != nil {
		_ = peer.Close()
		return nil, err
	}
	media := &FlacMedia{peer: peer, encoder: enc, source: source, writer: peer.Writer()}
	peer.SetStop(source.Stop)
	return media, nil
}

func (m *FlacMedia) Codec() shared.CodecName { return shared.CodecFLAC }

func (m *FlacMedia) Peer() shared.CastPeer { return m.peer }

func (m *FlacMedia) SendPCM(ctx context.Context, frame []byte) error {
	if m.closed {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := m.init(ctx); err != nil {
		return err
	}
	blocks, err := m.encoder.Encode(frame)
	if err != nil {
		return err
	}
	for _, block := range blocks {
		if err := m.writer.Send(ctx, block); err != nil {
			return err
		}
	}
	return nil
}

func (m *FlacMedia) SkipDroppedFrames(int) {}

func (m *FlacMedia) LastRTP() (int, int, bool) { return 0, 0, false }

func (m *FlacMedia) Finalize(ctx context.Context) error {
	if err := m.init(ctx); err != nil {
		return err
	}
	blocks, err := m.encoder.Finish()
	if err != nil {
		return err
	}
	for _, block := range blocks {
		if err := m.writer.Send(ctx, block); err != nil {
			return err
		}
	}
	return m.writer.Finish(ctx, m.encoder.SampleIndex())
}

func (m *FlacMedia) Close() error {
	if m.closed {
		return m.closeErr
	}
	m.closed = true
	if m.writer != nil {
		m.writer.Abort()
	}
	if m.encoder != nil {
		m.encoder.Close()
	}
	m.closeErr = m.peer.Close()
	return m.closeErr
}

func (m *FlacMedia) init(ctx context.Context) error {
	if m.inited {
		return nil
	}
	m.inited = true
	if err := m.writer.Send(ctx, m.encoder.Init()); err != nil {
		return fmt.Errorf("FLAC init: %w", err)
	}
	return nil
}
