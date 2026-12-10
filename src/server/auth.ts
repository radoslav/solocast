import { timingSafeEqual } from "node:crypto";

export function tokenMatches(provided: string | undefined, configured: string | undefined): boolean {
  if (configured === undefined) {
    return true;
  }
  if (provided === undefined) {
    return false;
  }
  const left = Buffer.from(provided, "utf8");
  const right = Buffer.from(configured, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function bearerToken(header: string | undefined): string | undefined {
  if (!header?.startsWith("Bearer ")) {
    return undefined;
  }
  const token = header.slice("Bearer ".length);
  return token.length > 0 ? token : undefined;
}
