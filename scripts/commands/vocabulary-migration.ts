/**
 * Scripts — vocabulary migration
 *
 * This module deals with the second half of the controlled-vocabulary
 * landing — rewriting every existing entity's free-text `primary_function`
 * into a foreign key reference into `vocabulary_terms`. The companion
 * `vocabulary-terms.ts` lands the vocabulary first and emits a lookup
 * map; `migrateEntityFunctions` here consumes that lookup and an entity
 * data export, then emits the SQL that switches `entities.primary_function`
 * over to `entities.primary_function_id`.
 *
 * For every entity row with a non-null `primary_function`, the migration
 * tries a case-insensitive lookup against the term map. A hit produces an
 * UPDATE statement pointing the entity at the matched term UUID. A miss
 * mints a new vocabulary term with `status = 'proposed'` so the value is
 * preserved as a candidate for editor review rather than dropped — the
 * proposed-term set is deduplicated within the run so two entities sharing
 * an unmatched string produce one INSERT and two UPDATEs. A proposed term
 * is inserted only while an entity of the migration's federation in the
 * input holds its function, named with the spelling of the first such
 * entity, and with ON CONFLICT on its id, so a function only another
 * federation's entities hold proposes nothing, a foreign spelling never
 * names a term, and a replay of the file inserts nothing. Its statements
 * stay within the statement byte budget (`proposedTermInserts`), and a
 * remap statement past the budget stops the migration before any file
 * is written (`entityRemap`).
 *
 * Output is two batched SQL files under `.import/`: one with the
 * proposed-term INSERTs and one with the entity UPDATEs, applied in that
 * order so the FK targets exist before the entity rows reference them.
 * The last statement recounts every function term of the federation over
 * its entities (`functionTermReconciliation`), so the stored counts are
 * the ones the app keeps.
 *
 * Each entity remapped is written as the editor's remap writes it
 * (`entityRemap`): an `update` changelog row of `primaryFunctionId`,
 * from the term the entity holds when the file runs to the new one, read
 * from the stored row, then the UPDATE, which stamps `updated_by` with
 * the acting user and moves the entity's version past the one it holds.
 * Both run only while the entity belongs to the migration's federation,
 * the term is one of that federation's, and the entity does not already
 * name the term: an entity or a lookup target of another federation in
 * the input is left as it is, and a file run twice journals and remaps
 * nothing the second time. The closing recount runs again on every run,
 * writing the same counts. The caller names the acting user and how
 * they act (`changelog.acted_as`).
 *
 * @version v0.12.0
 */
import * as fs from "node:fs/promises";
import * as crypto from "node:crypto";
import type { ImportResult } from "../lib/types";
import { escapeSql, STATEMENT_BUDGET_BYTES, writeSqlFiles } from "../lib/sql";
import { NEOGRANADINA_FEDERATION_ID } from "../../app/lib/tenant";
import { appendAll } from "../lib/arrays";
import type { ChangelogActedAs } from "../../app/db/schema";

/** Who the migration acts as: its changelog rows and `updated_by` name them. */
export interface VocabularyMigrationActor {
  userId: string;
  actedAs?: ChangelogActedAs | null;
}

/**
 * The SQL that points entity `entityId` at `termId`, both of
 * `federationId`: its `update` changelog row read from the stored row,
 * then the UPDATE, under one condition (module header). Either statement
 * past the statement byte budget, measured in UTF-8, is refused before
 * any file is written.
 */
