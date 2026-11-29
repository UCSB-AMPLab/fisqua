/**
 * Scripts — checking a query's crops against their manifests and images
 *
 * This module deals with the crop check for a cataloguing query's crops
 * (`CropCheck`). No command calls it: the decisions queue holds no
 * queries since migration 0135, and the check is kept for the task
 * system's reading and name-form kinds, which file the same crops.
 *
 * A crop names a page image by its manifest, its canvas and the
 * canvas's IIIF image service, and a box on the image. `cropCheck(fetchJson)` gives the check, which
 * for each crop:
 *
 *   - reads its manifest, which must be a version 3 manifest (a version
 *     2 manifest is refused, with a request for the version 3 one), and
 *     finds the canvas in it (`canvasImageServices` in
 *     `app/lib/iiif.server.ts`). The manifest is the one that holds the
 *     canvas, which can be another description's than the query's;
 *   - refuses the crop unless its `imageServiceId` is one of the
 *     canvas's image services (a trailing slash aside), and its
 *     `serviceVersion` that service's version;
 *   - reads the service's `info.json` (`parseImageInfo`) for the
 *     compliance level, the image's size and its tile grid. It refuses
 *     the crop when the manifest's service type and `info.json`'s type
 *     or `@context` disagree on the version, and when `info.json`'s id
 *     is not the service's: a trailing slash aside, and http and https
 *     counted as different, since nothing on the image servers in use
 *     gives a reason to treat them as one. A level 0 service that lists
 *     no tiles is stored with an empty grid; the pages then show the
 *     crop from the whole image (`full/max`, or `full/full` for version
 *     2), which a level 0 server serves;
 *   - when the crop gives a `frame` (the pixel size of the image the box
 *     was measured on) that differs from the image's size, refuses a box
 *     outside the frame or a frame that is not a scaled copy of the
 *     image (its two scales more than 1% apart, compared in whole
 *     numbers so that exactly 1% is taken), and scales the box to
 *     the image's pixels (`scaleRegion`): outward to whole pixels, then
 *     cut to the image. The box as measured is kept in `frameRegion` and
 *     the scaling is given as a note for the report;
 *   - refuses a region that runs past the image.
 *
 * A crop that passes is given back as a filing stores it, with the
 * level, the size and the grid read from `info.json`, which replace any
 * the filer gave, and checked against `storedCropSchema` before it goes
 * into the SQL: a grid of more than 20 entries or scale factors, or a
 * number past the schema's bounds, refuses the crop. A manifest or an
 * `info.json` is fetched once per check, however many crops and queries
 * name it, and a fetch that fails refuses the crops that need it.
 *
 * `fetchJson` is injected, so the tests read fixtures and never reach
 * the network (`tests/import/decisions-crops.test.ts`).
 * `fetchJsonOverHttp` is the fetcher for a real run: a GET with a
 * 30-second limit, refusing a status other than 2xx.
 *
 * @version v0.10.0
 */

import { canvasImageServices, parseImageInfo, presentationVersion, type ImageInfo } from "../../../app/lib/iiif.server";
import type { Region } from "../../../app/lib/iiif-region";
import { storedCropSchema, type QueryCrop, type StoredCrop } from "../../../app/lib/decisions/queries/schemas";

export interface CropCheckResult {
  /** An empty list passes the crops. */
  problems: string[];
  /** The crops as a filing stores them, in order, when none is refused. */
  crops: StoredCrop[];
  /** What the report says of the crops, such as a region scaled from its frame. */
  notes: string[];
}

/** Checks a query's crops against their manifests and the images' `info.json`. */
export type CropCheck = (crops: QueryCrop[], ref: string) => Promise<CropCheckResult>;

/** Reads a JSON document; throws, with the reason, when it cannot. */
export type FetchJson = (url: string) => Promise<unknown>;

export const fetchJsonOverHttp: FetchJson = async (url) => {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
};

/** A frame's two scales may be 1 part in this many apart, and no more, to make it a scaled copy of the image. */
const SCALE_PARTS = 100;

type Size = { width: number; height: number };

const box = (r: Region) => `${r.x},${r.y},${r.w},${r.h}`;
const dims = (s: Size) => `${s.width} by ${s.height}`;
const sameService = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/**
 * A box measured on `frame` in the pixels of `image`: scaled outward to
 * whole pixels and cut to the image. Refused when the box runs past the
 * frame or the frame is not a scaled copy of the image.
 */
export function scaleRegion(
  region: Region,
  frame: Size,
  image: Size,
): { ok: true; region: Region; scaled: boolean } | { ok: false; problem: string } {
  if (region.x + region.w > frame.width || region.y + region.h > frame.height) {
    return { ok: false, problem: `region ${box(region)} runs past its frame, ${dims(frame)}` };
  }
  if (frame.width === image.width && frame.height === image.height) return { ok: true, region, scaled: false };
  // The scales W/fw and H/fh, compared as whole-number cross-products
  // (W*fh and H*fw) so that exactly 1% apart is taken, not lost to floats.
  const a = image.width * frame.height;
  const b = image.height * frame.width;
  if (Math.abs(a - b) * SCALE_PARTS > Math.max(a, b)) {
    return { ok: false, problem: `frame ${dims(frame)} is not a scaled copy of the image, ${dims(image)}` };
  }
  const x0 = Math.max(0, Math.floor((region.x * image.width) / frame.width));
  const y0 = Math.max(0, Math.floor((region.y * image.height) / frame.height));
  const x1 = Math.min(image.width, Math.ceil(((region.x + region.w) * image.width) / frame.width));
  const y1 = Math.min(image.height, Math.ceil(((region.y + region.h) * image.height) / frame.height));
  return { ok: true, region: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, scaled: true };
}

