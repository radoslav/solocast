# SoloCast protocol, draft v0.2

SoloCast pushes one live stereo stream to one active sink on a LAN. The sender runs on a computer. The receiver negotiates WebRTC, decodes audio, and plays PCM.

This document describes the protocol implemented in `src/`. The JSON wire version is `"v": 1`.

## 1. Terminology

- **MUST**: required for interoperability with the Node and browser implementations.
- **SHOULD**: recommended; another implementation may choose a different local policy.
- **sessionId**: client-generated UUID identifying a logical cast.
- **offerId**: client-generated UUID identifying one negotiation attempt within a session.
- **pending**: a session negotiating or preparing media. It does not play through the sink.
- **active**: the one session allowed to play through the sink, including its draining state.
- **media ready**: WebRTC is connected, codec/playback preparation succeeded, and, for FLAC, the required DataChannel is open.
- **connected**: the ICE pair is up and the DTLS handshake is finished. Both `connected` and `completed` are accepted WebRTC connection states.
- **finished**: the server has finalized decoding and drained PCM and the playback process.

There may be one active and one pending session at a time. A newer pending offer supersedes an older pending offer. It does not interrupt active until the newer session is ready.

## 2. Control transports

The same JSON control vocabulary is available over:

- TCP on port `47000`, UTF-8 JSON with one `\n` after each message;
- text WebSocket frames on `/ws` on the status server, normally port `8080`.

Each TCP message and each WebSocket text message is limited to `65536` UTF-8 bytes in either direction. Senders enforce the limit before writing; oversized application messages fail locally instead of being emitted. If the WebSocket library rejects an oversized frame before the application receives it, the transport closes with code 1009; a structured JSON error is not required in that case. TCP may contain multiple messages in one read and may split a message across reads. TCP CRLF is accepted; the CR is removed before applying the size limit. Empty TCP lines are ignored, and a final unterminated JSON message is accepted at EOF. Invalid UTF-8 is `invalid_message`, not replacement-character JSON.

Unknown fields should be ignored by future readers unless a field is explicitly required below. The server rejects unknown client message types and malformed client messages with `invalid_message`. Clients ignore unknown server message types for forward compatibility. The Node client rejects malformed known server messages; the browser ignores malformed or stale frames that cannot be correlated safely.

The first client message on either transport must be `hello`. The server must not send volume, `snapshot`, or `line` before returning `ready`. The initial hello timeout is `5000 ms` on both transports. After ready, the first offer on a new TCP connection must arrive within `5000 ms`; this offer timer does not apply to a WebSocket. WebSocket supports casting and may alternatively be used only for status and volume.

A volume message may follow ready and precede an offer, and may be sent from a status-only connection.

## 3. Common PCM format

Both codecs negotiate the same PCM format:

```json
{
  "sampleRate": 48000,
  "channels": 2,
  "bitsPerSample": 16
}
```

PCM is interleaved signed 16-bit little-endian stereo. One sample index counts one stereo sample frame, not one individual channel value.

This profile does not negotiate source-native sample rates, bit depths, or channel counts. FLAC is lossless relative to this PCM after capture/resampling, not necessarily bit-perfect relative to an input file.

At EOF, a non-empty tail containing complete 4-byte stereo frames is valid even when shorter than the selected Opus frame; a partial stereo frame is invalid. FLAC transmits that short tail without padding and ends at its exact sample count. Opus instead pads a short tail locally with silence to `frameMs * 48` stereo sample frames, and that local padding is part of the transmitted PCM.

## 4. Control messages

### 4.0. Connection handshake: hello and ready

`hello` is the first client message and has no session identifiers:

```json
{
  "v": 1,
  "type": "hello",
  "capabilities": {
    "codecs": ["opus", "flac"],
    "opus": {
      "frameSizes": [20, 10, 5],
      "features": ["nack", "fec"]
    }
  },
  "token": "optional-secret"
}
```

`ready` is the first successful server message and also has no session identifiers:

```json
{
  "v": 1,
  "type": "ready",
  "capabilities": {
    "codecs": ["opus", "flac"],
    "opus": {
      "profile": "20-280",
      "features": ["nack", "fec"]
    }
  },
  "maxMessageBytes": 65536
}
```

`codecs` lists requested codecs. An empty list is valid for a status-only client. A status server without a cast engine returns an empty codec list; this does not prevent status and volume. A non-empty request with no common codec fails with `unsupported_codec` before media allocation. `capabilities.opus.features` contains optional `nack` and `fec` capabilities; unknown features are ignored. The server returns the intersection in `capabilities.opus.features`. The selected `offer.codec` must be in the accepted list. The selected profile and resulting SDP remain authoritative for NACK/FEC negotiation.

When `codecs` contains `opus`, `capabilities.opus` and its `frameSizes` and `features` arrays are required; a missing or malformed object is `invalid_message`. Frame sizes are integers and order is irrelevant. Unknown numeric values are ignored, while a non-number is `invalid_message`. An empty list or a list with no known value means no common Opus profile, not a syntax error. A client MUST support 20 ms, SHOULD support 10 ms, and MAY support 5 ms. `capabilities.opus` is ignored for FLAC-only and status-only connections.

