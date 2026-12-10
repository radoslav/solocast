#include <emscripten/bind.h>

#include "../opus-native/include/opus.h"

#define MAX_PACKET_SIZE 1276 * 3
#define MAX_FRAME_SIZE 48000 * 120 / 1000

using namespace emscripten;

class OpusScriptHandler {
    private:
        int channels;

        OpusEncoder* encoder;
        OpusDecoder* decoder;

        opus_int16* out_pcm;
    public:
        OpusScriptHandler(opus_int32 sampling_rate, int channels, int application):
            channels(channels) {

            out_pcm = new opus_int16[MAX_FRAME_SIZE * channels];

            int encoder_error;
            encoder = opus_encoder_create(sampling_rate, channels, application, &encoder_error);
            if(encoder_error < 0) {
                delete[] out_pcm;
                throw encoder_error;
            }

            int decoder_error;
            decoder = opus_decoder_create(sampling_rate, channels, &decoder_error);
            if(decoder_error < 0) {
                opus_encoder_destroy(encoder);
                delete[] out_pcm;
                throw decoder_error;
            }
        }

        ~OpusScriptHandler() {
            opus_encoder_destroy(encoder);
            opus_decoder_destroy(decoder);
            delete[] out_pcm;
        }

        int _encode(int input_buffer, int bytes, int output_buffer, int frame_size) {
            if(frame_size <= 0 || frame_size > MAX_FRAME_SIZE || bytes != frame_size * channels * 2) {
                return OPUS_BAD_ARG;
            }

            opus_int16* input = reinterpret_cast<opus_int16*>(input_buffer);
            const unsigned char* input_bytes = reinterpret_cast<const unsigned char*>(input_buffer);
            unsigned char* output = reinterpret_cast<unsigned char*>(output_buffer);

            for(int i = 0; i < bytes / 2; i++) {
                input[i] = static_cast<opus_int16>(input_bytes[2 * i] | (input_bytes[2 * i + 1] << 8));
            }

            return opus_encode(encoder, input, frame_size, output, MAX_PACKET_SIZE);
        }

        int _decode(int input_buffer, int bytes, int output_buffer, int frame_size, int decode_fec) {
            if(frame_size <= 0 || frame_size > MAX_FRAME_SIZE || bytes < 0 || bytes > MAX_PACKET_SIZE) {
                return OPUS_BAD_ARG;
            }

            const unsigned char* input = input_buffer == 0 ? NULL : reinterpret_cast<const unsigned char*>(input_buffer);
            unsigned char* pcm = reinterpret_cast<unsigned char*>(output_buffer);

            int len = opus_decode(decoder, input, bytes, out_pcm, frame_size, decode_fec);
            if(len < 0) {
                return len;
            }

            for(int i = 0; i < len * channels; i++) {
                pcm[2 * i] = out_pcm[i] & 0xFF;
                pcm[2 * i + 1] = (out_pcm[i] >> 8) & 0xFF;
            }

            return len;
        }

        int _has_fec(int input_buffer, int bytes) {
            if(input_buffer == 0 || bytes <= 0 || bytes > MAX_PACKET_SIZE) {
                return OPUS_BAD_ARG;
            }

            const unsigned char* input = reinterpret_cast<const unsigned char*>(input_buffer);
            return opus_packet_has_lbrr(input, bytes);
        }

        int _encoder_ctl(int ctl, int arg) {
            return opus_encoder_ctl(encoder, ctl, arg);
        }

        int _decoder_ctl(int ctl, int arg) {
            return opus_decoder_ctl(decoder, ctl, arg);
        }

        static void destroy_handler(OpusScriptHandler *handler) {
            delete handler;
        }
};

EMSCRIPTEN_BINDINGS(OpusScriptHandler) {
    class_<OpusScriptHandler>("OpusScriptHandler")
        .constructor<opus_int32, int, int>()
        .function("_encode", &OpusScriptHandler::_encode)
        .function("_decode", &OpusScriptHandler::_decode)
        .function("_has_fec", &OpusScriptHandler::_has_fec)
        .function("_encoder_ctl", &OpusScriptHandler::_encoder_ctl)
        .function("_decoder_ctl", &OpusScriptHandler::_decoder_ctl)
        .class_function("destroy_handler", &OpusScriptHandler::destroy_handler, allow_raw_pointers());
}
