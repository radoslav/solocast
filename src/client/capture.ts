import { FRAME_CHANNELS, FRAME_MS, SAMPLE_RATE, type OpusFrameSize } from "../shared/constants.ts";
import { spawnCommand } from "../shared/process.ts";
import { collectText } from "../shared/stdio.ts";
import { openPcmSource, type PcmSource } from "./wav.ts";

export function monitorArgs(frameMs: OpusFrameSize, target: string): string[] {
  return [
    "pw-record",
    "--raw",
    "--format=s16",
    `--rate=${SAMPLE_RATE}`,
    `--channels=${FRAME_CHANNELS}`,
    `--latency=${frameMs}ms`,
    `--target=${target}`,
    "-",
  ];
}

export function parseDefaultMonitor(text: string): string | undefined {
  const match = text.match(/node\.name\s*=\s*"([^"]+)"/);
  return match ? `${match[1]}.monitor` : undefined;
}

export async function openMonitorSource(options: { realtime?: boolean; frameMs?: OpusFrameSize } = {}): Promise<PcmSource> {
  const frameMs = options.frameMs ?? FRAME_MS;
  const target = await resolveMonitorTarget();
  return openPcmSource(monitorArgs(frameMs, target), "pw-record", { realtime: options.realtime, frameMs });
}

async function resolveMonitorTarget(): Promise<string> {
  const override = process.env.NS_MONITOR_TARGET;
  if (override) {
    return override;
  }
  let target: string | undefined;
  try {
    const proc = spawnCommand(["wpctl", "inspect", "@DEFAULT_AUDIO_SINK@"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    void collectText(proc.stderr).catch(() => undefined);
    const [code, stdout] = await Promise.all([proc.exited, collectText(proc.stdout)]);
    target = code === 0 ? parseDefaultMonitor(stdout) : undefined;
  } catch {
    target = undefined;
  }
  if (!target) {
    throw new Error("cannot resolve default monitor (set NS_MONITOR_TARGET)");
  }
  return target;
}