The server selects one Opus profile at startup. It first computes common codecs; if there are none, the result is `unsupported_codec`. If the selected profile's frame size occurs in `hello.capabilities.opus.frameSizes`, Opus is accepted and `ready.capabilities.opus.profile` selects the session profile. Otherwise Opus is removed from accepted codecs, while a common FLAC codec still allows `ready`. The diagnostic `opus.profile` and negotiated `opus.features` remain present whenever Opus was requested and configured, even when Opus is not accepted. The client MUST check accepted `codecs` before offering Opus. A missing profile while Opus is accepted is an invalid `ready`. If profile filtering leaves no common codec, the handshake fails with fatal `unsupported_profile` and the structured `profile` error field.

The browser advertises exactly `[20, 10]`; it never advertises 5 ms because its WebRTC stack does not provide that packetization. This support list is fixed: query parameters and user-agent detection do not change it. Selecting FLAC remains available and there is no automatic Opus-to-FLAC fallback. When Opus is selected and the server profile is unsupported, ready reports `10 ms opus frame not supported` or `5 ms opus frame not supported`; selecting FLAC reports `Ready`. The same structured-profile status is used before starting an unsupported Opus cast and for relevant Opus errors. The browser preserves `code` and `profile` through connection and cast error handling.

In this draft `maxMessageBytes` is exactly `65536`. A client must reject a different ready limit and must not send a larger message.

The optional token is a non-empty UTF-8 string of at most 256 bytes. It is required only when the server is configured with `--auth-token` or `NS_AUTH_TOKEN`. Missing or incorrect credentials produce `unauthorized` and no ready. Tokens are never logged or included in status, SDP, or error messages. Browser clients obtain the token from `?token=` and send it only in hello; the URL token is removed from the address bar after reading. Use WSS/HTTPS when the token must be protected outside a trusted LAN.

After ready, `offer`, `eos`, and `volume` are allowed. A duplicate hello, a client `ready`, or any of those messages before ready is `invalid_state`. A missing hello produces `hello_timeout`. Handshake failures close TCP and WebSocket. A `ready` from a client is never valid.

### 4.1. offer

```json
{
  "v": 1,
  "type": "offer",
  "sessionId": "00000000-0000-4000-8000-000000000001",
  "offerId": "10000000-0000-4000-8000-000000000002",
  "codec": "opus",
  "format": {
    "sampleRate": 48000,
    "channels": 2,
    "bitsPerSample": 16
  },
  "opus": { "profile": "20-280" },
  "sdp": "v=0\r\n..."
}
```

`sessionId` and `offerId` are canonical UUID strings. `codec` is `opus` or `flac`. SDP is a non-empty string. For Opus, `opus.profile` is required; for FLAC, the `opus` object is forbidden.

One session uses one codec and one Opus profile. Changing codec or profile requires a new session and negotiation. A retry within a pending session receives a new offerId and keeps the same codec and profile. Profile renegotiation within a session is not supported.

The offer codec must be in the accepted codecs. `offer.opus.profile` MUST equal the profile in `ready`. An unknown profile ID is `unsupported_profile`; a known but different ID is `invalid_offer`.

The server validates codec and profile against the actual SDP, not only the JSON fields.

### 4.2. answer

```json
{
  "v": 1,
  "type": "answer",
  "sessionId": "00000000-0000-4000-8000-000000000001",
  "offerId": "10000000-0000-4000-8000-000000000002",
  "codec": "opus",
  "opus": { "profile": "20-280" },
  "sdp": "v=0\r\n..."
}
```

An answer belongs only to the matching sessionId/offerId pair. A client must ignore stale answers for another pair. For Opus, `opus.profile` is required and MUST echo the offer profile; for FLAC, the `opus` object is forbidden.

A malformed answer envelope, including missing or invalid required fields, is `invalid_message`. A well-formed envelope with a missing, changed, or SDP-inconsistent Opus profile, or with invalid SDP, is `invalid_answer` and is not applied.

### 4.3. active

```json
{
  "v": 1,
  "type": "active",
  "sessionId": "00000000-0000-4000-8000-000000000001",
  "offerId": "10000000-0000-4000-8000-000000000002"
}
```

The server sends `active` only after the pending session becomes media ready and wins the atomic pending-to-active transition. The previous active session is aborted at that transition, not when a TCP connection or offer first arrives.

The application send loop for Node and the FLAC capture pipeline start only after `active`. Early Opus RTP caused by browser track behavior is held in a bounded preparation buffer and does not start playback.

### 4.4. replaced

```json
{
  "v": 1,
  "type": "replaced",
  "sessionId": "00000000-0000-4000-8000-000000000001",
  "offerId": "10000000-0000-4000-8000-000000000002",
  "bySessionId": "20000000-0000-4000-8000-000000000003",
  "byOfferId": "30000000-0000-4000-8000-000000000004"
}
```

`replaced` identifies the session/offer that lost. The optional `bySessionId` and `byOfferId` identify the winner. They must occur together: a parser accepts either both values or neither, never only one.

It may terminate a pending negotiation or an active/draining session. A client matches it by its own IDs. It must not treat a replaced message for another session as its own termination.

### 4.5. eos, Opus only

For a Node Opus stream with at least one RTP packet:

```json
{
  "v": 1,
  "type": "eos",
  "sessionId": "00000000-0000-4000-8000-000000000001",
  "offerId": "10000000-0000-4000-8000-000000000002",
  "lastSeq": 900,
  "lastTimestamp": 865000
}
```

