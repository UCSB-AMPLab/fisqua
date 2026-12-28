/**
 * Tests — the image Worker
 *
 * This suite pins the Worker that serves a federation's tiles from its
 * B2 bucket (`workers/iiif/worker.js`): commas and other characters are
 * encoded in the request to B2; only GET and HEAD are answered; an
 * address that could leave the bucket is refused with no request made;
 * a path that already carries the bucket's prefix gives the same file;
 * a missing file is a 404; a throttled or failed request is sent again
 * and ends as 503; only a 200 is kept in the cache, under one key
 * whatever the encoding; every answer allows any origin and
 * names the Worker.
 *
 * B2 is a stub of the global `fetch`; no request leaves the test.
 *
 * @version v0.12.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../../workers/iiif/worker.js";

const env = { SITE_ORIGIN: "https://f000.b2.example/file/acme-iiif-tiles" };
const TILE = "/sbmal/v1/p1/0,0,1024,1024/512,/0/default.jpg";
const ENCODED = `${env.SITE_ORIGIN}/sbmal/v1/p1/0%2C0%2C1024%2C1024/512%2C/0/default.jpg`;

let host = "";
let asked: Array<{ url: string; method: string; redirect?: string }> = [];
let answers: Array<() => Response> = [];
let n = 0;

beforeEach(() => {
  host = `https://iiif-${++n}.example.test`;
  asked = [];
  answers = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    asked.push({ url, method: init.method!, redirect: init.redirect });
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    return next();
  });
});
afterEach(() => vi.unstubAllGlobals());

async function ask(path: string, method = "GET") {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${host}${path}`, { method }), env, ctx);
  const body = await response.text();
  await waitOnExecutionContext(ctx);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect(response.headers.get("x-fisqua-worker")).toBe("iiif");
  return { status: response.status, body, headers: response.headers };
}

const tile = () => new Response("tile", { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=60", etag: '"e"' } });

describe("the image Worker", () => {
  it("encodes the commas of a tile address and passes the file's own headers on", async () => {
    answers = [tile];
    const r = await ask(TILE);
    expect(r).toMatchObject({ status: 200, body: "tile" });
    expect(r.headers.get("content-type")).toBe("image/jpeg");
    expect(r.headers.get("cache-control")).toBe("public, max-age=60");
    expect(r.headers.get("etag")).toBe('"e"');
    expect(asked).toEqual([{ url: ENCODED, method: "GET", redirect: "manual" }]);
  });

  it("gives a file without a Cache-Control one hour, not a permanent life", async () => {
    answers = [() => new Response("{}")];
    expect((await ask("/a/info.json")).headers.get("cache-control")).toBe("public, max-age=3600");
  });

  it("answers a second request from the cache, however the address was encoded", async () => {
    answers = [tile];
    await ask(TILE);
    expect(await ask(TILE.replaceAll(",", "%2C"))).toMatchObject({ status: 200, body: "tile" });
    expect(await ask(TILE, "HEAD")).toMatchObject({ status: 200, body: "" });
    expect(asked).toHaveLength(1);
  });

  it("reads a path that already carries the bucket's prefix as the path after it", async () => {
    answers = [tile];
    await ask(`/file/acme-iiif-tiles${TILE}`);
    await ask("/file/other-bucket/a.jpg");
    expect(asked.map((a) => a.url)).toEqual([ENCODED, `${env.SITE_ORIGIN}/file/other-bucket/a.jpg`]);
  });

  it("answers HEAD without a body, and refuses other methods", async () => {
    answers = [() => new Response(null, { headers: { "content-type": "image/jpeg" } })];
    expect(await ask(TILE, "HEAD")).toMatchObject({ status: 200, body: "" });
    expect(asked[0].method).toBe("HEAD");
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) expect((await ask(TILE, method)).status).toBe(405);
    expect(asked).toHaveLength(1);
  });

  it.each([
    "/",
    "/a//b.jpg",
    "/a/b/",
    "//other-bucket/a.jpg",
    "/..%2Fother-bucket/a.jpg",
    "/a/%2E%2E%2F..%2Fother-bucket/a.jpg",
    "/a/.%2Fb.jpg",
    "/file/acme-iiif-tiles/..%2Fother-bucket/a.jpg",
    "/a/%E0%A4%A.jpg",
  ])("refuses %s without asking B2", async (path) => {
    answers = [tile];
    expect((await ask(path)).status).toBe(400);
    expect(asked).toEqual([]);
  });

  it("answers 404 for a missing file and does not keep it", async () => {
    answers = [() => new Response("no such file", { status: 404 }), tile];
    expect(await ask(TILE)).toMatchObject({ status: 404, body: "Not Found" });
    expect((await ask(TILE)).status).toBe(200);
  });

  it("asks again after a 429, a 5xx or a network error", async () => {
    answers = [
      () => new Response("", { status: 429 }),
      () => {
        throw new Error("network");
      },
      tile,
    ];
    expect((await ask(TILE)).status).toBe(200);
    expect(asked).toHaveLength(3);
  });

  it("answers 503, not 404, when B2 keeps failing, and keeps nothing", async () => {
    answers = [() => new Response("", { status: 500 })];
    const r = await ask(TILE);
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("2");
    expect(asked).toHaveLength(3);
    await ask(TILE);
    expect(asked).toHaveLength(6);
  });

  it("follows no redirect and passes no other refusal on", async () => {
    answers = [() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } })];
    expect((await ask(TILE)).status).toBe(502);
    expect(asked).toHaveLength(1);
  });
});

// @version v0.12.0
