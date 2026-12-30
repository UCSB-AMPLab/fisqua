/**
 * Scripts — replacing published manifests from the command line's descriptions
 *
 * This module deals with the `update-manifest` operation of the
 * descriptions change file (`./change-file.ts`): the IIIF manifest
 * published at a record's own address replaced by one built again.
 * `set-images` (`./images.ts`) gives a record its first manifest and
 * never writes over one. `readOpsState` (`./images.ts`) reads the
 * record's repository and fetches the manifests; `planReplacements`
 * plans the rows, called from `planOps`; `uploadManifests` puts the
 * manifests in the bucket.
 *
 * ## The manifest built
 *
 * The address is the record's `iiif_manifest_url` as stored, and every id
 * inside the manifest stays under it, also when it is made from another
 * code than the record's present one. The descriptive fields (label,
 * metadata, summary, statements, rights, provider, `seeAlso`, `homepage`)
 * are built from the record, its repository and the tenant as
 * `set-images` builds them, from the fields as the file's `update-field`
 * rows leave them; `Reference`, `homepage` and `seeAlso` follow the
 * present code.
 *   - Without `images`, the canvases are those published now, unchanged
 *     and in their order, and so are `behavior` and any top-level field
 *     Fisqua does not build.
 *   - With `images`, the canvases are the ones the row names, taken from
 *     `source_manifest` and renumbered as `set-images` does. A source may
 *     be the record's own present manifest or that of another row.
 *
 * ## Refusals
 *
 * A row names its record by `fisqua_id` and by `reference_code`, and is
 * refused when they do not name the same record, so a file run again
 * after a change of codes cannot reach another one. It is refused when
 * its record is deleted by the file, or has an `update-field` row on
 * `iiif_manifest_url` or `repository_id`; when another row gives the
 * record a manifest; when the record has no address, or one that is not a
 * manifest of its workspace under the federation's `manifest_base_url`
 * (`manifestKeyOf`, the manifest refresh's rule); when another
 * description, of any workspace, or a volume in cataloguing names the
 * same manifest, or the file gives it to a description, or it belongs to
 * a pipeline volume, or another manifest is still to be written there or
 * for the record (`./manifest-owners.ts`); when the address does not answer with a
 * manifest whose `id` is that address; when `images` is blank and another
 * image column is not; and for every reason `set-images` refuses its
 * images, sources or repository.
 *
 * ## The run
 *
 * Every manifest is fetched while the plan is made. The present text of
 * each manifest to replace is kept in the run's files
 * (`replacedManifestFile`), byte for byte, by `plan` and by `apply`, and
 * the report has the SHA-256 of both. An apply uploads first and then
 * applies the SQL file. Just before each put the address is read again
 * and must hold the text the plan read; after it, the address must hold
 * exactly the bytes put. Once everything is uploaded, every manifest of
 * the file is read once more, also those that needed no upload, and must
 * be the one the SQL file records. Anything else stops the run.
 *
 * One operator runs this command at a time. No lease is taken and a put
 * has no condition, so an apply of a file with these rows is refused
 * while a publication or a manifest refresh of the federation is running
 * (`runningWriter`). That, the acting user's access and the ownership of
 * every manifest are checked again just before the first upload. Do not
 * start a publication or a refresh, or run the command twice, until the
 * apply has finished.
 *
 * About 200 rows is the recommended size of a file. The records are
 * checked together, before the first upload, and the SQL file is applied
 * as one unit after the last one. A record that someone edits in between
 * makes the whole SQL file fail while the new manifests are public, and
 * the time in which that can happen grows with the rows.
 *
 * A run that stops between the uploads and the SQL file leaves readers
 * with the new manifests, while the records keep their version and their
 * history shows no change yet; field changes of the same file are in the
 * new manifests and not yet on the records. Running the same file again
 * from the same folder completes it. An address that holds the manifest
 * built, compared as JSON, is not uploaded to, and its record still takes
 * its changelog row. An apply keeps every source of the file before its
 * first upload (`./kept-manifests.ts`), and a later run of the same file
 * builds its rows from those copies, whatever the sources show by then.
 * So its images are those of the first run, and rows may take images
 * from each other's manifests in a circle. To take the images a source
 * shows now, make a new file. An address that holds neither what the
 * first run found there nor what the file put there was written by
 * something else since, and its row is refused. When copies are missing or damaged, the run
 * stops and says which.
 *
 * ## The changelog
 *
 * Each record takes its next version and one `update` changelog row, the
 * one its `update-field` rows share, with `manifestSha256` in the diff:
 * the SHA-256 of the bytes replaced and of the bytes held after. After a
 * run that stopped, `old` is the SHA-256 of the copy kept; it is null
 * when the address already held the manifest built and this file did not
 * put it there. The history page shows
 * the key under its own label (`descriptions_admin:fields`). The row has
 * no run id, and a revert reads the changelog by run, so no revert reads
 * the key; `manifestSha256` is no column of a description, and a manifest
 * is put back from the copy the run kept.
 *
 * A row is "already updated" when this file's changelog row for the
 * record has the SHA-256 of the bytes at the address and they are the
 * manifest built. A changelog row with another one refuses the row.
 *
 * @version v0.12.0
 */