`lastSeq` is an integer in `0..65535`. `lastTimestamp` is an integer in `0..4294967295`. They are the values of the last sent RTP packet and must occur together.

EOS flushing decodes packets already held by the reorder buffer before decoding is disabled. When these fields are present, the flush extends through `lastSeq + 1`: known trailing losses are emitted with the same per-packet duration and long-gap cap as ordinary losses. The horizon is not emitted as an additional media packet.

An empty Opus EOS omits both fields. Browser Opus may also use an EOS without them because the browser sender does not expose the final RTP header values. The server applies the RTP tail grace period before flushing.

FLAC does not use JSON EOS. Its ordered binary `end` message is described below. A JSON `eos` sent for an active FLAC session is rejected with `invalid_media`; it is not silently ignored.

A stale or duplicate Opus EOS that does not identify the connection's currently active session in the `active` state MUST be ignored safely. It MUST NOT affect a newer pending, active, or finishing session, and no error response is required.

### 4.6. finished

```json
{
  "v": 1,
  "type": "finished",
  "sessionId": "00000000-0000-4000-8000-000000000001",
  "offerId": "10000000-0000-4000-8000-000000000002"
}
```

`finished` is the only successful clean-end acknowledgment. It is sent after codec finalization, reorder/PCM queue processing, paced playback of queued audio, and playback drain.

The Node client waits for `finished` before closing its peer and TCP connection. The browser waits before final local cleanup; its status WebSocket may remain open.

Closing the owner TCP or WebSocket before `finished` aborts an active or draining session on both transports.

A finish timeout covers the finalizer as well as the wait for `finished`; it aborts the encoder/worker/peer and produces an error, never `finished`.

### 4.7. error

```json
{
  "v": 1,
  "type": "error",
  "code": "unsupported_profile",
  "fatal": true,
  "message": "Opus profile is not supported by the client",
  "profile": "10-120"
}
```

`code` is the machine-readable value. `fatal` is the machine-readable session/connection decision. `message` is diagnostic text and must not be matched to determine behavior. In particular, `finish_timeout` is carried as a structured error code, not inferred from the text "finish timeout". The optional `profile` field carries the structured Opus profile for `unsupported_profile`; Opus media errors may also carry the negotiated profile. User interfaces MUST NOT parse `message` to obtain a frame size.

Session-related errors include the applicable ID pair. Connection-level errors may omit both. A semantic offer error with valid IDs (`invalid_offer`, `unsupported_codec`, `unsupported_format`, or `unsupported_profile`) is fatal to that negotiation attempt but leaves an existing pending/active session and the control transport alive. A malformed connection frame without a trustworthy session scope is a connection error. `unsupported_profile` during the handshake is fatal and closes the transport. `invalid_media` covers an Opus TOC frame duration that does not match the selected profile.

The server truncates outgoing `message` to 200 JavaScript UTF-16 code units. Incoming parser limits are implementation details; code and fatal remain authoritative.

Common codes include:

- `invalid_message`, `invalid_offer`, `invalid_answer`, `invalid_version`, `invalid_state`;
- `unsupported_codec`, `unsupported_format`, `unsupported_profile`;
- `negotiation_failed`, `media_failed`, `invalid_media`;
- `congestion`, `playback_failed`, `finish_timeout`;
- `rtp_timeout`, `ice_disconnected`, `ice_failed`;
- `cast_unavailable`, `invalid_volume`, `volume_unavailable`;
- `unauthorized`, `hello_timeout`, `method_not_allowed`.

`invalid_volume` and `volume_unavailable` are nonfatal. They do not end a cast.

A fatal error cleans up the referenced pending or active media. A fatal connection error cleans all sessions owned by that connection. A malformed TCP message closes the TCP connection after best-effort error output; later lines from the same read are not executed. A WebSocket used for status may remain open after its owned sessions are dropped. A handshake failure closes either transport.

### 4.8. volume

```json
{"v":1,"type":"volume","level":90,"seq":2}
{"v":1,"type":"volume","level":90,"revision":7,"ack":2}
{"v":1,"type":"volume","level":90,"revision":7}
```

`level` is an integer from `0` through `150`. Volume belongs to the default audio sink (`@DEFAULT_AUDIO_SINK@`, managed with `wpctl`), not to a media session, and has no sessionId/offerId. TCP and WebSocket volume messages are available only after `ready`; the HTTP volume API is described in section 13.

A client command contains required `seq`, a positive safe integer that strictly increases per connection. Gaps are allowed so debounce may skip values. Invalid or non-increasing `seq` produces nonfatal `invalid_volume` without an ACK. Sequence and revision tracking reset on reconnect.

Every accepted command produces accepted desired state with a global, strictly increasing `revision`. The origin receives that state with `ack` equal to its `seq`; other clients receive it without `ack`. Assigning revision and sending ACK/broadcast is synchronous and ordered before any asynchronous `wpctl` result. ACK therefore means accepted desired, not an applied write. Ingress coalescing may supersede commands before acceptance and omit their ACKs, but the newest command in a connection's volume burst is retained and ACKed. HTTP POST has no seq/origin and publishes ordinary state to every WebSocket client. Initial direct volume and status snapshots carry the current `level` and `revision` without `ack`.

