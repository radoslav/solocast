import { ClientRunner } from "./client-runner.ts";
import type { ClientExit, RunClientOptions } from "./client-types.ts";

export { ClientRunner } from "./client-runner.ts";
export type { ClientExit, RunClientOptions } from "./client-types.ts";

export function runClient(options: RunClientOptions): Promise<ClientExit> {
  return new ClientRunner(options).run();
}
