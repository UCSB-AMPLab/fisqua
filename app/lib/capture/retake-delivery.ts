/**
 * Capture — a Delivery with One Image Changed or Added
 *
 * This module deals with the capture manifest of a volume whose retaken
 * page does not come from a Captua unit. `retakeDelivery` takes the
 * volume's current delivery, as Fisqua keeps it, and one change, and
 * gives the manifest a unit would have sent with that change made:
 *
 *   - `replace` puts the new image in the place of the image named by its
 *     record and role. Its record and role stay, so capture QC, the published
 *     page list and the flags on the page all still name the same
 *     opening; a record that was `rejected` is handed over for review
 *     once it has every side it was published with, and stays rejected
 *     while one is still to come;
 *   - `insert` adds an opening after the one that holds the image named, or
 *     before the first for null, with a record id no record of the
 *     delivery has. One image is role `single`, two are left and right.
 *     The record carries the retake request's id as its `requestId`,
 *     by which publication tells whose pages they are.
 *
 * An image is named by its record and role, not by its page key: a key is
 * unique among the pages of a volume, and an excluded image can have the
 * same one.
 *
 * Every other record, image and calibration shot is given as it was,
 * except that a shot which applied from the image replaced applies from
 * the new one, so their approvals carry over (`carry.server.ts`) and only the changed
 * opening is reviewed. Records are numbered again from 1 in order. The
 * manifest's contract version is the current delivery's, or the first
 * one whose records carry a `requestId` when that is later. The module
 * reads and writes nothing, and the caller checks the manifest as any
 * other (`checkCaptureManifest`, `planVolumes`).
 *
 * @version v0.12.0
 */
import { CAPTURE_CONTRACT, CAPTURE_KIND, MISSING_RECORDS_MINOR, type CaptureManifest } from "./manifest";
import type { StoredRecord } from "./link.server";
import type { PublishedSide } from "./published-openings";

/** An image of the current delivery, by its full keys in the masters bucket. */
export interface CurrentImage {
  recordId: number;
  captureId: string;
  pairId: string | null;
  role: "left" | "right" | "single";
  pageKey: string;
  captureKey: string;
  captureSha256: string;
  previewKey: string | null;
  previewSha256: string | null;
  rotateDeg: number | null;
}

/** A calibration shot of the current delivery. */
export interface CurrentShot {
  captureId: string;
  filename: string;
  camera: string;
  capturedAt: string;
  settings: Record<string, unknown>;
  appliesFromCaptureId: string;
  captureKey: string;
  captureSha256: string;
  previewKey: string | null;
  previewSha256: string | null;
  rotateDeg: number | null;
}

export interface CurrentDelivery {
  referenceCode: string;
  title: string;
  stem: string;
  /** The tenant's prefix in the masters bucket, `{slug}/`, which every key starts with. */
  root: string;
  contractMinor: number | null;
  records: StoredRecord[];
  images: CurrentImage[];
  calibration: CurrentShot[];
  calibrationStatus: "present" | "skipped" | null;
  skippedReason: string | null;
  /** The pages the volume was published with. */
  published: ReadonlyArray<PublishedSide>;
}

/** The new image: its full key in the masters bucket and its digest. */
export interface NewImage {
  key: string;
  sha256: string;
}

/** An image of the current delivery (module header). */
export type ImageName = Pick<CurrentImage, "recordId" | "role">;

export type RetakeChange =
  | ({ kind: "replace"; image: NewImage } & ImageName)
  | { kind: "insert"; after: ImageName | null; images: NewImage[]; requestId: string };

/** What the manifest's envelope says of itself. */
export interface RetakeEnvelope {
  id: string;
  generatedAt: string;
}

type RecordOut = CaptureManifest["volumes"][number]["records"][number];
type ImageOut = RecordOut["images"][number];

const nameOf = (key: string) => key.slice(key.lastIndexOf("/") + 1);

