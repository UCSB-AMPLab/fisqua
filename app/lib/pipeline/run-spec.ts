/**
 * Media Pipeline — Run Spec Validator
 *
 * This module deals with the run spec, the one document Fisqua publishes
 * for each pipeline run and the runner reads before it pulls anything:
 * which volumes to process, with which resolved recipe, where to write
 * and where to report.
 *
 * The contract itself is the JSON Schema committed beside this file,
 * `run-spec.schema.json`. The runner keeps a byte-identical copy and
 * validates every spec it fetches against it, and both sides pin the
 * file's SHA-256 so drift fails a test. `runSpecSchema` here is a Zod
 * mirror of that schema, constraint for constraint: closed objects
 * become `.strict()`, the image must be pinned by digest, the tile root
 * and page keys follow their patterns, a page is either a master file or
 * a PDF page and never both, a master page may carry the master's
 * SHA-256 (64 lowercase hex characters) for the runner to check when it
 * pulls the file, the clockwise degrees (0, 90, 180 or 270) that make
 * the master upright from its stored pixels with EXIF ignored
 * (`rotate_deg`), and the clockwise quarter-turns (1, 2 or 3) the runner
 * applies after that rotation, or after the master's EXIF orientation
 * where there is none (`quarter_turns`); a PDF page takes none of the
 * three, and a review run's page takes `rotate_deg` but no
 * `quarter_turns`. The working space is always B2. The
 * runtime validator is Zod rather than a JSON Schema engine because the
 * usual engines compile validators with `new Function`, which the
 * Workers runtime forbids. The schema's two conditionals are each a
 * `superRefine`. Tesseract OCR requires bilevel output: that one applies
 * when the OCR stage runs with engine `tesseract` or with no engine
 * named, as the schema's `if` does. On a volume run, an OCR stage that
 * runs must name a non-empty `params.lang`; an item PDF reads its text
 * layer and names no language.
 *
 * Some rules span several fields and the schema cannot state them.
 * `checkVolumePages` checks one volume's page list: the count equals
 * `expected_count`, `seq` runs 1..n in list order, page keys are unique,
 * a volume run lists master files under its source prefix and an item
 * PDF lists PDF pages from a single source object, no master key or
 * item PDF source key holds a control character (U+0000-U+001F or
 * U+007F: `master_key_control_character`, `source_key_control_character`;
 * `hasControlCharacter`, the check a capture delivery holds page file
 * names and calibration shot names to), and every per-page
 * override names a listed page. Each rule reports at most once per
 * volume, at its first offending element, so a caller can name the rule
 * in a refusal. The dispatcher runs it on each volume before it writes
 * anything. `checkRunSpecInvariants` runs it for every volume and adds
 * the job rules: volume ids and job indices are unique, every job names
 * known volumes, and every volume sits in exactly one job.
 *
 * `validateRunSpec` runs the Zod schema and then the invariants, and
 * throws a `RunSpecError` listing every offending path and rule. The
 * runner makes the same cross-field checks on read, so a spec that
 * passes here is one the runner accepts. The control-character rule is
 * Fisqua's alone except for calibration keys: the runner applies its own
 * check to those only, so for a master or source key Fisqua is the one
 * that refuses.
 *
 * `buildRunSpec` writes a spec from rows already read from D1, and
 * makes no query of its own. It derives nothing that has a recorded
 * source: each volume's tile root is the one the caller gives (its
 * reference code, or that code with a suffix for a volume processed
 * again after publication), page keys, master keys and master digests come from the
 * volume's page rows in `seq` order, and the source block from the
 * volume's masters columns. A reference code outside the tile-root
 * pattern is refused naming the volume rather than rewritten to fit,
 * and so is a volume flagged restricted; every entry it writes says
 * `restricted: false`, for the runner's own check. The callback URLs
 * sit on the configured callback origin; the destination's credentials
 * name is derived from the tenant and the deployment's environment
 * (`runnerKeyStoreName`:
 * `fisqua-pipeline-{tenantId}` in production,
 * `fisqua-pipeline-staging-{tenantId}` on staging), the only names the
 * runner accepts; tiles, OCR and image ids take the prefixes and image
 * address the caller passes (the tenant's, under its slug in its
 * federation's tiles bucket), with OCR in the tiles bucket; the working
 * space is B2 under the run's tenant-first prefix. It runs
 * `checkVolumePages` on each volume, so a page-list problem names its
 * volume, and ends with `validateRunSpec`, so every spec Fisqua writes
 * has passed the same checks the runner makes. It returns the object it
 * built, so the recipe the ledger stores and the recipe the spec
 * carries serialise to the same bytes.
 *
 * Three inputs are for runner v1.1.0 and later, one for v1.2.0 and
 * later, and one for v1.3.0 and later: a volume's `calibration`, the
 * objects of its calibration shots (contract 1.12) by key and digest,
 * which the runner pulls once and verifies as it does a page's master,
 * stopping the volume with a fixity error on a mismatch, and makes
 * nothing of; it is written only when it names one, under the volume's
 * source prefix and each key once (`checkVolumePages`:
 * `calibration_key_under_prefix`, `calibration_key_unique`). A caller that passes none of them gets a spec with no
 * `rotate_deg`, `quarter_turns`, `review` or `review_purge`, which
 * runner v1.0.0 accepts. A volume's `rotateDegs` maps page keys to the
 * `rotate_deg` its capture images carry; `specPages` writes it on a
 * master page that has one, 0 included, and nothing on a page without
 * one, which the runner reads by its EXIF orientation. A volume's `rotations`
 * maps page keys to the quarter-turns capture QC recorded; `specPages`
 * writes `quarter_turns` on a master page only when its turn is 1, 2 or
 * 3, and nothing on an unrotated page. A volume's `reviewPurge` lists
 * the review prefixes the runner deletes once the volume's tiles are
 * verified, written as `review_purge` only when it names one. The run's `review` names the
 * review bucket those prefixes are in, written as the top-level `review`
 * block, on B2. With either review field the spec is held to the strict
 * bucket and endpoint rules above.
 *
 * The schema also describes two kinds Fisqua starts outside the run
 * form. A review run (`review_run`) tiles a capture delivery's images as
 * captured into the review bucket the top-level `review` block names,
 * under each volume entry's `review_prefix` (`{tenant}/{delivery}/`);
 * its pages carry digests and its entries no recipe or manifest. A
 * purge run (`review_purge`) deletes the prefixes its entries name;
 * Fisqua starts one to delete a published volume's capture previews. A
 * processing entry may name `review_purge`, the
 * prefixes the runner deletes once the volume's tiles are verified. A
 * spec with any of these review fields must also name every bucket as a
 * bare bucket name and every endpoint as its backend's S3 host, the
 * schema's `strict_destination` and `bucket_by_backend` rules; a spec
 * without them is checked as before. `runSpecSchema` is a union on
 * `kind` of the three shapes (`processingRunSpecSchema`,
 * `reviewRunSpecSchema`, `purgeRunSpecSchema`), with those rules in its
 * refinement. The cross-field checks add that a review run's pages
 * follow a volume run's page rules, that no review prefix is named
 * twice, that only a volume run names prefixes to purge, and that the
 * review bucket is no other bucket of the run. `validateAnyRunSpec`
 * accepts any kind; `validateRunSpec` accepts a processing spec only,
 * the kind dispatch builds and publishing reads.
 *
 * Each volume's manifest block comes from an injected
 * `ManifestResolver`, given the volume, its description, the
 * description's repository and the tenant. Dispatch uses the one in
 * `manifest-inputs.ts`. A resolver that cannot build a block throws a
 * `ManifestInputsError`, whose code names why: no inputs to build from
 * (`manifest_inputs_unavailable`) or a repository without rights
 * (`repository_rights_unset`). `repository_attribution_incomplete`
 * remains a code of the type, but the resolver in `manifest-inputs.ts`
 * does not raise it: it writes each language of the attribution that
 * has a line.
 *
 * A preservation run (`preserve_volume`) has a spec of its own,
 * `preserveVolumeSpecSchema`, outside `runSpecSchema`: the common
 * fields, with the callback URLs on the per-volume and chunk-complete
 * routes as for the other kinds, one job and exactly one volume entry.
 * The entry names the unit (its exact reference code among it), the
 * OCFL object (`object.id`, its collection prefix, the exact reference
 * code again, and `object.version`, the version the run writes, `v1`,
 * `v2`...), the version's message and user (a name, and an address only
 * when one is given), every master of the capture round (key, SHA-256,
 * size, its logical path under `captures/`, its state `approved`,
 * `excluded` or `replaced`, its Captua record and its delivery), the
 * capture states (`states_tsv`, at `metadata/capture-states.tsv`),
 * where the version is staged, the canonical bucket with the storage
 * root as its prefix (`""`, the bucket's root), the second copy on
 * Dropbox (`<root>/<object id>/`, with `root_namespace` when the
 * federation records the Dropbox namespace its root lies in, and without
 * it otherwise) or none, the names of the runner
 * secrets for both (`<prefix>_B2_KEY_ID`, `<prefix>_B2_APPLICATION_KEY`,
 * `<prefix>_DROPBOX_TOKEN`), never their values, and the delivery's
 * capture manifest inline as `capture_manifest_body`, or null. The
 * version is staged under `staging/` in the run's working prefix, and a
 * Captua record id is written as a string. `copy_only` marks a run that
 * only writes the second copy of the object's head version.
 * `buildPreserveVolumeSpec` writes one from values already read and
 * ends with `validatePreserveVolumeSpec`, which applies the runner's own
 * checks, so a spec Fisqua writes is one it accepts: the run id a
 * lowercase UUID; a logical path relative (no empty, `.` or `..`
 * segment, no backslash) and without a control character, given once,
 * not twice but for case, and not a folder of another; a key given once
 * and without a control character; two masters with one SHA-256 of one
 * size; states rows that are the files'; the object id
 * `<collection prefix>/<one segment>` (`object_id`), its reference code
 * the unit's; no control character in the reference code or the
 * version's message or user; secret names outside the runner's own and
 * its reserved prefixes; staging in the working space; a canonical
 * bucket that is not the masters', staging's, the working space's or the
 * destination's, and a canonical prefix that is empty or a relative path
 * ending in one slash; a second-copy path that is its root followed by
 * the object id; a copy-only run with a second copy. The secret-name
 * rules sit in one place: `preservationSecretPrefixProblem` applies them
 * to the names a federation's secret prefix gives, so a prefix the spec
 * would refuse is refused when the operator sets it.
 *
 * `preserveObjectId` gives a reference code's object id and collection
 * prefix: for a `co-*` code, which normalisation must leave as it is,
 * the code under its first two segments; otherwise
 * `<country>-<archive>-<normalised code>` under `<country>-<archive>`,
 * the normalised code with its diacritics stripped, trimmed, lowercase,
 * and each run of whitespace one hyphen (`normaliseReferenceCode`). The
 * id must be printable ASCII (a letter diacritics do not account for,
 * such as `ß` or `Ø`, refuses the code) and its own path under storage layout extension 0011
 * (`objectPathFor`, `PRESERVATION_LAYOUT`), as the runner requires, and
 * the prefix one of lowercase letters, digits and hyphens; otherwise
 * there is no id.
 *
 * @version v0.12.0
 */

