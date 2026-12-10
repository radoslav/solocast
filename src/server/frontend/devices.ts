/// <reference lib="dom" />
export function stopTracks(media: { getTracks?: () => Array<{ stop: () => void }> } | null): void {
  media?.getTracks?.().forEach((track) => track.stop());
}

export type CastFailure = { kind: "none"; inputs: string[]; micDenied: boolean; failedLabel?: string };

export type CastAudio = { media: MediaStream; kind: "mic" | "stream" } | CastFailure;

export async function acquireCastAudio(
  isCurrent: () => boolean,
): Promise<CastAudio | null> {
  const { inputs, micDenied } = await audioInputs();
  const device = loopbackDevice(inputs);
  if (!isCurrent()) {
    return null;
  }
  const getUserMedia = navigator.mediaDevices.getUserMedia as
    | typeof navigator.mediaDevices.getUserMedia
    | undefined;
  let failedLabel: string | undefined;
  if (device && getUserMedia) {
    const media = await openLoopback(device.deviceId);
    if (!isCurrent()) {
      stopTracks(media);
      return null;
    }
    if (media?.getAudioTracks()[0]) {
      return { media, kind: "mic" };
    }
    stopTracks(media);
    failedLabel = device.label;
  }
  if (!isCurrent()) {
    return null;
  }
  const media = await openDisplay();
  if (!media?.getAudioTracks()[0]) {
    stopTracks(media);
    return { kind: "none", inputs: inputLabels(inputs), micDenied, failedLabel };
  }
  return { media, kind: "stream" };
}

function displayCancelled(err: unknown): boolean {
  return !!err && typeof err === "object" && ((err as { name?: string }).name === "NotAllowedError" || (err as { name?: string }).name === "AbortError");
}

async function openDisplay(): Promise<MediaStream | null> {
  if (!navigator.mediaDevices.getDisplayMedia) {
    return null;
  }
  const audio = {
    channelCount: { ideal: 2 },
    sampleRate: { ideal: 48000 },
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  let media: MediaStream | null = null;
  try {
    media = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio,
      systemAudio: "include",
      monitorTypeSurfaces: "include",
    } as DisplayMediaStreamOptions);
  } catch (err) {
    if (displayCancelled(err)) {
      throw err;
    }
  }
  if (media?.getAudioTracks()[0]) {
    return media;
  }
  stopTracks(media);
  try {
    media = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  } catch (err) {
    if (displayCancelled(err)) {
      throw err;
    }
    return null;
  }
  if (media?.getAudioTracks()[0]) {
    return media;
  }
  stopTracks(media);
  return null;
}

async function openLoopback(deviceId: string): Promise<MediaStream | null> {
  try {
    const media = await openMic(deviceId, false);
    if (media.getAudioTracks()[0]) {
      return media;
    }
    stopTracks(media);
  } catch (err) {
    console.error(err instanceof Error ? err.name || err : err);
    if (!err || (err as { name?: string }).name !== "OverconstrainedError") {
      return null;
    }
  }
  try {
    const media = await openMic(deviceId, true);
    if (media.getAudioTracks()[0]) {
      return media;
    }
    stopTracks(media);
  } catch (err) {
    console.error(err instanceof Error ? err.name || err : err);
  }
  return null;
}

async function audioInputs(): Promise<{ inputs: MediaDeviceInfo[]; micDenied: boolean }> {
  let devices = await navigator.mediaDevices.enumerateDevices();
  let inputs = devices.filter((device) => device.kind === "audioinput");
  if (!inputs.some((device) => device.label)) {
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      probe.getTracks().forEach((track) => track.stop());
    } catch (err) {
      console.error(err);
      return { inputs, micDenied: true };
    }
    devices = await navigator.mediaDevices.enumerateDevices();
    inputs = devices.filter((device) => device.kind === "audioinput");
  }
  return { inputs, micDenied: false };
}

function inputLabels(inputs: MediaDeviceInfo[]): string[] {
  return inputs.map((device) => device.label).filter((label) => label);
}

function openMic(deviceId: string, relaxed: boolean): Promise<MediaStream> {
  const audio: MediaTrackConstraints & { deviceId: { exact: string } } = { deviceId: { exact: deviceId } };
  if (!relaxed) {
    audio.echoCancellation = { ideal: false };
    audio.noiseSuppression = { ideal: false };
    audio.autoGainControl = { ideal: false };
    audio.channelCount = { ideal: 2 };
    audio.sampleRate = { ideal: 48000 };
  }
  return navigator.mediaDevices.getUserMedia({ audio });
}

const loopbackTiers: RegExp[] = [
  /Monitor of /i,
  /stereo mix|stereomix|mikser stereo|miks stereo|mix wav|wave out|what u hear|what you hear|mix monitor/i,
  /cable output|cable input|vb-audio|voicemeeter|blackhole|black hole|loopback|soundtoaster/i,
];

export function loopbackDevice(inputs: MediaDeviceInfo[]): MediaDeviceInfo | undefined {
  for (const tier of loopbackTiers) {
    const device = inputs.find((input) => tier.test(input.label));
    if (device) {
      return device;
    }
  }
  return undefined;
}
