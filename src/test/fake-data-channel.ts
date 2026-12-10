import type { DataChannelLike } from "../shared/data-channel.ts";

export interface FakeDataChannelOptions {
  readonly onSend?: (data: unknown) => void;
  readonly onClose?: () => void;
}

export class FakeDataChannel implements DataChannelLike {
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  private readonly onSend: ((data: unknown) => void) | undefined;
  private readonly onClose: (() => void) | undefined;
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(options: FakeDataChannelOptions = {}) {
    this.onSend = options.onSend;
    this.onClose = options.onClose;
  }

  send(data: unknown): void {
    this.onSend?.(data);
  }

  close(): void {
    this.readyState = "closed";
    this.onClose?.();
    this.emit("close");
  }

  addEventListener(type: string, listener: () => void): void {
    const entries = this.listeners.get(type) ?? new Set<() => void>();
    entries.add(listener);
    this.listeners.set(type, entries);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener();
    }
  }
}
