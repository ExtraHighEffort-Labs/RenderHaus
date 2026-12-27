import type { Context, MiddlewareHandler } from "hono";
import { getCloudGateway, runWithStudioContext } from "../core/studio-context.js";

// The dashboard holds paid API keys server-side, so a random website open in the same
// browser must not be able to drive it. Three checks:
//  1. Host header must be a loopback name or a name listed in H3_STUDIO_HOSTS (blocks
//     DNS rebinding). In production nginx forwards the tailnet-only host name.
//  2. Mutating requests need a custom header, which a cross-site form/fetch can't send
//     without a CORS preflight we never answer.
//  3. If an Origin header is present on a mutating request it must be our exact origin.

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export const ALLOWED_HOSTS = [process.env.RENDERHAUS_HOSTS, process.env.H3_STUDIO_HOSTS]
  .filter(Boolean)
  .join(",")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

export function hostAllowed(host: string): boolean {
  if (LOOPBACK.test(host)) return true;
  return ALLOWED_HOSTS.includes(host.toLowerCase().replace(/:\d+$/, ""));
}

function checkCsrf(c: Context, host: string): Response | null {
  if (c.req.header("x-h3-studio") !== "1" && c.req.header("x-renderhaus") !== "1") {
    return c.json({ error: "Missing X-H3-Studio header." }, 403);
  }
  const origin = c.req.header("origin");
  if (origin) {
    try {
      // Same host:port only — another app on a different localhost port is still cross-origin.
      if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) {
        return c.json({ error: "Cross-origin request refused." }, 403);
      }
    } catch {
      return c.json({ error: "Bad Origin header." }, 403);
    }
  }
  return null;
}

export function localhostGuard(): MiddlewareHandler {
  return async (c, next) => {
    const gateway = getCloudGateway();
    const host = c.req.header("host") ?? "";
    const allowed = gateway?.hostAllowed ? gateway.hostAllowed(host) : hostAllowed(host);
    if (!allowed) return c.text("RenderHaus doesn't answer on this host name.", 403);

    const method = c.req.method.toUpperCase();
    const isRead = method === "GET" || method === "HEAD" || method === "OPTIONS";

    if (gateway) {
      const reqPath = c.req.path;
      // Public probe + MCP client download + static SPA assets remain reachable before auth.
      const isPublicProbeOrBundle = isRead && (reqPath === "/api/health" || reqPath === "/mcp/h3-studio-mcp.mjs");
      const isProtectedRoute = reqPath.startsWith("/api/") || reqPath === "/api" || reqPath.startsWith("/files/") || reqPath === "/files";
      if (isPublicProbeOrBundle || (isRead && !isProtectedRoute)) {
        await next();
        return;
      }

      const auth = await gateway.authenticate(c);
      if (!auth.ok) {
        return c.json({ error: auth.error, ...(auth.code ? { code: auth.code } : {}) }, auth.status);
      }
      if (!isRead && auth.context.authMode !== "bearer_token") {
        const csrfErr = checkCsrf(c, host);
        if (csrfErr) return csrfErr;
      }
      await runWithStudioContext(auth.context, () => next());
      return;
    }

    if (!isRead) {
      const csrfErr = checkCsrf(c, host);
      if (csrfErr) return csrfErr;
    }
    await next();
  };
}