export function entityRemap(entityId: string, termId: string, federationId: string, actor: VocabularyMigrationActor, now: number): string {
  const F = escapeSql(federationId);
  const T = escapeSql(termId);
  const where =
    `id = ${escapeSql(entityId)} AND federation_id = ${F} AND primary_function_id IS NOT ${T} ` +
    `AND EXISTS (SELECT 1 FROM vocabulary_terms WHERE vocabulary_terms.id = ${T} AND vocabulary_terms.federation_id = ${F})`;
  const statements = [
    `INSERT INTO changelog (id, record_id, record_type, user_id, note, diff, run_id, kind, created_at, acted_as, decision_id) ` +
      `SELECT ${escapeSql(crypto.randomUUID())}, id, 'entity', ${escapeSql(actor.userId)}, NULL, ` +
      `json_object('primaryFunctionId', json_object('old', primary_function_id, 'new', ${escapeSql(termId)})), NULL, 'update', ${now}, ` +
      `${escapeSql(actor.actedAs ?? null)}, NULL FROM entities WHERE ${where};`,
    `UPDATE entities SET primary_function_id = ${escapeSql(termId)}, updated_by = ${escapeSql(actor.userId)}, ` +
      `updated_at = CASE WHEN updated_at >= ${now} THEN updated_at + 1 ELSE ${now} END WHERE ${where};`,
  ];
  for (const statement of statements) {
    if (Buffer.byteLength(statement, "utf8") > STATEMENT_BUDGET_BYTES) {
      throw new Error(`The remap of an entity passes ${STATEMENT_BUDGET_BYTES} bytes and cannot be migrated: ${entityId.slice(0, 80)}`);
    }
  }
  return statements.join("\n");
}

/**
 * The recount that ends the migration: every function term of the
 * federation takes the number of the federation's entities naming it,
 * whichever workspace owns them, as the app counts (`composeTermCounts`).
 * The counts the vocabulary import wrote, and the zero of a term the
 * migration proposes, give way to it.
 */
export function functionTermReconciliation(federationId: string): string {
  const F = escapeSql(federationId);
  return (
    `UPDATE vocabulary_terms SET entity_count = (SELECT COUNT(*) FROM entities WHERE entities.federation_id = ${F} ` +
    `AND entities.primary_function_id = vocabulary_terms.id) WHERE federation_id = ${F};`
  );
}

/** The most entities one proposed term's statement names. */
const HOLDERS_PER_INSERT = 500;

/** An entity of the input holding a proposed term's function, with the spelling it holds. */
export interface ProposedTermHolder {
  entityId: string;
  spelling: string;
}

/**
 * The INSERTs of a term the migration proposes. `holders` are the input's
 * entities holding the function, in input order. Each statement inserts
 * the term only when one of its holders is an entity of `federationId`,
 * and takes the canonical name from the first such holder, so a function
 * only another federation's entities hold proposes nothing, and a
 * foreign spelling never names the term. ON CONFLICT on the term's id
 * makes a replay of the file, or a later statement of the same term,
 * write nothing once the term is there. A statement names at most 500
 * holders and stays within the statement byte budget, measured in UTF-8;
 * one holder too long for the budget on its own is refused.
 */
export function proposedTermInserts(term: { id: string; holders: readonly ProposedTermHolder[] }, federationId: string, now: number): string[] {
  const F = escapeSql(federationId);
  const columns = [
    escapeSql(term.id),
    F,
    "v.column3",
    escapeSql(null), // category unknown
    escapeSql("proposed"),
    escapeSql(0),
    escapeSql("Auto-created during entity migration — needs review"),
    escapeSql(now),
    escapeSql(now),
  ].join(", ");
  // The WHERE true is SQLite's rule for an upsert on INSERT … SELECT, so
  // the ON CONFLICT is not read as a join constraint.
  const head =
    `INSERT INTO vocabulary_terms (id, federation_id, canonical, category, status, entity_count, notes, created_at, updated_at) ` +
    `SELECT * FROM (SELECT ${columns} FROM (VALUES `;
  const tail =
    `) AS v JOIN entities ON entities.id = v.column2 AND entities.federation_id = ${F} ORDER BY v.column1 LIMIT 1) WHERE true ON CONFLICT(id) DO NOTHING;`;
  const frameBytes = Buffer.byteLength(head + tail, "utf8");

  const out: string[] = [];
  let tuples: string[] = [];
  let bytes = frameBytes;
  const flush = () => {
    if (tuples.length > 0) out.push(head + tuples.join(", ") + tail);
    tuples = [];
    bytes = frameBytes;
  };
  term.holders.forEach((holder, order) => {
    const tuple = `(${order}, ${escapeSql(holder.entityId)}, ${escapeSql(holder.spelling)})`;
    const tupleBytes = Buffer.byteLength(tuple, "utf8") + 2; // ", "
    if (frameBytes + tupleBytes > STATEMENT_BUDGET_BYTES) {
      throw new Error(`An entity id or function of ${STATEMENT_BUDGET_BYTES} bytes or more cannot be migrated: ${holder.entityId.slice(0, 80)}`);
    }
    if (tuples.length >= HOLDERS_PER_INSERT || bytes + tupleBytes > STATEMENT_BUDGET_BYTES) flush();
    tuples.push(tuple);
    bytes += tupleBytes;
  });
  flush();
  return out;
}