import { z } from "zod";
import type {
  descriptions,
  pipelineVolumePages,
  pipelineVolumes,
  repositories,
  tenants,
} from "../../db/schema";
import { DROPBOX_ROOT_NAMESPACE_PATTERN } from "../../db/schema";
import { pipelineKey } from "./store.server";
import { runnerKeyStoreName, type PipelineEnvironment } from "./key-store";
import { hasControlCharacter } from "../capture/manifest";
import { objectPathFor, PRESERVATION_LAYOUT } from "../preservation/ocfl/layout";
import {
  PIPELINE_BACKGROUNDS,
  PIPELINE_OUTPUT_CLASSES,
  PIPELINE_PAGE_KEY_PATTERN,
  PIPELINE_PLATENS,
  PIPELINE_RUN_KINDS,
  PIPELINE_STAGES,
  type PipelineRunKind,
} from "../validation/enums";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const RUNNER_IMAGE_PATTERN = /^[^@\s]+@sha256:[0-9a-f]{64}$/;
/** A tile root, and so a reference code a run can carry. */
export const TILE_ROOT_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
/** Whether a reference code can name a volume's folder of tiles. `ocr` cannot: it holds the page text of every volume. */
export const isTileRoot = (code: string): boolean => TILE_ROOT_PATTERN.test(code) && code !== "ocr";
const URL_TEMPLATE_PATTERN = /^https:\/\/.*\{volume_id\}/;
const HTTPS_PATTERN = /^https:\/\//;
/** A page master's digest: SHA-256, lowercase hex, as migration 0092 stores it. */
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const jsonObject = z.record(z.string(), z.unknown());
const integer = z.number().int();
const dateTime = z.iso.datetime({ offset: true });
const backend = z.enum(["b2", "r2"]);
const pageKey = z.string().regex(PIPELINE_PAGE_KEY_PATTERN);

const stageOn = z.object({ run: z.literal(true), params: jsonObject }).strict();
const stageOff = z.object({ run: z.literal(false), reason: z.string().min(1) }).strict();
const stage = z.union([stageOn, stageOff]);

const pageOverride = z
  .object({
    page_key: pageKey,
    stage: z.enum(PIPELINE_STAGES),
    params: jsonObject,
    verdict_id: z.string(),
  })
  .strict();

const recipe = z
  .object({
    declaration_id: z.string(),
    declaration_version: integer.min(1),
    capture: z
      .object({ platen: z.enum(PIPELINE_PLATENS), background: z.enum(PIPELINE_BACKGROUNDS) })
      .strict(),
    output_class: z.enum(PIPELINE_OUTPUT_CLASSES),
    tone_preset: z.string(),
    stages: z
      .object({ preprocess: stage, render: stage, ocr: stage, tile: stageOn })
      .strict(),
    page_overrides: z.array(pageOverride),
  })
  .strict()
  .superRefine((r, ctx) => {
    const ocr = r.stages.ocr;
    if (!ocr.run) return;
    const engine = ocr.params.engine;
    if ((engine === undefined || engine === "tesseract") && r.output_class !== "bilevel") {
      ctx.addIssue({
        code: "custom",
        path: ["output_class"],
        message: "Tesseract OCR requires bilevel output",
      });
    }
  });

/** A page's `rotate_deg`: clockwise degrees from the stored pixels, EXIF ignored. */
const rotateDeg = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);

const manifestMetadataEntry = z.object({ label: jsonObject, value: jsonObject }).strict();

const manifest = z
  .object({
    id: z.string(),
    label: jsonObject,
    homepage: z.array(z.unknown()).min(1).optional(),
    rights: z.string().nullable(),
    required_statement: jsonObject.nullable(),
    provider: z.array(z.unknown()),
    metadata: z.array(manifestMetadataEntry).optional(),
    summary: jsonObject.optional(),
    see_also: z.array(z.unknown()).optional(),
  })
  .strict();

const pageMaster = z
  .object({
    seq: integer.min(1),
    page_key: pageKey,
    master_key: z.string().min(1),
    sha256: z.string().regex(SHA256_PATTERN).optional(),
    rotate_deg: rotateDeg.optional(),
    quarter_turns: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  })
  .strict();
