# OpusScript

JS bindings for libopus 1.5.2, ported with Emscripten. This local fork is based on OpusScript 0.1.1; exact source revisions are recorded in `SOURCES.json`.

----

## Usage

```js
var OpusScript = require("opusscript");

// 48kHz sampling rate, 20ms frame duration, stereo audio (2 channels)
var samplingRate = 48000;
var frameDuration = 20;
var channels = 2;

// Optimize encoding for audio. Available applications are VOIP, AUDIO, and RESTRICTED_LOWDELAY
var encoder = new OpusScript(samplingRate, channels, OpusScript.Application.AUDIO);

var frameSize = samplingRate * frameDuration / 1000;

// Get PCM data from somewhere and encode it into opus
var pcmData = new Buffer(pcmSource);
var encodedPacket = encoder.encode(pcmData, frameSize);

// Decode the opus packet back into PCM
var decodedPacket = encoder.decode(encodedPacket);

// Delete the encoder when finished with it (Emscripten does not automatically call C++ object destructors)
encoder.delete();
```

`decode(packet, frameSize)` optionally limits output capacity in samples per channel. Omitting it retains the original `decode(packet)` behavior.

## FEC and PLC

`hasFec(packet)` calls libopus `opus_packet_has_lbrr` without advancing decoder state. For a lost frame N-1, if packet N has LBRR, call `decodeFec(packetN, frameSize)` to recover N-1 and then `decode(packetN, frameSize)` to decode N. FEC and PLC frame sizes must be the exact missing duration and a multiple of 2.5 ms.

```js
if (encoder.hasFec(nextPacket)) {
  var recoveredPreviousFrame = encoder.decodeFec(nextPacket, frameSize);
}
var currentFrame = encoder.decode(nextPacket, frameSize);

// When no LBRR is available, conceal exactly one missing frame instead.
var concealedFrame = encoder.decodeLoss(frameSize);
```

Empty packets are rejected by `decode`, `decodeFec`, and `hasFec`; use `decodeLoss` explicitly for packet loss.

## Note: WASM

If your environment doesn't support WASM, you can try the JS-only module. Do note that the JS-only version barely has optimizations due to compiler/toolchain limitations, and should only be used as a last resort.

```js
var encoder = new OpusScript(samplingRate, channels, OpusScript.Application.AUDIO, {
  wasm: false
});
```

## Rebuilding artifacts

The checked-in WASM and JS fallback artifacts are sufficient at runtime; Emscripten is not needed by consumers or by the normal project build. To rebuild from the vendored sources, activate a project-local emsdk 3.1.45 installation in `.emsdk` (or set `EMSDK`) and run:

```sh
bash scripts/build.sh
```

The script uses out-of-tree CMake output in `.build`, builds both backends, and only then replaces `build/` artifacts. It does not install system packages or modify `node_modules`.

## Note: TypeScript

Since this module wasn't written for TypeScript, you need to use `import = require` syntax.

```ts
// Import using:
import OpusScript = require("opusscript");

// and NOT:
import OpusScript from "opusscript";
```
