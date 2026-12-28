import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Db } from "@paperclipai/db";
import { afterEach, describe, expect, it } from "vitest";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";

const openServers: Array<() => Promise<void>> = [];

async function startServer(allowedHostnames: string[] = []) {
  const server: Server = createServer((_req, res) => res.writeHead(404).end());
  // Requests without a token never reach the database in local_trusted mode.
  const wss = setupLiveEventsWebSocketServer(server, {} as Db, {
    deploymentMode: "local_trusted",
    allowedHostnames,
    bindHost: "127.0.0.1",
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  openServers.push(async () => {
    (wss as unknown as { close(): void }).close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as AddressInfo).port;
}

function handshake(port: number, headers: Record<string, string>) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/api/companies/company-1/events/ws",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
}

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((close) => close()));
});

describe("live events websocket in local_trusted mode", () => {
  it("accepts a handshake without an Origin", async () => {
    const port = await startServer();
    expect(await handshake(port, { Host: `localhost:${port}` })).toBe(101);
  });

  it.each(["localhost", "127.0.0.1"])("accepts its own origin on %s", async (hostname) => {
    const port = await startServer();
    const host = `${hostname}:${port}`;
    expect(await handshake(port, { Host: host, Origin: `http://${host}` })).toBe(101);
  });

  it("accepts a configured allowed hostname with its own origin", async () => {
    const port = await startServer(["allowed-host.internal"]);
    const host = `allowed-host.internal:${port}`;
    expect(await handshake(port, { Host: host, Origin: `http://${host}` })).toBe(101);
  });

  it.each([
    ["a foreign origin", "http://evil.example.com"],
    ["another local port", "http://localhost:1"],
    ["the literal null origin", "null"],
    ["an empty origin", ""],
  ])("refuses %s", async (_label, origin) => {
    const port = await startServer();
    expect(await handshake(port, { Host: `localhost:${port}`, Origin: origin })).toBe(403);
  });

  it("refuses a foreign origin with a matching X-Forwarded-Host", async () => {
    const port = await startServer();
    expect(await handshake(port, {
      Host: `localhost:${port}`,
      Origin: "http://evil.example.com",
      "X-Forwarded-Host": "evil.example.com",
    })).toBe(403);
  });

  it("refuses a foreign Host", async () => {
    const port = await startServer();
    expect(await handshake(port, { Host: `evil.example.com:${port}` })).toBe(403);
  });

  it("refuses a foreign Host even when X-Forwarded-Host names localhost", async () => {
    const port = await startServer();
    expect(await handshake(port, {
      Host: `evil.example.com:${port}`,
      "X-Forwarded-Host": "localhost",
    })).toBe(403);
  });

  it("refuses userinfo in the Host", async () => {
    const port = await startServer();
    expect(await handshake(port, { Host: `evil.example.com@localhost:${port}` })).toBe(403);
  });
});
