//go:build nolibopusfile

package shared

type CodecName string

const (
	CodecOpus CodecName = "opus"
	CodecFLAC CodecName = "flac"
)

type OpusCapabilities struct {
	FrameSizes []int    `json:"frameSizes,omitempty"`
	Profile    string   `json:"profile,omitempty"`
	Features   []string `json:"features"`
}

type Capabilities struct {
	Codecs []string          `json:"codecs"`
	Opus   *OpusCapabilities `json:"opus,omitempty"`
}

type SessionID struct {
	SessionID string
	OfferID   string
}

type Message struct {
	V               int
	Type            string
	Capabilities    Capabilities
	Token           string
	HasToken        bool
	MaxMessageBytes int
	SessionID       string
	OfferID         string
	Codec           CodecName
	Format          PcmFormat
	SDP             string
	LastSeq         *int
	LastTimestamp   *int
	BySessionID     string
	ByOfferID       string
	HasReplacement  bool
	Code            string
	Fatal           bool
	HasFatal        bool
	Text            string
	Profile         string
	Level           *int
	Seq             *int
	Revision        *int
	Ack             *int
	Lines           []string
	LineText        string
}

func IsCodec(value string) bool {
	return value == string(CodecOpus) || value == string(CodecFLAC)
}
