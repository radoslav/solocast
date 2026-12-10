import { opusFmtpForProfile } from "../../shared/sdp-profile.ts";
import { LATENCY_PROFILES, type LatencyProfileName } from "../../shared/latency-profile.ts";

export function tuneOpus(sdp: string, profile: LatencyProfileName = "20-280"): string {
  const lines = sdp.split(/\r\n|\n/);
  const opusPts = new Set<string>();
  for (const line of lines) {
    const rtp = line.match(/^a=rtpmap:(\d+) opus\/48000/i);
    if (rtp?.[1]) {
      opusPts.add(rtp[1]);
    }
  }
  const fmtp = opusFmtpForProfile(profile, true);
  const { frameMs } = LATENCY_PROFILES[profile];
  const out: string[] = [];
  for (const line of lines) {
    if (/^a=ptime:/i.test(line)) {
      continue;
    }
    const existingFmtp = line.match(/^a=fmtp:(\d+)(?:\s|$)/i);
    if (existingFmtp?.[1] && opusPts.has(existingFmtp[1])) {
      continue;
    }
    const rtp = line.match(/^a=rtpmap:(\d+) opus\/48000/i);
    if (rtp) {
      const pt = rtp[1]!;
      out.push(`a=rtpmap:${pt} opus/48000/2`);
      out.push(`a=fmtp:${pt} ${fmtp}`);
      out.push(`a=ptime:${frameMs}`);
      continue;
    }
    out.push(line);
  }
  return out.join("\r\n");
}
