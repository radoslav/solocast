import type { PcmSource } from "../client/wav.ts";
import { deferred, flush } from "./fixtures.ts";

export function controlledPcmSource() {
  const requests: ReturnType<typeof deferred<Buffer | null>>[] = [];
  let stopped = false;
  const source: PcmSource = {
    nextFrame() {
      if (stopped) {
        return Promise.resolve(null);
      }
      const request = deferred<Buffer | null>();
      requests.push(request);
      return request.promise;
    },
    stop() {
      stopped = true;
      for (const request of requests.splice(0)) {
        request.resolve(null);
      }
    },
  };
  const takeRequest = () => {
    const request = requests.shift();
    if (!request) {
      throw new Error("capture did not request the next PCM frame");
    }
    return request;
  };
  return {
    source,
    get stopped() {
      return stopped;
    },
    async emit(frame: Buffer) {
      takeRequest().resolve(frame);
      await flush();
    },
    async end() {
      takeRequest().resolve(null);
      await flush();
    },
    async fail(error: Error) {
      takeRequest().reject(error);
      await flush();
    },
  };
}
