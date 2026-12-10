//go:build nolibopusfile

package main

import (
	"context"

	"io.github.radoslav/solocast/shared"
)

type ClientMedia interface {
	Codec() shared.CodecName
	Peer() shared.CastPeer
	SendPCM(ctx context.Context, frame []byte) error
	SkipDroppedFrames(count int)
	LastRTP() (seq int, timestamp int, ok bool)
	Finalize(ctx context.Context) error
	Close() error
}
