import { describe, expect, test } from "vitest";
import { clampVolume, createVolumeEditor, parseKeys, renderVolume, volumeDraft, volumeHelp, type KeyState } from "./volume-tui.ts";

describe("volume slider", () => {
  test("- and = step by 1 and arrows match", () => {
    const state: KeyState = { pending: [] };
    expect(parseKeys(state, Buffer.from("-=[]+q")).map((key) => key.kind)).toEqual([
      "down",
      "up",
      "none",
      "none",
      "none",
      "quit",
    ]);
    expect(parseKeys(state, Buffer.from([0x1b]))).toEqual([]);
    expect(parseKeys(state, Buffer.from("[C"))).toEqual([{ kind: "up" }]);
    expect(parseKeys(state, Buffer.from([0x03]))).toEqual([{ kind: "quit" }]);
  });

  test("render is the status line", () => {
    expect(renderVolume(undefined, "")).toBe("Volume: -- [--------------------]");
    expect(renderVolume(0, "")).toBe("Volume: 0% [--------------------]");
    expect(renderVolume(48, "")).toBe("Volume: 48% [######--------------]");
    expect(renderVolume(150, "9")).toBe("Volume: 9 [####################]");
    expect(volumeHelp).toBe(
      "Volume Control\n\n  - / ← / ↓    Decrease volume (-1)\n  = / → / ↑    Increase volume (+1)\n\n  0-9          Set volume directly\n  Enter        Confirm\n  Backspace    Delete digit\n\n  q / Ctrl+C   Quit\n\n",
    );
  });

  test("draft rejects 151", () => {
    expect(clampVolume(0, -1)).toBe(0);
    expect(clampVolume(150, 1)).toBe(150);
    expect(volumeDraft("151")).toBeUndefined();
    expect(volumeDraft("40.0")).toBeUndefined();
    expect(volumeDraft("0")).toBe(0);
  });
});

describe("volume editor seq revision synchronization", () => {
  test("delayed initial state and older ACK cannot roll back the latest local level", () => {
    const harness = createEditorHarness(40);
    harness.editor.setRemote({ level: 40, revision: 0 });

    harness.editor.nudge(1);
    harness.editor.nudge(1);
    harness.editor.setRemote({ level: 40, revision: 0 });
    harness.editor.setRemote({ level: 41, revision: 1, ack: 1 });
    expect(harness.editor.level()).toBe(42);
    harness.editor.setRemote({ level: 42, revision: 2, ack: 2 });

    expect(harness.sent).toEqual([
      { level: 41, seq: 1 },
      { level: 42, seq: 2 },
    ]);
    expect(harness.editor.level()).toBe(42);
  });

  test("stale revisions are ignored and remote state waits for the latest ACK", () => {
    const harness = createEditorHarness(40);
    harness.editor.setRemote({ level: 40, revision: 0 });
    harness.editor.nudge(1);
    harness.editor.setRemote({ level: 30, revision: 0 });
    harness.editor.setRemote({ level: 35, revision: 1 });
    expect(harness.editor.level()).toBe(41);

    harness.editor.setRemote({ level: 41, revision: 2, ack: 1 });
    expect(harness.editor.level()).toBe(41);
    harness.editor.setRemote({ level: 35, revision: 2 });
    expect(harness.editor.level()).toBe(41);
    harness.editor.setRemote({ level: 36, revision: 3 });
    expect(harness.editor.level()).toBe(36);
  });

  test("a newer pending remote wins over an older matching ACK", () => {
    const harness = createEditorHarness(40);
    harness.editor.setRemote({ level: 40, revision: 0 });
    harness.editor.nudge(1);
    harness.editor.setRemote({ level: 50, revision: 2 });
    harness.editor.setRemote({ level: 41, revision: 1, ack: 1 });

    expect(harness.editor.level()).toBe(50);
    expect(harness.sent).toEqual([{ level: 41, seq: 1 }]);
  });

  test("unexpected ACK does not change the local level", () => {
    const harness = createEditorHarness(40);
    harness.editor.nudge(1);
    harness.editor.setRemote({ level: 99, revision: 1, ack: 2 });
    expect(harness.editor.level()).toBe(41);
    harness.editor.setRemote({ level: 99, revision: 2, ack: 1 });
    expect(harness.editor.level()).toBe(99);
  });

  test("clamped no-op neither sends nor waits for an ACK", () => {
    const harness = createEditorHarness(150);
    harness.editor.setRemote({ level: 150, revision: 0 });

    harness.editor.nudge(1);
    harness.editor.setRemote({ level: 149, revision: 1 });

    expect(harness.sent).toEqual([]);
    expect(harness.editor.level()).toBe(149);
  });

  test("initial CastSession volume consumes seq one", () => {
    const harness = createEditorHarness(40, 1);

    harness.editor.nudge(1);

    expect(harness.sent).toEqual([{ level: 41, seq: 2 }]);
  });
});

function createEditorHarness(initial?: number, initialSeq?: number) {
  const sent: Array<{ level: number; seq: number }> = [];
  const applied: number[] = [];
  const editor = createVolumeEditor({
    initial,
    initialSeq,
    onApplied(level) {
      applied.push(level);
    },
    onSend(level, seq) {
      sent.push({ level, seq });
    },
  });
  return { editor, sent, applied };
}