Clients keep a revision high-water mark and the latest local seq awaiting ACK. Frames at or below the high-water mark are ignored. An ACK older than the latest local seq does not change the UI; the latest ACK applies its level. A non-ACK frame received while awaiting ACK retains only the newest remote state and applies it only if it is newer than the ACK; outside a pending ACK it applies immediately. A newer local intent supersedes older pending remote state. Remote frames never cause a client to send another volume command by themselves, and no time-based pending flush is used.

The asynchronous writer still applies desired state latest-wins with at most one `wpctl` at a time. Intermediate levels can be skipped. If the newest write fails and a previous applied level is known, the server publishes that level to everyone as a correction with a new revision and no ack. Failure of a superseded write causes no correction. The implementation retains volume across replacement and does not reset the sink during shutdown.

### 4.9. Status frames

The status WebSocket also carries diagnostic frames. They are not media-session messages and intentionally have no `v` or session identifiers:

```json
{"type":"snapshot","lines":["newest retained log"],"level":50,"revision":7}
{"type":"line","text":"new log line"}
```

`snapshot` contains the retained history and optional current volume; when `level` is present, `revision` is required and identifies its accepted desired state. `line` contains one new diagnostic line. They are sent only after `ready`, never before authentication. A live line is UTF-8 truncated if necessary to fit 65536 bytes. A snapshot retains the newest complete lines that fit that limit, truncating a single oversized line when needed. Status history is bounded independently of the media session.

## 5. Negotiation and session state

Connection handshake state:

```text
new -> hello sent -> ready -> offer/volume permitted
```

Client cast state (after ready):

```text
idle
  -> connecting: offer, matching answer, WebRTC connected and matching active
  -> casting
  -> finishing
  -> waiting for matching finished
  -> done
```

`connecting` is one state; answer, ICE and active are not separate public states. Peer readiness and the active wait run concurrently and both must succeed before casting.

Server state:

```text
no active / pending
  -> pending accepted
  -> answer sent
  -> media ready
  -> atomic promotion to active
  -> casting
  -> finishing/draining
  -> finished and idle
```

A pending failure leaves active untouched. A stale pending completion must not become active after that pending session was superseded. A semantic invalid offer with valid IDs does not abort an existing session; a connection-level failure does.

Before a newer pending offer supersedes an older pending session, the server MUST validate and allocate the candidate. Only after successful allocation may it close the old pending session and send `replaced`. If candidate allocation fails, the server returns `cast_unavailable` for the candidate and leaves the old pending session eligible for promotion and any active session untouched.

Pending owns its own codec, peer, and playback preparation resources. It must be abortable after every asynchronous boundary.

The hello wait uses a `5000 ms` timeout. The first offer after ready uses a separate `5000 ms` timeout on TCP. Answer wait, connected/active wait, and media negotiation each use a `10000 ms` timeout. Active and peer readiness are concurrent rather than sequential 10-second waits. Browser ICE gathering has a `5000 ms` deadline; after it expires, the gathered SDP is validated and a missing host candidate fails normally. Finish uses a `10000 ms` safety timeout. No other media lifetime timeout is implied.

Normal `replaced` and `finished` do not require the server to close the status WebSocket. A native client may close its single-purpose TCP connection after local completion.

## 6. WebRTC profile

Implementations should use a complete WebRTC implementation for ICE, DTLS, SRTP, SCTP, and SDP. SoloCast does not define a replacement for these mechanisms.

- Full ICE gathering occurs before sending the offer; there is no trickle signaling.
- ICE servers are not configured. Host candidates must provide the route.
- mDNS `.local` candidates are resolved using the WebRTC implementation's mDNS lookup support. The local network must permit mDNS responses; an unresolved hostname fails ICE rather than being treated as an IP address.
- STUN/TURN and NAT traversal service configuration are outside this draft.
- DTLS-SRTP protects Opus media. WebRTC DTLS/SCTP protects FLAC media.
- A post-close UDP `ECONNREFUSED` is ignored as a transport shutdown artifact. Other UDP socket errors remain reported and do not use a global `dgram` patch.
- Opus uses one audio m-line. FLAC uses one application/DataChannel m-line and no audio/video m-line.

### 6.1. SDP profile validation

Before allocating pending media, the server parses and validates the offer. An invalid offer produces `invalid_offer` and does not replace pending or active. Invalid answer SDP or an invalid negotiated answer profile produces `invalid_answer` and is not applied.

Validation covers the real m-line, selected codec and direction, secure RTP profile for Opus, ICE credential presence, DTLS fingerprint presence, at least one host candidate in an offer, and required Opus `rtcp-mux`. Opus accepts only `UDP/TLS/RTP/SAVPF`, `UDP/TLS/RTP/SAVP`, `RTP/SAVPF`, or `RTP/SAVP` (case-insensitive); plain `RTP/AVP` and `RTP/AVPF` are rejected. ICE credentials and fingerprints are checked for required-field presence here; full ICE, DTLS, SRTP, SCTP and SDP validation remains with the WebRTC stack. Opus requires exactly one audio m-line and no video/application section. FLAC requires exactly one application/SCTP section and no audio/video section.

