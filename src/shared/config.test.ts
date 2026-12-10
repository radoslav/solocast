import { expect, test } from "vitest";
import { flagOrEnv, resolvePort, secretOr } from "./cli.ts";

test("flag wins over the environment variable, both win over the default", () => {
  expect(flagOrEnv("flag", "env", "default")).toBe("flag");
  expect(flagOrEnv(undefined, "env", "default")).toBe("env");
  expect(flagOrEnv(undefined, undefined, "default")).toBe("default");
  expect(flagOrEnv(undefined, undefined, 0)).toBe(0);
});

test("port precedence keeps flag > env > default with validation", () => {
  expect(resolvePort(1, "2", 47_000)).toBe(1);
  expect(resolvePort(undefined, "47001", 47_000)).toBe(47_001);
  expect(resolvePort(undefined, undefined, 47_000)).toBe(47_000);
  expect(resolvePort(undefined, "0", 47_000)).toBe(0);
  expect(() => resolvePort(undefined, "not-a-port", 47_000)).toThrow("invalid port");
  expect(() => resolvePort(70_000, undefined, 47_000)).toThrow("invalid port");
});

test("secretOr treats an empty value as unset so disabling stays possible", () => {
  expect(secretOr("flag", "env")).toBe("flag");
  expect(secretOr(undefined, "env")).toBe("env");
  expect(secretOr("", "env")).toBeUndefined(); // empty flag wins and stays unset
  expect(secretOr(undefined, "")).toBeUndefined();
  expect(secretOr(undefined, undefined)).toBeUndefined();
});