//go:build nolibopusfile

package shared

import "time"

const (
	SampleRate          = 48000
	FrameChannels       = 2
	BitsPerSample       = 16
	FrameSamples        = 960
	FrameMS             = 20
	BytesPerSampleFrame = 4
	FrameBytes          = FrameSamples * BytesPerSampleFrame
	OpusBitrate         = 128000
	OpusFmtp            = "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000"
	MaxVolume           = 150
	MaxSafeInt          = 1<<53 - 1
	MaxMessageBytes     = 65536
	MaxErrorText        = 512
	MaxSeq              = 65535
	MaxTimestamp        = 4294967295
	DefaultHost         = "127.0.0.1"
	DefaultPort         = 47000
	HelloTimeout        = 5 * time.Second
	ConnectTimeout      = 10 * time.Second
	FinishTimeout       = 10 * time.Second
	EOSHold             = 200 * time.Millisecond
	FlacBlockSamples    = 4096
	FlacHeaderBytes     = 24
	FlacMaxMessageBytes = MaxMessageBytes
	FlacMaxPayloadBytes = FlacMaxMessageBytes - FlacHeaderBytes
	FlacHighWatermark   = 1024 * 1024
	FlacLowWatermark    = 256 * 1024
	FlacLiveCongestion  = 2 * time.Second
	FlacCompression     = 5
	FlacChannelLabel    = "solocast.media"
	FlacChannelProtocol = "solocast.flac.1"
	LivePCMQueueFrames  = 10
)

func LiveQueueFrames(frameMs int) int {
	if frameMs <= 0 {
		frameMs = FrameMS
	}
	n := 200 / frameMs
	if n < LivePCMQueueFrames {
		return LivePCMQueueFrames
	}
	return n
}

type PcmFormat struct {
	SampleRate    int `json:"sampleRate"`
	Channels      int `json:"channels"`
	BitsPerSample int `json:"bitsPerSample"`
}

func PCMFormat() PcmFormat {
	return PcmFormat{SampleRate: SampleRate, Channels: FrameChannels, BitsPerSample: BitsPerSample}
}