Opus offers use `sendonly` or `sendrecv`; Opus answers use `recvonly` or `sendrecv`. Additional unselected browser codecs are allowed, but an Opus mapping with `opus/48000/2` must be selected. Offers and answers MUST include standard `a=ptime:<frameMs>` matching the selected profile; `ptime` is not added to FMTP. If present, FMTP `minptime` MUST equal `min(frameMs, 10)`, and `maxptime` MUST be a finite integer of at least `frameMs`. `maxaveragebitrate`, if present, MUST be a finite integer no greater than 128000. `usedtx` is 0 and `stereo`/`sprop-stereo` is not explicitly 0. `maxplaybackrate` is 0 or 48000; 0 is accepted as the browser's unset/no-limit value. `useinbandfec` MUST be 0 at 5 ms and is limited to 0 or 1 at 10/20 ms.

The selected Opus payload type is used to filter received RTP. A new SSRC resets the jitter buffer, NACK state and sample clock with an explicit resync instead of mixing two sources.

The client applies the same profile validation to its answer. The WebRTC stack remains responsible for full ICE, DTLS, SRTP, SCTP and SDP negotiation.

## 7. Opus media

- RTP payload is Opus at a 48000 Hz RTP clock.
- One packet contains exactly one frame of the selected 20, 10, or 5 ms size. Multi-frame bundling is outside this profile.
- RTP timestamp increments are respectively 960, 480, or 240 ticks. Encoder input and local EOF padding use `frameMs * 48` stereo sample frames.
- The Opus TOC frame duration MUST match the selected profile; a mismatch is `invalid_media`.
- Encoder input is 48000 Hz signed 16-bit stereo.
- Recommended bitrate is 128000 bits/s.
- Recommended offer FMTP uses `minptime=min(frameMs, 10)`, `stereo=1`, `sprop-stereo=1`, and `maxaveragebitrate=128000`; `useinbandfec=1` at 10/20 ms and `useinbandfec=0` at 5 ms.
- Browser FMTP also uses `usedtx=0`.
- DTX is disabled; RTP sequence gaps therefore represent transport loss rather than silence suppression.
- With DTX disabled, an uninterrupted cast is one continuous Opus talkspurt. The RTP marker bit MUST be set on the first packet of a talkspurt and MUST be clear on every subsequent packet in that talkspurt.
- Native Node enables `OPUS_SET_INBAND_FEC(1)` when the selected profile permits FEC, and sets an expected-loss hint. An encoder may still choose not to emit LBRR for every packet or every content type.

On the negotiated Opus payload type, an empty payload is ignored for media processing, decoding, reordering, and timestamp/sample-clock advancement. It still counts as RTP traffic for the watchdog, but MUST NOT select, switch, or reset the active SSRC.

`useinbandfec` is a directional decoder preference. A receiver that can decode LBRR advertises it. It is not a requirement that both SDP documents contain the same flag, and absence of the flag does not reject an otherwise valid session. Advertising FEC on the server is allowed only after the decoder has passed real `decode_fec` tests.

NACK is separate and optional. It is negotiated with bare `nack` on the selected Opus payload type or `*`. An answer MUST NOT add NACK that was absent in the offer. NACK is used only when the resulting offer/answer negotiation and selected profile enable it. Native Node advertises NACK for profiles that permit it; browser SDP is not artificially modified to force it. Firefox may therefore use FEC/PLC without NACK. At 5 ms, NACK and in-band FEC are disabled; neither native clients nor the server advertise NACK. If an offer nevertheless advertises NACK at 5 ms, the answer does not enable it, and this alone is not `invalid_offer`. The receiver creates no NACK manager and sends no NACK. `capabilities.opus.features.nack` and `capabilities.opus.features.fec` do not override the profile. RTP RED and RTX are outside this profile.

Opus is the default codec because it has lower live latency and handles lossy networks more gracefully than reliable FLAC.

## 8. Opus reorder and loss timing

Sequence numbers order packets. RTP timestamps determine media time. A missing packet is represented by exactly its selected `frameMs` duration.

Startup uses the selected Opus profile's bounded reorder window; profile values are listed in §12. Ongoing loss generation is controlled by `PcmPlayer.playoutDeadline`, not by a separate fixed timeout or a 10-packet capacity threshold. At most 256 packets may be held before a controlled resync. `MAX_REORDER_PACKETS = 256` is a memory bound, not an early-loss trigger.

For a normal tick, contiguous packets are released for prebuffering. A gap produces at most one loss event, and only when its playout deadline has passed. Before the first playout deadline and during rebuffering, a gap instead uses the profile's reorder-window fallback: after that delay, one loss is released per tick. This prevents an unrecovered gap from blocking the prebuffer until the 256-packet overflow. A late packet before the applicable deadline is still accepted; a late duplicate after loss emission is discarded.

For a gap to an older available packet:

```text
gapPackets = forward16(nextSeq, oldest.seq)
gapTicks   = forward32(nextTimestamp, oldest.timestamp)
```

The timestamp discontinuity check requires:

```text
gapTicks == gapPackets * frameSamples
```

If it matches:

- a normal tick emits one `frameSamples`-sample loss event for the first missing packet;
- the next tick handles the next missing packet, so multi-packet losses cannot be drained as a burst;
- a forced EOS flush may emit up to 10 loss frames, then an explicit live resync/discontinuity for a larger gap;
- a gap with an immediate N+1 packet includes that packet as an optional FEC candidate without consuming it early.

If timestamps do not match, do not invent a duration. Emit an explicit discontinuity/resync. Sequence and timestamp arithmetic is wrap-safe. A jump of at least half the numeric sequence/timestamp space is treated as a reset, not as permission to allocate a huge number of frames.

