/**
 * IIIF Manifest Parser and Validator
 *
 * This module deals with the server-side ingestion of IIIF
 * Presentation API v3 manifests — the standard JSON documents that
 * describe a digitised volume's pages, images, and bibliographic
 * label. When a cataloguer pastes a manifest URL into the
 * volume-import form, Fisqua fetches the manifest from the upstream
 * IIIF server, parses it into the canonical `ParsedManifest` shape,
 * and uses that shape to populate `volumes` and `volume_pages` rows
 * without an out-of-band data-entry pass.
 *
 * `getAllowedManifestHosts` reads the comma-separated
 * `ALLOWED_MANIFEST_HOSTS` env var (falling back to
 * `manifests.zasqua.org`) so the host allowlist is configurable per
 * deployment without recompiling, and adds any hosts the caller passes:
 * the manifest hosts of the tenants' storage destinations, which the
 * route reads from D1, so a tenant's own manifests can be fetched
 * without a deploy. `parseManifest` and the URL
 * validation helpers around it pin the shape we expect from
 * Zasqua-style manifests — a Spanish-locale label, a reference code
 * (in a zasqua.org homepage or, failing that, in the `Reference`
 * metadata field), and canvases whose first
 * `body` exposes an image service URL — and reject anything that
 * does not match before the import can write to D1. The HTTPS check
 * and the allowlist together close the SSRF surface that an
 * unsanitised cataloguer-supplied URL would otherwise open.
 *
 * Failures never carry prose: `validateManifestUrl` returns stable
 * error tokens (with the allowed hosts as a separate field) and
 * `parseManifest` throws `ManifestError` tokens, so the consuming
 * route translates at the render boundary.
 *
 * The parse is also used on manifests read from storage rather than
 * fetched: `parseManifestDocument` takes the JSON already in hand, and
 * `parseManifestPages` reads only its canvases. A malformed document
 * throws a token there too, never a `TypeError`.
 *
 * A fragment on a manifest's address names a place in it, not another
 * manifest: `withoutFragment` drops it, for an address that is stored or
 * compared with another, and `withoutFragmentSql` does so in a statement.
 *
 * The filing of cataloguing queries reads two more things, to check a
 * crop of a page image before it is stored. `presentationVersion` tells
 * a version 3 manifest from a version 2 one, which the filing does not
 * read. `canvasImageServices` finds a canvas by its id in a version 3
 * manifest and gives the image services of its painting bodies: each
 * service's id, its Image API version (from `type`, or version 2's
 * `@type`) and its compliance level (from `profile`), null where the
 * manifest does not say; it gives null when the manifest holds no such
 * canvas. `parseImageInfo` reads an image service's `info.json`, of
 * either version: its id, version (from `type` or `@context`), level,
 * size and tile grid, with a tile's missing height read as its width;
 * an `info.json` without a whole width and height, each a safe integer,
 * gives null, and a tile or scale factor that is not one is left out,
 * as is a tile whose height is given but is not one.
 * The grid's length is not capped here; the stored crop's schema caps it. These
 * return plain values, not tokens: their caller is the command line,
 * which words its own refusals.
 *
 * @version v0.12.0
 */

import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { TileGrid } from "./iiif-region";

export interface ParsedManifest {
  name: string;
  referenceCode: string;
  manifestUrl: string;
  pageCount: number;
  pages: Array<{
    position: number;
    width: number;
    height: number;
    imageUrl: string;
    label: string;
  }>;
}

/** The address without its fragment (module header). */
export const withoutFragment = (url: string): string => url.split("#", 1)[0];

/** `withoutFragment` of an address a statement reads. */
export const withoutFragmentSql = (url: SQLWrapper): SQL => sql`substr(${url}, 1, instr(${url} || '#', '#') - 1)`;

const DEFAULT_MANIFEST_HOSTS = ["manifests.zasqua.org"];

/**
 * Returns the list of allowed IIIF manifest hosts from the env var,
 * falling back to the default host if not set.
 */
export function getAllowedManifestHosts(
  env: { ALLOWED_MANIFEST_HOSTS?: string },
  extraHosts: readonly string[] = [],
): string[] {
  const raw = env.ALLOWED_MANIFEST_HOSTS?.trim();
  const configured = raw
    ? raw.split(",").map((h) => h.trim()).filter((h) => h.length > 0)
    : DEFAULT_MANIFEST_HOSTS;
  return [...new Set([...configured, ...extraHosts])];
}

/**
 * Error thrown by `parseManifest`. The `message` is a stable token
 * (`manifest_fetch_failed`, `manifest_ref_code`) — never prose — and
 * `status` carries the upstream HTTP status for interpolation at the
 * render boundary.
 */
export class ManifestError extends Error {
  status?: number;