/**
 * Shape of each entity in the entity data export.
 * Only the fields relevant to vocabulary migration are required.
 */
interface EntityRecord {
  id: string;
  primary_function: string | null;
}

/**
 * Migrate entity primaryFunction values to vocabulary_terms references.
 *
 * Reads the vocabulary-term-lookup.json (generated by importVocabularyTerms)
 * and an entity data export JSON. For each entity with a non-null
 * primaryFunction, looks up the vocabulary term UUID via case-insensitive
 * matching. Unmatched values create new "proposed" vocabulary terms.
 *
 * Generates batched SQL:
 *   1. INSERT statements for new "proposed" vocabulary terms
 *   2. UPDATE statements setting primary_function_id on entities
 */
export async function migrateEntityFunctions(
  lookupPath: string,
  entitiesPath: string,
  outputDir: string,
  actor: VocabularyMigrationActor,
): Promise<ImportResult> {
  const lookupRaw = await fs.readFile(lookupPath, "utf8");
  const lookupMap = JSON.parse(lookupRaw) as Record<string, string | null>;

  const entitiesRaw = await fs.readFile(entitiesPath, "utf8");
  const entities = JSON.parse(entitiesRaw) as EntityRecord[];

  const now = Math.floor(Date.now() / 1000);
  // Entity versions and changelog rows are in milliseconds.
  const nowMs = Date.now();

  // Track new proposed terms to avoid duplicates within this migration
  const proposedTerms = new Map<string, { id: string; holders: ProposedTermHolder[] }>();

  // Collect UPDATE statements as raw SQL strings
  const updateStatements: string[] = [];

  let matched = 0;
  let unmatched = 0;
  let skipped = 0;

  for (const entity of entities) {
    if (!entity.primary_function) {
      skipped++;
      continue;
    }

    const lowerFunction = entity.primary_function.toLowerCase();
    const termId = lookupMap[lowerFunction];

    if (termId) {
      // Found in lookup map — direct match
      updateStatements.push(entityRemap(entity.id, termId, NEOGRANADINA_FEDERATION_ID, actor, nowMs));
      matched++;
    } else if (termId === null) {
      // Null-canonical entry (compound function) — skip linking but don't create proposed
      skipped++;
    } else {
      // Not in lookup map at all — create a new proposed vocabulary term
      let proposed = proposedTerms.get(lowerFunction);
      if (!proposed) {
        proposed = { id: crypto.randomUUID(), holders: [] };
        proposedTerms.set(lowerFunction, proposed);
      }
      proposed.holders.push({ entityId: entity.id, spelling: entity.primary_function });
      updateStatements.push(entityRemap(entity.id, proposed.id, NEOGRANADINA_FEDERATION_ID, actor, nowMs));
      unmatched++;
    }
  }

  // Build all SQL statements in order:
  // 1. INSERT proposed vocabulary terms
  const allStatements: string[] = [];

  // Each proposed term is written only while an entity of the
  // migration's federation in this file holds its function, and only
  // once: a replay of the file finds the term by its id and writes
  // nothing (`proposedTermInserts`).
  for (const term of proposedTerms.values()) {
    appendAll(allStatements, proposedTermInserts(term, NEOGRANADINA_FEDERATION_ID, now));
  }

  // 2. Batch UPDATE statements in groups of 100
  for (let i = 0; i < updateStatements.length; i += 100) {
    const batch = updateStatements.slice(i, i + 100);
    allStatements.push(batch.join("\n"));
  }

  // 3. Every function term of the federation recounted, once the entities name them.
  allStatements.push(functionTermReconciliation(NEOGRANADINA_FEDERATION_ID));

  const sqlFiles = await writeSqlFiles("vocabulary-migration", allStatements, 50, outputDir);

  return {
    table: "vocabulary-migration",
    total: entities.length,
    imported: matched + unmatched,
    skipped,
    errors: [],
    sqlFiles,
  };
}

// @version v0.12.0
