/**
 * Promotion Manifest Builder
 *
 * This builder deals with the R2 manifest payload that ties a
 * promoted archival description back to the IIIF pages it originated
 * from. Writes are atomic per volume so a half-written manifest never
 * surfaces on the public site.
 *
 * It also holds the one test of the form of a record's own manifest address
 * (`ownManifestSegment`, `ownManifestSql`). A record's address is made
 * from its code, `iiif/<code>/manifest.json`. When that one stays with a
 * record that had the code before, the record has the same with a suffix,
 * `iiif/<code>--2/manifest.json` and on to `--9`; the command line's
 * `set-images` gives it. Whether a suffixed one is the record's is asked
 * of the database before it is written to (`ownSuffixed` in
 * `../manifest-address.ts`). The suffix is part of the address only: the code
 * is read from the record, or from a manifest's `Reference` or homepage.
 *
 * @version v0.12.0
 */

import { sql, type SQL } from "drizzle-orm";
import type { ManifestSpec, VolumePage } from "./types";

/**
 * Bucket key (and URL path) for a promoted document's manifest. The
 * manifests host serves bucket keys 1:1 under the same path, and the
 * canonical serving convention places every IIIF manifest under the
 * `iiif/` prefix — a manifest written anywhere else is unreachable.
 * The stored `iiifManifestUrl` must be `<host>/` + this path.
 */
export function manifestObjectPath(referenceCode: string): string {
  return `iiif/${referenceCode}/manifest.json`;
}

/** The segments a record's own address can have, in the order they are given: its code, then the code with a suffix. */
export const manifestSegments = (referenceCode: string): string[] =>
  [referenceCode, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${referenceCode}--${n}`)];

/** The segment of a bucket key that has the form of a record's own (`manifestSegments`); null when the key has not. */
export const ownManifestSegment = (objectKey: string, referenceCode: string): string | null =>
  manifestSegments(referenceCode).find((segment) => manifestObjectPath(segment) === objectKey) ?? null;

/** Whether an address is the one made from a code, in a statement, under any of the bases, each ending in a slash. */
export const madeManifestSql = (address: SQL, bases: SQL[], referenceCode: SQL): SQL =>
  sql`${address} IN (${sql.join(bases.map((base) => sql`${base} || 'iiif/' || ${referenceCode} || '/manifest.json'`), sql`, `)})`;

/** `ownManifestSegment` in a statement: `madeManifestSql`, or the same with a suffix. */
export function ownManifestSql(address: SQL, bases: SQL[], referenceCode: SQL): SQL {
  return sql`(${madeManifestSql(address, bases, referenceCode)} OR ${madeManifestSql(sql`CASE WHEN substr(${address}, -17, 2) = '--' AND substr(${address}, -15, 1) BETWEEN '2' AND '9'
    AND substr(${address}, -14) = '/manifest.json' THEN substr(${address}, 1, length(${address}) - 17) || '/manifest.json' END`, bases, referenceCode)})`;
}

/**
 * Build a IIIF Presentation API v3 manifest for a single promoted document,
 * selecting the pages from its first to its last from the parent
 * volume's page list. The caller gives the last page the entry reaches
 * (`pages/entry-ends.ts`): most entries are stored without one.
 *
 * Uses "full" region in all image URLs for Level 0 compatibility (Pitfall 3).
 * Visual cropping for partial-page boundaries is handled by the viewer client.
 */
export function buildDocumentManifest(
  spec: ManifestSpec,
  volumePages: VolumePage[],
  baseUrl: string
): object {
  const selectedPages = volumePages.filter(
    (p) => p.position >= spec.startPage && p.position <= spec.endPage
  );

  const canvases = selectedPages.map((page, i) => ({
    id: `${baseUrl}/${spec.referenceCode}/canvas/${i + 1}`,
    type: "Canvas",
    label: { none: [`img ${i + 1}`] },
    width: page.width,
    height: page.height,
    items: [
      {
        id: `${baseUrl}/${spec.referenceCode}/canvas/${i + 1}/page`,
        type: "AnnotationPage",
        items: [
          {
            id: `${baseUrl}/${spec.referenceCode}/canvas/${i + 1}/annotation`,
            type: "Annotation",
            motivation: "painting",
            body: {
              id: `${page.imageUrl}/full/max/0/default.jpg`,
              type: "Image",
              format: "image/jpeg",
              width: page.width,
              height: page.height,
              service: [
                {
                  id: page.imageUrl,
                  type: "ImageService3",
                  profile: "level0",
                },
              ],
            },
            target: `${baseUrl}/${spec.referenceCode}/canvas/${i + 1}`,
          },
        ],
      },
    ],
  }));

  return {
    "@context": "http://iiif.io/api/presentation/3/context.json",
    id: `${baseUrl}/${spec.referenceCode}/manifest.json`,
    type: "Manifest",
    label: { es: [spec.title] },
    rights: "http://creativecommons.org/licenses/by-nc/4.0/",
    items: canvases,
  };
}

// @version v0.12.0
