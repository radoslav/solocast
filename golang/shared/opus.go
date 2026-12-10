//go:build nolibopusfile

package shared

import (
	"fmt"

	"github.com/hraban/opus"
)

func NewOpusEncoder(frameMs int) (*opus.Encoder, error) {
	enc, err := opus.NewEncoder(SampleRate, FrameChannels, opus.AppAudio)
	if err != nil {
		return nil, err
	}
	settings := []struct {
		name string
		set  func() error
	}{
		{"bitrate", func() error { return enc.SetBitrate(OpusBitrate) }},
		{"complexity", func() error { return enc.SetComplexity(10) }},
		{"max bandwidth", func() error { return enc.SetMaxBandwidth(opus.Fullband) }},
		{"dtx", func() error { return enc.SetDTX(false) }},
		{"in-band fec", func() error { return enc.SetInBandFEC(frameMs != 5) }},
		{"packet loss", func() error { return enc.SetPacketLossPerc(10) }},
	}
	for _, setting := range settings {
		if err := setting.set(); err != nil {
			return nil, fmt.Errorf("opus %s: %w", setting.name, err)
		}
	}
	return enc, nil
}
