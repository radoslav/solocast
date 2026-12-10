import { describe, expect, test } from "vitest";
import { TEST_FINGERPRINT, TEST_HOST_CANDIDATE } from "../test/fixtures.ts";
import { SignalError } from "./protocol.ts";
import { opusFrameMs, type LatencyProfileName } from "./latency-profile.ts";
import {
  validateAnswerSdp,
  validateOfferSdp,
  type SdpDirection,
  type SdpProfile,
} from "./sdp-profile.ts";

const OPUS_FMTP = "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;ptime=20;maxplaybackrate=48000;usedtx=0;maxaveragebitrate=128000;maxptime=40";
const HOST_CANDIDATE = TEST_HOST_CANDIDATE;
const FINGERPRINT = TEST_FINGERPRINT;

function opusOffer(fmtp = OPUS_FMTP): string {
  return `${[
    "v=0",
    "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "a=msid-semantic: WMS",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8 13 110 126",
    "c=IN IP4 0.0.0.0",
    "a=rtcp:9 IN IP4 0.0.0.0",
    "a=ice-ufrag:4iQe",
    "a=ice-pwd:3k9J4yV4n8n2nN7m3kL0fQ1s",
    FINGERPRINT,
    "a=setup:actpass",
    "a=mid:0",
    "a=sendonly",
    "a=rtcp-mux",
    "a=ptime:20",
    "a=rtpmap:111 opus/48000/2",
    "a=rtcp-fb:111 transport-cc",
    `a=fmtp:111 ${fmtp}`,
    "a=rtpmap:63 red/48000/2",
    "a=fmtp:63 111/111",
    "a=rtpmap:9 G722/8000",
    "a=rtpmap:0 PCMU/8000",
    "a=rtpmap:8 PCMA/8000",
    "a=rtpmap:13 CN/8000",
    "a=rtpmap:110 ISAC/16000",
    "a=rtpmap:126 telephone-event/8000",
    "a=fmtp:126 0-16",
    "a=ssrc:2566107569 cname:t9YU8M1UxTF8Y1A1",
    HOST_CANDIDATE,
    "a=end-of-candidates",
    "",
  ].join("\r\n")}`;
}

function opusAnswer(fmtp = OPUS_FMTP): string {
  return opusOffer(fmtp)
    .replace("a=setup:actpass", "a=setup:active")
    .replace("a=sendonly", "a=recvonly");
}

function profiledOpusOffer(profile: LatencyProfileName): string {
  const frameMs = opusFrameMs(profile);
  return opusOffer()
    .replace("a=ptime:20", `a=ptime:${frameMs}`)
    .replace("ptime=20", `ptime=${frameMs}`)
    .replace("minptime=10", `minptime=${Math.min(frameMs, 10)}`)
    .replace("useinbandfec=1", `useinbandfec=${frameMs === 5 ? 0 : 1}`);
}

function flacOffer(direction?: SdpDirection): string {
  return `${[
    "v=0",
    "o=- 298793361 1 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    "a=ice-ufrag:flac",
    "a=ice-pwd:8d7d6f5g4h3j2k1l9p0o7i6u",
    FINGERPRINT,
    "a=setup:actpass",
    "a=mid:0",
    ...(direction ? [`a=${direction}`] : []),
    "a=sctp-port:5000",
    "a=max-message-size:262144",
    HOST_CANDIDATE,
    "a=end-of-candidates",
    "",
  ].join("\r\n")}`;
}

function withoutLines(sdp: string, ...prefixes: string[]): string {
  return sdp.split("\r\n").filter((line) => !prefixes.some((prefix) => line.startsWith(prefix))).join("\r\n");
}

function withFeedback(sdp: string, feedback: string): string {
  return sdp.replace("a=rtcp-fb:111 transport-cc", `a=rtcp-fb:111 transport-cc\r\n${feedback}`);
}

function expectInvalid(run: () => unknown, code: "invalid_offer" | "invalid_answer", message: string): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(SignalError);
  if (thrown instanceof SignalError) {
    expect(thrown.code).toBe(code);
    expect(thrown.message).toContain(message);
  }
}

function opusProfile(overrides: Partial<SdpProfile> = {}): SdpProfile {
  return {
    codec: "opus",
    sdp: opusOffer(),
    direction: "sendonly",
    payloadType: 111,
    nack: false,
    fec: true,
    opusProfile: "20-280",
    ...overrides,
  };
}