The same horizon rule applies during final EOS flushing. `lastSeq + 1` is a boundary for known trailing losses and is not emitted as an additional media packet.

Recovery order for a missing packet is:

1. NACK, if negotiated and the recovery can arrive before the playout deadline.
2. If an immediate N+1 packet with real LBRR is available, `opus_decode(..., decode_fec=1)` for the missing frame with its exact duration, followed by normal decoding of N+1 at its own deadline.
3. Exact `frameSamples`-sample PLC. If the decoder cannot provide it, one `frameSamples * 4`-byte stereo silence frame.

`hasFec`/`opus_packet_has_lbrr` determines whether the next packet can be used for `decode_fec`. A packet without LBRR never triggers a speculative FEC decode. A larger gap cannot be repaired from an arbitrary later packet. The vendored decoder implements `decode_fec`, exact-frame PLC and LBRR detection; it is not simulated by the TypeScript layer.

A playback discontinuity resets the local rate/anchor. It is not silently treated as an ordinary continuous short loss. Timestamp resync also rebases the RTP-to-sample mapping at the non-negative end of the last emitted block; a backward or very large timestamp jump must not create a negative sampleIndex.

## 9. RTP and ICE watchdog for Opus

Opus has a separate active-session watchdog, independent of TCP/WebSocket control lifetime. It starts only after `active` and only counts valid Opus packets on the negotiated payload type and current SSRC, except that an empty payload on the negotiated payload type counts as watchdog traffic without selecting, switching, or resetting the active SSRC as specified in §7.

- No valid RTP after active for `3000 ms` produces `rtp_timeout`.
- No valid RTP for the selected profile's `rtpIdleTimeoutMs` after the last valid packet produces `rtp_timeout`. Profile values are listed in §12.
- `disconnected` has a `5000 ms` grace period and suppresses the ordinary idle timeout during that period. If RTP is still absent after the grace period and the profile's idle limit is exceeded, it produces `ice_disconnected`.
- Continued RTP during `disconnected` does not terminate the session.
- `failed` or `closed` produces `ice_failed` immediately.

EOS/drain disables inactivity checks. Abort/dispose clears all watchdog state and subscriptions. Errors are one-shot per activation and never masquerade as `finished`. Opus diagnostics report the age of the last valid RTP packet as `rtpIdleMs`.

## 10. NACK

The NACK manager uses public `GenericNack` and `RtcpTransportLayerFeedback` from the WebRTC stack and the receiver's public RTCP transport. It does not use the video-only `NackHandler` in `werift`. The Node sender retransmits from its RTP cache. No RTX stream is required for Opus. NACK is never a prerequisite for Firefox, Chrome, or FEC/PLC operation.

NACK delay, retry, and margin are defined in frames in §12. `nackDelayMs = nackDelayFrames * frameMs`, `nackRetryMs = nackRetryFrames * frameMs`, and `nackMarginMs = nackMarginFrames * frameMs`. Per-packet playout deadlines use `packetOffset * frameMs`.

For each missing packet, `playoutMarginMs = packetPlayoutDeadline - now`. `estimatedRttMs` is the current RTT estimate in milliseconds, primarily the smoothed ICE candidate-pair `currentRoundTripTime` converted from seconds; RTCP SR/RR may supplement it when available.

A request for a sequence is allowed only when all of the following hold:

1. NACK was negotiated and the selected profile enables it.
2. A current RTT estimate and the packet playout deadline are known.
3. The strict inequality `estimatedRttMs + nackMarginMs < playoutMarginMs` holds.

Missing RTT/deadline, equality, or a larger value blocks the request. There is no additional static minimum-lead check. This condition is reevaluated for every initial request and retry. RTT changes may suppress or re-enable NACK without changing session state or producing an error.

For a conservative comparison of profile budgets, assume a full prebuffer in steady state, a gap detected when N+1 arrives one frame after the missing packet, and up to 5 ms waiting for the scheduler:

```text
firstRttLimit  = prebufferMs - frameMs - nackDelayMs - nackSchedulerMs - nackMarginMs
secondRttLimit = firstRttLimit - nackRetryMs
```

The resulting strict upper bounds are:

| Profile | First NACK: RTT < | Second attempt: RTT < |
|---|---:|---:|
| `20-320` | 135 ms | 75 ms |
| `20-280` | 95 ms | 35 ms |
| `20-240` | 75 ms | 15 ms |
| `20-200` | 35 ms | 15 ms |
| `10-160` | 75 ms | 45 ms |
| `10-140` | 55 ms | 25 ms |
| `10-120` | 35 ms | 15 ms |
| `10-100` | 25 ms | 15 ms |

These are budget comparisons, not delivery guarantees. The actual queue deadline remains authoritative and may permit fewer attempts. In particular, the four-attempt cap does not imply that every profile can perform four useful requests.

The first request is delayed by `nackDelayMs` to allow natural reordering, and retries use `nackRetryMs`. At most 4 attempts are made per sequence and a report contains at most 32 sequence numbers. Recovered or expired sequences are removed, sequence wrap and SSRC changes reset state, `mediaSourceSsrc` comes from the incoming RTP SSRC, and retransmission failures are warnings only. The deadline/RTT condition may stop attempts earlier. At 5 ms, no NACK manager is created and loss recovery uses PLC without LBRR/in-band FEC.

## 11. FLAC DataChannel

The client creates one DataChannel before creating the offer:

- label: `solocast.media`;
- protocol: `solocast.flac.1`;
- `ordered: true`;
- no `maxRetransmits`;
- no `maxPacketLifeTime`.

The server closes a second DataChannel without attaching it to the decoder; this rejection alone MUST NOT fail the session or interrupt the original channel. The server rejects an unexpected label/protocol, unordered delivery, or limited retransmission.

The SCTP receive path converts unsupported PPIDs into controlled session errors instead of unhandled process-level rejections. Reassembly is limited to 65536 bytes per message and 4 MiB in aggregate. The application queue is additionally limited to 128 pending messages and 4 MiB before decoder preparation completes.

An unexpected DataChannel close or WebRTC failed/closed state before binary `end` fails the session and releases resources. A close after a valid `end` does not abort an already draining session.

FLAC/WASM initialization has a 10000 ms timeout in both Node and browser. Instantiation, worker, and abort failures become controlled initialization errors; a failed Node initialization invalidates its cached module and may be retried.

FLAC uses native FLAC, not Ogg. The sender and receiver use a streaming libFLAC encoder/decoder; the entire file/stream is not accumulated in memory.

### 11.1. Binary framing

Each DataChannel message contains one 24-byte little-endian header followed by a payload.

| Offset | Size | Meaning |
|---:|---:|---|
| 0 | 4 | ASCII magic `SCF1` |
| 4 | 1 | Type: 1 init, 2 audio, 3 end |
| 5 | 1 | Flags; zero |
| 6 | 2 | Reserved; zero |
| 8 | 8 | sampleIndex, uint64 little-endian |
| 16 | 4 | sampleCount, uint32 little-endian |
| 20 | 4 | payloadLength, uint32 little-endian |
| 24 | variable | Payload |

The complete message may not exceed `65536` bytes. Audio blocks contain at most 4096 stereo sample frames. The header reserves a uint64 sampleIndex, but this implementation accepts it only through `Number.MAX_SAFE_INTEGER` when converting decoded PCM indices; larger values are rejected.

### 11.2. init

- `sampleIndex = 0`.
- `sampleCount = 0`.
- Non-empty payload containing the native `fLaC` marker and initial metadata, including STREAMINFO.
- It is sent exactly once before audio.
- STREAMINFO must describe 48000 Hz, 16-bit, stereo.

### 11.3. audio

- `sampleIndex` is the first PCM sample frame represented by the block.
- `sampleCount` is in `1..4096`.
- Payload is non-empty and contains one complete FLAC frame or a sequence of complete FLAC frames with exactly `sampleCount` decoded samples.
- The receiver requires the exact next expected sampleIndex.
- The receiver verifies complete payload consumption and decoded sample counts.

The reliable ordered channel supplies transport continuity. There is no RTP-style loss buffer for FLAC.

### 11.4. end

- `sampleIndex` is the exclusive end sample after all encoded PCM.
- `sampleCount = 0`.
- `payloadLength = 0`.
- It is sent after encoder finish and all delayed encoded blocks.
- Because the channel is reliable and ordered, the server receives it after every previous audio block.
- No further media message may follow it.

The server verifies the exclusive end index, finalizes the decoder, drains PCM/playback, and then sends control `finished`.

### 11.5. Backpressure

The sender serializes writes and monitors `bufferedAmount`.

Current local policy uses a 1 MiB high watermark and a 256 KiB low watermark. After high is exceeded, sending resumes after the low event and a recheck. Waiting is abortable by close, replacement, error, or timeout before `end`. After the final `end` has been handed to the channel, a channel close may terminate the local drain without producing a capture error; it never replaces the correlated control `finished` or its timeout.

A zero buffered amount means transport buffers drained; it does not mean decoding or playback completed. `finished` is still required.

A file source can pause and resume reading. Persistent congestion on a live source fails with `congestion`; stale PCM is not later presented as current live audio and samples are not silently discarded.

## 12. Playout and drift

Opus supports twelve fixed latency profiles. A profile ID is `<frameMs>-<nominalMs>`, and its nominal suffix MUST equal `prebufferMs + playbackLatencyMs`.

| Profile | Frame | Prebuffer | Max buffer | Reorder window | Playback latency | Nominal receiver buffer | RTP idle timeout | NACK delay/retry/margin |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `20-320` | 20 ms | 240 ms | 440 ms | 80 ms | 80 ms | 320 ms | 30000 ms | 40/60/40 ms |
| `20-280` | 20 ms | 200 ms | 400 ms | 80 ms | 80 ms | 280 ms | 30000 ms | 40/60/40 ms |
| `20-240` | 20 ms | 160 ms | 360 ms | 60 ms | 80 ms | 240 ms | 30000 ms | 40/60/20 ms |
| `20-200` | 20 ms | 120 ms | 320 ms | 40 ms | 80 ms | 200 ms | 30000 ms | 40/20/20 ms |
| `10-160` | 10 ms | 120 ms | 220 ms | 40 ms | 40 ms | 160 ms | 30000 ms | 10/30/20 ms |
| `10-140` | 10 ms | 100 ms | 200 ms | 40 ms | 40 ms | 140 ms | 30000 ms | 10/30/20 ms |
| `10-120` | 10 ms | 80 ms | 180 ms | 30 ms | 40 ms | 120 ms | 30000 ms | 10/20/20 ms |
| `10-100` | 10 ms | 60 ms | 160 ms | 20 ms | 40 ms | 100 ms | 30000 ms | 10/10/10 ms |
| `5-70` | 5 ms | 50 ms | 150 ms | 20 ms | 20 ms | 70 ms | 10000 ms | off |
| `5-60` | 5 ms | 40 ms | 140 ms | 20 ms | 20 ms | 60 ms | 10000 ms | off |
| `5-50` | 5 ms | 30 ms | 130 ms | 15 ms | 20 ms | 50 ms | 10000 ms | off |
| `5-40` | 5 ms | 20 ms | 120 ms | 10 ms | 20 ms | 40 ms | 10000 ms | off |