import type { ManifestDescription } from "../../../app/lib/pipeline/manifest-inputs";
import { manifestKeyOf } from "../../../app/lib/pipeline/manifest-refresh";
import { opOf, type DescriptionChangeRow } from "./change-file";
import { manifestObject } from "../../../app/lib/manifest-address";
import { replacedBefore, sha256Of, writtenSince, type KeptSet } from "./kept-manifests";
import { ownersProblem, type Owners, type WrittenManifest } from "./manifest-owners";
import {
  buildManifest,
  imagesOf,
  imagesProblem,
  manifestBody,
  parseManifest,
  rebuildManifest,
  sameJson,
  type Fetched,
  type Place,
} from "./manifests";
import type { Journaled, RowPlan, StoredDescription } from "./plan";

/** A manifest an update-manifest row replaces. */
export interface ReplacementPlan {
  row: DescriptionChangeRow;
  code: string;
  recordId: string;
  url: string;
  key: string;
  body: string;
  canvases: number;
  /** The text the address holds, as fetched, and its SHA-256. */
  present: string;
  presentSha256: string;
  /** The SHA-256 of what the address holds after the run. */
  sha256: string;
  /** False when the address holds the manifest built. */
  upload: boolean;
  /** The SHA-256 of what the address held before this file replaced it, in this run or an earlier one; null when the file does not replace it. */
  replacedSha256: string | null;
  /** The record's address and version as read. */
  readUrl: string;
  readVersion: number;
}

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export const isReplacement = (r: DescriptionChangeRow) => opOf(r.cells) === "update-manifest";

/** Where a run keeps the present text of a manifest it replaces. */
export const replacedManifestFile = (name: string, key: string) => `${name}/replaced/${key}`;

/** The records whose manifests the rows replace, with their addresses and bucket keys, for the addresses `manifestKeyOf` accepts. */
export function replacedAddresses(
  rows: DescriptionChangeRow[],
  byId: Map<string, StoredDescription>,
  place: Place,
  tenantSlug: string,
): WrittenManifest[] {
  return rows.filter(isReplacement).flatMap((r) => {
    const recordId = r.cells.fisqua_id;
    const url = text(byId.get(recordId)?.iiif_manifest_url);
    const at = manifestKeyOf(url, place.baseUrl, tenantSlug);
    return "key" in at ? [{ recordId, url, key: at.key }] : [];
  });
}

/** What `planOps` has worked out by the time these rows are planned. */
export interface ReplacementScope {
  place: Place;
  tenantSlug: string;
  owners: Owners;
  /** The line that gives each manifest to a description, by the object its address names (`manifestObject`). */
  givenByFile: Map<string, number>;
  /** The copies an earlier run of this file kept; null when none did. */
  kept: KeptSet | null;
  repositories: Map<string, Record<string, unknown>>;
  sources: Map<string, Fetched>;
  destinations: Map<string, Fetched>;
  /** The record of a row, or null once the row is refused. */
  recordOf: (p: RowPlan) => StoredDescription | null;
  fieldsOf: (d: StoredDescription) => ManifestDescription;
  journalOf: (id: string) => Journaled | undefined;
  refuse: (p: RowPlan, reason: string) => void;
}

