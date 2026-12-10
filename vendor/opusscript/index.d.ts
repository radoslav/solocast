declare enum OpusApplication {
    /** Voice Over IP */
    VOIP = 2048,
    /** Audio */
    AUDIO = 2049,
    /** Restricted Low-Delay */
    RESTRICTED_LOWDELAY = 2051
}

declare enum OpusError {
    "OK" = 0,
    "Bad argument" = -1,
    "Buffer too small" = -2,
    "Internal error" = -3,
    "Invalid packet" = -4,
    "Unimplemented" = -5,
    "Invalid state" = -6,
    "Memory allocation fail" = -7
}

declare type VALID_SAMPLING_RATES = 8000 | 12000 | 16000 | 24000 | 48000;
declare type MAX_PACKET_SIZE = 3828;

declare interface OpusScriptOptions {
    /** Use the WASM build. True by default; false selects the JS fallback. */
    wasm?: boolean;
}

declare class OpusScript {
    static Application: typeof OpusApplication;
    static Error: typeof OpusError;
    static VALID_SAMPLING_RATES: [8000, 12000, 16000, 24000, 48000];
    static MAX_PACKET_SIZE: MAX_PACKET_SIZE;

    options: OpusScriptOptions;

    constructor(samplingRate: VALID_SAMPLING_RATES, channels?: number, application?: OpusApplication, options?: OpusScriptOptions);

    /** Encode interleaved signed 16-bit PCM. Frame size is samples per channel. */
    encode(buffer: Buffer, frameSize: number): Buffer;
    /** Decode a packet. Optional frame size is the output capacity in samples per channel. */
    decode(buffer: Buffer, frameSize?: number): Buffer;
    /** Recover the preceding frame from this packet's LBRR data. */
    decodeFec(buffer: Buffer, frameSize: number): Buffer;
    /** Decode exact packet-loss concealment for a missing frame. */
    decodeLoss(frameSize: number): Buffer;
    /** Return whether the packet contains LBRR data without advancing decoder state. */
    hasFec(buffer: Buffer): boolean;

    setBitrate(bitrate: number): void;
    encoderCTL(ctl: number, arg: number): void;
    decoderCTL(ctl: number, arg: number): void;
    delete(): void;
}

export = OpusScript;
