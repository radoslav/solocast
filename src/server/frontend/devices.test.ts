import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { acquireCastAudio, loopbackDevice } from "./devices.ts";
import { restoreGlobals, stubGlobal } from "./test-globals.ts";

function input(label: string): MediaDeviceInfo {
  return { kind: "audioinput", deviceId: label, label, groupId: "" } as MediaDeviceInfo;
}

function noAudioStream(): MediaStream {
  return { getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
}

function domError(name: string): Error {
  return Object.assign(new Error(name), { name });
}

describe("loopbackDevice", () => {
  test("prefers Monitor of over stereo mix and virtual cables", () => {
    const inputs = [input("CABLE Output"), input("Stereo Mix"), input("Monitor of Built-in Audio Analog Stereo")];
    expect(loopbackDevice(inputs)?.label).toBe("Monitor of Built-in Audio Analog Stereo");
  });

  test("prefers stereo mix over virtual cables", () => {
    const inputs = [input("CABLE Output"), input("Stereo Mix")];
    expect(loopbackDevice(inputs)?.label).toBe("Stereo Mix");
  });

  test("matches localized and vendor loopback names", () => {
    expect(loopbackDevice([input("Miks stereo")])?.label).toBe("Miks stereo");
    expect(loopbackDevice([input("Mikser stereo")])?.label).toBe("Mikser stereo");
    expect(loopbackDevice([input("Mix Wav")])?.label).toBe("Mix Wav");
    expect(loopbackDevice([input("What You Hear")])?.label).toBe("What You Hear");
    expect(loopbackDevice([input("What U Hear")])?.label).toBe("What U Hear");
    expect(loopbackDevice([input("VoiceMeeter Out B1 (VB-Audio VoiceMeeter B1)")])?.label).toContain("VoiceMeeter");
    expect(loopbackDevice([input("BlackHole 2ch")])?.label).toBe("BlackHole 2ch");
    expect(loopbackDevice([input("Loopback Audio")])?.label).toBe("Loopback Audio");
  });

  test("ignores ordinary inputs", () => {
    expect(loopbackDevice([input("Microphone (Realtek Audio)"), input("Headset")])).toBeUndefined();
    expect(loopbackDevice([])).toBeUndefined();
  });
});

function stubMediaDevices(
  devices: MediaDeviceInfo[],
  getUserMedia: () => Promise<MediaStream>,
  getDisplayMedia: () => Promise<MediaStream>,
): void {
  stubGlobal("navigator", {
    mediaDevices: {
      enumerateDevices: async () => devices,
      getUserMedia,
      getDisplayMedia,
    },
  });
}

describe("acquireCastAudio", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreGlobals();
  });

  test("reports visible inputs when no loopback device matches", async () => {
    stubMediaDevices([input("Microphone (Realtek Audio)")], async () => noAudioStream(), async () => noAudioStream());
    const result = await acquireCastAudio(() => true);
    expect(result).toMatchObject({ kind: "none", inputs: ["Microphone (Realtek Audio)"], micDenied: false });
    expect(result && "failedLabel" in result && result.failedLabel).toBeUndefined();
  });

  test("reports micDenied when the label probe is rejected", async () => {
    stubMediaDevices([{ kind: "audioinput", deviceId: "x", label: "", groupId: "" } as MediaDeviceInfo], () => Promise.reject(domError("NotAllowedError")), async () => noAudioStream());
    const result = await acquireCastAudio(() => true);
    expect(result).toMatchObject({ kind: "none", inputs: [], micDenied: true });
  });

  test("reports failedLabel when the loopback device cannot be opened", async () => {
    stubMediaDevices([input("Stereo Mix")], () => Promise.reject(domError("NotReadableError")), async () => noAudioStream());
    const result = await acquireCastAudio(() => true);
    expect(result).toMatchObject({ kind: "none", inputs: ["Stereo Mix"], failedLabel: "Stereo Mix", micDenied: false });
  });
});
