import { readFileSync } from "node:fs";
import { buildApplication, buildCommand, numberParser, run } from "@stricli/core";
import { flagOrEnv, messageOf, resolvePort, secretOr } from "../shared/cli.ts";
import { DEFAULT_BIND, DEFAULT_PORT } from "../shared/constants.ts";
import { DEFAULT_LATENCY_PROFILE_NAME, LATENCY_PROFILE_NAMES, parseLatencyProfileName } from "../shared/latency-profile.ts";
import { isMain } from "../shared/main.ts";
import { startServer, type RunningServer } from "./listen.ts";
import { createVolume } from "./volume.ts";
import { formatStatus, statusHttpUrls } from "./status/urls.ts";

interface ServerFlags {
  readonly bind: string | undefined;
  readonly port: number | undefined;
  readonly tlsCert: string | undefined;
  readonly tlsKey: string | undefined;
  readonly authToken: string | undefined;
  readonly opusProfile: string | undefined;
  readonly opusDiagnostics: boolean | undefined;
}

const app = buildApplication(
  buildCommand({
    func: runServerCommand,
    parameters: {
      flags: {
        bind: {
          kind: "parsed",
          parse: String,
          brief: "bind address",
          optional: true,
        },
        port: {
          kind: "parsed",
          parse: numberParser,
          brief: "TCP port",
          optional: true,
        },
        tlsCert: {
          kind: "parsed",
          parse: String,
          brief: "TLS certificate PEM file (for HTTPS status page)",
          optional: true,
        },
        tlsKey: {
          kind: "parsed",
          parse: String,
          brief: "TLS private key PEM file (for HTTPS status page)",
          optional: true,
        },
        authToken: {
          kind: "parsed",
          parse: String,
          brief: "optional control authentication token",
          optional: true,
        },
        opusProfile: {
          kind: "parsed",
          parse: (value) => parseLatencyProfileName(value).name,
          brief: `Opus profile: <frameMs>-<nominalMs>; available: ${LATENCY_PROFILE_NAMES.join(", ")}; default: ${DEFAULT_LATENCY_PROFILE_NAME}`,
          placeholder: "<frameMs>-<nominalMs>",
          optional: true,
        },
        opusDiagnostics: {
          kind: "boolean",
          brief: "log aggregate Opus diagnostics",
          optional: true,
          withNegated: false,
        },
      },
    },
    docs: {
      brief: "Receive audio and play it",
    },
  }),
  { name: "server", scanner: { caseStyle: "allow-kebab-for-camel" } },
);

if (isMain(import.meta.url)) {
  void main();
}

async function main(): Promise<void> {
  await run(app, process.argv.slice(2), { process });
}

function loadTls(flags: ServerFlags): { key: string; cert: string } | undefined {
  const cert = flags.tlsCert ?? process.env.NS_TLS_CERT;
  const key = flags.tlsKey ?? process.env.NS_TLS_KEY;
  if (!cert && !key) {
    return undefined;
  }
  if (!cert || !key) {
    console.error("status tls partial config: set both --tls-cert and --tls-key (or NS_TLS_CERT and NS_TLS_KEY), falling back to http");
    return undefined;
  }
  try {
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } catch (err) {
    console.error(`status tls config unreadable: ${messageOf(err, "tls failed")}, falling back to http`);
    return undefined;
  }
}

async function runServerCommand(flags: ServerFlags): Promise<void> {
  const bind = flagOrEnv(flags.bind, process.env.NS_BIND, DEFAULT_BIND);
  const port = resolvePort(flags.port, process.env.NS_PORT, DEFAULT_PORT);
  const authToken = secretOr(flags.authToken, process.env.NS_AUTH_TOKEN);
  let running: RunningServer | undefined;
  try {
    const pending: string[] = [];
    let push: ((line: string) => void) | null = null;
    const emit = (message: string) => {
      const line = formatStatus(message);
      console.error(line);
      if (push) {
        push(line);
        return;
      }
      pending.push(line);
    };
    const volume = createVolume({ log: emit });
    running = await startServer({
      bind,
      port,
      log: emit,
      volume,
      authToken,
      opusLatencyProfile: flags.opusProfile ?? process.env.NS_OPUS_PROFILE,
      opusLatencyDiagnostics: flags.opusDiagnostics ?? false,
    });
    const [{ createStatus }, { startStatusServer }] = await Promise.all([
      import("./status/http.ts"),
      import("./status/serve.ts"),
    ]);
    const status = createStatus({ volume, engine: running.engine, authToken, serverCapabilities: running.serverCapabilities });
    push = (line) => status.push(line);
    for (const line of pending) {
      status.push(line);
    }
    const tls = loadTls(flags);
    const http = await startStatusServer({ bind, status, ...(tls ? { tls } : {}) });
    const urls = statusHttpUrls(bind, http.port, undefined, tls ? "https" : "http");
    if (urls) {
      emit(urls);
    }
    await new Promise<void>((resolve) => {
      process.on("SIGINT", () => {
        void http
          .close()
          .catch(() => undefined)
          .then(() => running?.stop())
          .catch(() => undefined)
          .then(resolve);
      });
    });
    process.exit(0);
  } catch (err) {
    await running?.stop().catch(() => undefined);
    console.error(messageOf(err, "session failed"));
    process.exit(1);
  }
}