const pagePdf = z
  .object({ seq: integer.min(1), page_key: pageKey, pdf_page: integer.min(1) })
  .strict();

const storePrefix = z
  .object({
    backend,
    endpoint: z.string(),
    bucket: z.string(),
    prefix: z.string(),
    checksums_key: z.string().nullable().optional(),
  })
  .strict();
const storeKey = z
  .object({
    backend,
    endpoint: z.string(),
    bucket: z.string(),
    key: z.string(),
    checksums_key: z.string().nullable().optional(),
  })
  .strict();

// The bucket and endpoint rules a spec with review fields must meet,
// copied from the schema's `$defs` character for character.
const B2_BUCKET_PATTERN = /^[A-Za-z0-9-]{6,63}$/;
const R2_BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const B2_ENDPOINT_PATTERN =
  /^[hH][tT][tT][pP][sS]:\/\/[sS]3\.[A-Za-z0-9-]+\.[bB][aA][cC][kK][bB][lL][aA][zZ][eE][bB]2\.[cC][oO][mM](:443)?\/?$/;
const R2_ENDPOINT_PATTERN =
  /^[hH][tT][tT][pP][sS]:\/\/[A-Fa-f0-9]{32}\.(([eE][uU]|[fF][eE][dD][rR][aA][mM][pP])\.)?[rR]2\.[cC][lL][oO][uU][dD][fF][lL][aA][rR][eE][sS][tT][oO][rR][aA][gG][eE]\.[cC][oO][mM](:443)?\/?$/;
/** A review prefix: exactly `{tenant}/{delivery}/`, with no `..`. */
export const REVIEW_PREFIX_PATTERN =
  /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9._-]*\/[A-Za-z0-9_-][A-Za-z0-9._-]*\/$/;

const reviewPrefix = z.string().regex(REVIEW_PREFIX_PATTERN);
/** One object of a volume's calibration shots: its key and digest (contract 1.12). */
const calibrationObject = z.object({ key: z.string().min(1), sha256: z.string().regex(SHA256_PATTERN) }).strict();
const purgePrefixes = z.array(reviewPrefix).min(1);

const volume = z
  .object({
    volume_id: z.string(),
    reference_code: z.string().min(1),
    description_id: z.string(),
    tile_root: z.string().regex(TILE_ROOT_PATTERN),
    restricted: z.boolean(),
    expected_count: integer.min(1),
    pages: z.array(z.union([pageMaster, pagePdf])).min(1),
    source: z.union([storePrefix, storeKey]),
    recipe,
    manifest,
    review_purge: purgePrefixes.optional(),
    calibration: z.array(calibrationObject).min(1).optional(),
  })
  .strict();

const reviewPage = z
  .object({
    seq: integer.min(1),
    page_key: pageKey,
    master_key: z.string().min(1),
    sha256: z.string().regex(SHA256_PATTERN),
    rotate_deg: rotateDeg.optional(),
  })
  .strict();

const reviewVolume = z
  .object({
    volume_id: z.string(),
    reference_code: z.string().min(1),
    restricted: z.boolean(),
    expected_count: integer.min(1),
    review_prefix: reviewPrefix,
    pages: z.array(reviewPage).min(1),
    source: storePrefix,
  })
  .strict();

const purgeVolume = z
  .object({
    volume_id: z.string(),
    review_purge: purgePrefixes,
  })
  .strict();

const reviewStore = z
  .object({
    backend: z.literal("b2"),
    endpoint: z.string().regex(B2_ENDPOINT_PATTERN),
    bucket: z.string().regex(B2_BUCKET_PATTERN),
    image_base_url: z.string().regex(HTTPS_PATTERN).optional(),
  })
  .strict();

const specFields = {
  spec_version: z.literal(1),
  run_id: z.string().min(1),
  tenant_id: z.string().min(1),
  created_at: dateTime,
  regenerates_run_id: z.string().nullable().optional(),
  runner: z
    .object({
      image: z.string().regex(RUNNER_IMAGE_PATTERN),
      script_version: z.string().min(1),
      arch: z.literal("x64"),
    })
    .strict(),
  callback: z
    .object({
      url_template: z.string().regex(URL_TEMPLATE_PATTERN),
      complete_url: z.string().regex(HTTPS_PATTERN),
      token_expires_at: dateTime,
      token: z.string().min(1),
    })
    .strict(),
  max_review_frac: z.number().min(0).max(1),
  destination: z
    .object({
      backend,
      endpoint: z.string(),
      tiles_bucket: z.string(),
      tiles_prefix: z.string(),
      image_base_url: z.string(),
      ocr_bucket: z.string(),
      ocr_prefix: z.string(),
      credentials_ref: z.string(),
    })
    .strict(),
  working: z
    .object({
      backend: z.literal("b2"),
      endpoint: z.string(),
      bucket: z.string(),
      prefix: z.string(),
    })
    .strict(),
  jobs: z
    .array(
      z
        .object({
          job_index: integer.min(0),
          volume_ids: z.array(z.string()).min(1),
        })
        .strict(),
    )
    .min(1),
};

/** A processing run's spec: a volume run or an item PDF. */
export const processingRunSpecSchema = z
  .object({
    ...specFields,
    kind: z.enum(PIPELINE_RUN_KINDS),
    review: reviewStore.optional(),
    volumes: z.array(volume).min(1),
  })
  .strict();

/** A review run's spec: the review bucket, with its download address, and the pages to tile. */
export const reviewRunSpecSchema = z
  .object({
    ...specFields,
    kind: z.literal("review_run"),
    review: reviewStore.required({ image_base_url: true }),
    volumes: z.array(reviewVolume).min(1),
  })
  .strict();

/**
 * A purge run's spec: the review bucket, and the prefixes of each volume
 * to delete there (`preview-cleanup.server.ts`).
 */
export const purgeRunSpecSchema = z
  .object({
    ...specFields,
    kind: z.literal("review_purge"),
    review: reviewStore,
    volumes: z.array(purgeVolume).min(1),
  })
  .strict();

type AnySpecShape = z.infer<typeof processingRunSpecSchema> | z.infer<typeof reviewRunSpecSchema> | z.infer<typeof purgeRunSpecSchema>;

/** Whether a spec uses anything added for review runs (the schema's first `allOf` branch). */
export function hasReviewFields(spec: { kind: string; review?: unknown; volumes: unknown[] }): boolean {
  return (
    spec.review !== undefined ||
    spec.kind === "review_run" ||
    spec.kind === "review_purge" ||
    spec.volumes.some((v) => typeof v === "object" && v !== null && "review_purge" in v)
  );
}

// The schema's `strict_destination`, `working` and `bucket_by_backend`
// rules, which apply only to a spec with review fields.
function checkStrictStores(spec: AnySpecShape, ctx: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const bucketOk = (b: string, value: string) =>
    (b === "r2" ? R2_BUCKET_PATTERN : B2_BUCKET_PATTERN).test(value);
  const endpointOk = (b: string, value: string) =>
    (b === "r2" ? R2_ENDPOINT_PATTERN : B2_ENDPOINT_PATTERN).test(value);

  const d = spec.destination;
  if (!endpointOk(d.backend, d.endpoint)) issue(["destination", "endpoint"], "not the backend's S3 host");
  if (!bucketOk(d.backend, d.tiles_bucket)) issue(["destination", "tiles_bucket"], "not a bare bucket name");
  if (!bucketOk(d.backend, d.ocr_bucket)) issue(["destination", "ocr_bucket"], "not a bare bucket name");
  if (!B2_ENDPOINT_PATTERN.test(spec.working.endpoint)) issue(["working", "endpoint"], "not a B2 S3 host");
  if (!B2_BUCKET_PATTERN.test(spec.working.bucket)) issue(["working", "bucket"], "not a bare B2 bucket name");
  spec.volumes.forEach((v, i) => {
    if (!("source" in v)) return;
    const src = v.source;
    if (!endpointOk(src.backend, src.endpoint)) issue(["volumes", i, "source", "endpoint"], "not the backend's S3 host");
    if (!bucketOk(src.backend, src.bucket)) issue(["volumes", i, "source", "bucket"], "not a bare bucket name");
  });
}

