//go:build nolibopusfile

package shared

/*
#cgo pkg-config: flac
#include <FLAC/stream_encoder.h>
#include <stdlib.h>
*/
import "C"
import (
	"encoding/binary"
	"fmt"
	"sync"
	"unsafe"
)

type FlacEncoder struct {
	id        *C.FLAC__StreamEncoder
	handle    uintptr
	mu        sync.Mutex
	closed    bool
	finished  bool
	initDone  bool
	failure   error
	callback  error
	initParts [][]byte
	init      []byte
	output    *[]FlacFrame
	submitted uint64
	emitted   uint64
	frame     int
}

var (
	flacMu   sync.Mutex
	flacNext uintptr = 1
	flacEnc          = map[uintptr]*FlacEncoder{}
)

func NewFlacEncoder() (*FlacEncoder, error) {
	enc := &FlacEncoder{}
	raw := C.FLAC__stream_encoder_new()
	if raw == nil {
		return nil, fmt.Errorf("libFLAC encoder creation failed")
	}
	enc.id = raw
	if C.FLAC__stream_encoder_set_verify(raw, 0) == 0 ||
		C.FLAC__stream_encoder_set_compression_level(raw, C.uint(FlacCompression)) == 0 ||
		C.FLAC__stream_encoder_set_channels(raw, C.uint(FrameChannels)) == 0 ||
		C.FLAC__stream_encoder_set_bits_per_sample(raw, C.uint(BitsPerSample)) == 0 ||
		C.FLAC__stream_encoder_set_sample_rate(raw, C.uint(SampleRate)) == 0 ||
		C.FLAC__stream_encoder_set_blocksize(raw, C.uint(FlacBlockSamples)) == 0 ||
		C.FLAC__stream_encoder_set_total_samples_estimate(raw, 0) == 0 {
		C.FLAC__stream_encoder_delete(raw)
		return nil, fmt.Errorf("libFLAC encoder configuration failed")
	}
	flacMu.Lock()
	enc.handle = flacNext
	flacNext++
	flacEnc[enc.handle] = enc
	flacMu.Unlock()
	status := initFlacStream(raw, enc.handle)
	if enc.callback != nil || status != C.FLAC__STREAM_ENCODER_INIT_STATUS_OK {
		enc.Close()
		if enc.callback != nil {
			return nil, enc.callback
		}
		return nil, fmt.Errorf("libFLAC encoder initialization failed: %d", int(status))
	}
	payload := concat(enc.initParts)
	if err := ValidateNativeFlacInit(payload); err != nil {
		enc.Close()
		return nil, err
	}
	enc.init = payload
	enc.initParts = nil
	enc.initDone = true
	return enc, nil
}

func (e *FlacEncoder) Init() FlacFrame {
	return FlacFrame{Type: "init", Payload: append([]byte(nil), e.init...)}
}

func (e *FlacEncoder) SampleIndex() uint64 {
	return e.emitted
}

func (e *FlacEncoder) Encode(pcm []byte) ([]FlacFrame, error) {
	if err := e.assertOpen(); err != nil {
		return nil, err
	}
	if len(pcm)%BytesPerSampleFrame != 0 {
		return nil, fmt.Errorf("PCM byte length must be a multiple of 4 (s16le stereo)")
	}
	sampleCount := len(pcm) / BytesPerSampleFrame
	if sampleCount == 0 {
		return nil, nil
	}
	samples := C.malloc(C.size_t(sampleCount*FrameChannels) * C.size_t(unsafe.Sizeof(C.FLAC__int32(0))))
	defer C.free(samples)
	dst := unsafe.Slice((*C.FLAC__int32)(samples), sampleCount*FrameChannels)
	for i := 0; i < sampleCount*FrameChannels; i++ {
		dst[i] = C.FLAC__int32(int16(binary.LittleEndian.Uint16(pcm[i*2 : i*2+2])))
	}
	output := []FlacFrame{}
	e.mu.Lock()
	e.output = &output
	e.callback = nil
	e.submitted += uint64(sampleCount)
	e.mu.Unlock()
	ok := C.FLAC__stream_encoder_process_interleaved(e.id, (*C.FLAC__int32)(samples), C.uint(sampleCount))
	e.mu.Lock()
	err := e.callback
	e.output = nil
	e.mu.Unlock()
	if err != nil {
		e.failure = err
		return nil, err
	}
	if ok == 0 {
		err = fmt.Errorf("libFLAC encoding failed")
		e.failure = err
		return nil, err
	}
	return output, nil
}

