import { expect, test } from "vitest";
import { withTimeout } from "./async.ts";

test("withTimeout returns the input value and clears its timer", async () => {
  await expect(withTimeout(Promise.resolve("ok"), 1000, "test timeout")).resolves.toBe("ok");
});

test("withTimeout propagates input rejection", async () => {
  await expect(withTimeout(Promise.reject(new Error("failed")), 1000, "test timeout")).rejects.toThrow("failed");
});

test("withTimeout rejects a pending input", async () => {
  await expect(withTimeout(new Promise(() => {}), 5, "test timeout")).rejects.toThrow("test timeout");
});
