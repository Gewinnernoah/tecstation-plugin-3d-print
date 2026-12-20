const PROXY_MARKER = "/api/plugins/3d-print/proxy/";
const ALLOWED_ROOTS = new Set(["prints", "printers", "filaments"]);
const SAFE_SEGMENT = /^[A-Za-z0-9._:%-]+$/;
const DEFAULT_PORT = 8787;

/**
 * Keep the proxy call inside the local server even behind a reverse proxy,
 * where ctx.origin is the public HTTPS address. The port and bind host mirror
 * the server configuration (PORT/HOST); wildcard binds use loopback.
 */
function internalOrigin() {
  const rawPort = process.env.PORT ? Number(process.env.PORT) : DEFAULT_PORT;
  const port = Number.isFinite(rawPort) ? Math.min(65535, Math.max(1, Math.trunc(rawPort))) : DEFAULT_PORT;
  let host = String(process.env.HOST || "127.0.0.1").trim();
  if (!host || host === "0.0.0.0" || host === "::" || host === "[::]") host = "127.0.0.1";
  if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
  return `http://${host}:${port}`;
}

function safeSegment(segment) {
  if (!segment || segment === "." || segment === ".." || !SAFE_SEGMENT.test(segment)) return false;
  try {
    const decoded = decodeURIComponent(segment);
    if (!decoded || decoded === "." || decoded === ".." || /[\\/\0]/.test(decoded)) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * The 3D printing UI is a plugin, while print jobs, files, printers, filament
 * stock, permissions and backups keep using the core tables and APIs. This
 * narrow proxy forwards only /api/prints..., /api/printers... and
 * /api/filaments... requests so the manifest permission (prints.request) and
 * all core checks (prints.manage, prints.configure) stay enforced.
 */
export default function activate(api) {
  const localOrigin = internalOrigin();

  const proxy = async (ctx) => {
    const pathname = String(ctx.url?.pathname || "");
    if (!pathname.startsWith(PROXY_MARKER)) return ctx.json({ error: "Nicht gefunden." }, 404);
    const rest = pathname.slice(PROXY_MARKER.length);
    const segments = rest.split("/");
    if (!segments.length || !ALLOWED_ROOTS.has(segments[0]) || segments.some((segment) => !safeSegment(segment))) {
      return ctx.json({ error: "Nicht erlaubt." }, 404);
    }
    const method = String(ctx.req.method || "GET").toUpperCase();
    const headers = new Headers();
    const cookie = ctx.req.headers.get("cookie");
    if (cookie) headers.set("cookie", cookie);
    const contentType = ctx.req.headers.get("content-type");
    if (contentType) headers.set("content-type", contentType);
    const accept = ctx.req.headers.get("accept");
    if (accept) headers.set("accept", accept);
    // Match the internal request origin for the core same-origin check. Keep
    // the original client address for audit logs when the core trusts proxies.
    headers.set("origin", localOrigin);
    if (ctx.ip) headers.set("x-forwarded-for", String(ctx.ip));
    const init = { method, headers, redirect: "manual" };
    if (method !== "GET" && method !== "HEAD") {
      const body = await ctx.req.arrayBuffer();
      if (body.byteLength) init.body = body;
    }
    try {
      const upstream = await fetch(`${localOrigin}/api/${rest}${ctx.url.search || ""}`, init);
      const outHeaders = new Headers();
      for (const name of ["content-type", "content-disposition", "cache-control", "pragma"]) {
        const value = upstream.headers.get(name);
        if (value) outHeaders.set(name, value);
      }
      if (upstream.status === 204 || upstream.status === 304) {
        return new Response(null, { status: upstream.status, headers: outHeaders });
      }
      return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: outHeaders });
    } catch (error) {
      api.log("error", "3D-Druck-API nicht erreichbar", { error: String(error?.message || error) });
      return ctx.json({ error: "3D-Druck-API nicht erreichbar." }, 502);
    }
  };

  api.get("/proxy/*", proxy);
  api.post("/proxy/*", proxy);
  api.patch("/proxy/*", proxy);
  api.put("/proxy/*", proxy);
  api.del("/proxy/*", proxy);
}
