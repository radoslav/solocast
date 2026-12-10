//go:build nolibopusfile

package shared

import (
	"encoding/binary"
	"errors"
)

const (
	FlacMagic     = "SCF1"
	FlacTypeInit  = 1
	FlacTypeAudio = 2
	FlacTypeEnd   = 3
)

type FlacFrame struct {
	Type        string
	SampleIndex uint64
	SampleCount uint32
	Payload     []byte
}

func EncodeFlacFrame(frame FlacFrame) ([]byte, error) {
	if err := ValidateFlacFrame(frame); err != nil {
		return nil, err
	}
	out := make([]byte, FlacHeaderBytes+len(frame.Payload))
	copy(out[:4], FlacMagic)
	switch frame.Type {
	case "init":
		out[4] = FlacTypeInit
	case "audio":
		out[4] = FlacTypeAudio
	case "end":
		out[4] = FlacTypeEnd
	}
	binary.LittleEndian.PutUint64(out[8:16], frame.SampleIndex)
	binary.LittleEndian.PutUint32(out[16:20], frame.SampleCount)
	binary.LittleEndian.PutUint32(out[20:24], uint32(len(frame.Payload)))
	copy(out[FlacHeaderBytes:], frame.Payload)
	return out, nil
}

func DecodeFlacFrame(raw []byte) (FlacFrame, error) {
	if len(raw) < FlacHeaderBytes {
		return FlacFrame{}, errors.New("invalid FLAC message length")
	}
	if len(raw) > FlacMaxMessageBytes {
		return FlacFrame{}, errors.New("FLAC message too large")
	}
	if string(raw[:4]) != FlacMagic {
		return FlacFrame{}, errors.New("invalid FLAC magic/version")
	}
	if raw[5] != 0 || binary.LittleEndian.Uint16(raw[6:8]) != 0 {
		return FlacFrame{}, errors.New("invalid FLAC reserved field")
	}
	payloadLen := binary.LittleEndian.Uint32(raw[20:24])
	if int(payloadLen) != len(raw)-FlacHeaderBytes {
		return FlacFrame{}, errors.New("invalid FLAC payload length")
	}
	frame := FlacFrame{
		SampleIndex: binary.LittleEndian.Uint64(raw[8:16]),
		SampleCount: binary.LittleEndian.Uint32(raw[16:20]),
		Payload:     append([]byte(nil), raw[FlacHeaderBytes:]...),
	}
	switch raw[4] {
	case FlacTypeInit:
		frame.Type = "init"
	case FlacTypeAudio:
		frame.Type = "audio"
	case FlacTypeEnd:
		frame.Type = "end"
	default:
		return FlacFrame{}, errors.New("invalid FLAC frame type")
	}
	if err := ValidateFlacFrame(frame); err != nil {
		return FlacFrame{}, err
	}
	return frame, nil
}

func ValidateFlacFrame(frame FlacFrame) error {
	if FlacHeaderBytes+len(frame.Payload) > FlacMaxMessageBytes {
		return errors.New("FLAC message too large")
	}
	switch frame.Type {
	case "init":
		if frame.SampleIndex != 0 || frame.SampleCount != 0 || len(frame.Payload) == 0 {
			return errors.New("invalid FLAC init frame")
		}
	case "audio":
		if frame.SampleCount < 1 || frame.SampleCount > FlacBlockSamples || len(frame.Payload) == 0 {
			return errors.New("invalid FLAC audio frame")
		}
	case "end":
		if frame.SampleCount != 0 || len(frame.Payload) != 0 {
			return errors.New("invalid FLAC end frame")
		}
	default:
		return errors.New("invalid FLAC frame type")
	}
	return nil
}

func ValidateNativeFlacInit(payload []byte) error {
	if len(payload) < 42 || string(payload[:4]) != "fLaC" {
		return errors.New("FLAC init payload must start with native fLaC and STREAMINFO")
	}
	offset := 4
	blockIndex := 0
	for {
		if offset+4 > len(payload) {
			return errors.New("Truncated FLAC metadata header")
		}
		header := payload[offset]
		typ := header & 0x7f
		length := int(payload[offset+1])<<16 | int(payload[offset+2])<<8 | int(payload[offset+3])
		dataOffset := offset + 4
		end := dataOffset + length
		if end > len(payload) {
			return errors.New("Truncated FLAC metadata block")
		}
		if blockIndex == 0 {
			if typ != 0 || length != 34 {
				return errors.New("First FLAC metadata block must be STREAMINFO")
			}
			if err := validateStreamInfo(payload, dataOffset); err != nil {
				return err
			}
		} else if typ == 0 {
			return errors.New("FLAC contains a duplicate STREAMINFO block")
		}
		offset = end
		blockIndex++
		if header&0x80 != 0 {
			break
		}
	}
	if offset != len(payload) {
		return errors.New("FLAC init payload has trailing bytes")
	}
	return nil
}

func validateStreamInfo(payload []byte, offset int) error {
	packed := offset + 10
	sampleRate := int(payload[packed])<<12 | int(payload[packed+1])<<4 | int(payload[packed+2]>>4)
	channels := int((payload[packed+2]&0x0e)>>1) + 1
	bits := int(((payload[packed+2]&1)<<4)|(payload[packed+3]>>4)) + 1
	if sampleRate != SampleRate || channels != FrameChannels || bits != BitsPerSample {
		return errors.New("FLAC STREAMINFO must specify 48000 Hz, 2 channels, and 16 bits per sample")
	}
	return nil
}