/** The current delivery with the change made, as a manifest (module header). Throws when the change names an image the delivery lacks. */
export function retakeDelivery(current: CurrentDelivery, change: RetakeChange, envelope: RetakeEnvelope): CaptureManifest {
  const relative = (key: string) => {
    if (!key.startsWith(current.root)) throw new Error(`The object ${key} is not under ${current.root}`);
    return key.slice(current.root.length);
  };
  const newImage = (image: NewImage, role: ImageOut["role"], pairId: string | null): ImageOut => ({
    captureId: `retake-${image.sha256.slice(0, 32)}`,
    pairId,
    filename: nameOf(image.key),
    role,
    objectKey: relative(image.key),
    sha256: image.sha256,
  });

  // A shot that applied from the image replaced applies from the new one,
  // unless the opening's other image has the same capture id.
  const appliesFrom = (captureId: string): string =>
    change.kind === "replace" && at && at.captureId === captureId && !current.images.some((i) => i !== at && i.captureId === captureId)
      ? newImage(change.image, at.role, at.pairId).captureId
      : captureId;

  const target: ImageName | null = change.kind === "replace" ? change : change.after;
  const at = target === null ? null : current.images.find((i) => i.recordId === target.recordId && i.role === target.role);
  if (at === undefined) throw new Error(`The volume's current delivery has no ${target?.role} image of record ${target?.recordId}`);

  const imagesOf = (recordId: number): ImageOut[] =>
    current.images
      .filter((i) => i.recordId === recordId)
      .map((i) =>
        change.kind === "replace" && i === at
          ? newImage(change.image, i.role, i.pairId)
          : {
              captureId: i.captureId,
              pairId: i.pairId,
              filename: nameOf(i.captureKey),
              role: i.role,
              objectKey: relative(i.captureKey),
              sha256: i.captureSha256,
              ...(i.previewKey !== null && i.previewSha256 !== null
                ? { previewObjectKey: relative(i.previewKey), previewSha256: i.previewSha256 }
                : {}),
              ...(i.rotateDeg !== null ? { rotateDeg: i.rotateDeg } : {}),
            },
      );

  /** The opening has an image for each of its published sides. */
  const whole = (recordId: number) =>
    current.published.every((p) => p.recordId !== recordId || current.images.some((i) => i.recordId === recordId && i.role === p.role));

  const records: RecordOut[] = [...current.records]
    .sort((a, b) => a.sequence - b.sequence)
    .map((r) => {
      const retaken = change.kind === "replace" && at !== null && r.captuaRecordId === at.recordId && r.status === "rejected" && whole(r.captuaRecordId);
      return {
        ...(r as Omit<RecordOut, "images">),
        rejectionNote: retaken ? null : r.rejectionNote ?? null,
        ...(retaken ? { status: "in_review" as const } : {}),
        images: imagesOf(r.captuaRecordId),
      };
    });

  if (change.kind === "insert") {
    const id = Math.max(0, ...current.records.map((r) => r.captuaRecordId)) + 1;
    const [first, second] = change.images;
    if (!first || change.images.length > 2) throw new Error("An opening has one image or two");
    const pair = second ? `retake-${change.requestId}` : null;
    const inserted: RecordOut = {
      captuaRecordId: id,
      sequence: 0,
      status: "in_review",
      rejectionNote: null,
      requestId: change.requestId,
      images: second ? [newImage(first, "left", pair), newImage(second, "right", pair)] : [newImage(first, "single", null)],
    };
    const place = at === null ? 0 : records.findIndex((r) => r.captuaRecordId === at.recordId) + 1;
    records.splice(place, 0, inserted);
  }

  return {
    contract: CAPTURE_CONTRACT,
    version: `1.${Math.max(current.contractMinor ?? 0, MISSING_RECORDS_MINOR)}`,
    kind: CAPTURE_KIND,
    id: envelope.id,
    generatedAt: envelope.generatedAt,
    generatedBy: { system: "fisqua", instance: "capture retake", systemVersion: "0.12.0" },
    inReplyTo: null,
    project: { captuaProjectId: 0, name: current.title.slice(0, 1024) },
    transfer: { channel: "upload", root: current.root },
    volumes: [
      {
        externalId: current.referenceCode,
        captuaCollectionId: 0,
        stem: current.stem,
        title: current.title.slice(0, 1024),
        records: records.map((r, i) => ({ ...r, sequence: i + 1 })),
        ...(current.calibration.length > 0
          ? {
              calibration: current.calibration.map((s) => ({
                captureId: s.captureId,
                filename: s.filename,
                objectKey: relative(s.captureKey),
                sha256: s.captureSha256,
                ...(s.previewKey !== null && s.previewSha256 !== null
                  ? { previewObjectKey: relative(s.previewKey), previewSha256: s.previewSha256 }
                  : {}),
                ...(s.rotateDeg !== null ? { rotateDeg: s.rotateDeg } : {}),
                camera: s.camera,
                capturedAt: s.capturedAt,
                settings: s.settings,
                appliesFromCaptureId: appliesFrom(s.appliesFromCaptureId),
              })),
            }
          : {}),
        ...(current.calibrationStatus !== null ? { calibrationStatus: current.calibrationStatus } : {}),
        ...(current.skippedReason !== null ? { skippedReason: current.skippedReason } : {}),
      },
    ],
  };
}

// @version v0.12.0
