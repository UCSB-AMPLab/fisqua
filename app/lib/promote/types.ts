/**
 * Promotion Types
 *
 * This module deals with the shared shapes for the promotion
 * pipeline: the summary row the UI renders, the per-entry payload the
 * action validates, and the manifest contract the frontend reads from
 * R2.
 *
 * `tenantId` on `PromotionInput` lets the pure
 * `mapEntryToDescription` mapper attribute the new description row to
 * the request-boundary tenant from `context.get(tenantContext).id`,
 * which replaced the earlier single-tenant hard-code.
 *
 * @version v0.12.0
 */

import type { entries, descriptions } from "../../db/schema";

/** Input to the pure mapping function */
export interface PromotionInput {
  entry: typeof entries.$inferSelect;
  volumeReferenceCode: string;
  assignedReferenceCode: string;
  repositoryId: string;
  parentDescriptionId: string;
  rootDescriptionId: string;
  parentDepth: number;
  parentPathCache: string;
  /** The last page the entry reaches (`pages/entry-ends.ts`), which the row leaves out when it has no end of its own. */
  lastPage: number;
  userId: string;
  tenantId: string;
}

/** Output from the pure mapping function */
export interface PromotionOutput {
  description: Omit<
    typeof descriptions.$inferInsert,
    "id" | "createdAt" | "updatedAt"
  >;
  manifestSpec: ManifestSpec;
}

/** Specification for building a per-document IIIF manifest */
export interface ManifestSpec {
  referenceCode: string;
  title: string;
  startPage: number;
  startY: number;
  /** The last page the entry reaches, never left out (`pages/entry-ends.ts`). */
  endPage: number;
  endY: number | null;
}

/** A page from a volume manifest, used by the manifest builder */
export interface VolumePage {
  position: number;
  width: number;
  height: number;
  imageUrl: string;
  label: string;
}

/** Map of Spanish entry resourceType to English description resourceType */
export const RESOURCE_TYPE_MAP: Record<string, string> = {
  texto: "text",
  imagen: "still_image",
  cartografico: "cartographic",
  mixto: "mixed",
} as const;

// @version v0.12.0
