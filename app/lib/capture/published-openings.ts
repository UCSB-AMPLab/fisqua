/**
 * Capture — the Openings a Published Volume Has to Keep
 *
 * This module deals with the openings of a volume already published,
 * once the volume is reopened to take a retake. The cataloguing is
 * placed on the published pages, so a later handover can change a
 * page's image and add pages, and can neither drop a page nor move one
 * past another. It holds no database.
 *
 *   - `publishedOpeningProblems` compares a handover's records with the
 *     published pages, before the handover is registered. A published
 *     opening that is absent, excluded, or without one of its published
 *     sides is `published-opening-missing`; published openings in
 *     another relative order are `published-order-changed`. Each problem
 *     names the records. An opening the unit has rejected, or keeps as
 *     an open placeholder, is still to be captured again and holds the
 *     volume, so it is not missing. An opening published with one side
 *     that comes back with both has one page more, which is no problem.
 *   - `publishedSides` gives the published sides of each opening, by
 *     record: capture QC excludes none of those openings and marks none
 *     of those sides missing.
 *
 * Publication makes the same comparison on the pages themselves
 * (`comparePages` in `app/lib/pages/page-change.ts`).
 *
 * @version v0.12.0
 */
import { qcStatusOf, type CaptureProblem, type CaptureVolume, type ExistingVolume, type PlannedVolume } from "./manifest";

/** A published page: its opening's record and its side of it. */
export interface PublishedSide {
  recordId: number;
  role: string;
}

/**
 * The pipeline volume whose published openings a planned volume has to
 * keep; null when there is none to compare with. A volume whose records
 * or pages were refused is compared as well, so its refusal names
 * everything there is to correct.
 */
export function replacedVolume(planned: PlannedVolume, existing: ReadonlyArray<ExistingVolume>): string | null {
  if (planned.action === "replace") return planned.volumeId as string;
  if (planned.action !== "skip" || planned.reason !== "rejected") return null;
  return existing.find((e) => e.referenceCode === planned.externalId)?.id ?? null;
}

const listed = (ids: number[]) => `${ids.length === 1 ? "record" : "records"} ${ids.join(", ")}`;

/** What a handover of a published volume may not change (module header); `published` is in page order. */
export function publishedOpeningProblems(
  v: Pick<CaptureVolume, "stem" | "externalId" | "records">,
  published: ReadonlyArray<PublishedSide>,
): CaptureProblem[] {
  const records = new Map(v.records.map((r) => [r.captuaRecordId, r]));
  const place = new Map<number, number>();
  const missing = new Set<number>();
  for (const [i, page] of published.entries()) {
    if (!place.has(page.recordId)) place.set(page.recordId, i);
    const r = records.get(page.recordId);
    const status = r && qcStatusOf(r);
    if (status === "rejected") continue;
    if (!r || status === "excluded" || !r.images.some((image) => image.role === page.role)) missing.add(page.recordId);
  }

  const moved: number[] = [];
  let last = -1;
  for (const r of [...v.records].sort((a, b) => a.sequence - b.sequence)) {
    const at = place.get(r.captuaRecordId);
    if (at === undefined || missing.has(r.captuaRecordId)) continue;
    if (at < last) moved.push(r.captuaRecordId);
    last = Math.max(last, at);
  }

  const ids = { stem: v.stem, ...(v.externalId !== null ? { referenceCode: v.externalId } : {}) };
  const problems: CaptureProblem[] = [];
  if (missing.size > 0) {
    problems.push({
      rule: "published-opening-missing",
      message: `The volume is published with pages this handover lacks: ${listed([...missing])}`,
      captuaRecordIds: [...missing],
      ...ids,
    });
  }
  if (moved.length > 0) {
    problems.push({
      rule: "published-order-changed",
      message: `The volume is published with these openings in another order: ${listed(moved)}`,
      captuaRecordIds: moved,
      ...ids,
    });
  }
  return problems;
}

/** The published sides of each opening, by record. */
export function publishedSides(published: ReadonlyArray<PublishedSide>): Map<number, string[]> {
  const sides = new Map<number, string[]>();
  for (const { recordId, role } of published) sides.set(recordId, [...(sides.get(recordId) ?? []), role]);
  return sides;
}

// @version v0.12.0
