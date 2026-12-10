//go:build nolibopusfile

package shared

import "slices"

func ClientCapabilities(codec CodecName, nack bool) Capabilities {
	switch codec {
	case CodecOpus:
		features := []string{"fec"}
		if nack {
			features = []string{"nack", "fec"}
		}
		return Capabilities{
			Codecs: []string{"opus"},
			Opus:   &OpusCapabilities{FrameSizes: []int{20, 10, 5}, Features: features},
		}
	case CodecFLAC:
		return Capabilities{Codecs: []string{"flac"}}
	default:
		return Capabilities{Codecs: []string{}}
	}
}

func HasCodec(caps Capabilities, codec CodecName) bool {
	return slices.Contains(caps.Codecs, string(codec))
}
