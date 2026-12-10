"use strict";

let opusscript_native_nasm = null;
let opusscript_native_wasm = null;

var OpusApplication = {
    VOIP: 2048,
    AUDIO: 2049,
    RESTRICTED_LOWDELAY: 2051
};
var OpusError = {
    "0": "OK",
    "-1": "Bad argument",
    "-2": "Buffer too small",
    "-3": "Internal error",
    "-4": "Invalid packet",
    "-5": "Unimplemented",
    "-6": "Invalid state",
    "-7": "Memory allocation fail"
};
var VALID_SAMPLING_RATES = [8000, 12000, 16000, 24000, 48000];
var MAX_FRAME_SIZE = 48000 * 120 / 1000;
var MAX_PACKET_SIZE = 1276 * 3;

function OpusScript(samplingRate, channels, application, options) {
    if(!~VALID_SAMPLING_RATES.indexOf(samplingRate)) {
        throw new RangeError(`${samplingRate} is an invalid sampling rate.`);
    }
    this.options = Object.assign({
        wasm: true
    }, options);

    this.samplingRate = samplingRate;
    this.channels = channels || 1;
    this.application = application || OpusApplication.AUDIO;
    this.maxFrameSize = samplingRate * 120 / 1000;

    let opusscript_native = null;
    if(this.options.wasm) {
        if(!opusscript_native_wasm) {
            opusscript_native_wasm = require("./build/opusscript_native_wasm.js")();
        }
        opusscript_native = opusscript_native_wasm;
    } else {
        if(!opusscript_native_nasm) {
            opusscript_native_nasm = require("./build/opusscript_native_nasm.js")();
        }
        opusscript_native = opusscript_native_nasm;
    }
    this.handler = new opusscript_native.OpusScriptHandler(this.samplingRate, this.channels, this.application);

    this.inPCMLength = MAX_FRAME_SIZE * this.channels * 2;
    this.inPCMPointer = opusscript_native._malloc(this.inPCMLength);
    this.inPCM = opusscript_native.HEAPU8.subarray(this.inPCMPointer, this.inPCMPointer + this.inPCMLength);

    this.inOpusPointer = opusscript_native._malloc(MAX_PACKET_SIZE);
    this.inOpus = opusscript_native.HEAPU8.subarray(this.inOpusPointer, this.inOpusPointer + MAX_PACKET_SIZE);

    this.outOpusPointer = opusscript_native._malloc(MAX_PACKET_SIZE);
    this.outOpus = opusscript_native.HEAPU8.subarray(this.outOpusPointer, this.outOpusPointer + MAX_PACKET_SIZE);

    this.outPCMLength = MAX_FRAME_SIZE * this.channels * 2;
    this.outPCMPointer = opusscript_native._malloc(this.outPCMLength);
    this.outPCM = opusscript_native.HEAPU8.subarray(this.outPCMPointer, this.outPCMPointer + this.outPCMLength);
};

OpusScript.prototype.encode = function encode(buffer, frameSize) {
    this.inPCM.set(buffer);

    var len = this.handler._encode(this.inPCMPointer, buffer.length, this.outOpusPointer, frameSize);
    if(len < 0) {
        throw new Error("Encode error: " + OpusError["" + len]);
    }

    return Buffer.from(this.outOpus.subarray(0, len));
};

OpusScript.prototype.decode = function decode(buffer, frameSize) {
    validatePacket(buffer);
    return decodePacket(this, buffer, frameSize === undefined ? this.maxFrameSize : validateFrameSize(this, frameSize, false), 0);
};

OpusScript.prototype.decodeFec = function decodeFec(buffer, frameSize) {
    validatePacket(buffer);
    return decodePacket(this, buffer, validateFrameSize(this, frameSize, true), 1);
};

OpusScript.prototype.decodeLoss = function decodeLoss(frameSize) {
    return decodePacket(this, null, validateFrameSize(this, frameSize, true), 0);
};

OpusScript.prototype.hasFec = function hasFec(buffer) {
    validatePacket(buffer);
    this.inOpus.set(buffer);

    var result = this.handler._has_fec(this.inOpusPointer, buffer.length);
    if(result < 0) {
        throw new Error("FEC detection error: " + OpusError["" + result]);
    }
    return result === 1;
};

OpusScript.prototype.encoderCTL = function encoderCTL(ctl, arg) {
    var len = this.handler._encoder_ctl(ctl, arg);
    if(len < 0) {
        throw new Error("Encoder CTL error: " + OpusError["" + len]);
    }
};

OpusScript.prototype.setBitrate = function setBitrate(bitrate) {
    this.encoderCTL(4002, bitrate);
};

OpusScript.prototype.decoderCTL = function decoderCTL(ctl, arg) {
    var len = this.handler._decoder_ctl(ctl, arg);
    if(len < 0) {
        throw new Error("Decoder CTL error: " + OpusError["" + len]);
    }
};

OpusScript.prototype.delete = function del() {
    let opusscript_native = this.options.wasm ? opusscript_native_wasm : opusscript_native_nasm;
    opusscript_native.OpusScriptHandler.destroy_handler(this.handler);
    opusscript_native._free(this.inPCMPointer);
    opusscript_native._free(this.inOpusPointer);
    opusscript_native._free(this.outOpusPointer);
    opusscript_native._free(this.outPCMPointer);
};

function decodePacket(codec, buffer, frameSize, decodeFec) {
    if(buffer) {
        codec.inOpus.set(buffer);
    }

    var len = codec.handler._decode(
        buffer ? codec.inOpusPointer : 0,
        buffer ? buffer.length : 0,
        codec.outPCMPointer,
        frameSize,
        decodeFec
    );
    if(len < 0) {
        throw new Error("Decode error: " + OpusError["" + len]);
    }

    return Buffer.from(codec.outPCM.subarray(0, len * codec.channels * 2));
}

function validatePacket(buffer) {
    if(!buffer || typeof buffer.length !== "number") {
        throw new TypeError("Opus packet must be a Buffer.");
    }
    if(buffer.length === 0) {
        throw new RangeError("Opus packet must not be empty; use decodeLoss(frameSize) for PLC.");
    }
    if(buffer.length > MAX_PACKET_SIZE) {
        throw new RangeError(`Opus packet exceeds ${MAX_PACKET_SIZE} bytes.`);
    }
}

function validateFrameSize(codec, frameSize, exact) {
    if(!Number.isInteger(frameSize) || frameSize <= 0 || frameSize > codec.maxFrameSize) {
        throw new RangeError(`Frame size must be an integer between 1 and ${codec.maxFrameSize} samples per channel.`);
    }
    if(exact && frameSize % (codec.samplingRate / 400) !== 0) {
        throw new RangeError("FEC and PLC frame sizes must be a multiple of 2.5 ms.");
    }
    return frameSize;
}

OpusScript.Application = OpusApplication;
OpusScript.Error = OpusError;
OpusScript.VALID_SAMPLING_RATES = VALID_SAMPLING_RATES;
OpusScript.MAX_PACKET_SIZE = MAX_PACKET_SIZE;

module.exports = OpusScript;