  constructor(token: string, status?: number) {
    super(token);
    this.name = "ManifestError";
    this.status = status;
  }
}

/**
 * Validates that a manifest URL is safe to fetch:
 * - Must use HTTPS
 * - Must be from an allowed host
 * - Must end with /manifest.json
 *
 * On failure, `error` is a stable token and `hosts` carries the
 * allowlist separately so the caller can interpolate it into a
 * translated message.
 */
export function validateManifestUrl(
  url: string,
  env: { ALLOWED_MANIFEST_HOSTS?: string },
  extraHosts: readonly string[] = [],
): {
  valid: boolean;
  error?: string;
  hosts?: string[];
} {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") {
      return { valid: false, error: "manifest_https" };
    }
    const allowedHosts = getAllowedManifestHosts(env, extraHosts);
    if (!allowedHosts.includes(parsed.hostname)) {
      return {
        valid: false,
        error: "manifest_host",
        hosts: allowedHosts,
      };
    }
    if (!parsed.pathname.endsWith("/manifest.json")) {
      return { valid: false, error: "manifest_path" };
    }
    return { valid: true };
  } catch {
    return { valid: false, error: "manifest_invalid_url" };
  }
}

/**
 * Fetches and parses a IIIF v3 manifest, extracting volume and page data.
 * The parse itself is `parseManifestDocument`; this adds the fetch.
 *
 * Throws if the manifest is unreachable or missing required fields.
 */
