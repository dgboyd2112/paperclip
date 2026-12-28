import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { privateHostnameGuard } from "../middleware/private-hostname-guard.js";

const unknownHostname = "blocked-host.invalid";

function createApp(opts: {
  enabled: boolean;
  allowedHostnames?: string[];
  bindHost?: string;
  trustProxy?: boolean | number | string | string[];
}) {
  const app = express();
  if (opts.trustProxy !== undefined) {
    app.set("trust proxy", opts.trustProxy);
  }
  app.use(
    privateHostnameGuard({
      enabled: opts.enabled,
      allowedHostnames: opts.allowedHostnames ?? [],
      bindHost: opts.bindHost ?? "0.0.0.0",
    }),
  );
  app.get("/api/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });
  app.get("/dashboard", (_req, res) => {
    res.status(200).send("ok");
  });
  return app;
}

describe("privateHostnameGuard", () => {
  it("allows requests when disabled", async () => {
    const app = createApp({ enabled: false });
    const res = await request(app).get("/api/health").set("Host", "dotta-macbook-pro:3100");
    expect(res.status).toBe(200);
  });

  it("allows loopback hostnames", async () => {
    const app = createApp({ enabled: true });
    const res = await request(app).get("/api/health").set("Host", "localhost:3100");
    expect(res.status).toBe(200);
  });

  it("allows explicitly configured hostnames", async () => {
    const app = createApp({ enabled: true, allowedHostnames: ["dotta-macbook-pro"] });
    const res = await request(app).get("/api/health").set("Host", "dotta-macbook-pro:3100");
    expect(res.status).toBe(200);
  });

  it("blocks unknown hostnames with remediation command", async () => {
    const app = createApp({ enabled: true, allowedHostnames: ["some-other-host"] });
    const res = await request(app).get("/api/health").set("Host", `${unknownHostname}:3100`);
    expect(res.status).toBe(403);
    expect(res.body?.error).toContain(`please run pnpm paperclipai allowed-hostname ${unknownHostname}`);
  });

  it("blocks unknown hostnames on page routes with plain-text remediation command", async () => {
    const middleware = privateHostnameGuard({
      enabled: true,
      allowedHostnames: ["some-other-host"],
      bindHost: "0.0.0.0",
    });
    const req = {
      path: "/dashboard",
      header: (name: string) => (name.toLowerCase() === "host" ? `${unknownHostname}:3100` : undefined),
      accepts: () => "html",
    } as any;
    const res = {
      status: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      send: vi.fn(),
      json: vi.fn(),
    } as any;
    const next = vi.fn();

    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).toHaveBeenCalledWith(
      expect.stringContaining(`please run pnpm paperclipai allowed-hostname ${unknownHostname}`),
    );
  }, 20_000);

  it("ignores X-Forwarded-Host from untrusted direct clients", async () => {
    const app = createApp({ enabled: true, allowedHostnames: ["allowed-host.internal"] });
    const spoofLoopback = await request(app)
      .get("/api/health")
      .set("Host", `${unknownHostname}:3100`)
      .set("X-Forwarded-Host", "localhost:3100");
    expect(spoofLoopback.status).toBe(403);

    const spoofAllowed = await request(app)
      .get("/api/health")
      .set("Host", `${unknownHostname}:3100`)
      .set("X-Forwarded-Host", "allowed-host.internal");
    expect(spoofAllowed.status).toBe(403);
    const wrongProxyApp = createApp({
      enabled: true,
      allowedHostnames: ["allowed-host.internal"],
      trustProxy: ["10.0.0.1"],
    });
    const spoofWrongProxy = await request(wrongProxyApp)
      .get("/api/health")
      .set("Host", `${unknownHostname}:3100`)
      .set("X-Forwarded-Host", "localhost:3100");
    expect(spoofWrongProxy.status).toBe(403);
  });

  it("honors X-Forwarded-Host only when the immediate peer matches Express trust proxy", async () => {
    const app = createApp({
      enabled: true,
      allowedHostnames: ["allowed-host.internal"],
      trustProxy: "loopback",
    });

    const allowedViaProxy = await request(app)
      .get("/api/health")
      .set("Host", `${unknownHostname}:3100`)
      .set("X-Forwarded-Host", "allowed-host.internal:443");
    expect(allowedViaProxy.status).toBe(200);

    const blockedViaProxy = await request(app)
      .get("/api/health")
      .set("Host", "localhost:3100")
      .set("X-Forwarded-Host", `${unknownHostname}:443`);
    expect(blockedViaProxy.status).toBe(403);
  });

  it("rejects Host headers containing URL userinfo smuggling", async () => {
    const app = createApp({ enabled: true });
    const res = await request(app)
      .get("/api/health")
      .set("Host", "evil.example@localhost:3100");
    expect(res.status).toBe(403);
  });
});
