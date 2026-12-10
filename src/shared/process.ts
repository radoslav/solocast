import { spawn } from "node:child_process";
import { Readable } from "node:stream";

type StdioMode = "pipe" | "ignore";

export type PipeIn = {
  write(data: Buffer): boolean;
  drain(): Promise<void>;
  end(): Promise<void>;
};

export type Spawned = {
  stdin: PipeIn | null;
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  exited: Promise<number>;
  readonly exitCode: number | null;
  kill(signal?: NodeJS.Signals): void;
};

export function spawnCommand(
  cmd: readonly string[],
  stdio: { stdin: StdioMode; stdout: StdioMode; stderr: StdioMode },
): Spawned {
  const command = cmd[0];
  if (command === undefined) {
    throw new Error("missing command");
  }
  const proc = spawn(command, cmd.slice(1), {
    stdio: [stdio.stdin, stdio.stdout, stdio.stderr],
  });
  let settled = false;
  const exited = new Promise<number>((resolve, reject) => {
    proc.once("exit", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(code ?? 1);
    });
    proc.once("error", (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    });
  });
  void exited.catch(() => undefined);
  const input = proc.stdin;
  const stdin = input
    ? {
        write(data: Buffer) {
          return input.write(data);
        },
        drain(): Promise<void> {
          if (!input.writableNeedDrain) {
            return Promise.resolve();
          }
          return new Promise((resolve, reject) => {
            const onDrain = () => {
              input.off("error", onError);
              resolve();
            };
            const onError = (err: Error) => {
              input.off("drain", onDrain);
              reject(err);
            };
            input.once("drain", onDrain);
            input.once("error", onError);
          });
        },
        end(): Promise<void> {
          return new Promise((resolve, reject) => {
            input.end((err: Error | null | undefined) => {
              if (err) {
                reject(err);
                return;
              }
              resolve();
            });
          });
        },
      }
    : null;
  return {
    stdin,
    stdout: webStream(proc.stdout),
    stderr: webStream(proc.stderr),
    exited,
    get exitCode() {
      return proc.exitCode;
    },
    kill(signal) {
      proc.kill(signal);
    },
  };
}

function webStream(stream: Readable | null): ReadableStream<Uint8Array> | null {
  if (!stream) {
    return null;
  }
  return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
}