export const runSpecSchema = z
  .discriminatedUnion("kind", [processingRunSpecSchema, reviewRunSpecSchema, purgeRunSpecSchema])
  .superRefine((spec, ctx) => {
    if (hasReviewFields(spec)) {
      if (spec.review === undefined) {
        ctx.addIssue({ code: "custom", path: ["review"], message: "review_purge needs a review block" });
      }
      checkStrictStores(spec, ctx);
    }
    if (spec.kind !== "volume_run") return;
    spec.volumes.forEach((v, i) => {
      const ocr = v.recipe.stages.ocr;
      if (!ocr.run) return;
      const lang = ocr.params.lang;
      if (typeof lang !== "string" || lang.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["volumes", i, "recipe", "stages", "ocr", "params", "lang"],
          message: "OCR on a volume run requires a language",
        });
      }
    });
  });

/** The recipe block of one volume entry, on its own. */
export const runSpecRecipeSchema = recipe;

/** Any spec the schema accepts. */
export type AnyRunSpec = z.infer<typeof runSpecSchema>;
/** A processing run's spec, the one dispatch builds and publishing reads. */
export type RunSpec = z.infer<typeof processingRunSpecSchema>;
export type ReviewRunSpec = z.infer<typeof reviewRunSpecSchema>;
export type PurgeRunSpec = z.infer<typeof purgeRunSpecSchema>;
export type RunSpecVolume = RunSpec["volumes"][number];
export type RunSpecPage = RunSpecVolume["pages"][number];
export type RunSpecSource = RunSpecVolume["source"];
export type RunSpecRecipe = RunSpecVolume["recipe"];
export type RunSpecJob = RunSpec["jobs"][number];
export type ReviewRunSpecVolume = ReviewRunSpec["volumes"][number];
export type RunSpecReviewStore = z.infer<typeof reviewStore>;

// ---------------------------------------------------------------------------
// Cross-field checks
// ---------------------------------------------------------------------------

export interface RunSpecProblem {
  /** Dotted path, e.g. `volumes.0.pages.2.seq`. */
  path: string;
  rule: string;
  /** The volume the problem belongs to, when the builder knows it. */
  volumeId?: string;
}

/** The part of a volume entry the page checks read. */
export interface VolumePagesInput {
  expected_count: number;
  pages: RunSpecPage[];
  source: RunSpecSource;
  recipe?: { page_overrides: { page_key: string }[] };
  /** The objects of the volume's calibration shots, which the runner pulls and verifies only. */
  calibration?: { key: string; sha256: string }[];
}

/**
 * A calibration key is exactly `<prefix>calibration/<name>`: the rest after
 * the prefix splits at its first `/` into `calibration` and a name that is
 * not empty, `.` or `..` and holds no `/`; no backslash or control
 * character (U+0000-U+001F, U+007F) anywhere in the rest. The name holds no
 * unpaired surrogate and is at most 200 bytes of UTF-8. This is the
 * media-pipeline runner's rule (v1.3.0).
 */
function isCalibrationKey(key: string, prefix: string): boolean {
  if (!key.startsWith(prefix)) return false;
  const rest = key.slice(prefix.length);
  if (rest.includes("\\") || hasControlCharacter(rest)) return false;
  const slash = rest.indexOf("/");
  if (slash < 0) return false;
  const head = rest.slice(0, slash);
  const name = rest.slice(slash + 1);
  return (
    head === "calibration" &&
    name !== "" &&
    !name.includes("/") &&
    name !== "." &&
    name !== ".." &&
    !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(name) &&
    new TextEncoder().encode(name).length <= 200
  );
}

export function checkVolumePages(
  kind: PipelineRunKind,
  volume: VolumePagesInput,
): RunSpecProblem[] {
  const problems: RunSpecProblem[] = [];
  const once = new Set<string>();
  const report = (path: string, rule: string) => {
    if (once.has(rule)) return;
    once.add(rule);
    problems.push({ path, rule });
  };

  const { pages, source } = volume;
  if (pages.length !== volume.expected_count) report("pages", "page_count");

  const keys = new Set<string>();
  pages.forEach((page, i) => {
    if (page.seq !== i + 1) report(`pages.${i}.seq`, "seq_contiguous");
    if (keys.has(page.page_key)) report(`pages.${i}.page_key`, "page_key_unique");
    keys.add(page.page_key);
  });

  if (kind === "volume_run") {
    const prefix = "prefix" in source ? source.prefix : null;
    if (prefix === null) report("source", "source_prefix_required");
    pages.forEach((page, i) => {
      if (!("master_key" in page)) {
        report(`pages.${i}`, "master_key_required");
      } else if (hasControlCharacter(page.master_key)) {
        report(`pages.${i}.master_key`, "master_key_control_character");
      } else if (
        prefix !== null &&
        !(page.master_key.startsWith(prefix) && page.master_key.length > prefix.length)
      ) {
        report(`pages.${i}.master_key`, "master_key_under_prefix");
      }
    });
  } else {
    if (!("key" in source)) report("source", "source_key_required");
    else if (hasControlCharacter(source.key)) report("source.key", "source_key_control_character");
    pages.forEach((page, i) => {
      if (!("pdf_page" in page)) report(`pages.${i}`, "pdf_page_required");
    });
  }

  // A calibration shot's key is exactly `<prefix>calibration/<name>`, the
  // runner's rule, and each is named once.
  const shotPrefix = "prefix" in source ? source.prefix : null;
  const shotKeys = new Set<string>();
  (volume.calibration ?? []).forEach((object, i) => {
    if (shotPrefix === null || !isCalibrationKey(object.key, shotPrefix)) {
      report(`calibration.${i}.key`, "calibration_key_under_prefix");
    }
    if (shotKeys.has(object.key)) report(`calibration.${i}.key`, "calibration_key_unique");
    shotKeys.add(object.key);
  });

  (volume.recipe?.page_overrides ?? []).forEach((override, i) => {
    if (!keys.has(override.page_key)) {
      report(`recipe.page_overrides.${i}.page_key`, "override_page_listed");
    }
  });

  return problems;
}

