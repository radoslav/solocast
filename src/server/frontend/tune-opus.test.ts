import { expect, test } from "vitest";
import { OPUS_FMTP } from "../../shared/constants.ts";
import { tuneOpus } from "./tune-opus.ts";

test("uses standard a=ptime for 10 ms without adding ptime to FMTP", () => {
  const sdp = [
    "v=0",
    "a=rtpmap:111 opus/48000/2",
    "a=ptime:20",
    "a=fmtp:111 minptime=10;useinbandfec=1",
    "",
  ].join("\r\n");
  const tuned = tuneOpus(sdp, "10-120");
  const fmtp = tuned.split(/\r\n/).find((line) => line.startsWith("a=fmtp:111"));
  expect(tuned).toContain("a=ptime:10");
  expect(fmtp).toContain("minptime=10");
  expect(fmtp).not.toMatch(/(?:^|;)ptime=10(?:;|$)/);
  expect(tuned).not.toContain("a=ptime:20");
});

test("keeps one opus fmtp when Chrome splits rtpmap and fmtp", () => {
  const sdp = [
    "v=0",
    "a=rtpmap:111 opus/48000/2",
    "a=rtcp-fb:111 transport-cc",
    "a=fmtp:111 minptime=10;useinbandfec=1",
    "a=rtpmap:63 red/48000/2",
    "a=fmtp:63 111/111",
    "a=ptime:20",
    "a=candidate:1 1 udp 1 192.0.2.1 9 typ host",
    "",
  ].join("\r\n");
  const tuned = tuneOpus(sdp);
  const fmtp = tuned.split(/\r\n/).filter((line) => line.startsWith("a=fmtp:111"));
  expect(fmtp).toEqual([`a=fmtp:111 ${OPUS_FMTP};usedtx=0`]);
  expect(tuned).toContain("a=rtpmap:111 opus/48000/2");
  expect(tuned).toContain("useinbandfec=1");
  expect(tuned.match(/a=ptime:20/g)).toEqual(["a=ptime:20"]);
  expect(tuned).toContain("a=fmtp:63 111/111");
  expect(tuned).toContain("a=candidate:1 1 udp 1 192.0.2.1 9 typ host");
});
