import type { IncomingHttpHeaders } from "node:http";
import type { Request, RequestHandler } from "express";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const DEFAULT_DEV_ORIGINS = [
  "http://localhost:3100",
  "http://127.0.0.1:3100",
];

function parseOrigin(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/** An Express request, or the raw Node request of a websocket upgrade (no `.header()`, no `app`). */
export type OriginCheckRequestLike = {
  headers?: IncomingHttpHeaders;
  header?: (name: string) => string | undefined;
  socket?: { remoteAddress?: string };
  app?: { get?: (name: string) => unknown };
};

export function readHeader(req: OriginCheckRequestLike, name: string): string | undefined {
  if (typeof req.header === "function") return req.header(name);
  const raw = req.headers?.[name.toLowerCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

/** Only a peer that Express's `trust proxy` setting trusts may supply X-Forwarded-Host. */
export function isTrustedProxyPeer(req: OriginCheckRequestLike): boolean {
  const remoteAddress = req.socket?.remoteAddress;
  const trustProxy = req.app?.get?.("trust proxy fn");
  return Boolean(
    remoteAddress
      && typeof trustProxy === "function"
      && trustProxy(remoteAddress, 0),
  );
}

function trustedOriginsForRequest(req: OriginCheckRequestLike) {
  const origins = new Set(DEFAULT_DEV_ORIGINS.map((value) => value.toLowerCase()));
  const forwardedHost = isTrustedProxyPeer(req)
    ? readHeader(req, "x-forwarded-host")?.split(",")[0]?.trim()
    : undefined;
  const host = forwardedHost || readHeader(req, "host")?.trim();
  if (host) {
    origins.add(`http://${host}`.toLowerCase());
    origins.add(`https://${host}`.toLowerCase());
  }
  // Behind some reverse proxies the Host / X-Forwarded-Host header may
  // not match the public URL (for example when TLS terminates at the
  // edge and the inbound Host is an internal service name). Trust the
  // explicitly-configured PAPERCLIP_PUBLIC_URL when it's set.
  const publicUrl = parseOrigin(process.env.PAPERCLIP_PUBLIC_URL?.trim());
  if (publicUrl) origins.add(publicUrl);
  return origins;
}

function isTrustedBoardMutationRequest(req: Request) {
  const allowedOrigins = trustedOriginsForRequest(req);
  const origin = parseOrigin(req.header("origin"));
  if (origin && allowedOrigins.has(origin)) return true;

  const refererOrigin = parseOrigin(req.header("referer"));
  if (refererOrigin && allowedOrigins.has(refererOrigin)) return true;

  return false;
}

export function trustedWebSocketUpgradeOrigin(req: OriginCheckRequestLike): string | null {
  const origin = parseOrigin(readHeader(req, "origin"));
  return origin && trustedOriginsForRequest(req).has(origin) ? origin : null;
}

/**
 * Local-trusted rule, shared by HTTP mutations and the live-events websocket:
 * scripts and agents send no Origin and pass; a browser sends one (possibly
 * empty or "null"), and it must be trusted.
 */
export function isOriginAbsentOrTrusted(req: OriginCheckRequestLike): boolean {
  return readHeader(req, "origin") === undefined || trustedWebSocketUpgradeOrigin(req) !== null;
}

export function boardMutationGuard(): RequestHandler {
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    if (req.actor.type !== "board") {
      next();
      return;
    }

    // Board bearer keys are not browser-session requests.
    // Origin/referer headers can be absent; do not block those mutations.
    if (req.actor.source === "board_key") {
      next();
      return;
    }

    const trusted = req.actor.source === "local_implicit"
      ? isOriginAbsentOrTrusted(req)
      : isTrustedBoardMutationRequest(req);
    if (!trusted) {
      res.status(403).json({ error: "Board mutation requires trusted browser origin" });
      return;
    }

    next();
  };
}
