/**
 * Which browser origins the API trusts, on the main Hono app and in the
 * separate functions that use api/_lib/cors.ts.
 */

import { describe, it, expect } from "vitest";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { app } from "./hono-app.js";
import { setCorsHeaders } from "./cors.js";

const REMOVED = [
  "https://focusboard.vercel.app",
  "https://focusboard-alpha.vercel.app",
];

const TRUSTED = [
  "https://focusboard-claire-donalds-projects.vercel.app",
  "https://focusboard-git-some-branch-claire-donalds-projects.vercel.app",
  "http://localhost:5173",
  "http://localhost:3000",
];

function preflight(origin: string) {
  return app.request("/api/capture", {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
  });
}

/** Headers setCorsHeaders puts on the response, keyed by name. */
function functionHeaders(origin: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const req = { method: "OPTIONS", headers: { origin } } as unknown as VercelRequest;
  const res = {
    setHeader: (name: string, value: string) => {
      headers[name] = value;
    },
  } as unknown as VercelResponse;
  setCorsHeaders(req, res);
  return headers;
}

describe("CORS — removed vercel.app origins", () => {
  it.each(REMOVED)("AC6: the main API gives %s no Access-Control-Allow-Origin", async (origin) => {
    const res = await preflight(origin);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it.each(REMOVED)("AC6: the functions using cors.ts give %s no Access-Control-Allow-Origin", (origin) => {
    expect(functionHeaders(origin)).not.toHaveProperty("Access-Control-Allow-Origin");
  });
});

describe("CORS — origins that stay trusted", () => {
  it.each(TRUSTED)("pin: AC7 the main API still allows %s", async (origin) => {
    const res = await preflight(origin);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET,POST,DELETE,OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toBe("Content-Type,Authorization,Idempotency-Key");
  });

  it.each(TRUSTED)("pin: AC7 the functions using cors.ts still allow %s", (origin) => {
    expect(functionHeaders(origin)).toEqual({
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Credentials": "true",
    });
  });
});