describe("SDP offer profiles", () => {
  test("selects Opus among additional browser codecs and preserves raw SDP", () => {
    const sdp = opusOffer();
    expect(validateOfferSdp("opus", sdp)).toEqual({
      codec: "opus",
      sdp,
      direction: "sendonly",
      payloadType: 111,
      nack: false,
      fec: true,
      opusProfile: "20-280",
    });
  });

  test("accepts one FLAC SCTP DataChannel without a direction attribute", () => {
    const sdp = flacOffer();
    const offer = validateOfferSdp("flac", sdp);
    expect(offer).toEqual({ codec: "flac", sdp, direction: "sendrecv", nack: false, fec: false });
    expect(validateAnswerSdp("flac", offer, flacOffer("inactive"))).toMatchObject({
      codec: "flac",
      direction: "inactive",
      nack: false,
      fec: false,
    });
  });

  test("accepts session-level ICE credentials and fingerprint", () => {
    const mediaLevel = ["a=ice-ufrag:", "a=ice-pwd:", "a=fingerprint:"];
    let sdp = withoutLines(opusOffer(), ...mediaLevel);
    sdp = sdp.replace(
      "a=msid-semantic: WMS",
      "a=msid-semantic: WMS\r\na=ice-ufrag:session\r\na=ice-pwd:session-password-123456\r\n" + FINGERPRINT,
    );
    expect(validateOfferSdp("opus", sdp)).toMatchObject({ payloadType: 111 });
  });

  test("requires v=0 and exactly one appropriate m-line", () => {
    expectInvalid(() => validateOfferSdp("opus", opusOffer().replace("v=0", "v=1")), "invalid_offer", "version");
    expectInvalid(() => validateOfferSdp("opus", "v=0\r\nm=\r\n"), "invalid_offer", "one audio m-line");
    expectInvalid(
      () => validateOfferSdp("opus", `${opusOffer()}m=video 0 UDP/TLS/RTP/SAVPF 96\r\n`),
      "invalid_offer",
      "exactly one media",
    );
    expectInvalid(
      () => validateOfferSdp("opus", flacOffer()),
      "invalid_offer",
      "one audio m-line",
    );
    expectInvalid(
      () => validateOfferSdp("flac", opusOffer()),
      "invalid_offer",
      "application/SCTP",
    );
    expectInvalid(
      () => validateOfferSdp("flac", flacOffer().replace("UDP/DTLS/SCTP", "UDP/TLS/RTP/SAVPF")),
      "invalid_offer",
      "application/SCTP",
    );
    expectInvalid(
      () => validateOfferSdp("flac", `${flacOffer()}m=audio 0 UDP/TLS/RTP/SAVPF 111\r\n`),
      "invalid_offer",
      "exactly one media",
    );
  });

  test("rejects insecure Opus RTP profiles in offers and answers", () => {
    for (const protocol of ["RTP/AVP", "RTP/AVPF"]) {
      expectInvalid(
        () => validateOfferSdp("opus", opusOffer().replace("UDP/TLS/RTP/SAVPF", protocol)),
        "invalid_offer",
        "secure RTP",
      );
      expectInvalid(
        () => validateAnswerSdp("opus", opusProfile(), opusAnswer().replace("UDP/TLS/RTP/SAVPF", protocol)),
        "invalid_answer",
        "secure RTP",
      );
    }
  });

  test("enforces Opus directions but not FLAC directions", () => {
    for (const direction of ["recvonly", "inactive"] as const) {
      expectInvalid(
        () => validateOfferSdp("opus", opusOffer().replace("a=sendonly", `a=${direction}`)),
        "invalid_offer",
        "direction",
      );
    }
    expect(validateOfferSdp("opus", withoutLines(opusOffer(), "a=sendonly")).direction).toBe("sendrecv");
    for (const direction of ["sendonly", "recvonly", "sendrecv", "inactive"] as const) {
      expect(validateOfferSdp("flac", flacOffer(direction)).direction).toBe(direction);
    }
  });

  test("requires selected stereo Opus at 48 kHz in the advertised payload types", () => {
    expectInvalid(() => validateOfferSdp("opus", withoutLines(opusOffer(), "a=rtpmap:111 ")), "invalid_offer", "missing Opus");
    for (const rtpmap of ["opus/48000", "opus/48000/1", "opus/44100/2"]) {
      expectInvalid(
        () => validateOfferSdp("opus", opusOffer().replace("opus/48000/2", rtpmap)),
        "invalid_offer",
        "opus/48000/2",
      );
    }
    expectInvalid(
      () => validateOfferSdp("opus", opusOffer().replace("SAVPF 111 63", "SAVPF 63")),
      "invalid_offer",
      "not advertised",
    );
    expectInvalid(
      () => validateOfferSdp("opus", opusOffer().replace("a=rtpmap:111", "a=rtpmap:128")),
      "invalid_offer",
      "invalid Opus payload type",
    );
    expectInvalid(
      () => validateOfferSdp("opus", opusOffer().replace("SAVPF 111", "SAVPF abc")),
      "invalid_offer",
      "invalid payload type",
    );
  });

  test("requires rtcp-mux and ptime matching the selected profile", () => {
    expectInvalid(() => validateOfferSdp("opus", withoutLines(opusOffer(), "a=rtcp-mux")), "invalid_offer", "rtcp-mux");
    expectInvalid(() => validateOfferSdp("opus", withoutLines(opusOffer(), "a=ptime:20")), "invalid_offer", "ptime must be 20");
    expectInvalid(
      () => validateOfferSdp("opus", opusOffer().replace("a=ptime:20", "a=ptime:10")),
      "invalid_offer",
      "ptime must be 20",
    );
  });

  test("requires ICE ufrag, ICE pwd, fingerprint and a host candidate", () => {
    for (const [prefix, message] of [
      ["a=ice-ufrag:", "ICE ufrag"],
      ["a=ice-pwd:", "ICE pwd"],
      ["a=fingerprint:", "fingerprint"],
      ["a=candidate:", "host ICE candidate"],
    ] as const) {
      expectInvalid(() => validateOfferSdp("opus", withoutLines(opusOffer(), prefix)), "invalid_offer", message);
    }
    const reflexiveOnly = opusOffer().replace(
      HOST_CANDIDATE,
      "a=candidate:1 1 udp 1686052607 203.0.113.20 40000 typ srflx raddr 192.0.2.10 rport 50000",
    );
    expectInvalid(() => validateOfferSdp("opus", reflexiveOnly), "invalid_offer", "host ICE candidate");
    expectInvalid(() => validateOfferSdp("flac", withoutLines(flacOffer(), "a=ice-pwd:")), "invalid_offer", "ICE pwd");
  });

  test("validates selected Opus FMTP and ignores unselected codec parameters", () => {
    for (const [name, valid, invalidValue, message] of [
      ["ptime", "20", "10", "ptime must be 20"],
      ["maxplaybackrate", "48000", "44100", "maxplaybackrate must be 0 or 48000"],
      ["usedtx", "0", "1", "usedtx must be 0"],
      ["stereo", "1", "0", "stereo must be 1"],
      ["sprop-stereo", "1", "0", "sprop-stereo must be 1"],
      ["useinbandfec", "1", "2", "useinbandfec must be 0 or 1"],
      ["useinbandfec", "1", "", "useinbandfec must be 0 or 1"],
      ["maxptime", "40", "not-a-number", "maxptime must be at least"],
      ["maxaveragebitrate", "128000", "not-a-number", "maxaveragebitrate must not exceed"],
    ] as const) {
      const fmtp = OPUS_FMTP.replace(`${name}=${valid}`, `${name}=${invalidValue}`);
      expectInvalid(() => validateOfferSdp("opus", opusOffer(fmtp)), "invalid_offer", message);
    }
    expect(validateOfferSdp("opus", opusOffer("minptime=10;useinbandfec=0;maxaveragebitrate=128000"))).toMatchObject({
      fec: false,
      payloadType: 111,
    });
    expectInvalid(
      () => validateOfferSdp("opus", opusOffer().replace("a=rtcp-mux", "a=rtcp-mux\r\na=maxptime:not-a-number")),
      "invalid_offer",
      "maxptime must be at least",
    );
  });

  test("validates ptime, FEC and NACK against each selected frame profile", () => {
    for (const profile of ["20-280", "10-140", "5-40"] as const) {
      const sdp = profiledOpusOffer(profile);
      expect(validateOfferSdp("opus", sdp, profile)).toMatchObject({
        opusProfile: profile,
        fec: profile !== "5-40",
        nack: false,
      });
      const withNack = withFeedback(sdp, "a=rtcp-fb:111 nack");
      expect(validateOfferSdp("opus", withNack, profile).nack).toBe(profile !== "5-40");
    }
    expectInvalid(
      () => validateOfferSdp("opus", profiledOpusOffer("5-40").replace("useinbandfec=0", "useinbandfec=1"), "5-40"),
      "invalid_offer",
      "useinbandfec must be 0 at 5 ms",
    );
    expectInvalid(
      () => validateOfferSdp("opus", profiledOpusOffer("10-140").replace("minptime=10", "minptime=5"), "10-140"),
      "invalid_offer",
      "minptime must be 10",
    );
  });

  test("detects only bare NACK on the selected payload type or wildcard", () => {
    expect(validateOfferSdp("opus", withFeedback(opusOffer(), "a=rtcp-fb:111 nack")).nack).toBe(true);
    expect(validateOfferSdp("opus", withFeedback(opusOffer(), "a=rtcp-fb:* nack")).nack).toBe(true);
    expect(validateOfferSdp("opus", withFeedback(opusOffer(), "a=rtcp-fb:126 nack")).nack).toBe(false);
    expect(validateOfferSdp("opus", withFeedback(opusOffer(), "a=rtcp-fb:111 nack pli")).nack).toBe(false);
  });
  test("accepts Firefox's unset maxplaybackrate", () => {
    expect(validateOfferSdp("opus", opusOffer("maxplaybackrate=0")).payloadType).toBe(111);
  });
});

