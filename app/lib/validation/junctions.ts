/**
 * Junction Table Validation
 *
 * This module deals with the Zod schemas for the description ->
 * entity and description -> place junction rows. They are used by
 * the API routes that mutate those relationships and by the bulk
 * import CLI to reject rows that would violate referential
 * integrity.
 *
 * A link's `role` is any code, trimmed and then non-empty: which codes a link may hold is
 * the federation's `entity_role` or `place_role` list, checked when the
 * link is written (`app/lib/link-roles.server.ts`), not a constant here.
 *
 * Both links carry `attributionCertainty` (migration 0143): null when the
 * source states the link, otherwise one of `ATTRIBUTION_CERTAINTIES`. A
 * form sends it as `attributionCertainty`, the empty string for null;
 * `attributionCertaintyFromForm` reads it, and a form that sends no such
 * field leaves the stored value as it is.
 *
 * @version v0.11.0
 */
import { z } from "zod/v4";
import { ATTRIBUTION_CERTAINTIES, CERTAINTY_LEVELS, type AttributionCertainty } from "./enums";

/** A link's attribution certainty as stored: null when the source states the link. */
export const attributionCertaintySchema = z.enum(ATTRIBUTION_CERTAINTIES).nullable();

/**
 * The `attributionCertainty` field of a link form: `undefined` when the
 * form sends no such field (the stored value is kept), null for the
 * empty string (the source states the link), or the value. Any other
 * value is refused.
 */
export function attributionCertaintyFromForm(
  formData: FormData,
): { ok: true; value: AttributionCertainty | null | undefined } | { ok: false } {
  const raw = formData.get("attributionCertainty");
  if (raw === null) return { ok: true, value: undefined };
  const v = String(raw).trim();
  if (v === "") return { ok: true, value: null };
  const parsed = z.enum(ATTRIBUTION_CERTAINTIES).safeParse(v);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
}

// --- DescriptionEntity ---

export const descriptionEntitySchema = z.object({
  id: z.string().uuid(),
  descriptionId: z.string().uuid(),
  entityId: z.string().uuid(),
  role: z.string().trim().min(1),
  roleNote: z.string().optional(),
  sequence: z.number().int().min(0).default(0),
  honorific: z.string().max(100).optional(), // documentary styling
  function: z.string().max(300).optional(), // documentary styling
  nameAsRecorded: z.string().max(500).optional(), // documentary styling
  attributionCertainty: attributionCertaintySchema.optional(),
  createdAt: z.number().int(),
});

export const createDescriptionEntitySchema = descriptionEntitySchema.omit({
  id: true,
  createdAt: true,
});

export const updateDescriptionEntitySchema = descriptionEntitySchema
  .partial()
  .required({ id: true });

export const importDescriptionEntitySchema = descriptionEntitySchema;

// --- DescriptionPlace ---

export const descriptionPlaceSchema = z.object({
  id: z.string().uuid(),
  descriptionId: z.string().uuid(),
  placeId: z.string().uuid(),
  role: z.string().trim().min(1),
  roleNote: z.string().optional(),
  attributionCertainty: attributionCertaintySchema.optional(),
  createdAt: z.number().int(),
});

export const createDescriptionPlaceSchema = descriptionPlaceSchema.omit({
  id: true,
  createdAt: true,
});

export const updateDescriptionPlaceSchema = descriptionPlaceSchema
  .partial()
  .required({ id: true });

export const importDescriptionPlaceSchema = descriptionPlaceSchema;

// --- EntityFunction ---

export const entityFunctionSchema = z.object({
  id: z.string().uuid(),
  entityId: z.string().uuid(),
  honorific: z.string().max(100).optional(),
  function: z.string().min(1).max(300),
  dateStart: z
    .string()
    .regex(/^\d{4}(-\d{2}(-\d{2})?)?$/)
    .nullable()
    .optional(),
  dateEnd: z
    .string()
    .regex(/^\d{4}(-\d{2}(-\d{2})?)?$/)
    .nullable()
    .optional(),
  dateNote: z.string().max(100).optional(),
  certainty: z.enum(CERTAINTY_LEVELS).default("probable"),
  source: z.string().optional(),
  notes: z.string().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

export const createEntityFunctionSchema = entityFunctionSchema.omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const updateEntityFunctionSchema = entityFunctionSchema
  .partial()
  .required({ id: true });

export const importEntityFunctionSchema = entityFunctionSchema;

// @version v0.11.0
