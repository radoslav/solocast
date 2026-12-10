import type { MediaSession } from "../server/media.ts";

export function stubMedia(overrides: Partial<MediaSession> = {}): MediaSession {
  return {
    codec: "opus",
    negotiate: async () => "answer",
    waitReady: async () => {},
    activate() {},
    finish: async () => {},
    close() {},
    abort() {},
    ...overrides,
  };
}