describe("SDP answer negotiation", () => {
  test("requires answer directions and reports invalid_answer for common failures", () => {
    const offer = validateOfferSdp("opus", opusOffer());
    for (const direction of ["sendonly", "inactive"] as const) {
      expectInvalid(
        () => validateAnswerSdp("opus", offer, opusAnswer().replace("a=recvonly", `a=${direction}`)),
        "invalid_answer",
        "direction",
      );
    }
    expectInvalid(
      () => validateAnswerSdp("opus", offer, withoutLines(opusAnswer(), "a=fingerprint:")),
      "invalid_answer",
      "fingerprint",
    );
  });

  test("requires the answer Opus payload type to match the offer", () => {
    const offer = validateOfferSdp("opus", opusOffer());
    const answer = opusAnswer()
      .replace("SAVPF 111", "SAVPF 112")
      .replace("a=rtpmap:111", "a=rtpmap:112")
      .replace("a=rtcp-fb:111", "a=rtcp-fb:112")
      .replace("a=fmtp:111", "a=fmtp:112");
    expectInvalid(() => validateAnswerSdp("opus", offer, answer), "invalid_answer", "does not match");
  });

  test("rejects answer-only NACK, including wildcard NACK", () => {
    const offer = validateOfferSdp("opus", opusOffer());
    for (const feedback of ["a=rtcp-fb:111 nack", "a=rtcp-fb:* nack"]) {
      expectInvalid(
        () => validateAnswerSdp("opus", offer, withFeedback(opusAnswer(), feedback)),
        "invalid_answer",
        "adds NACK",
      );
    }
  });

  test("accepts answer NACK omission and intersects NACK when both advertise it", () => {
    const offer = validateOfferSdp("opus", withFeedback(opusOffer(), "a=rtcp-fb:111 nack"));
    expect(validateAnswerSdp("opus", offer, opusAnswer()).nack).toBe(false);
    expect(validateAnswerSdp("opus", offer, withFeedback(opusAnswer(), "a=rtcp-fb:* nack"))).toMatchObject({
      payloadType: 111,
      nack: true,
    });
  });

  test("treats useinbandfec as directional rather than requiring intersection", () => {
    const noFec = "minptime=10;useinbandfec=0";
    const withFec = "minptime=10;useinbandfec=1";
    const offerWithoutFec = validateOfferSdp("opus", opusOffer(noFec));
    expect(validateAnswerSdp("opus", offerWithoutFec, opusAnswer(withFec)).fec).toBe(true);
    const offerWithFec = validateOfferSdp("opus", opusOffer(withFec));
    expect(validateAnswerSdp("opus", offerWithFec, opusAnswer(noFec)).fec).toBe(false);
  });

  test("strict gathered answers require a host candidate without changing ordinary answer validation", () => {
    const opus = validateOfferSdp("opus", opusOffer());
    const opusWithoutCandidates = withoutLines(opusAnswer(), "a=candidate:");
    expect(opusWithoutCandidates).toContain("a=end-of-candidates");
    expect(validateAnswerSdp("opus", opus, opusWithoutCandidates)).toMatchObject({ codec: "opus" });
    expectInvalid(
      () => validateAnswerSdp("opus", opus, opusWithoutCandidates, { requireHostCandidate: true }),
      "invalid_answer",
      "missing host ICE candidate",
    );
    expect(validateAnswerSdp("opus", opus, opusAnswer(), { requireHostCandidate: true })).toMatchObject({ codec: "opus" });
    expectInvalid(
      () => validateAnswerSdp("opus", opus, opusAnswer().replace(" typ host ", " typ srflx "), { requireHostCandidate: true }),
      "invalid_answer",
      "missing host ICE candidate",
    );

    const flac = validateOfferSdp("flac", flacOffer());
    const flacWithoutCandidates = withoutLines(flacOffer(), "a=candidate:");
    expect(validateAnswerSdp("flac", flac, flacWithoutCandidates)).toMatchObject({ codec: "flac" });
    expectInvalid(
      () => validateAnswerSdp("flac", flac, flacWithoutCandidates, { requireHostCandidate: true }),
      "invalid_answer",
      "missing host ICE candidate",
    );
  });

  test("rejects mismatched offer and answer codec profiles", () => {
    expectInvalid(
      () => validateAnswerSdp("flac", opusProfile(), flacOffer()),
      "invalid_answer",
      "codecs do not match",
    );
  });
});
