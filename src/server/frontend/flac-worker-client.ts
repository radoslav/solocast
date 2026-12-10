/// <reference lib="dom" />
import { asError, isRecord } from "../../shared/guards.ts";
import type { FlacWorkerRequest, FlacWorkerResponse } from "./flac-worker.ts";

export type FlacWorkerCommand =
  | { type: "init" }
  | { type: "encode"; pcm: ArrayBuffer }
  | { type: "finish" }
  | { type: "abort" };

type PendingWorkerRequest = {
  id: number;
  resolve: (response: FlacWorkerResponse) => void;
  reject: (error: Error) => void;
};

export class FlacWorkerClient {
  private worker: Worker | undefined;
  private pending: PendingWorkerRequest | undefined;
  private nextId = 1;
  private closed = false;
  private failure: Error | undefined;
  private readonly onError: (error: Error) => void;

  constructor(worker: Worker, onError: (error: Error) => void) {
    this.worker = worker;
    this.onError = onError;
    worker.addEventListener("message", this.onWorkerMessage);
    worker.addEventListener("error", this.onWorkerError);
    worker.addEventListener("messageerror", this.onWorkerMessageError);
  }

  request(command: FlacWorkerCommand): Promise<FlacWorkerResponse> {
    const activeWorker = this.worker;
    if (!activeWorker || this.closed) {
      return Promise.reject(this.failure ?? new Error("FLAC worker is unavailable"));
    }
    if (this.pending) {
      return Promise.reject(new Error("FLAC worker request concurrency violation"));
    }
    const id = this.nextId++;
    const request = { ...command, id } as FlacWorkerRequest;
    return new Promise<FlacWorkerResponse>((resolve, reject) => {
      this.pending = { id, resolve, reject };
      try {
        activeWorker.postMessage(request, command.type === "encode" ? [command.pcm] : []);
      } catch (cause) {
        this.pending = undefined;
        reject(asError(cause));
      }
    });
  }

  rejectPending(error: Error): void {
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);
  }

  close(error: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.failure = error;
    this.rejectPending(error);
    const activeWorker = this.worker;
    this.worker = undefined;
    if (activeWorker) {
      activeWorker.removeEventListener("message", this.onWorkerMessage);
      activeWorker.removeEventListener("error", this.onWorkerError);
      activeWorker.removeEventListener("messageerror", this.onWorkerMessageError);
      activeWorker.terminate();
    }
  }

  private readonly onWorkerMessage = (event: MessageEvent): void => {
    if (!isRecord(event.data) || typeof event.data.id !== "number" || typeof event.data.type !== "string") {
      this.fail(new Error("Invalid FLAC worker message"));
      return;
    }
    const response = event.data as unknown as FlacWorkerResponse;
    const pending = this.pending;
    if (!pending || pending.id !== response.id) {
      this.fail(new Error("Uncorrelated FLAC worker response"));
      return;
    }
    this.pending = undefined;
    if (response.type === "error") {
      pending.reject(new Error(response.message));
    } else {
      pending.resolve(response);
    }
  };

  private readonly onWorkerError = (event: Event): void => {
    event.preventDefault();
    const message = (event as ErrorEvent).message;
    this.fail(new Error(message || "FLAC worker error"));
  };

  private readonly onWorkerMessageError = (): void => {
    this.fail(new Error("FLAC worker message deserialization failed"));
  };

  private fail(error: Error): void {
    if (this.closed) {
      return;
    }
    this.onError(error);
  }
}
