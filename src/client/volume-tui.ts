export const volumeHelp =
  "Volume Control\n\n  - / ← / ↓    Decrease volume (-1)\n  = / → / ↑    Increase volume (+1)\n\n  0-9          Set volume directly\n  Enter        Confirm\n  Backspace    Delete digit\n\n  q / Ctrl+C   Quit\n\n";

export type KeyKind = "none" | "down" | "up" | "digit" | "enter" | "backspace" | "quit";

export type Key = { kind: KeyKind; digit?: number };

export type KeyState = { pending: number[] };

export function parseKeys(state: KeyState, chunk: Uint8Array): Key[] {
  state.pending.push(...chunk);
  const keys: Key[] = [];
  while (state.pending.length > 0) {
    const first = state.pending[0];
    if (first === 0x1b) {
      const arrow = takeArrow(state.pending);
      if (!arrow.ready) {
        return keys;
      }
      state.pending.splice(0, arrow.size);
      if (arrow.kind !== "none") {
        keys.push({ kind: arrow.kind });
      }
      continue;
    }
    keys.push(keyFromByte(first ?? 0));
    state.pending.shift();
  }
  return keys;
}

function takeArrow(buf: number[]): { kind: KeyKind; size: number; ready: boolean } {
  if (buf.length < 2) {
    return { kind: "none", size: 0, ready: false };
  }
  const second = buf[1];
  if (second !== 0x5b && second !== 0x4f) {
    return { kind: "none", size: 1, ready: true };
  }
  if (buf.length < 3) {
    return { kind: "none", size: 0, ready: false };
  }
  switch (buf[2]) {
    case 0x41:
    case 0x43:
      return { kind: "up", size: 3, ready: true };
    case 0x42:
    case 0x44:
      return { kind: "down", size: 3, ready: true };
    default:
      return { kind: "none", size: 3, ready: true };
  }
}

function keyFromByte(b: number): Key {
  switch (b) {
    case 0x2d:
      return { kind: "down" };
    case 0x3d:
      return { kind: "up" };
    case 0x0d:
    case 0x0a:
      return { kind: "enter" };
    case 0x7f:
    case 0x08:
      return { kind: "backspace" };
    case 0x71:
    case 0x51:
    case 0x03:
      return { kind: "quit" };
    default:
      if (b >= 0x30 && b <= 0x39) {
        return { kind: "digit", digit: b - 0x30 };
      }
      return { kind: "none" };
  }
}

export function clampVolume(level: number, delta: number): number {
  const next = level + delta;
  if (next < 0) {
    return 0;
  }
  if (next > 150) {
    return 150;
  }
  return next;
}

export function volumeDraft(draft: string): number | undefined {
  if (!/^\d+$/.test(draft)) {
    return undefined;
  }
  const n = Number(draft);
  if (!Number.isInteger(n) || n < 0 || n > 150) {
    return undefined;
  }
  return n;
}

export function renderVolume(level: number | undefined, draft: string): string {
  let filled = 0;
  let label = "--";
  if (level !== undefined) {
    filled = Math.floor((level * 20) / 150);
    label = `${level}%`;
  }
  if (draft !== "") {
    label = draft;
  }
  const bar = "#".repeat(filled) + "-".repeat(20 - filled);
  return `Volume: ${label} [${bar}]`;
}

export type VolumeTui = {
  setRemote(update: { level: number; revision: number; ack?: number }): void;
  stop(): void;
};

export type VolumeEditor = {
  level(): number | undefined;
  nudge(delta: number): void;
  setLocal(level: number): void;
  setRemote(update: { level: number; revision: number; ack?: number }): void;
};

export function createVolumeEditor(options: {
  initial?: number;
  initialSeq?: number;
  onApplied(level: number): void;
  onSend(level: number, seq: number): void;
}): VolumeEditor {
  let level = options.initial;
  let nextSeq = options.initialSeq ?? 0;
  let lastRevision = -1;
  let pendingSeq: number | undefined;
  let pendingRemote: { level: number; revision: number } | undefined;

  function applyRemote(next: number): void {
    level = next;
    options.onApplied(next);
  }

  function setLocal(next: number): void {
    const changed = level !== next;
    pendingRemote = undefined;
    level = next;
    options.onApplied(next);
    if (!changed) {
      return;
    }
    nextSeq += 1;
    pendingSeq = nextSeq;
    options.onSend(next, nextSeq);
  }

  return {
    level() {
      return level;
    },
    nudge(delta) {
      setLocal(clampVolume(level ?? 0, delta));
    },
    setLocal,
    setRemote(update) {
      const newer = update.revision > lastRevision;
      if (newer) {
        lastRevision = update.revision;
      }
      if (update.ack !== undefined) {
        if (pendingSeq === undefined || update.ack !== pendingSeq) {
          return;
        }
        pendingSeq = undefined;
        if (pendingRemote && pendingRemote.revision > update.revision) {
          const next = pendingRemote.level;
          pendingRemote = undefined;
          applyRemote(next);
          return;
        }
        pendingRemote = undefined;
        if (newer) {
          applyRemote(update.level);
        }
        return;
      }
      if (!newer) {
        return;
      }
      if (pendingSeq !== undefined) {
        pendingRemote = { level: update.level, revision: update.revision };
        return;
      }
      applyRemote(update.level);
    },
  };
}

export function startVolumeTui(options: {
  initial?: number;
  send(level: number, seq: number): void;
  onAbort(): void;
}): VolumeTui {
  const stdin = process.stdin;
  let draft = "";
  const state: KeyState = { pending: [] };
  const draw = () => {
    process.stderr.write(`\r\x1b[K${renderVolume(editor.level(), draft)}`);
  };
  const editor = createVolumeEditor({
    initial: options.initial,
    initialSeq: options.initial === undefined ? 0 : 1,
    onApplied: draw,
    onSend: options.send,
  });
  const nudge = (delta: number) => {
    draft = "";
    editor.nudge(delta);
  };
  const commit = () => {
    const text = draft;
    draft = "";
    if (text === "") {
      draw();
      return;
    }
    const n = volumeDraft(text);
    if (n === undefined) {
      process.stderr.write("\r\x1b[Kinvalid volume\r\n");
      draw();
      return;
    }
    editor.setLocal(n);
  };
  const onData = (chunk: Buffer) => {
    for (const key of parseKeys(state, chunk)) {
      switch (key.kind) {
        case "quit":
          options.onAbort();
          return;
        case "down":
          nudge(-1);
          break;
        case "up":
          nudge(1);
          break;
        case "digit":
          draft += String(key.digit ?? "");
          draw();
          break;
        case "backspace":
          draft = draft.slice(0, -1);
          draw();
          break;
        case "enter":
          commit();
          break;
        default:
          break;
      }
    }
  };
  process.stderr.write(volumeHelp);
  if (stdin.isTTY) {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  }
  draw();
  return {
    setRemote(next) {
      editor.setRemote(next);
    },
    stop() {
      stdin.off("data", onData);
      if (stdin.isTTY) {
        stdin.setRawMode(false);
      }
      process.stderr.write("\n");
    },
  };
}
