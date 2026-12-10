# solocast

The client sends audio to the server speakers. One active session. A new client takes over only after its media is ready.

Without `--file`, the source is the sink monitor (`parec`). With `--file` or `NS_FILE`, it plays a file. When the file ends, the client exits and the server stays up. A monitor runs until SIGINT.

Cast from the status page does the same thing in the browser. Opus is the default; FLAC over reliable WebRTC DataChannel is optional in both clients. Wire format: `protocol.md`.

## Requirements

Bun or Node `>= 22.18`. Also `ffmpeg`, `parec`, and `paplay`.

## Run

```bash
bun install
bun run server
bun run client
bun run client zen.local
bun src/client/main.ts -f music.mp3
bun src/client/main.ts --codec flac -f music.flac
```

Node: `bun run server:node`, `bun run client:node`.

Status page: `http://<lan-address>:8080` by default, or `https://<lan-address>:8080` when TLS is enabled. The port is fixed at 8080.

`bun build:node18` writes `dist/node18/server.mjs` and `client.mjs`. Dependencies stay in `node_modules`.

`bun server:node18` runs that build. Run `bun build:node18` first.

## Control and authentication

TCP and `/ws` clients must send `hello` first and wait for `ready`. Older pre-handshake clients are incompatible. See `protocol.md` for capabilities and message details.

Optional token authentication is configured on the server and Node client:

```bash
bun run server -- --auth-token secret
bun run client -- --auth-token secret
```

Use `NS_AUTH_TOKEN` instead of the flag if preferred. Browser clients use `http://<lan-address>:8080/?token=secret` (or the HTTPS URL). The token is removed from the visible URL and sent only in `hello`. A token on a plaintext LAN can be observed; use WSS/HTTPS outside a trusted LAN.

Volume HTTP API:

- `GET /volume` is public and read-only.
- `POST /volume` accepts JSON such as `{"level":50}` and requires `Authorization: Bearer <token>` when authentication is configured. Missing or invalid credentials return 401 with `WWW-Authenticate: Bearer`.

## Config

A flag wins over the variable.

| | Flag | Variable | Default |
| --- | --- | --- | --- |
| Server address | `--bind` | `NS_BIND` | `0.0.0.0` |
| Audio port | `--port` | `NS_PORT` | `47000` |
| Client host | `[host]` or `--host` | `NS_HOST` | `127.0.0.1` |
| Media file | `-f`, `--file` | `NS_FILE` | monitor |
| Audio codec | `--codec opus\|flac` | `NS_CODEC` | `opus` |
| Auth token | `--auth-token` | `NS_AUTH_TOKEN` | unset (disabled) |
| Initial sink volume | `--volume 0..150` | — | unset (leave unchanged) |
| TLS certificate | `--tls-cert` | `NS_TLS_CERT` | none (HTTP/WS) |
| TLS key | `--tls-key` | `NS_TLS_KEY` | none (HTTP/WS) |
| Opus profile | `--opus-profile` | `NS_OPUS_PROFILE` | `20-280` |
| Opus diagnostics | `--opus-diagnostics` | — | off |

## LAN cast

Cast works only on `localhost` or `https://`. On `http://` across the network the button says "not supported".

HTTPS in front of the status port: `deploy/caddy/`. Steps: `deploy/README.md`. Default is LAN internal TLS for `solocast` and `solocast.local`. Caddy listens on 80 and 443; the app stays on `127.0.0.1:8080` with app TLS off. Open `https://solocast` or `https://solocast.local` after trusting Caddy's local CA. A public automatic-HTTPS site is commented in the same file.

`scripts/run-server.sh` writes a self-signed certificate in `certs/` and starts the server. The browser will warn. A certificate without a key, or a key without a certificate, stays on HTTP.

Source: a loopback device ("Monitor of …", Stereo Mix, VB-Cable), otherwise the picker. Chrome on Linux cannot see Pulse monitors, so it shares a tab. Not the microphone. No track: `no audio`.

## Android

The app is in `android/`. Android 10 or newer. The release build is signed with the debug key.

From the repository root, build the release APK and copy it to the status page:

```bash
bun run build:apk
```

To install it on a connected device, run `cd android && flutter install --release && cd ../`.

For a Node 18 deployment, build the APK first and then package the server:

```bash
bun run build:apk
bun run build:node18
```

The source artifact is `android/build/app/outputs/flutter-apk/app-release.apk`; the web copy is `src/server/static/app-release.apk` and is not tracked in Git. The first build needs a network connection and the NDK.

## Tests

```bash
bun run verify        # typecheck + test:node (authoritative gate)
bun run verify:bun    # typecheck + test:bun (same suite on the Bun runtime)
bun run verify:full   # verify + build:node18 + syntax check of dist bundles
```

`test:bun` is known-red on `server.test.ts` ("volume rejects non-increasing
seq"): Bun coalesces the three volume writes into one chunk, so ingress
coalescing supersedes `seq 1` before acceptance and omits its ACK — allowed by
protocol.md §4.8. Node splits them into separate chunks and emits the
`invalid_volume` line the test expects.

Individually:

```bash
bun run typecheck
bun run test:node
bun run test:bun
```
