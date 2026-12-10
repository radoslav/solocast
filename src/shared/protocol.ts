import { MAX_MESSAGE_BYTES } from "./constants.ts";
import { SignalError } from "./errors.ts";
import { serializeMessage } from "./message-parser.ts";
import type { ServerMessage } from "./messages.ts";

export { SignalError } from "./errors.ts";
export {
  isCodec,
  isUuid,
  isVolumeLevel,
  makeError,
  parseMessage,
  parseMessageValue,
  serializeMessage,
  utf8Length,
} from "./message-parser.ts";
export type { SignalMessage } from "./messages.ts";

export interface SignalWriter {
  write(data: Buffer): unknown;
  end(): unknown;
}

export const MAX_OUTBOUND_BYTES = 1024 * 1024;

export function encodeMessage(message: ServerMessage, maxBytes = MAX_MESSAGE_BYTES): Buffer {
  return Buffer.from(`${serializeMessage(message, maxBytes)}\n`);
}

export function writeMessage(socket: SignalWriter, message: ServerMessage, maxBytes = MAX_MESSAGE_BYTES): void {
  socket.write(encodeMessage(message, maxBytes));
}

export function endSignal(socket: SignalWriter): void {
  socket.end();
}

export class ControlWriteQueue {
  private readonly pending: Buffer[] = [];
  private pendingBytes = 0;
  private blocked = false;
  private closed = false;

  constructor(
    private readonly write: (data: Buffer) => boolean,
    private readonly onCongestion: () => void,
  ) {}

  push(data: Buffer): void {
    if (this.closed) {
      return;
    }
    if (this.blocked) {
      if (this.pendingBytes + data.length > MAX_OUTBOUND_BYTES) {
        this.close();
        this.onCongestion();
        return;
      }
      this.pending.push(data);
      this.pendingBytes += data.length;
      return;
    }
    this.writeNext(data);
  }

  drain(): void {
    if (this.closed) {
      return;
    }
    this.blocked = false;
    while (!this.blocked && this.pending.length > 0) {
      const next = this.pending.shift()!;
      this.pendingBytes -= next.length;
      this.writeNext(next);
    }
  }

  close(): void {
    this.closed = true;
    this.blocked = false;
    this.pending.length = 0;
    this.pendingBytes = 0;
  }

  private writeNext(data: Buffer): void {
    this.blocked = !this.write(data);
  }
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export class LineBuffer {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private finished = false;

  push(chunk: Buffer): string[] {
    if (this.finished) {
      return [];
    }
    const out: string[] = [];
    let start = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk[index] !== 0x0a) {
        continue;
      }
      this.append(chunk.subarray(start, index));
      let line = this.takeLine();
      start = index + 1;
      if (line.length > 0 && line.at(-1) === 0x0d) {
        line = line.subarray(0, line.length - 1);
      }
      if (line.length > MAX_MESSAGE_BYTES) {
        this.reject();
      }
      if (line.length > 0) {
        out.push(decodeLine(line));
      }
    }
    this.append(chunk.subarray(start));
    return out;
  }

  finish(): string[] {
    if (this.finished) {
      return [];
    }
    this.finished = true;
    let line = this.takeLine();
    if (line.length > 0 && line.at(-1) === 0x0d) {
      line = line.subarray(0, line.length - 1);
    }
    if (line.length > MAX_MESSAGE_BYTES) {
      throw new SignalError("invalid_message", "invalid message");
    }
    return line.length > 0 ? [decodeLine(line)] : [];
  }

  private append(chunk: Buffer): void {
    if (chunk.length === 0) {
      return;
    }
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.length;
    const trailingCr = this.bufferedBytes === MAX_MESSAGE_BYTES + 1 && chunk.at(-1) === 0x0d;
    if (this.bufferedBytes > MAX_MESSAGE_BYTES && !trailingCr) {
      this.reject();
    }
  }

  private takeLine(): Buffer {
    const line = this.chunks.length === 1
      ? this.chunks[0]!
      : Buffer.concat(this.chunks, this.bufferedBytes);
    this.chunks = [];
    this.bufferedBytes = 0;
    return line;
  }

  private reject(): never {
    this.chunks = [];
    this.bufferedBytes = 0;
    this.finished = true;
    throw new SignalError("invalid_message", "invalid message");
  }
}

function decodeLine(line: Buffer): string {
  try {
    return utf8Decoder.decode(line);
  } catch {
    throw new SignalError("invalid_message", "invalid UTF-8");
  }
}
