import { expect, test } from "vitest";
import { FRAME_CHANNELS, SAMPLE_RATE } from "../shared/constants.ts";
import { monitorArgs, parseDefaultMonitor } from "./capture.ts";

test("monitorArgs builds raw pw-record capture arguments", () => {
  expect(monitorArgs(20, "alsa_output.pci.monitor")).toEqual([
    "pw-record",
    "--raw",
    "--format=s16",
    `--rate=${SAMPLE_RATE}`,
    `--channels=${FRAME_CHANNELS}`,
    "--latency=20ms",
    "--target=alsa_output.pci.monitor",
    "-",
  ]);
});

test("monitorArgs keeps an explicit target unchanged", () => {
  expect(monitorArgs(10, "@DEFAULT_MONITOR@")).toEqual([
    "pw-record",
    "--raw",
    "--format=s16",
    `--rate=${SAMPLE_RATE}`,
    `--channels=${FRAME_CHANNELS}`,
    "--latency=10ms",
    "--target=@DEFAULT_MONITOR@",
    "-",
  ]);
});

test("parseDefaultMonitor reads the default sink node name", () => {
  const text = [
    "id 47, type PipeWire:Interface:Node",
    "  * node.name = \"alsa_output.pci-0000_00_1f.3.analog-stereo\"",
    "  * node.description = \"Built-in Audio Analog Stereo\"",
    "",
  ].join("\n");
  expect(parseDefaultMonitor(text)).toBe("alsa_output.pci-0000_00_1f.3.analog-stereo.monitor");
});

test("parseDefaultMonitor returns undefined without node.name", () => {
  const text = [
    "id 47, type PipeWire:Interface:Node",
    "  * node.description = \"Built-in Audio Analog Stereo\"",
    "  * node.nick = \"Built-in Audio\"",
    "",
  ].join("\n");
  expect(parseDefaultMonitor(text)).toBeUndefined();
});