export function checkRunSpecInvariants(spec: AnyRunSpec): RunSpecProblem[] {
  const problems: RunSpecProblem[] = [];

  const volumeIds = new Set<string>();
  const prefixes = new Set<string>();
  const prefixOnce = (prefix: string, path: string) => {
    if (prefixes.has(prefix)) problems.push({ path, rule: "review_prefix_unique" });
    prefixes.add(prefix);
  };
  spec.volumes.forEach((volume, v) => {
    if (spec.kind === "review_run") {
      // A review run's pages follow a volume run's page rules.
      const entry = volume as ReviewRunSpecVolume;
      for (const p of checkVolumePages("volume_run", entry)) {
        problems.push({ path: `volumes.${v}.${p.path}`, rule: p.rule });
      }
      prefixOnce(entry.review_prefix, `volumes.${v}.review_prefix`);
    } else if (spec.kind === "review_purge") {
      const entry = volume as { review_purge: string[] };
      entry.review_purge.forEach((prefix, k) => prefixOnce(prefix, `volumes.${v}.review_purge.${k}`));
    } else {
      const entry = volume as RunSpecVolume;
      for (const p of checkVolumePages(spec.kind, entry)) {
        problems.push({ path: `volumes.${v}.${p.path}`, rule: p.rule });
      }
      if (entry.review_purge !== undefined) {
        if (spec.kind !== "volume_run") {
          problems.push({ path: `volumes.${v}.review_purge`, rule: "review_purge_kind" });
        }
        const own = new Set<string>();
        entry.review_purge.forEach((prefix, k) => {
          if (own.has(prefix)) problems.push({ path: `volumes.${v}.review_purge.${k}`, rule: "review_prefix_unique" });
          own.add(prefix);
        });
      }
    }
    if (volumeIds.has(volume.volume_id)) {
      problems.push({ path: `volumes.${v}.volume_id`, rule: "volume_id_unique" });
    }
    volumeIds.add(volume.volume_id);
  });

  const jobIndices = new Set<number>();
  const placed = new Set<string>();
  spec.jobs.forEach((job, j) => {
    if (jobIndices.has(job.job_index)) {
      problems.push({ path: `jobs.${j}.job_index`, rule: "job_index_unique" });
    }
    jobIndices.add(job.job_index);
    job.volume_ids.forEach((id, k) => {
      if (!volumeIds.has(id)) {
        problems.push({ path: `jobs.${j}.volume_ids.${k}`, rule: "job_volume_known" });
      } else if (placed.has(id)) {
        problems.push({ path: `jobs.${j}.volume_ids.${k}`, rule: "volume_in_one_job" });
      }
      placed.add(id);
    });
  });

  spec.volumes.forEach((volume, v) => {
    if (!placed.has(volume.volume_id)) {
      problems.push({ path: `volumes.${v}`, rule: "volume_in_one_job" });
    }
  });

  // The review keys must reach no other bucket of the run. B2 bucket
  // names are unique across B2, and the review bucket is always on B2,
  // so any other store with the same name, compared without regard to
  // case, is the same bucket.
  if (spec.review !== undefined) {
    const review = spec.review.bucket.toLowerCase();
    const others: Array<[string, string]> = [
      ["destination.tiles_bucket", spec.destination.tiles_bucket],
      ["destination.ocr_bucket", spec.destination.ocr_bucket],
      ["working.bucket", spec.working.bucket],
    ];
    spec.volumes.forEach((volume, v) => {
      if ("source" in volume) others.push([`volumes.${v}.source.bucket`, volume.source.bucket]);
    });
    for (const [path, bucket] of others) {
      if (bucket.toLowerCase() === review) problems.push({ path, rule: "review_bucket_distinct" });
    }
  }

  return problems;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export class RunSpecError extends Error {
  readonly problems: RunSpecProblem[];
  constructor(problems: RunSpecProblem[]) {
    super(
      `Invalid run spec: ${problems
        .map((p) => `${p.volumeId ? `volume ${p.volumeId} ` : ""}${p.path || "(root)"}: ${p.rule}`)
        .join("; ")}`,
    );
    this.name = "RunSpecError";
    this.problems = problems;
  }
}

function issueProblems(issues: z.core.$ZodIssue[]): RunSpecProblem[] {
  const out: RunSpecProblem[] = [];
  for (const issue of issues) {
    const base = issue.path.map(String).join(".");
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        out.push({ path: base ? `${base}.${key}` : key, rule: issue.code });
      }
    } else {
      out.push({ path: base, rule: issue.code });
    }
  }
  return out;
}

/** Validates a spec of any kind: the schema, then the cross-field checks. */
export function validateAnyRunSpec(x: unknown): AnyRunSpec {
  const parsed = runSpecSchema.safeParse(x);
  if (!parsed.success) throw new RunSpecError(issueProblems(parsed.error.issues));
  const problems = checkRunSpecInvariants(parsed.data);
  if (problems.length > 0) throw new RunSpecError(problems);
  return parsed.data;
}

/**
 * Validates a processing run's spec (a volume run or an item PDF), the
 * only kind dispatch builds and publishing reads; a valid spec of
 * another kind is refused with rule `processing_kind`.
 */
