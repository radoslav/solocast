import { networkInterfaces } from "node:os";

type HostEntry = {
  address: string;
  family: string | number;
  internal: boolean;
};

export function formatStatus(message: string, now = new Date()): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
  return `${time} ${message}`;
}

export function statusHttpUrls(
  bind: string,
  port: number,
  interfaces: Readonly<Record<string, readonly HostEntry[] | undefined>> = networkInterfaces(),
  scheme: "http" | "https" = "http",
): string {
  const hosts = isWildcard(bind) ? lanHosts(interfaces) : isLoopback(bind) ? [] : [bind];
  return hosts.map((host) => `${scheme}://${formatHost(host)}:${port}`).join(" ");
}

function isWildcard(bind: string): boolean {
  return bind === "0.0.0.0" || bind === "::";
}

function isLoopback(bind: string): boolean {
  return bind === "127.0.0.1" || bind === "::1" || bind === "localhost";
}

function lanHosts(interfaces: Readonly<Record<string, readonly HostEntry[] | undefined>>): string[] {
  const hosts: string[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || !isIPv4(entry.family) || entry.address.startsWith("169.254.")) {
        continue;
      }
      if (!hosts.includes(entry.address)) {
        hosts.push(entry.address);
      }
    }
  }
  return hosts;
}

function isIPv4(family: string | number): boolean {
  return family === "IPv4" || family === 4;
}

function formatHost(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}
