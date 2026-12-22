import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";

export const SESSION_COOKIE = "baton_session";

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();

export function secretsMatch(given: string, expected: string): boolean {
  return timingSafeEqual(sha256(given), sha256(expected));
}

export function sessionCookieValue(token: string): string {
  return createHmac("sha256", token).update("baton viewer session v1").digest("hex");
}

export function sessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE}=${sessionCookieValue(token)}; HttpOnly; SameSite=Strict; Path=/`;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match?.[1];
}

export function isAuthorized(headers: FastifyRequest["headers"], token: string): boolean {
  const bearer = bearerToken(headers.authorization);
  if (bearer !== undefined) return secretsMatch(bearer, token);
  const cookie = readCookie(headers.cookie, SESSION_COOKIE);
  return cookie !== undefined && secretsMatch(cookie, sessionCookieValue(token));
}

export function isSameOrigin(headers: FastifyRequest["headers"]): boolean {
  const { origin, host } = headers;
  if (origin === undefined) return true;
  if (host === undefined) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

function hostnameOf(value: string, isOrigin: boolean): string | undefined {
  try {
    return new URL(isOrigin ? value : `http://${value}`).hostname;
  } catch {
    return undefined;
  }
}

export function isLocalRequest(headers: FastifyRequest["headers"]): boolean {
  const host = headers.host;
  if (host === undefined || !LOCAL_HOSTNAMES.has(hostnameOf(host, false) ?? "")) return false;
  const origin = headers.origin;
  return origin === undefined || LOCAL_HOSTNAMES.has(hostnameOf(origin, true) ?? "");
}

export function isDirectLoopback(req: FastifyRequest): boolean {
  const peer = req.raw.socket.remoteAddress;
  return (
    (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1") &&
    isLocalRequest(req.headers) &&
    !(
      "forwarded" in req.headers ||
      "x-forwarded-for" in req.headers ||
      "cf-connecting-ip" in req.headers
    )
  );
}
