export function messageOf(err: unknown, fallback = "failed"): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return fallback;
}

export function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("invalid port");
  }
  return port;
}

/** Config precedence (README: "A flag wins over the variable"): flag > env > default. */
export function flagOrEnv<T>(flag: T | undefined, env: T | undefined, fallback: T): T {
  if (flag !== undefined) {
    return flag;
  }
  if (env !== undefined) {
    return env;
  }
  return fallback;
}

/** Port precedence with validation: flag > env > default. */
export function resolvePort(flag: number | undefined, env: string | undefined, fallback: number): number {
  return flag === undefined ? parsePort(env, fallback) : parsePort(String(flag), fallback);
}

/** Secrets: an empty string means "unset", so the feature stays disabled. */
export function secretOr(flag: string | undefined, env: string | undefined): string | undefined {
  const value = flagOrEnv(flag, env, undefined);
  return value ? value : undefined;
}
