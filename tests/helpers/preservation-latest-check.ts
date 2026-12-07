/**
 * Tests — each copy's stored latest check against the ledger
 *
 * This helper reads every copy of the preservation registry with its
 * stored latest check (`last_check_event_id`, `last_check_result`,
 * `last_check_at`, `last_check_recorded_at`) and every event, and gives
 * both the stored values and what `latestCheckOf`
 * (`app/lib/preservation/ledger.ts`) gives over the events, so a suite
 * can expect the two to be equal after any write. The ledger's order
 * ends on the event id, so the order the events are read in does not
 * matter.
 *
 * `storedAndLedgerChecks(all)` takes a function that runs a SELECT and
 * returns its rows, so the same helper serves D1 under workerd and
 * `node:sqlite` under Node.
 *
 * @version v0.11.0
 */

import { latestCheckOf, type LedgerEvent } from "../../app/lib/preservation/ledger";

type All = (query: string) => Promise<Record<string, unknown>[]> | Record<string, unknown>[];

export interface CheckColumns {
  copy: string;
  eventId: unknown;
  result: unknown;
  at: unknown;
  recordedAt: unknown;
}

export async function storedAndLedgerChecks(all: All): Promise<{ stored: CheckColumns[]; ledger: CheckColumns[] }> {
  const copies = await all(
    "SELECT id, last_check_event_id, last_check_result, last_check_at, last_check_recorded_at FROM preservation_copies ORDER BY id",
  );
  const events = (await all(
    "SELECT id, copy_id, kind, result, method, origin, occurred_at, recorded_at, version, " +
      "json_extract(detail, '$.hashed_scope') AS hashed_scope FROM preservation_events ORDER BY recorded_at, id",
  )).map((e): LedgerEvent => ({
    id: String(e.id), copyId: e.copy_id === null ? null : String(e.copy_id), kind: String(e.kind),
    result: e.result === null ? null : String(e.result), method: e.method === null ? null : String(e.method), origin: String(e.origin),
    occurredAt: Number(e.occurred_at), recordedAt: Number(e.recorded_at),
    version: e.version === null ? null : Number(e.version), hashedScope: e.hashed_scope === null ? null : String(e.hashed_scope),
  }));
  const stored = copies.map((c) => ({
    copy: String(c.id), eventId: c.last_check_event_id, result: c.last_check_result,
    at: c.last_check_at === null ? null : Number(c.last_check_at),
    recordedAt: c.last_check_recorded_at === null ? null : Number(c.last_check_recorded_at),
  }));
  const ledger = copies.map((c) => {
    const check = latestCheckOf(String(c.id), events);
    return { copy: String(c.id), eventId: check?.id ?? null, result: check?.result ?? null, at: check?.occurredAt ?? null, recordedAt: check?.recordedAt ?? null };
  });
  return { stored, ledger };
}

// @version v0.11.0
