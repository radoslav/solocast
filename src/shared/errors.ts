import type { LatencyProfileName } from "./latency-profile.ts";
import type { SessionId } from "./messages.ts";

export type ErrorScope = "connection" | "session";

export class SignalError extends Error {
  readonly code: string;
  readonly fatal: boolean;
  readonly scope: ErrorScope;
  readonly sessionId: string | undefined;
  readonly offerId: string | undefined;
  readonly handshake: boolean;
  readonly profile: LatencyProfileName | undefined;

  constructor(
    code: string,
    message: string,
    fatal = true,
    options: { scope?: ErrorScope; id?: Partial<SessionId>; handshake?: boolean; profile?: LatencyProfileName } = {},
  ) {
    super(message);
    this.name = "SignalError";
    this.code = code;
    this.fatal = fatal;
    this.scope = options.scope ?? "connection";
    this.sessionId = options.id?.sessionId;
    this.offerId = options.id?.offerId;
    this.handshake = options.handshake ?? false;
    this.profile = options.profile;
  }
}

export type CodedError = Error & { readonly code: string };

export function hasErrorCode(error: unknown): error is CodedError {
  return error instanceof Error && typeof (error as { code?: unknown }).code === "string";
}
