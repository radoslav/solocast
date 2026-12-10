import { buildApplication, buildCommand, numberParser, run } from "@stricli/core";
import { flagOrEnv, messageOf, resolvePort, secretOr } from "../shared/cli.ts";
import { isVolumeLevel } from "../shared/protocol.ts";
import { DEFAULT_HOST, DEFAULT_PORT } from "../shared/constants.ts";
import type { CodecName } from "../shared/messages.ts";
import { isMain } from "../shared/main.ts";
import { openMonitorSource } from "./capture.ts";
import { runClient } from "./run.ts";
import { startVolumeTui, type VolumeTui } from "./volume-tui.ts";
import { openFileSource } from "./wav.ts";

interface ClientFlags {
  readonly codec: CodecName | undefined;
  readonly file: string | undefined;
  readonly host: string | undefined;
  readonly port: number | undefined;
  readonly authToken: string | undefined;
  readonly volume: number | undefined;
}

const app = buildApplication(
  buildCommand({
    func: runClientCommand,
    parameters: {
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "server host",
            parse: String,
            optional: true,
            placeholder: "host",
          },
        ],
      },
      flags: {
        codec: {
          kind: "parsed",
          parse: parseCodec,
          brief: "audio codec: opus or flac",
          optional: true,
        },
        file: {
          kind: "parsed",
          parse: String,
          brief: "media file to send instead of the system monitor",
          optional: true,
        },
        host: {
          kind: "parsed",
          parse: String,
          brief: "server host",
          optional: true,
        },
        port: {
          kind: "parsed",
          parse: numberParser,
          brief: "TCP port",
          optional: true,
        },
        volume: {
          kind: "parsed",
          parse: numberParser,
          brief: "set server sink volume 0-150",
          optional: true,
        },
        authToken: {
          kind: "parsed",
          parse: String,
          brief: "optional control authentication token",
          optional: true,
        },
      },
      aliases: {
        f: "file",
      },
    },
    docs: {
      brief: "Send system audio, or a media file, to the server",
    },
  }),
  { name: "client", scanner: { caseStyle: "allow-kebab-for-camel" } },
);

if (isMain(import.meta.url)) {
  void main();
}

async function main(): Promise<void> {
  await run(app, process.argv.slice(2), { process });
}

function parseCodec(value: string): CodecName {
  if (value === "opus" || value === "flac") {
    return value;
  }
  throw new Error("invalid codec (expected opus or flac)");
}

async function runClientCommand(flags: ClientFlags, hostArg?: string): Promise<void> {
  const host = flagOrEnv(flags.host ?? hostArg, process.env.NS_HOST, DEFAULT_HOST);
  const port = resolvePort(flags.port, process.env.NS_PORT, DEFAULT_PORT);
  const file = flags.file ?? process.env.NS_FILE;
  const codec = parseCodec(flagOrEnv(flags.codec, process.env.NS_CODEC, "opus"));
  const authToken = secretOr(flags.authToken, process.env.NS_AUTH_TOKEN);
  if (flags.volume !== undefined && !isVolumeLevel(flags.volume)) {
    throw new Error("invalid volume");
  }
  const controller = new AbortController();
  process.on("SIGINT", () => {
    controller.abort();
  });
  let slider: VolumeTui | undefined;
  try {
    const source = file ? openFileSource(file) : await openMonitorSource({ realtime: codec === "opus" });
    const result = await runClient({
      host,
      port,
      codec,
      source,
      signal: controller.signal,
      authToken: authToken || undefined,
      volume: flags.volume,
      onVolume(update) {
        slider?.setRemote(update);
      },
      onSocket(send) {
        if (!process.stdin.isTTY) {
          return;
        }
        slider = startVolumeTui({
          initial: flags.volume,
          send(level, seq) {
            send({ v: 1, type: "volume", level, seq });
          },
          onAbort() {
            controller.abort();
          },
        });
        return () => {
          slider?.stop();
        };
      },
    });
    if (result.reason === "quit") {
      process.exit(0);
    }
    if (result.code === 0) {
      console.error(`sent ${result.framesSent} frames`);
    } else {
      console.error(result.reason);
    }
    process.exit(result.code);
  } catch (err) {
    console.error(messageOf(err, "client failed"));
    process.exit(1);
  }
}