/** Plans the update-manifest rows (module header); returns the replacements in the file's order, in which they are uploaded. */
export function planReplacements(live: RowPlan[], scope: ReplacementScope): ReplacementPlan[] {
  const { place, refuse: no } = scope;
  const out: ReplacementPlan[] = [];
  for (const p of live.filter((x) => isReplacement(x.row))) {
    const d = scope.recordOf(p);
    if (!d) continue;
    const code = p.row.cells.reference_code;
    const url = text(d.iiif_manifest_url);
    if (!url) { no(p, `${code} has no manifest to replace; give it one with set-images`); continue; }
    const at = manifestKeyOf(url, place.baseUrl, scope.tenantSlug);
    if ("refusal" in at) { no(p, `the manifest address of ${code}, ${url}, is not a manifest of ${scope.tenantSlug} under ${place.baseUrl}`); continue; }
    const { key } = at;
    const problem = ownersProblem(scope.owners, { recordId: text(d.id), url, key });
    if (problem) { no(p, problem); continue; }
    const line = scope.givenByFile.get(manifestObject(url)!);
    if (line !== undefined) { no(p, `the manifest at ${url} is given to another description by line ${line}`); continue; }

    const given = imagesOf(p.row.cells);
    const textOnly = given.images.length === 0;
    if (textOnly) {
      const filled = ["source_manifest", "first_image", "last_image", "n_images"].filter((c) => p.row.cells[c] !== "");
      if (filled.length > 0) { no(p, `images is blank, but the row gives ${filled.join(", ")}`); continue; }
    } else {
      const wrong = imagesProblem(given);
      if (wrong) { no(p, wrong); continue; }
    }

    const got = scope.destinations.get(url) ?? { status: 0, error: "not fetched" };
    const held = parseManifest(got);
    if ("error" in held) { no(p, `the address ${url} does not answer with a manifest: ${held.error}`); continue; }
    if (held.json.type !== "Manifest" || !Array.isArray(held.json.items)) { no(p, `the address ${url} does not answer with a manifest`); continue; }
    if (held.json.id !== url) { no(p, `the manifest at ${url} has another id, ${JSON.stringify(held.json.id)}`); continue; }
    if (writtenSince(scope.kept, url, got.text!)) {
      no(p, `the manifest at ${url} is neither the one an earlier run of this file found there nor one it put there; make a new file from the manifest there now`);
      continue;
    }

    const fields = scope.fieldsOf(d);
    const repositoryId = text(d.repository_id);
    const repository = scope.repositories.get(repositoryId);
    const row = { ...given, referenceCode: code };
    const built = textOnly
      ? rebuildManifest(held.json, code, url, fields, repository, repositoryId, place)
      : buildManifest(row, url, fields, repository, repositoryId, place, scope.sources);
    if ("bad" in built) { no(p, built.bad); continue; }

    const present = got.text!;
    const presentSha256 = sha256Of(present);
    const upload = !sameJson(held.json, built.manifest);
    const body = manifestBody(built.manifest);
    const plan: ReplacementPlan = {
      row: p.row, code, recordId: text(d.id), url, key, body, canvases: built.canvases, present, presentSha256,
      sha256: upload ? sha256Of(body) : presentSha256, upload,
      replacedSha256: replacedBefore(scope.kept, url, present) ?? (upload ? presentSha256 : null), readUrl: url, readVersion: Number(d.updated_at),
    };
    p.status = "update";
    if (!upload) {
      const journal = scope.journalOf(plan.recordId);
      const entry = journal?.recordId === plan.recordId ? journal.diff?.manifestSha256 : undefined;
      if (entry && entry.new !== presentSha256) {
        no(p, `this file's changelog row for ${code} records a manifest other than the one at ${url}`);
        continue;
      }
      if (entry) p.status = "already updated";
    }
    p.replacement = plan;
    out.push(plan);
  }
  return out;
}

// @version v0.12.0