All profiles use 48000 Hz stereo, 128000 bits/s, `maxaveragebitrate=128000`, `usedtx=0`, `stereo=1`, `sprop-stereo=1`, a 5 ms media scheduler, and, where NACK is enabled, a 5 ms NACK scheduler. Frame-derived values are:

| Frame | Samples | ptime | minptime | Packet rate | In-band FEC |
|---:|---:|---:|---:|---:|:---:|
| 20 ms | 960 | 20 | 10 | 50/s | on |
| 10 ms | 480 | 10 | 10 | 100/s | on |
| 5 ms | 240 | 5 | 5 | 200/s | off |

For every profile, `maxBufferMs = prebufferMs + max(10 * frameMs, 100 ms)`. The headroom above the prebuffer is therefore 200 ms at 20 ms and 100 ms at 10/5 ms. Because PCM playout normally consumes 20 ms blocks, this provides ten output blocks of overflow headroom at 20 ms and five at 10/5 ms. The limit does not raise the nominal receiver latency.

NACK timing is canonically defined in frames:

| Profile | Delay frames | Retry frames | Margin frames |
|---|---:|---:|---:|
| `20-320`, `20-280` | 2 | 3 | 2 |
| `20-240` | 2 | 3 | 1 |
| `20-200` | 2 | 1 | 1 |
| `10-160`, `10-140` | 1 | 3 | 2 |
| `10-120` | 1 | 2 | 2 |
| `10-100` | 1 | 1 | 1 |
| `5-*` | off | off | off |

The server selects a full profile ID with `--opus-profile` or `NS_OPUS_PROFILE`; the default is `20-280`. `--help` lists every valid ID. Unknown or malformed values are rejected with the expected `<frameMs>-<nominalMs>` format and an example. `--opus-diagnostics` enables aggregate Opus diagnostics and is off by default. These settings configure the Opus media path.

Nominal receiver buffer means `prebufferMs + playbackLatencyMs`; it is not an end-to-end microphone-to-speaker measurement. `reorderWindowMs` is a startup/rebuffer allowance, while `playbackLatencyMs` is a fixed output-device cost outside the PCM queue and its NACK budget. `maxBufferMs` is an overflow threshold, not a jitter buffer; exceeding it resynchronizes the queue back to the prebuffer target.

Opus and FLAC feed a common PCM player with variable-size blocks containing sampleIndex, sampleCount, PCM, and an optional discontinuity marker.

The player:

- uses the selected prebuffer and maximum buffer for Opus, with defaults of approximately 500 ms and 4 seconds respectively for FLAC;
- does not assume one input buffer equals 20 ms;
- outputs normally in 20 ms blocks and preserves a shorter final block at clean EOS;
- rebuffers the current session after an underrun;
- uses responsive drift control for Opus with a 5 ms deadband, a 5-second correction horizon, 0.25 smoothing, and a playback-rate range of 0.992–1.008;
- uses the default FLAC drift controller with a 20 ms deadband, target-relative 0.0005 gain, 0.1 smoothing, and a playback-rate range of 0.998–1.002;
- honors playback backpressure and does not dump the entire queue at EOS or after a delayed timer.

The drift controller is for one receiver. It does not provide NTP synchronization or sample-aligned multiroom playback. Adaptive resampling means the final device output is not guaranteed bit-perfect even though FLAC transport and decoding are lossless before that stage.

The casting playback process is dedicated to a session. Clean finish ends its input and waits for the process to drain/exit. Abort is immediate and idempotent.

`finished` means the defined playback drain completed. It cannot prove that a person physically heard the audio.

## 13. Security and deployment limits

Control authentication is optional and connection-scoped. Configure `--auth-token` or `NS_AUTH_TOKEN` on the server and Node client; the browser sends the token from `?token=` in hello. A configured token is required for hello on TCP and WebSocket. HTTP `POST /volume` authentication is request-scoped and uses `Authorization: Bearer <token>`. `GET /volume` is read-only and public. Successful HTTP volume responses include `level` and its accepted-state `revision`; POST does not include `seq` or `ack`. Legacy GET mutations (`/volume?level=...` and `/volume/:level`) return 405 and have no side effects; use POST. A missing or invalid HTTP bearer returns 401 with `WWW-Authenticate: Bearer`.

SRTP/DTLS protects media after negotiation but does not replace authentication. A token on an unencrypted LAN can be observed; use WSS/HTTPS or another protected transport outside a trusted LAN. Tokens must not be logged. The two-phase takeover prevents accidental interruption before a replacement is ready; it does not replace authorization.

Discovery, multiroom synchronization, STUN/TURN, NAT traversal, 2.5/40/60/120 ms Opus frames, multi-frame Opus packets, RED, and RTX are outside this draft.
