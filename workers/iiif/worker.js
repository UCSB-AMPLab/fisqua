/**
 * Image Worker: serves a federation's image tiles
 *
 * A small Cloudflare Worker that answers on a federation's image address
 * (`iiif.{domain}`, on staging `iiif-staging.{domain}`) with the files of
 * its public Backblaze B2 tiles bucket: IIIF `info.json` files, tiles and
 * page text. It is separate from the app's Worker and shares no code or
 * binding with it. `scripts/commands/provision-federation-storage.ts`
 * uploads this file as it is, one Worker for each federation and target,
 * so it is plain JavaScript with no imports.
 *
 * B2 answers 400 to a plain comma in an address, and every IIIF viewer
 * writes commas in tile addresses (`/0,0,1024,1024/512,/0/default.jpg`).
 * Each segment of the path is therefore percent-encoded before the
 * request to B2.
 *
 * `SITE_ORIGIN` is the bucket's address, `https://{B2 download
 * host}/file/{bucket}`. The Worker reaches nothing outside it: an address
 * with an empty, `.` or `..` segment is refused with 400, and a redirect
 * from B2 is not followed. A path that already starts with
 * `/file/{bucket}/` is read as the path after it, because an earlier
 * version of the command served the host with a Transform Rule that adds
 * that prefix before a Worker sees the address. Images therefore load
 * whether or not that rule has been deleted yet.
 *
 * Only GET and HEAD are answered. A missing file is a 404. A throttled
 * (429) or failed (5xx) request to B2 is sent up to three times and then
 * answered with 503, so that a viewer does not take a file that exists
 * for a missing one. Only a 200 is kept in the edge cache, for as long as
 * the file's own `Cache-Control` says. The media pipeline gives its files
 * one hour, and a file without the header gets the same.
 * Every answer allows any origin (CORS), since viewers read tiles from
 * other sites, and carries `x-fisqua-worker: iiif`, by which the command
 * tells this Worker's answer from that of another Worker on the host.
 *
 * @version v0.12.0
 */

const MAX_ATTEMPTS = 3;
/** Milliseconds to wait before the second and third attempts. */
const BACKOFF_MS = [150, 400];
const DEFAULT_CACHE_CONTROL = "public, max-age=3600";
const EVERY_ANSWER = { "access-control-allow-origin": "*", "x-fisqua-worker": "iiif" };

export default {
  /**
   * @param {Request} request
   * @param {{ SITE_ORIGIN: string }} env
   * @param {{ waitUntil(promise: Promise<unknown>): void }} ctx
   */
  async fetch(request, env, ctx) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return plain(405, "Method Not Allowed", { allow: "GET, HEAD" });
    }
    const origin = env.SITE_ORIGIN.replace(/\/+$/, "");
    const url = new URL(request.url);
    const path = encodedPath(url.pathname, new URL(origin).pathname);
    if (path === null) return plain(400, "Bad Request");

    // One cache entry for each file, however its address was encoded.
    const cacheKey = new Request(`${url.origin}/${path}`);
    const cache = /** @type {any} */ (caches).default;
    const hit = await cache.match(cacheKey);
    if (hit) return answer(hit, request.method);

    const response = await fromBucket(`${origin}/${path}`, path, request.method);
    if (request.method === "GET" && response.status === 200) {
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }
    return response;
  },
};

/**
 * The path to ask B2 for, each segment percent-encoded, or null when it
 * could name something other than one file of the bucket.
 *
 * @param {string} pathname
 * @param {string} bucketPath `/file/{bucket}`
 */
function encodedPath(pathname, bucketPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.startsWith(`${bucketPath}/`)) decoded = decoded.slice(bucketPath.length);
  const segments = decoded.slice(1).split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  return segments.map(encodeURIComponent).join("/");
}

/**
 * @param {string} target
 * @param {string} path
 * @param {string} method
 */
async function fromBucket(target, path, method) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS[attempt - 1]));
    let found;
    try {
      found = await fetch(target, { method, redirect: "manual" });
    } catch {
      continue;
    }
    if (found.status === 200) {
      const headers = new Headers({
        ...EVERY_ANSWER,
        "content-type": found.headers.get("content-type") ?? contentType(path),
        "cache-control": found.headers.get("cache-control") ?? DEFAULT_CACHE_CONTROL,
      });
      const etag = found.headers.get("etag");
      if (etag) headers.set("etag", etag);
      return new Response(method === "HEAD" ? null : found.body, { headers });
    }
    await found.body?.cancel();
    if (found.status === 404) return plain(404, "Not Found");
    if (found.status !== 429 && found.status < 500) return plain(502, "Bad Gateway");
  }
  return plain(503, "Origin Unavailable", { "retry-after": "2" });
}

/**
 * @param {Response} hit
 * @param {string} method
 */
function answer(hit, method) {
  return new Response(method === "HEAD" ? null : hit.body, { status: hit.status, headers: hit.headers });
}

/**
 * @param {number} status
 * @param {string} text
 * @param {Record<string, string>} [headers]
 */
function plain(status, text, headers = {}) {
  return new Response(text, { status, headers: { ...EVERY_ANSWER, ...headers } });
}

/** @param {string} path */
function contentType(path) {
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  if (/\.jpe?g$/i.test(path)) return "image/jpeg";
  return "application/octet-stream";
}

// @version v0.12.0