type Read<T> = { ok: true; value: T } | { ok: false; problem: string };

/** The crop check, reading manifests and `info.json` through `fetchJson`. */
export function cropCheck(fetchJson: FetchJson): CropCheck {
  const cache = new Map<string, Promise<Read<unknown>>>();
  const read = (url: string): Promise<Read<unknown>> => {
    let hit = cache.get(url);
    if (!hit) {
      hit = fetchJson(url).then(
        (value) => ({ ok: true as const, value }),
        (err: unknown) => ({ ok: false as const, problem: err instanceof Error ? err.message : String(err) }),
      );
      cache.set(url, hit);
    }
    return hit;
  };

  async function checkOne(crop: QueryCrop): Promise<Read<{ crop: StoredCrop; note: string | null }>> {
    const at = `crop "${crop.label}"`;
    const fail = (problem: string) => ({ ok: false as const, problem: `${at}: ${problem}` });

    const manifest = await read(crop.manifestUrl);
    if (!manifest.ok) return fail(`could not read the manifest ${crop.manifestUrl}: ${manifest.problem}`);
    const version = presentationVersion(manifest.value);
    if (version === 2) return fail(`${crop.manifestUrl} is a version 2 manifest; give its version 3 manifest`);
    if (version !== 3) return fail(`${crop.manifestUrl} is not a IIIF Presentation 3 manifest`);
    const services = canvasImageServices(manifest.value, crop.canvasId);
    if (services === null) return fail(`the canvas ${crop.canvasId} is not in the manifest ${crop.manifestUrl}`);
    if (services.length === 0) return fail(`the canvas ${crop.canvasId} has no image service`);
    const service = services.find((s) => sameService(s.id, crop.imageServiceId));
    if (!service) return fail(`its image service is ${services.map((s) => s.id).join(", ")}, not ${crop.imageServiceId}`);

    const infoUrl = `${crop.imageServiceId.replace(/\/+$/, "")}/info.json`;
    const infoDoc = await read(infoUrl);
    if (!infoDoc.ok) return fail(`could not read the image's info.json, ${infoUrl}: ${infoDoc.problem}`);
    const info: ImageInfo | null = parseImageInfo(infoDoc.value);
    if (!info) return fail(`${infoUrl} gives no whole width and height`);
    if (service.version !== null && info.version !== null && service.version !== info.version) {
      return fail(`the manifest gives a version ${service.version} image service and ${infoUrl} gives info.json version ${info.version}`);
    }
    if (info.id === "") return fail(`${infoUrl}: info.json gives no id`);
    if (!sameService(info.id, service.id)) return fail(`${infoUrl}: info.json gives the id ${info.id}, not ${service.id}`);
    const serviceVersion = service.version ?? info.version;
    if (serviceVersion === null) return fail(`neither the manifest nor ${infoUrl} gives the image service's version`);
    if (serviceVersion !== crop.serviceVersion) return fail(`the canvas has a version ${serviceVersion} image service, not version ${crop.serviceVersion}`);
    const level = info.level ?? service.level;
    if (level === null) return fail(`neither ${infoUrl} nor the manifest gives the service's compliance level`);

    const image = { width: info.width, height: info.height };
    let region = crop.region;
    let note: string | null = null;
    const { level: _l, imageSize: _s, tiles: _t, frameRegion: _f, ...given } = crop;
    const stored: StoredCrop = { ...given, level, imageSize: image, tiles: info.tiles };
    if (crop.frame) {
      const scaled = scaleRegion(crop.region, crop.frame, image);
      if (!scaled.ok) return fail(scaled.problem);
      if (scaled.scaled) {
        region = scaled.region;
        stored.region = region;
        stored.frameRegion = crop.region;
        note = `${crop.label}: region ${box(crop.region)} on a ${dims(crop.frame)} frame scaled to ${box(region)} on the image, ${dims(image)}`;
      }
    }
    if (region.x + region.w > image.width || region.y + region.h > image.height) {
      return fail(`region ${box(region)} runs past the image, ${dims(image)}`);
    }
    const checked = storedCropSchema.safeParse(stored);
    if (!checked.success) {
      const issues = checked.error.issues.map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message));
      return fail(`the stored crop is out of shape: ${issues.join("; ")}`);
    }
    return { ok: true, value: { crop: checked.data, note } };
  }

  return async (crops: QueryCrop[]): Promise<CropCheckResult> => {
    const result: CropCheckResult = { problems: [], crops: [], notes: [] };
    for (const crop of crops) {
      const one = await checkOne(crop);
      if (!one.ok) {
        result.problems.push(one.problem);
        continue;
      }
      result.crops.push(one.value.crop);
      if (one.value.note) result.notes.push(one.value.note);
    }
    return result;
  };
}

// @version v0.10.0
