//go:build nolibopusfile

package shared

import (
	"bytes"
	"encoding/json"
	"unicode/utf8"
)

type LineBuffer struct {
	chunks   [][]byte
	buffered int
	finished bool
}

func (b *LineBuffer) Push(chunk []byte) ([]string, error) {
	if b.finished {
		return nil, NewSignalError("invalid_message", "line buffer is closed", true)
	}
	if len(chunk) == 0 {
		return nil, nil
	}
	b.chunks = append(b.chunks, append([]byte(nil), chunk...))
	b.buffered += len(chunk)
	lines, err := b.take(false)
	if err != nil {
		return nil, err
	}
	trailingCR := false
	if b.buffered > 0 {
		last := b.chunks[len(b.chunks)-1]
		trailingCR = b.buffered == MaxMessageBytes+1 && len(last) > 0 && last[len(last)-1] == '\r'
	}
	if b.buffered > MaxMessageBytes && !trailingCR {
		return nil, NewSignalError("invalid_message", "message too large", true)
	}
	return lines, nil
}

func (b *LineBuffer) Finish() ([]string, error) {
	if b.finished {
		return nil, nil
	}
	b.finished = true
	return b.take(true)
}

func (b *LineBuffer) take(flush bool) ([]string, error) {
	raw := bytes.Join(b.chunks, nil)
	var lines []string
	for {
		index := bytes.IndexByte(raw, '\n')
		if index < 0 {
			break
		}
		line, err := normalizeLine(raw[:index])
		if err != nil {
			return nil, err
		}
		if line != "" {
			lines = append(lines, line)
		}
		raw = raw[index+1:]
	}
	if flush && len(raw) > 0 {
		line, err := normalizeLine(raw)
		if err != nil {
			return nil, err
		}
		if line != "" {
			lines = append(lines, line)
		}
		raw = nil
	}
	if len(raw) == 0 {
		b.chunks = nil
	} else {
		b.chunks = [][]byte{append([]byte(nil), raw...)}
	}
	b.buffered = len(raw)
	return lines, nil
}

func normalizeLine(raw []byte) (string, error) {
	if len(raw) > 0 && raw[len(raw)-1] == '\r' {
		raw = raw[:len(raw)-1]
	}
	if len(raw) > MaxMessageBytes {
		return "", NewSignalError("invalid_message", "message too large", true)
	}
	if len(raw) == 0 {
		return "", nil
	}
	if !utf8.Valid(raw) {
		return "", NewSignalError("invalid_message", "invalid message", true)
	}
	return string(raw), nil
}

func Encode(message any) ([]byte, error) {
	raw, err := json.Marshal(message)
	if err != nil {
		return nil, err
	}
	if len(raw) > MaxMessageBytes {
		return nil, NewSignalError("invalid_message", "message too large", true)
	}
	return append(raw, '\n'), nil
}

type helloWire struct {
	V            int          `json:"v"`
	Type         string       `json:"type"`
	Capabilities Capabilities `json:"capabilities"`
	Token        string       `json:"token,omitempty"`
}

func EncodeHello(codec CodecName, nack bool, token string) ([]byte, error) {
	msg := helloWire{V: 1, Type: "hello", Capabilities: ClientCapabilities(codec, nack)}
	if token != "" {
		msg.Token = token
	}
	return Encode(msg)
}

type volumeWire struct {
	V     int    `json:"v"`
	Type  string `json:"type"`
	Level int    `json:"level"`
	Seq   int    `json:"seq"`
}

func EncodeVolume(level, seq int) ([]byte, error) {
	if level < 0 || level > MaxVolume || seq < 1 || seq > MaxSafeInt {
		return nil, NewSignalError("invalid_volume", "invalid volume", false)
	}
	return Encode(volumeWire{V: 1, Type: "volume", Level: level, Seq: seq})
}

type opusSelectionWire struct {
	Profile string `json:"profile"`
}

type offerWire struct {
	V         int                `json:"v"`
	Type      string             `json:"type"`
	SessionID string             `json:"sessionId"`
	OfferID   string             `json:"offerId"`
	Codec     CodecName          `json:"codec"`
	Format    PcmFormat          `json:"format"`
	Opus      *opusSelectionWire `json:"opus,omitempty"`
	SDP       string             `json:"sdp"`
}

func EncodeOffer(id SessionID, codec CodecName, sdp string, opusProfile string) ([]byte, error) {
	msg := offerWire{
		V: 1, Type: "offer", SessionID: id.SessionID, OfferID: id.OfferID,
		Codec: codec, Format: PCMFormat(), SDP: sdp,
	}
	if codec == CodecOpus {
		msg.Opus = &opusSelectionWire{Profile: opusProfile}
	}
	return Encode(msg)
}

type eosWire struct {
	V             int    `json:"v"`
	Type          string `json:"type"`
	SessionID     string `json:"sessionId"`
	OfferID       string `json:"offerId"`
	LastSeq       *int   `json:"lastSeq,omitempty"`
	LastTimestamp *int   `json:"lastTimestamp,omitempty"`
}

func EncodeEos(id SessionID, lastSeq, lastTimestamp *int) ([]byte, error) {
	return Encode(eosWire{
		V: 1, Type: "eos", SessionID: id.SessionID, OfferID: id.OfferID,
		LastSeq: lastSeq, LastTimestamp: lastTimestamp,
	})
}
