import { createRequire } from "node:module";
import { expect, test } from "vitest";
import { sleep } from "./sleep.ts";
import { armUdpSockets } from "./udp.ts";

const require = createRequire(import.meta.url);

test("armed sockets swallow icmp unreachable", async () => {
  armUdpSockets();
  const first = require("dgram").createSocket;
  armUdpSockets();
  expect(require("dgram").createSocket).toBe(first);
  const socket = require("dgram").createSocket("udp4");
  expect(socket.listenerCount("error")).toBe(1);
  await new Promise<void>((resolve, reject) => {
    function fail(err: Error): void {
      reject(err);
    }
    socket.once("listening", () => {
      socket.off("error", fail);
      resolve();
    });
    socket.once("error", fail);
    socket.bind(0, "127.0.0.1");
  });
  const logged: unknown[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args[0]);
  };
  try {
    socket.send(Buffer.from("x"), 1, "127.0.0.1");
    await sleep(200);
    socket.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    expect(logged).toEqual([]);
    socket.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" }));
    expect(logged[0]).toBeInstanceOf(Error);
    expect((logged[0] as NodeJS.ErrnoException).code).toBe("EADDRINUSE");
  } finally {
    console.error = error;
    socket.close();
  }
});
