//go:build nolibopusfile

package shared

/*
#cgo pkg-config: flac
#include <FLAC/stream_encoder.h>
#include <stdint.h>

extern FLAC__StreamEncoderWriteStatus solocastFlacWrite(const FLAC__StreamEncoder *encoder, const FLAC__byte buffer[], size_t bytes, unsigned samples, unsigned current_frame, void *client_data);

static FLAC__StreamEncoderInitStatus solocastInitStream(FLAC__StreamEncoder *encoder, uintptr_t handle) {
	return FLAC__stream_encoder_init_stream(encoder, solocastFlacWrite, NULL, NULL, NULL, (void *)handle);
}
*/
import "C"

func initFlacStream(encoder *C.FLAC__StreamEncoder, handle uintptr) C.FLAC__StreamEncoderInitStatus {
	return C.solocastInitStream(encoder, C.uintptr_t(handle))
}