export function validateRunSpec(x: unknown): RunSpec {
  const spec = validateAnyRunSpec(x);
  if (spec.kind !== "volume_run" && spec.kind !== "item_pdf") {
    throw new RunSpecError([{ path: "kind", rule: "processing_kind" }]);
  }
  return spec;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

type PipelineVolumeRow = typeof pipelineVolumes.$inferSelect;
type PipelineVolumePageRow = typeof pipelineVolumePages.$inferSelect;
type DescriptionRow = typeof descriptions.$inferSelect;
type RepositoryRow = typeof repositories.$inferSelect;
type TenantRow = typeof tenants.$inferSelect;

export type RunSpecManifest = RunSpecVolume["manifest"];

export type ManifestResolver = (
  volume: PipelineVolumeRow,
  description: DescriptionRow | null,
  repository: RepositoryRow | null,
  tenant: TenantRow,
) => RunSpecManifest;

export type ManifestInputsCode =
  | "manifest_inputs_unavailable"
  | "repository_rights_unset"
  | "repository_attribution_incomplete";

export class ManifestInputsError extends Error {
  readonly code: ManifestInputsCode;
  /** What the refusal names, e.g. the repository's id and code. */
  readonly detail: Record<string, unknown>;
  constructor(
    message: string,
    code: ManifestInputsCode = "manifest_inputs_unavailable",
    detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ManifestInputsError";
    this.code = code;
    this.detail = detail;
  }
}

export interface BuildRunSpecVolume {
  volume: PipelineVolumeRow;
  /** Where the run writes the volume's tiles and page text, under the tenant's prefixes. */
  tileRoot: string;
  pages: PipelineVolumePageRow[];
  recipe: RunSpecRecipe;
  description: DescriptionRow | null;
  repository: RepositoryRow | null;
  /** Clockwise quarter-turns by page key, from capture QC (runner v1.1.0 and later). */
  rotations?: Map<string, number>;
  /** `rotate_deg` by page key, from the capture images (runner v1.2.0 and later). */
  rotateDegs?: Map<string, number>;
  /** The review prefixes to delete once the volume's tiles are verified (runner v1.1.0 and later). */
  reviewPurge?: string[];
  /** The objects of the volume's calibration shots, key and digest (runner v1.3.0 and later). */
  calibration?: { key: string; sha256: string }[];
}

export interface BuildRunSpecInput {
  runId: string;
  tenantId: string;
  /** The deployment's environment, which names the runner's key store. */
  environment: PipelineEnvironment;
  kind: PipelineRunKind;
  /** Epoch milliseconds. */
  createdAt: number;
  regeneratesRunId?: string | null;
  runner: { image: string; scriptVersion: string };
  callback: { origin: string; token: string; tokenExpiresAt: number };
  maxReviewFrac: number;
  /**
   * Where the tenant's output goes: its federation's tiles bucket and
   * endpoint, with the tenant's prefixes and image address in it.
   */
  destination: {
    endpoint: string;
    tilesBucket: string;
    tilesPrefix: string;
    imageBaseUrl: string;
    ocrPrefix: string;
  };
  working: { endpoint: string; bucket: string };
  /** The federation's review-tiles bucket on B2, which `review_purge` prefixes are in. */
  review?: { endpoint: string; bucket: string };
  jobs: RunSpecJob[];
  volumes: BuildRunSpecVolume[];
  /** The tenant the run belongs to, passed to the manifest resolver. */
  tenant: TenantRow;
  manifestResolver: ManifestResolver;
}

/** A volume entry's `source` block, from the volume's masters columns. */
export function specSource(kind: PipelineRunKind, v: PipelineVolumeRow, index: number): RunSpecSource {
  const base = {
    backend: v.mastersBackend,
    endpoint: v.mastersEndpoint,
    bucket: v.mastersBucket,
  };
  if (kind === "volume_run") {
    if (v.mastersPrefix === null) {
      throw new RunSpecError([
        { path: `volumes.${index}.source`, rule: "source_prefix_required", volumeId: v.id },
      ]);
    }
    return { ...base, prefix: v.mastersPrefix, checksums_key: v.checksumsKey };
  }
  if (v.mastersKey === null) {
    throw new RunSpecError([
      { path: `volumes.${index}.source`, rule: "source_key_required", volumeId: v.id },
    ]);
  }
  return { ...base, key: v.mastersKey, checksums_key: v.checksumsKey };
}

/**
 * A volume entry's `pages`, from its page rows in `seq` order. A master
 * page carries `sha256` when its row has one and omits the field
 * otherwise, `rotate_deg` when `rotateDegs` gives its page key 0, 90,
 * 180 or 270 and omits it otherwise, and `quarter_turns` when
 * `rotations` gives its page key a turn of 1, 2 or 3 and omits it
 * otherwise; a PDF page carries none of them.
 */
export function specPages(
  rows: PipelineVolumePageRow[],
  rotations?: Map<string, number>,
  rotateDegs?: Map<string, number>,
): RunSpecPage[] {
  return [...rows]
    .sort((a, b) => a.seq - b.seq)
    .map((p) => {
      if (p.masterKey === null) {
        return { seq: p.seq, page_key: p.pageKey, pdf_page: p.pdfPage as number };
      }
      const turns = rotations?.get(p.pageKey);
      const degrees = rotateDegs?.get(p.pageKey);
      return {
        seq: p.seq,
        page_key: p.pageKey,
        master_key: p.masterKey,
        ...(p.sha256 !== null ? { sha256: p.sha256 } : {}),
        ...(degrees === 0 || degrees === 90 || degrees === 180 || degrees === 270 ? { rotate_deg: degrees } : {}),
        ...(turns === 1 || turns === 2 || turns === 3 ? { quarter_turns: turns } : {}),
      };
    });
}

export function buildRunSpec(input: BuildRunSpecInput): RunSpec {
  const origin = input.callback.origin.replace(/\/+$/, "");
  const runBase = `${origin}/api/pipeline/runs/${input.runId}`;

  const volumes: RunSpecVolume[] = input.volumes.map((entry, i) => {
    const v = entry.volume;
    if (v.restricted) {
      throw new RunSpecError([{ path: `volumes.${i}`, rule: "restricted", volumeId: v.id }]);
    }
    if (!isTileRoot(v.referenceCode)) {
      throw new RunSpecError([
        { path: `volumes.${i}.reference_code`, rule: "invalid_reference_code", volumeId: v.id },
      ]);
    }
    const built: RunSpecVolume = {
      volume_id: v.id,
      reference_code: v.referenceCode,
      description_id: v.descriptionId,
      tile_root: entry.tileRoot,
      restricted: false,
      expected_count: v.expectedCount,
      pages: specPages(entry.pages, entry.rotations, entry.rotateDegs),
      source: specSource(input.kind, v, i),
      recipe: entry.recipe,
      manifest: input.manifestResolver(v, entry.description, entry.repository, input.tenant),
      ...(entry.reviewPurge !== undefined && entry.reviewPurge.length > 0
        ? { review_purge: entry.reviewPurge }
        : {}),
      ...(entry.calibration !== undefined && entry.calibration.length > 0 ? { calibration: entry.calibration } : {}),
    };
    const problems = checkVolumePages(input.kind, built);
    if (problems.length > 0) {
      throw new RunSpecError(
        problems.map((p) => ({ path: `volumes.${i}.${p.path}`, rule: p.rule, volumeId: v.id })),
      );
    }
    return built;
  });

  const spec: RunSpec = {
    spec_version: 1,
    run_id: input.runId,
    tenant_id: input.tenantId,
    kind: input.kind,
    created_at: new Date(input.createdAt).toISOString(),
    regenerates_run_id: input.regeneratesRunId ?? null,
    runner: { image: input.runner.image, script_version: input.runner.scriptVersion, arch: "x64" },
    callback: {
      url_template: `${runBase}/volumes/{volume_id}/callback`,
      complete_url: `${runBase}/complete`,
      token_expires_at: new Date(input.callback.tokenExpiresAt).toISOString(),
      token: input.callback.token,
    },
    max_review_frac: input.maxReviewFrac,
    destination: {
      backend: "b2",
      endpoint: input.destination.endpoint,
      tiles_bucket: input.destination.tilesBucket,
      tiles_prefix: input.destination.tilesPrefix,
      image_base_url: input.destination.imageBaseUrl,
      ocr_bucket: input.destination.tilesBucket,
      ocr_prefix: input.destination.ocrPrefix,
      credentials_ref: runnerKeyStoreName(input.tenantId, input.environment),
    },
    working: {
      backend: "b2",
      endpoint: input.working.endpoint,
      bucket: input.working.bucket,
      prefix: pipelineKey.workingPrefix(input.tenantId, input.runId),
    },
    jobs: input.jobs,
    ...(input.review !== undefined
      ? { review: { backend: "b2" as const, endpoint: input.review.endpoint, bucket: input.review.bucket } }
      : {}),
    volumes,
  };
  validateRunSpec(spec);
  return spec;
}

// ---------------------------------------------------------------------------
// Preservation runs (`preserve_volume`)
// ---------------------------------------------------------------------------

/** Where the capture states sit in the object's content. */
export const PRESERVE_STATES_TAG_FILE = "metadata/capture-states.tsv";

/** The states a master is preserved in. */
export const PRESERVE_MASTER_STATES = ["approved", "excluded", "replaced"] as const;
export type PreserveMasterState = (typeof PRESERVE_MASTER_STATES)[number];

/** A preservation run's id: the lowercase UUID Fisqua mints, one segment of its staging folder. */
const PRESERVE_RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A collection prefix, as the runner's schema has it. */
export const COLLECTION_PREFIX_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** Secret names the runner keeps for itself. */
const RESERVED_SECRET_PREFIXES = ["GITHUB_", "ACTIONS_", "RUNNER_", "RCLONE_", "PIPELINE_"];
/** Whether the runner keeps a secret name for itself: the spec validation's `secret_reserved` rule. */
export const isReservedSecretName = (name: string) => RESERVED_SECRET_PREFIXES.some((r) => name.startsWith(r));

/** The names of a preservation run's secrets, as the spec gives them. */
const preserveSecretsSchema = z
  .object({
    canonical_key_id: z.string().regex(/^[A-Z][A-Z0-9_]{0,99}_B2_KEY_ID$/),
    canonical_key: z.string().regex(/^[A-Z][A-Z0-9_]{0,99}_B2_APPLICATION_KEY$/),
    dropbox_token: z.string().regex(/^[A-Z][A-Z0-9_]{0,99}_DROPBOX_TOKEN$/).nullable(),
  })
  .strict();

const storeLocation = z
  .object({
    backend: z.literal("b2"),
    endpoint: z.string().regex(B2_ENDPOINT_PATTERN),
    bucket: z.string().regex(B2_BUCKET_PATTERN),
    prefix: z.string(),
  })
  .strict();

const preserveFile = z
  .object({
    key: z.string().min(1),
    sha256: z.string().regex(SHA256_PATTERN),
    bytes: integer.min(0),
    path: z.string().regex(/^captures\//),
    state: z.enum(PRESERVE_MASTER_STATES),
    record: z.string().nullable(),
    delivery: z.string().min(1),
  })
  .strict();

/** The one volume entry of a preservation run's spec (module header). */
const preserveVolumeEntry = z
  .object({
    volume_id: z.string(),
    copy_only: z.boolean().optional(),
    unit: z
      .object({
        federation_slug: z.string().min(1),
        tenant_slug: z.string().min(1),
        reference_code: z.string().min(1),
        unit_kind: z.string().min(1),
        title: z.string().nullable(),
        dates: z.string().nullable(),
      })
      .strict(),
    object: z
      .object({
        id: z.string().min(3),
        collection_prefix: z.string().regex(COLLECTION_PREFIX_PATTERN),
        reference_code: z.string().min(1),
        version: z.string().regex(/^v[1-9][0-9]*$/),
      })
      .strict(),
    version: z
      .object({
        message: z.string().min(1),
        user: z.object({ name: z.string().min(1), address: z.string().min(1).optional() }).strict(),
      })
      .strict(),
    masters: z
      .object({
        backend: z.literal("b2"),
        endpoint: z.string().regex(B2_ENDPOINT_PATTERN),
        bucket: z.string().regex(B2_BUCKET_PATTERN),
        files: z.array(preserveFile).min(1),
      })
      .strict(),
    states_tag_file: z.literal(PRESERVE_STATES_TAG_FILE),
    states_tsv: z.string(),
    capture_manifest_body: jsonObject.nullable(),
    staging: storeLocation,
    canonical: storeLocation,
    second_copy: z
      .object({
        type: z.literal("dropbox"),
        root: z.string().min(1),
        path: z.string().min(1),
        root_namespace: z.string().regex(DROPBOX_ROOT_NAMESPACE_PATTERN).nullable().optional(),
      })
      .strict()
      .nullable(),
    secrets: preserveSecretsSchema,
  })
  .strict();

/** A preservation run's spec: the common fields, and one volume entry (module header). */
export const preserveVolumeSpecSchema = z
  .object({
    ...specFields,
    kind: z.literal("preserve_volume"),
    volumes: z.array(preserveVolumeEntry).length(1),
  })
  .strict();

export type PreserveVolumeSpec = z.infer<typeof preserveVolumeSpecSchema>;
export type PreserveVolumeEntry = PreserveVolumeSpec["volumes"][number];
export type PreserveVolumeFile = PreserveVolumeEntry["masters"]["files"][number];

/** One row of the capture states: path, state, record, delivery, SHA-256, tab-separated. */
export function statesTsvOf(files: Pick<PreserveVolumeFile, "path" | "state" | "record" | "delivery" | "sha256">[]): string {
  return files.map((f) => `${f.path}\t${f.state}\t${f.record ?? ""}\t${f.delivery}\t${f.sha256}\n`).join("");
}

/** Whether a path is relative: no leading slash, no empty, `.` or `..` segment, no backslash. */
export const isRelativePath = (p: string) =>
  !p.includes("\\") && !p.split("/").some((x) => x === "" || x === "." || x === "..");

const sameBucket = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The cross-field rules of a preservation spec (module header). */
export function checkPreserveVolumeSpec(whole: PreserveVolumeSpec): RunSpecProblem[] {
  const problems: RunSpecProblem[] = [];
  const spec = whole.volumes[0];
  const once = new Set<string>();
  const report = (path: string, rule: string) => {
    if (once.has(rule)) return;
    once.add(rule);
    problems.push({ path, rule });
  };
  if (!PRESERVE_RUN_ID_PATTERN.test(whole.run_id)) report("run_id", "run_id_uuid");

  // The files.
  const paths = new Set<string>();
  const folded = new Set<string>();
  const sizes = new Map<string, number>();
  spec.masters.files.forEach((f, i) => {
    if (hasControlCharacter(f.path) || hasControlCharacter(f.key)) report(`volumes.0.masters.files.${i}`, "control_character");
    const segments = f.path.split("/");
    if (segments[0] !== "captures" || segments.length < 2 || !isRelativePath(f.path)) {
      report(`volumes.0.masters.files.${i}.path`, "path_under_captures");
    }
    if (paths.has(f.path)) report(`volumes.0.masters.files.${i}.path`, "path_unique");
    if (folded.has(f.path.toLowerCase()) && !paths.has(f.path)) report(`volumes.0.masters.files.${i}.path`, "path_case_unique");
    const size = sizes.get(f.sha256);
    if (size !== undefined && size !== f.bytes) report(`volumes.0.masters.files.${i}.bytes`, "sha256_size");
    sizes.set(f.sha256, f.bytes);
    paths.add(f.path);
    folded.add(f.path.toLowerCase());
  });
  for (const p of paths) {
    const segments = p.split("/");
    for (let k = 1; k < segments.length; k++) {
      if (paths.has(segments.slice(0, k).join("/"))) report("volumes.0.masters.files", "path_is_folder");
    }
  }
  if (new Set(spec.masters.files.map((f) => f.key)).size !== spec.masters.files.length) report("volumes.0.masters.files", "key_unique");
  if (whole.jobs.length !== 1 || whole.jobs[0].volume_ids.length !== 1 || whole.jobs[0].volume_ids[0] !== spec.volume_id) {
    report("jobs", "volume_in_one_job");
  }
  if (spec.states_tsv !== statesTsvOf(spec.masters.files)) report("volumes.0.states_tsv", "states_rows");

  // The object and the version.
  const parts = spec.object.id.split("/");
  if (parts.length !== 2 || parts[0] !== spec.object.collection_prefix || parts[1] === "" || !isRelativePath(spec.object.id) ||
    hasControlCharacter(spec.object.id)) {
    report("volumes.0.object.id", "object_id");
  }
  if (spec.object.reference_code !== spec.unit.reference_code) report("volumes.0.object.reference_code", "object_reference_code");
  if (hasControlCharacter(spec.object.reference_code)) report("volumes.0.object.reference_code", "control_character");
  const user = spec.version.user;
  if (hasControlCharacter(spec.version.message) || hasControlCharacter(user.name) || (user.address !== undefined && hasControlCharacter(user.address))) {
    report("volumes.0.version", "control_character");
  }

  // The secrets.
  const names = [spec.secrets.canonical_key_id, spec.secrets.canonical_key, spec.secrets.dropbox_token].filter((n): n is string => n !== null);
  if (names.some(isReservedSecretName)) report("volumes.0.secrets", "secret_reserved");
  if (new Set(names).size !== names.length) report("volumes.0.secrets", "secret_unique");
  if ((spec.second_copy !== null) !== (spec.secrets.dropbox_token !== null)) report("volumes.0.secrets.dropbox_token", "dropbox_secret");

  // The stores.
  if (spec.staging.bucket !== whole.working.bucket || !spec.staging.prefix.startsWith(whole.working.prefix) ||
    !spec.staging.prefix.endsWith("/") || !isRelativePath(spec.staging.prefix.slice(0, -1))) {
    report("volumes.0.staging", "staging_in_working");
  }
  const canonical = spec.canonical.bucket;
  if ([spec.masters.bucket, spec.staging.bucket, whole.working.bucket, whole.destination.tiles_bucket, whole.destination.ocr_bucket]
    .some((b) => sameBucket(b, canonical))) {
    report("volumes.0.canonical.bucket", "canonical_bucket_distinct");
  }
  if (sameBucket(spec.masters.bucket, spec.staging.bucket)) report("volumes.0.staging.bucket", "staging_bucket_distinct");
  const prefix = spec.canonical.prefix;
  if (prefix !== "" && (!prefix.endsWith("/") || !isRelativePath(prefix.slice(0, -1)))) report("volumes.0.canonical.prefix", "canonical_prefix");

  // The second copy.
  if (spec.copy_only === true && spec.second_copy === null) report("volumes.0.second_copy", "copy_only_needs_second_copy");
  if (spec.second_copy !== null) {
    const root = spec.second_copy.root.replace(/\/+$/, "");
    const path = spec.second_copy.path.replace(/\/$/, "");
    if (!isRelativePath(root) || hasControlCharacter(root) || path !== `${root}/${spec.object.id}`) {
      report("volumes.0.second_copy.path", "second_copy_path");
    }
  }
  return problems;
}

/** Validates a preservation spec: the schema, then the cross-field rules. */
export function validatePreserveVolumeSpec(x: unknown): PreserveVolumeSpec {
  const parsed = preserveVolumeSpecSchema.safeParse(x);
  if (!parsed.success) throw new RunSpecError(issueProblems(parsed.error.issues));
  const problems = checkPreserveVolumeSpec(parsed.data);
  if (problems.length > 0) throw new RunSpecError(problems);
  return parsed.data;
}

/**
 * A reference code as an object id writes it: decomposed by
 * compatibility (Unicode NFKD, so `K` (KELVIN SIGN) is `K` and fullwidth
 * digits are digits) with its combining marks dropped, so diacritics are
 * stripped (`é` to `e`, `ñ` to `n`), then trimmed, lowercase, each run of
 * whitespace one hyphen. The exact code, diacritics included, stays
 * beside the id. Registration matches descriptions by this same function.
 */
export const normaliseReferenceCode = (code: string) =>
  code.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase().replace(/\s+/g, "-");

/** Printable ASCII and nothing else: what an object id's segment may hold. */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

/**
 * A reference code's object id and collection prefix (module header);
 * null when the code cannot name an object. `country` and `archive` are
 * used only for a code that is not `co-*`.
 */
export async function preserveObjectId(
  referenceCode: string,
  where: { country: string | null; archive: string },
): Promise<{ id: string; collectionPrefix: string } | null> {
  const normalised = normaliseReferenceCode(referenceCode);
  let collectionPrefix: string;
  let segment: string;
  if (normalised.startsWith("co-")) {
    if (normalised !== referenceCode) return null;
    const segments = normalised.split("-");
    if (segments.length < 3) return null;
    collectionPrefix = segments.slice(0, 2).join("-");
    segment = normalised;
  } else {
    if (where.country === null) return null;
    collectionPrefix = `${where.country}-${where.archive}`;
    segment = `${collectionPrefix}-${normalised}`;
  }
  if (!COLLECTION_PREFIX_PATTERN.test(collectionPrefix)) return null;
  const id = `${collectionPrefix}/${segment}`;
  if (segment.includes("/") || !PRINTABLE_ASCII.test(segment)) return null;
  return (await objectPathFor(id, PRESERVATION_LAYOUT)) === id ? { id, collectionPrefix } : null;
}

export interface BuildPreserveVolumeSpecInput {
  runId: string;
  tenantId: string;
  environment: PipelineEnvironment;
  /** Epoch milliseconds. */
  createdAt: number;
  runner: { image: string; scriptVersion: string };
  callback: { origin: string; token: string; tokenExpiresAt: number };
  /** The common destination block, as a processing run's spec carries it; the runner reads nothing from it here. */
  destination: { endpoint: string; tilesBucket: string; tilesPrefix: string; imageBaseUrl: string; ocrPrefix: string };
  working: { endpoint: string; bucket: string };
  volumeId: string;
  copyOnly: boolean;
  unit: PreserveVolumeEntry["unit"];
  object: PreserveVolumeEntry["object"];
  version: PreserveVolumeEntry["version"];
  masters: { endpoint: string; bucket: string; files: PreserveVolumeFile[] };
  /** The delivery's capture manifest, inline, or null when Fisqua holds none. */
  captureManifestBody: Record<string, unknown> | null;
  /** The canonical bucket; the storage root is its root, so its prefix is empty. */
  canonical: { endpoint: string; bucket: string };
  /**
   * The second copy on Dropbox, or null for none. `rootNamespace` is the
   * federation's `preservation_second_copy_root_namespace`, written as
   * `second_copy.root_namespace` only when it is set, so a spec without
   * it stays one an earlier runner accepts.
   */
  secondCopy: { root: string; path: string; rootNamespace?: string | null } | null;
  /** The federation's `preservation_secret_prefix`. */
  secretPrefix: string;
}

/** The names of the runner secrets for a federation's preservation keys. */
export function preservationSecretNames(prefix: string): { canonical_key_id: string; canonical_key: string; dropbox_token: string } {
  return {
    canonical_key_id: `${prefix}_B2_KEY_ID`,
    canonical_key: `${prefix}_B2_APPLICATION_KEY`,
    dropbox_token: `${prefix}_DROPBOX_TOKEN`,
  };
}

/**
 * Why the spec validation would refuse the secret names a federation's
 * secret prefix gives (`preservationSecretNames`), by its own rules: a
 * name of the wrong form (`secret_name`, a prefix too long among them)
 * or one the runner keeps for itself (`secret_reserved`); null when it
 * would take them. The operator's `set-federation-preservation` refuses
 * such a prefix with it.
 */
export function preservationSecretPrefixProblem(prefix: string): "secret_name" | "secret_reserved" | null {
  const names = preservationSecretNames(prefix);
  if (!preserveSecretsSchema.safeParse(names).success) return "secret_name";
  if (Object.values(names).some(isReservedSecretName)) return "secret_reserved";
  return null;
}

/** A preservation run's spec from values already read; validated before it is returned. */
export function buildPreserveVolumeSpec(input: BuildPreserveVolumeSpecInput): PreserveVolumeSpec {
  const origin = input.callback.origin.replace(/\/+$/, "");
  const runBase = `${origin}/api/pipeline/runs/${input.runId}`;
  const files = [...input.masters.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const names = preservationSecretNames(input.secretPrefix);
  const working = { backend: "b2" as const, endpoint: input.working.endpoint, bucket: input.working.bucket };
  const workingPrefix = pipelineKey.workingPrefix(input.tenantId, input.runId);
  const spec: PreserveVolumeSpec = {
    spec_version: 1,
    run_id: input.runId,
    tenant_id: input.tenantId,
    kind: "preserve_volume",
    created_at: new Date(input.createdAt).toISOString(),
    regenerates_run_id: null,
    runner: { image: input.runner.image, script_version: input.runner.scriptVersion, arch: "x64" },
    callback: {
      url_template: `${runBase}/volumes/{volume_id}/callback`,
      complete_url: `${runBase}/complete`,
      token_expires_at: new Date(input.callback.tokenExpiresAt).toISOString(),
      token: input.callback.token,
    },
    max_review_frac: 1,
    destination: {
      backend: "b2",
      endpoint: input.destination.endpoint,
      tiles_bucket: input.destination.tilesBucket,
      tiles_prefix: input.destination.tilesPrefix,
      image_base_url: input.destination.imageBaseUrl,
      ocr_bucket: input.destination.tilesBucket,
      ocr_prefix: input.destination.ocrPrefix,
      credentials_ref: runnerKeyStoreName(input.tenantId, input.environment),
    },
    working: { ...working, prefix: workingPrefix },
    jobs: [{ job_index: 0, volume_ids: [input.volumeId] }],
    volumes: [
      {
        volume_id: input.volumeId,
        ...(input.copyOnly ? { copy_only: true } : {}),
        unit: input.unit,
        object: input.object,
        version: input.version,
        masters: { backend: "b2", endpoint: input.masters.endpoint, bucket: input.masters.bucket, files },
        states_tag_file: PRESERVE_STATES_TAG_FILE,
        states_tsv: statesTsvOf(files),
        capture_manifest_body: input.captureManifestBody,
        staging: { ...working, prefix: `${workingPrefix}staging/` },
        canonical: { backend: "b2", ...input.canonical, prefix: "" },
        second_copy:
          input.secondCopy === null
            ? null
            : {
                type: "dropbox",
                root: input.secondCopy.root,
                path: input.secondCopy.path,
                ...(input.secondCopy.rootNamespace != null ? { root_namespace: input.secondCopy.rootNamespace } : {}),
              },
        secrets: {
          canonical_key_id: names.canonical_key_id,
          canonical_key: names.canonical_key,
          dropbox_token: input.secondCopy === null ? null : names.dropbox_token,
        },
      },
    ],
  };
  return validatePreserveVolumeSpec(spec);
}

// @version v0.12.0