export async function parseManifest(
  manifestUrl: string
): Promise<ParsedManifest> {
  const response = await fetch(manifestUrl);
  if (!response.ok) {
    throw new ManifestError("manifest_fetch_failed", response.status);
  }
  return parseManifestDocument(await response.json(), manifestUrl);
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The reference code in a homepage's address, when it is a page of
 * zasqua.org or a subdomain of it. The code is read from the address as
 * written, not through `URL`: Fisqua writes it there unescaped, and
 * `URL` would escape a space in it and cut it at a `?` or a `#`.
 */
function zasquaReferenceCode(homepageUrl: unknown): string | undefined {
  if (typeof homepageUrl !== "string") return undefined;
  return homepageUrl.match(/^https?:\/\/(?:[\w-]+\.)*zasqua\.org\/([^/]+)\/?$/)?.[1];
}

/**
 * The one value of the `Reference` field of a manifest's metadata
 * (`manifestMetadata`). A manifest with the field more than once, or
 * with several values in it, names no single record and gives none.
 */
function metadataReferenceCode(metadata: unknown): string | undefined {
  if (!Array.isArray(metadata)) return undefined;
  const fields = metadata.filter((m) => m?.label?.en?.[0] === "Reference");
  const values = fields.length === 1 ? fields[0].value?.es : undefined;
  const code = Array.isArray(values) && values.length === 1 ? values[0] : undefined;
  return typeof code === "string" ? code.trim() || undefined : undefined;
}

/**
 * Parses a IIIF v3 manifest that is already in hand as JSON.
 *
 * Extracts:
 * - name from label language map (tries es, none, en in order)
 * - referenceCode from a `zasqua.org/<reference_code>` homepage, or
 *   else from the metadata field Fisqua writes it in (`Reference`), since
 *   a workspace with no public site has no homepage on its manifests
 * - pages from canvases, through `parseManifestPages`
 *
 * A document that is not an object, or that gives the code in neither
 * place, throws `manifest_ref_code`.
 */
export function parseManifestDocument(
  manifest: unknown,
  manifestUrl: string
): ParsedManifest {
  if (!isPlainObject(manifest)) {
    throw new ManifestError("manifest_ref_code");
  }

  // Extract label from v3 language map
  const label = manifest.label;
  const name =
    label?.es?.[0] || label?.none?.[0] || label?.en?.[0] || "Untitled";

  const referenceCode = zasquaReferenceCode(manifest.homepage?.[0]?.id) ?? metadataReferenceCode(manifest.metadata);
  if (!referenceCode) {
    throw new ManifestError("manifest_ref_code");
  }

  const pages = parseManifestPages(manifest);
  return { name, referenceCode, manifestUrl, pageCount: pages.length, pages };
}

/**
 * Reads a manifest's canvases into pages: position, dimensions, the
 * image service URL of the first painting body, and a label. `items`
 * that is present but not an array, or a canvas that is not an object,
 * throws `manifest_items`.
 */
export function parseManifestPages(manifest: unknown): ParsedManifest["pages"] {
  if (!isPlainObject(manifest)) {
    throw new ManifestError("manifest_items");
  }
  const canvases: unknown = manifest.items ?? [];
  if (!Array.isArray(canvases)) {
    throw new ManifestError("manifest_items");
  }
  return canvases.map((canvas: unknown, index: number) => {
    if (!isPlainObject(canvas)) {
      throw new ManifestError("manifest_items");
    }
    const annoPage = canvas.items?.[0];
    const annotation = annoPage?.items?.[0];
    const body = annotation?.body;

    // Get image service URL (IIIF Image API base)
    const service = body?.service?.[0];
    const imageUrl = service?.id || body?.id || "";

    // Extract canvas label from v3 language map with fallback chain
    const canvasLabel = canvas.label;
    const pageLabel =
      canvasLabel?.none?.[0] ||
      canvasLabel?.es?.[0] ||
      canvasLabel?.en?.[0] ||
      String(index + 1);

    return {
      position: index + 1,
      width: canvas.width,
      height: canvas.height,
      imageUrl,
      label: pageLabel,
    };
  });
}

// ---------------------------------------------------------------------------
// Canvases, image services and info.json, for the filing's crop check
// ---------------------------------------------------------------------------

export interface ImageServiceRef {
  id: string;
  version: 2 | 3 | null;
  level: 0 | 1 | 2 | null;
}

export interface ImageInfo {
  id: string;
  version: 2 | 3 | null;
  level: 0 | 1 | 2 | null;
  width: number;
  height: number;
  tiles: TileGrid[];
}

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

/** The compliance level a `profile` names: `level0`, or a version 2 profile URI. */
function levelOf(profile: unknown): 0 | 1 | 2 | null {
  for (const p of asList(profile)) {
    const m = typeof p === "string" ? p.match(/level([012])(\.json)?$/) : null;
    if (m) return Number(m[1]) as 0 | 1 | 2;
  }
  return null;
}

function serviceVersionOf(type: unknown): 2 | 3 | null {
  if (type === "ImageService3") return 3;
  if (type === "ImageService2") return 2;
  return null;
}

/** The Presentation API version a manifest declares, from its `@context` or its shape. */
export function presentationVersion(manifest: unknown): 2 | 3 | null {
  if (!isPlainObject(manifest)) return null;
  const contexts = asList(manifest["@context"]).filter((c): c is string => typeof c === "string");
  if (contexts.some((c) => c.includes("/presentation/3/"))) return 3;
  if (contexts.some((c) => c.includes("/presentation/2/"))) return 2;
  if (Array.isArray(manifest.sequences)) return 2;
  if (manifest.type === "Manifest" && Array.isArray(manifest.items)) return 3;
  return null;
}

/**
 * The image services of the painting bodies of the canvas `canvasId` in
 * a version 3 manifest, or null when the manifest holds no such canvas.
 */
export function canvasImageServices(manifest: unknown, canvasId: string): ImageServiceRef[] | null {
  if (!isPlainObject(manifest) || !Array.isArray(manifest.items)) return null;
  const canvas = manifest.items.find((c: unknown) => isPlainObject(c) && c.id === canvasId);
  if (!canvas) return null;
  const services: ImageServiceRef[] = [];
  for (const page of asList(canvas.items)) {
    if (!isPlainObject(page)) continue;
    for (const annotation of asList(page.items)) {
      if (!isPlainObject(annotation)) continue;
      for (const body of asList(annotation.body)) {
        if (!isPlainObject(body)) continue;
        for (const service of asList(body.service)) {
          if (!isPlainObject(service)) continue;
          const id = service.id ?? service["@id"];
          if (typeof id !== "string" || id === "") continue;
          services.push({ id, version: serviceVersionOf(service.type ?? service["@type"]), level: levelOf(service.profile) });
        }
      }
    }
  }
  return services;
}

const wholePositive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** An image service's `info.json`, of version 2 or 3, or null without a whole width and height. */
export function parseImageInfo(info: unknown): ImageInfo | null {
  if (!isPlainObject(info) || !wholePositive(info.width) || !wholePositive(info.height)) return null;
  const id = info.id ?? info["@id"];
  const contexts = asList(info["@context"]).filter((c): c is string => typeof c === "string");
  const version =
    serviceVersionOf(info.type ?? info["@type"]) ??
    (contexts.some((c) => c.includes("/image/3/")) ? 3 : contexts.some((c) => c.includes("/image/2/")) ? 2 : null);
  const tiles: TileGrid[] = [];
  for (const t of asList(info.tiles)) {
    if (!isPlainObject(t) || !wholePositive(t.width)) continue;
    const scaleFactors = asList(t.scaleFactors).filter(wholePositive);
    if (scaleFactors.length === 0) continue;
    // A missing height makes a square tile; a height given but not whole and positive drops the entry.
    if (t.height !== undefined && !wholePositive(t.height)) continue;
    tiles.push({ width: t.width, height: t.height ?? t.width, scaleFactors });
  }
  return { id: typeof id === "string" ? id : "", version, level: levelOf(info.profile), width: info.width, height: info.height, tiles };
}

// @version v0.12.0