func (e *FlacEncoder) Finish() ([]FlacFrame, error) {
	if err := e.assertOpen(); err != nil {
		return nil, err
	}
	output := []FlacFrame{}
	e.mu.Lock()
	e.output = &output
	e.callback = nil
	e.mu.Unlock()
	ok := C.FLAC__stream_encoder_finish(e.id)
	e.mu.Lock()
	err := e.callback
	e.output = nil
	emitted, submitted := e.emitted, e.submitted
	e.mu.Unlock()
	if err != nil {
		e.failure = err
		return nil, err
	}
	if ok == 0 {
		err = fmt.Errorf("libFLAC encoder finish failed")
		e.failure = err
		return nil, err
	}
	if emitted != submitted {
		err = fmt.Errorf("libFLAC lost PCM samples: submitted %d, emitted %d", submitted, emitted)
		e.failure = err
		return nil, err
	}
	e.finished = true
	return output, nil
}

func (e *FlacEncoder) Close() {
	if e == nil || e.closed {
		return
	}
	e.closed = true
	flacMu.Lock()
	delete(flacEnc, e.handle)
	flacMu.Unlock()
	if e.id != nil {
		C.FLAC__stream_encoder_delete(e.id)
		e.id = nil
	}
}

func (e *FlacEncoder) assertOpen() error {
	if e.closed {
		return fmt.Errorf("FLAC encoder is closed")
	}
	if e.finished {
		return fmt.Errorf("FLAC encoder is already finished")
	}
	if e.failure != nil {
		return e.failure
	}
	return nil
}

func (e *FlacEncoder) onWrite(payload []byte, samples, currentFrame int) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return fmt.Errorf("FLAC encoder is closed")
	}
	if samples == 0 {
		if e.initDone {
			return fmt.Errorf("Unexpected FLAC metadata after encoding started")
		}
		e.initParts = append(e.initParts, append([]byte(nil), payload...))
		return nil
	}
	if !e.initDone || e.output == nil {
		return fmt.Errorf("FLAC audio callback is not active")
	}
	if samples < 1 || samples > FlacBlockSamples {
		return fmt.Errorf("Invalid libFLAC encoder sample count: %d", samples)
	}
	if currentFrame != e.frame {
		return fmt.Errorf("Unexpected libFLAC frame number: %d, expected %d", currentFrame, e.frame)
	}
	*e.output = append(*e.output, FlacFrame{
		Type: "audio", SampleIndex: e.emitted, SampleCount: uint32(samples), Payload: append([]byte(nil), payload...),
	})
	e.emitted += uint64(samples)
	e.frame++
	return nil
}

func concat(parts [][]byte) []byte {
	n := 0
	for _, part := range parts {
		n += len(part)
	}
	out := make([]byte, 0, n)
	for _, part := range parts {
		out = append(out, part...)
	}
	return out
}

//export solocastFlacWrite
func solocastFlacWrite(_ *C.FLAC__StreamEncoder, buffer *C.FLAC__byte, bytes C.size_t, samples C.uint, currentFrame C.uint, clientData unsafe.Pointer) C.FLAC__StreamEncoderWriteStatus {
	handle := uintptr(clientData)
	flacMu.Lock()
	enc := flacEnc[handle]
	flacMu.Unlock()
	if enc == nil {
		return C.FLAC__STREAM_ENCODER_WRITE_STATUS_FATAL_ERROR
	}
	payload := C.GoBytes(unsafe.Pointer(buffer), C.int(bytes))
	if err := enc.onWrite(payload, int(samples), int(currentFrame)); err != nil {
		enc.mu.Lock()
		enc.callback = err
		enc.mu.Unlock()
		return C.FLAC__STREAM_ENCODER_WRITE_STATUS_FATAL_ERROR
	}
	return C.FLAC__STREAM_ENCODER_WRITE_STATUS_OK
}
