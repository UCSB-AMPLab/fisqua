/**
 * Capture QC Viewer — The Decision Queue
 *
 * This module deals with getting the viewer's decisions to Fisqua. The
 * viewer has no page action: each change is posted as JSON to the
 * decisions route, `POST /admin/capture/volumes/:volumeId/decisions`
 * (`recordDecisionsAction` in `qc.server.ts`), whose body names the
 * delivery the decisions were made on (`manifestId`), the decision
 * set's revision the batch was built against (`expectedRevision`), and
 * the openings decided, each entry replacing that opening's decision and
 * rotations whole.
 *
 * Three rules keep a write from landing on a state the reviewer has not
 * seen:
 *
 *   1. The revision a batch is sent with moves only when the page
 *      applies a read (`readApplied`), or to the revision a save of the
 *      queue's own wrote. A refusal, a conflict, a replay or a loader's
 *      revision (`knowRevision`) only raises the newest revision reported
 *      (`knownRevision`), which a read must reach to be applied.
 *   2. A conflict, a replayed answer, or an opening dropped while its
 *      batch was out with a newer revision reported unread stops all
 *      sending, and the page is asked for a read (`onReread`), until a
 *      read at least as fresh as the newest revision reported has been
 *      applied and reconciled. The allowance is per opening (and per
 *      request): after its first conflict's read the work is sent once
 *      more, and a second conflict on it is final. It keeps that state
 *      until it saves, is refused or a read drops it; a failed send, a
 *      Retry or a request id refusal changes nothing. Work queued after
 *      the conflict has its own first conflict.
 *
 *   3. A viewer that attaches with a read older than the newest revision
 *      reported (it was left, and is opened again before the fresh read
 *      arrives) has not shown what that revision holds, so all sending
 *      stops as in rule 2, until it applies a read as fresh. The state
 *      each pending change was made against is kept with the queue
 *      (`bases`), so a viewer opened again can still tell that another
 *      reviewer changed the opening since.
 *
 * An opening refused for good (a final conflict, a delivery-wide
 * refusal, a refusal that names it) takes its waiting edits with it, so
 * none of them is sent later; a delivery-wide refusal does so for every
 * opening of its batch, those a read dropped included. A stop for a read
 * is set before any listener hears the answer. A refusal about entries is not reported
 * when no entry or request of its batch is left. A read sends at once
 * only when it releases a stop; a failed queue stays in `error` until
 * Retry.
 *
 * `createDecisionQueue` holds the changes. An entry for an opening
 * replaces any earlier one still waiting, so only the latest state of
 * each opening is sent. The first change after a quiet spell starts a
 * window of `BATCH_WINDOW_MS`; everything that arrives inside it goes
 * in one request. While a request is out, new changes wait and go in
 * the next one, so the queue's writes reach the route in the order they
 * were made. A request that fails on the network, or with a 5xx or 429
 * answer, is tried again with `withBoundedRetry`; when the tries run
 * out the entries go back to waiting, the status is `error`, and
 * `retry` sends them again. Every attempt of a batch carries the same
 * revision. An opening a read found changed by someone else while its
 * batch was out (`readApplied`) is dropped from the batch for good: it
 * is not retried, put back, refused or listed as outstanding.
 * Each attempt has a deadline
 * (`ATTEMPT_TIMEOUT_MS`): past it the attempt is aborted and counts as
 * a failure, so a request that never answers ends in the `error` state
 * with its changes kept. `settle` waits for a batch in flight, then
 * sends whatever is left at once, retrying a failed batch, until the
 * queue is saved: for Send, and for a viewer that is being left.
 *
 * Some answers are final and are not retried:
 *
 *   - 409 `delivery_changed` (or `no_capture_delivery`): a new handover
 *     replaced the one on screen. The queue stops and reports it, even
 *     with no entry of the batch left, and the viewer asks for a reload.
 *   - 409 `run_started`: processing has started and the decisions are
 *     fixed. The queue stops and reports it, and the viewer becomes read
 *     only.
 *   - 409 `revision_changed`: another write moved the decision set past
 *     the revision this request expected. Sending stops for a read (rule
 *     2); the page drops the entries for openings another reviewer
 *     changed, and the queue sends the rest once more on the read's
 *     revision. Refused a second time, the work is refused like the
 *     refusals below, and its openings take no new change (`accepts`)
 *     until a fresh read has been applied. Every save hands its revision
 *     to `onSaved`.
 *   - 409 `request_id_conflict`: a request id was saved with other
 *     details. Those requests go to `onRequestsRefused`; the batch's
 *     decisions and other requests are sent again, and the queue goes on.
 *   - A 200 answer marked `replayed`: the route answered with the set as
 *     it stands, which another write may have moved on. Sending stops for
 *     a read (rule 2).
 *   - 409 `decision_sent`: the request cleared a decision the unit had
 *     already fetched. It is refused whole like the refusals below, and
 *     the page is also asked to read the volume again (`onReread`), so
 *     the opening shows its decision as fetched and offers no Clear.
 *   - 409 `awaiting_retake`: the request approved an opening, or cleared
 *     its decision, whose new image was requested and is still to come.
 *     It is refused as `decision_sent` is. The refusal carries the number
 *     of the first such opening (`opening`) and whether its decision was
 *     being cleared (`clearing`), for the message.
 *   - 413 and 422, 403 `access_changed` (the reviewer's access was taken
 *     away before the write), and any other refusal (400, 403, 404): the request
 *     was refused whole. The entries of the openings the refusal names
 *     (`causesOf`: the record ids of the two above and the 422s, the
 *     `records.<i>` paths of a 400) are handed to `onRefused`, so the
 *     viewer puts those openings back as last saved, and any newer
 *     change to the same openings still waiting is dropped with them,
 *     so the screen and the server agree. The batch's other entries go
 *     back to waiting and are sent again. A refusal that names no
 *     opening of the batch, or whose list was cut short, hands back the
 *     whole batch.
 *
 * A disposed queue sends nothing more: its window is cancelled, a
 * backoff between retries is cut short, and a request that answers
 * after it was disposed leaves the waiting entries where they are.
 *
 * Listeners subscribe (`subscribe`) for the status, the saved entries
 * and the refused ones; `snapshot` reports the status the save
 * indicator shows (`saved`, `unsaved` while changes wait, `saving` while
 * a request is out, `error` when retries ran out) and the last refusal.
 *
 * One queue serves a volume's delivery for the life of the page, in
 * `queueFor`'s registry, rather than one per mounted viewer: a viewer
 * left and opened again uses the same queue, so an earlier mount's late
 * writes are sent before the new mount's and cannot overwrite them. A
 * new delivery of the volume disposes the old queue. `attachDecisionQueue`
 * is what a mounted viewer does: it takes the volume's queue and
 * subscribes, handing the listener what the queue has saved for the
 * life of the page (`saved`: the latest entry per opening, with the set
 * revision its save produced and when) and the entries still outstanding (`outstanding`: out,
 * waiting or failed, from this visit or an earlier one), so a viewer
 * opened after a save it did not see still shows it; on detach it unsubscribes
 * and settles the queue, so a
 * decision made just before leaving is sent at once. It is idempotent
 * under React's development double mount: detaching and attaching again
 * leaves a working queue. `useDecisionQueue` runs it in an effect,
 * never during a server render. While a capture QC review holds the
 * delivery and the reader is its doer, the queue posts the same bodies
 * to the drafts route (`setDecisionRoute`), whose answers carry no
 * revision.
 *
 * Missing-opening requests go through the same queue (`enqueueRequest`):
 * a request made, under the id the viewer minted for it, or a draft
 * request removed. They ride with the next batch (`requests`,
 * `clearRequests`), count as unsaved until it is answered (so Send waits
 * for them), and are retried with it under the same id, which the route
 * saves once. Removing a request not yet sent takes it out of the queue.
 * `snapshot().requestPending` says whether a request made is still
 * unsaved. A refusal that names openings sends the requests again; any
 * other refusal hands them to `onRequestsRefused` with its error code.
 * Every 200 answer reaches `onAnswer`, so the viewer can take the
 * review's write id the drafts route returns.
 *
 * @version v0.12.0
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { withBoundedRetry } from "../autosave-retry";
import { advanceBase, type DecisionEntry, type OpeningState } from "./viewer";

/** How long changes are collected before they are sent together. */
export const BATCH_WINDOW_MS = 500;

/** How long one save attempt may take before it is aborted and counted as failed. */
export const ATTEMPT_TIMEOUT_MS = 20_000;

export type QueueStatus = "saved" | "unsaved" | "saving" | "error";

export type QueueRefusal =
  | { kind: "delivery_changed"; manifestId: string | null }
  | { kind: "run_started" }
  | { kind: "too_large" }
  | { kind: "unknown"; status: 422 }
  | { kind: "revision_changed"; revision: number }
  | { kind: "decision_sent"; captuaRecordIds: number[] }
  | { kind: "awaiting_retake"; opening: number; clearing: boolean }
  | { kind: "request_conflict"; requestIds: string[] }
  | { kind: "access_changed" }
  | { kind: "refused"; status: number };

export interface QueueSnapshot {
  status: QueueStatus;
  refusal: QueueRefusal | null;
  /** The queue sends nothing more: the handover changed or a run started. */
  stopped: boolean;
  /** A missing-opening request is waiting or out, not yet saved. */
  requestPending?: boolean;
}

/** A missing-opening request as the viewer makes it, with the id the viewer minted for it. */
export interface QueuedRequest {
  id: string;
  afterRecordId: number;
  count?: number;
  expected?: string;
  note: string;
}

/** A change to the missing-opening requests: one made, or a draft one removed. */
export type RequestOp = { kind: "add"; request: QueuedRequest } | { kind: "clear"; id: string };

export interface QueueAnswer {
  status: number;
  body: unknown;
}

/** What the queue posts. */
export interface DecisionsBody {
  manifestId: string;
  records: DecisionEntry[];
  expectedRevision?: number;
  requests?: QueuedRequest[];
  clearRequests?: string[];
}

export interface DecisionQueueDeps {
  manifestId: string;
  /** The set's revision the page last read; without it no revision is sent. */
  revision?: number;
  /** Posts one body; throws on a network failure. The signal aborts an attempt past its deadline. */
  send: (body: DecisionsBody, signal?: AbortSignal) => Promise<QueueAnswer>;
  onChange?: (snapshot: QueueSnapshot) => void;
  onSaved?: (entries: DecisionEntry[], decisionsId: string | null, revision: number | null) => void;
  onRefused?: (entries: DecisionEntry[], refusal: QueueRefusal) => void;
  onRequestsSaved?: (ops: RequestOp[], answer: unknown) => void;
  onRequestsRefused?: (ops: RequestOp[], refusal: QueueRefusal, error: string | null) => void;
  windowMs?: number;
  retry?: { maxAttempts?: number; baseMs?: number };
  /** How long one attempt may take before it is aborted and counted as failed (`ATTEMPT_TIMEOUT_MS`). */
  attemptTimeoutMs?: number;
}

/** An entry the route saved, the set revision that save produced, and when the queue learned it. */
export interface SavedEntry {
  entry: DecisionEntry;
  revision: number | null;
  savedAt: number;
}

export interface QueueListener {
  onChange?: (snapshot: QueueSnapshot) => void;
  onSaved?: (entries: DecisionEntry[], decisionsId: string | null, revision: number | null) => void;
  onRefused?: (entries: DecisionEntry[], refusal: QueueRefusal) => void;
  /**
   * On attaching: what the queue has saved this page's life (latest per
   * opening) and the entries not yet saved, from this or an earlier visit.
   */
  onAttach?: (outstanding: DecisionEntry[], saved: SavedEntry[]) => void;
  /** Another write moved the set on: read the volume again. */
  onReread?: () => void;
  /** Request changes the route saved, with its answer. */
  onRequestsSaved?: (ops: RequestOp[], answer: unknown) => void;
  /** Request changes the route refused, with the refusal's error code. */
  onRequestsRefused?: (ops: RequestOp[], refusal: QueueRefusal, error: string | null) => void;
  /** Every 200 answer of the route, for what it says beyond the decisions (the drafts route's task). */
  onAnswer?: (body: unknown) => void;
}

export interface DecisionQueue {
  readonly manifestId: string;
  enqueue: (entries: DecisionEntry | DecisionEntry[]) => void;
  /** Queues a change to the requests; an add under an id already queued replaces it. */
  enqueueRequest: (op: RequestOp) => void;
  /** Sends what is waiting now, without waiting for the window. */
  flush: () => Promise<void>;
  /** Sends again what failed after its retries ran out. */
  retry: () => Promise<void>;
  /** Sends what is left now, retrying a failed batch. */
  settle: () => Promise<void>;
  snapshot: () => QueueSnapshot;
  /** The latest entry per opening not yet saved: out, waiting or failed. */
  outstanding: () => DecisionEntry[];
  /** The latest entry saved per opening, for the life of the page. */
  saved: () => SavedEntry[];
  /** A revision read elsewhere (a loader): raises the newest reported, never the revision sent. */
  knowRevision: (revision: number) => void;
  /** The newest set revision applied or reported (it never falls); null before any. */
  knownRevision: () => number | null;
  /** Whether the queue takes a change to this opening (not while it waits for a fresh read). */
  accepts: (captuaRecordId: number) => boolean;
  /**
   * A fresh read of the volume at `revision` has been applied: the
   * queue takes its revision, frozen openings take changes again, the
   * entries for `drop` (openings another reviewer changed) are
   * discarded, and, once the read is at least as fresh as the newest
   * revision reported, sending goes on, on the read's revision.
   */
  readApplied: (revision?: number, drop?: Iterable<number>) => void;
  /** What was confirmed for each opening when its pending work began; the attached viewer keeps it (rule 3). */
  readonly bases: Map<number, OpeningState>;
  /** Stops sending until a read as fresh as the newest revision reported is applied (rule 3); nothing when none is newer. */
  holdForRead: (readRevision: number) => void;
  subscribe: (listener: QueueListener) => () => void;
  /** Clears a refusal the page is no longer showing (one that did not stop the queue). */
  clearRefusal: () => void;
  dispose: () => void;
}

const errorOf = (body: unknown): string | null =>
  body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
    ? (body as { error: string }).error
    : null;

/** Paths a refusal lists before it stops (`LISTED_IDS` in `qc.server.ts`). */
const LISTED = 100;

/**
 * The openings of `entries` a refusal names as its cause: the record ids
 * of `decision_sent`, `awaiting_retake` and `unknown_records`, the records of
 * `unknown_captures`, and the `records.<i>` paths of `invalid_request`.
 * Null when it names none of them, or may not have named them all (a
 * list cut short), so the whole batch is refused.
 */
function causesOf(answer: QueueAnswer, entries: DecisionEntry[]): Set<number> | null {
  const body = answer.body as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || body.omitted !== undefined) return null;
  const ids = new Set<number>();
  if (Array.isArray(body.captua_record_ids)) {
    for (const id of body.captua_record_ids) if (typeof id === "number") ids.add(id);
  }
  if (Array.isArray(body.captures)) {
    for (const c of body.captures) {
      const id = (c as { captua_record_id?: unknown } | null)?.captua_record_id;
      if (typeof id === "number") ids.add(id);
    }
  }
  if (body.error === "invalid_request" && typeof body.detail === "string") {
    const paths = [...body.detail.matchAll(/records\.(\d+)/g)];
    if (body.detail.split(", ").length >= LISTED) return null;
    for (const m of paths) {
      const entry = entries[Number(m[1])];
      if (entry) ids.add(entry.captuaRecordId);
    }
  }
  return entries.some((e) => ids.has(e.captuaRecordId)) ? ids : null;
}

/** The refusal a final answer carries; null for an answer worth retrying. */
export function refusalOf(answer: QueueAnswer): QueueRefusal | null {
  const { status, body } = answer;
  if (status >= 500 || status === 429) return null;
  const error = errorOf(body);
  if (status === 409 && error === "run_started") return { kind: "run_started" };
  if (status === 409 && error === "decision_sent") {
    const ids = (body as { captua_record_ids?: unknown } | null)?.captua_record_ids;
    return { kind: "decision_sent", captuaRecordIds: Array.isArray(ids) ? ids.filter((i): i is number => typeof i === "number") : [] };
  }
  if (status === 409 && error === "awaiting_retake") {
    const { opening, clearing } = body as { opening?: unknown; clearing?: unknown };
    return { kind: "awaiting_retake", opening: typeof opening === "number" ? opening : 0, clearing: clearing === true };
  }
  if (status === 409 && error === "request_id_conflict") {
    const ids = (body as { request_ids?: unknown } | null)?.request_ids;
    return { kind: "request_conflict", requestIds: Array.isArray(ids) ? ids.filter((i): i is string => typeof i === "string") : [] };
  }
  if (status === 409 && error === "revision_changed") {
    const revision = (body as { revision?: unknown } | null)?.revision;
    return { kind: "revision_changed", revision: typeof revision === "number" ? revision : 0 };
  }
  if (status === 409) {
    const manifestId = (body as { manifest_id?: unknown } | null)?.manifest_id;
    return { kind: "delivery_changed", manifestId: typeof manifestId === "string" ? manifestId : null };
  }
  if (status === 403 && error === "access_changed") return { kind: "access_changed" };
  if (status === 413) return { kind: "too_large" };
  if (status === 422) return { kind: "unknown", status: 422 };
  return { kind: "refused", status };
}

/** The page reads the volume again after the refusal: another person's request, or the unit's fetch, brought it about. */
const rereads = (r: QueueRefusal) => r.kind === "decision_sent" || r.kind === "awaiting_retake";

export function createDecisionQueue(deps: DecisionQueueDeps): DecisionQueue {
  const windowMs = deps.windowMs ?? BATCH_WINDOW_MS;
  let waiting = new Map<number, DecisionEntry>();
  let sending: Map<number, DecisionEntry> | null = null;
  const savedOf = new Map<number, SavedEntry>();
  const bases = new Map<number, OpeningState>();
  // The revision batches are sent with. It moves only when a read is
  // applied (`readApplied`), or to the revision a save of the queue's
  // own wrote.
  let revision: number | null = deps.revision ?? null;
  // The newest revision the server or a loader reported; never falls.
  let reported: number | null = revision;
  const higher = (a: number | null, b: number) => (a === null || b > a ? b : a);
  // Sending stops until a read at least as fresh as `reported` has been
  // applied: after a conflict, a replay, or an opening dropped while out.
  let needRead = false;
  // The work that has had its one conflict (`r:` openings, `q:` requests):
  // a second conflict on it is final. It keeps that until it saves, is
  // refused, or a read drops it; a failed send or a Retry changes nothing.
  const conflicted = new Set<string>();
  const opKey = (op: RequestOp) => `q:${op.kind === "add" ? op.request.id : op.id}`;
  const entryKey = (e: DecisionEntry) => `r:${e.captuaRecordId}`;
  /** Openings refused for good: their waiting edits go too, so none is sent later. */
  const refuseOpenings = (entries: DecisionEntry[], r: QueueRefusal) => {
    for (const e of entries) {
      waiting.delete(e.captuaRecordId);
      conflicted.delete(entryKey(e));
    }
    if (entries.length > 0) for (const l of listeners) l.onRefused?.(entries, r);
  };
  const refuseOps = (ops: RequestOp[], r: QueueRefusal, error: string | null) => {
    for (const op of ops) conflicted.delete(opKey(op));
    if (ops.length > 0) for (const l of listeners) l.onRequestsRefused?.(ops, r, error);
  };
  // Openings waiting for a fresh read after a final conflict.
  const frozen = new Set<number>();
  // Openings of the batch out that a fresh read found changed by someone else.
  const droppedInFlight = new Set<number>();
  let inFlight = false;
  // Those waiting for the batch in flight to be answered (`settle`).
  let idleWaiters: Array<() => void> = [];
  const wakeIdle = () => {
    const w = idleWaiters;
    idleWaiters = [];
    for (const r of w) r();
  };
  let failed = false;
  let stopped = false;
  let refusal: QueueRefusal | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const abort = new AbortController();
  const listeners = new Set<QueueListener>();
  if (deps.onChange || deps.onSaved || deps.onRefused || deps.onRequestsSaved || deps.onRequestsRefused) {
    listeners.add({
      onChange: deps.onChange,
      onSaved: deps.onSaved,
      onRefused: deps.onRefused,
      onRequestsSaved: deps.onRequestsSaved,
      onRequestsRefused: deps.onRequestsRefused,
    });
  }
  // Request changes, by request id: waiting, and out with the batch in flight.
  let waitingOps = new Map<string, RequestOp>();
  let sendingOps: Map<string, RequestOp> | null = null;
  const nothingWaiting = () => waiting.size === 0 && waitingOps.size === 0;
  const putBack = (entries: Iterable<DecisionEntry>, ops: Map<string, RequestOp>) => {
    for (const e of entries) if (!waiting.has(e.captuaRecordId)) waiting.set(e.captuaRecordId, e);
    for (const [id, op] of ops) if (!waitingOps.has(id)) waitingOps.set(id, op);
  };

  const status = (): QueueStatus => {
    if (inFlight) return "saving";
    if (failed) return "error";
    return nothingWaiting() ? "saved" : "unsaved";
  };
  const requestPending = () =>
    [...waitingOps.values(), ...(sendingOps?.values() ?? [])].some((op) => op.kind === "add");
  const snapshot = (): QueueSnapshot => ({ status: status(), refusal, stopped, requestPending: requestPending() });
  const emit = () => {
    if (disposed) return;
    const snap = snapshot();
    for (const l of listeners) l.onChange?.(snap);
  };
  /** A revision was reported that no applied read has reached. */
  const unread = () => reported !== null && (revision === null || reported > revision);
  /** Sending stops until a fresh read is applied, and the page is asked for one. */
  const stopForRead = () => {
    needRead = true;
    for (const l of listeners) l.onReread?.();
  };

  const schedule = () => {
    if (disposed || timer !== null || inFlight || failed || stopped || needRead || nothingWaiting()) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, windowMs);
  };

  /** One attempt: the body, under a deadline. */
  async function post(body: DecisionsBody): Promise<QueueAnswer> {
    const attempt = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => {
        attempt.abort();
        reject(new Error("timeout"));
      }, deps.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS);
    });
    try {
      return await Promise.race([deps.send(body, attempt.signal), timedOut]);
    } finally {
      if (deadline !== null) clearTimeout(deadline);
    }
  }

  async function flush(): Promise<void> {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (disposed || inFlight || stopped || needRead || nothingWaiting()) return;
    const batch = waiting;
    waiting = new Map();
    sending = batch;
    const ops = waitingOps;
    waitingOps = new Map();
    sendingOps = ops;
    const adds = [...ops.values()].flatMap((op) => (op.kind === "add" ? [op.request] : []));
    const clears = [...ops.values()].flatMap((op) => (op.kind === "clear" ? [op.id] : []));
    const batchRevision = revision;
    inFlight = true;
    failed = false;
    emit();

    // What the last attempt sent, kept to decode a refusal's indexed causes.
    let entries: DecisionEntry[] = [];
    let final: { answer: QueueAnswer; refusal: QueueRefusal | null } | null = null;
    const result = await withBoundedRetry(
      async () => {
        if (disposed) return { ok: false, error: "aborted" };
        entries = [...batch.values()].filter((e) => !droppedInFlight.has(e.captuaRecordId));
        if (entries.length === 0 && ops.size === 0) return { ok: true };
        const answer = await post({
          manifestId: deps.manifestId,
          records: entries,
          ...(batchRevision !== null ? { expectedRevision: batchRevision } : {}),
          ...(adds.length > 0 ? { requests: adds } : {}),
          ...(clears.length > 0 ? { clearRequests: clears } : {}),
        });
        if (answer.status === 200) {
          final = { answer, refusal: null };
          return { ok: true };
        }
        const r = refusalOf(answer);
        if (r === null) return { ok: false, error: `HTTP ${answer.status}` };
        final = { answer, refusal: r };
        return { ok: true };
      },
      { ...deps.retry, signal: abort.signal },
    );
    inFlight = false;
    sending = null;
    sendingOps = null;
    // The batch's one record of the openings a fresh read dropped while it
    // was out: nothing below puts them back, refuses or reports them.
    const dropped = new Set(droppedInFlight);
    droppedInFlight.clear();
    const live = [...batch.values()].filter((e) => !dropped.has(e.captuaRecordId));
    wakeIdle();
    if (disposed) return;

    const settled = final as { answer: QueueAnswer; refusal: QueueRefusal | null } | null;
    const body = settled?.answer.body as { revision?: unknown; decisionsId?: unknown; replayed?: unknown } | null | undefined;
    const answered = typeof body?.revision === "number" ? body.revision : null;

    if (!result.ok) {
      // Retries ran out: what is left goes back under anything newer.
      putBack(live, ops);
      failed = live.length > 0 || ops.size > 0;
    } else if (settled === null) {
      // Every entry was dropped and nothing else was in the batch.
    } else if (settled.refusal === null) {
      if (answered !== null) reported = higher(reported, answered);
      const replayed = body?.replayed === true;
      // A save's own revision is the reviewer's state; a replay wrote nothing.
      if (answered !== null && !replayed) revision = higher(revision, answered);
      const id = typeof body?.decisionsId === "string" ? body.decisionsId : null;
      const at = Date.now();
      // The stop is set before any listener hears of the answer, so none can send first.
      const stop = replayed || (dropped.size > 0 && unread());
      if (stop) needRead = true;
      const savedEntries = entries.filter((e) => !dropped.has(e.captuaRecordId));
      for (const e of savedEntries) conflicted.delete(entryKey(e));
      for (const op of ops.values()) conflicted.delete(opKey(op));
      for (const e of savedEntries) savedOf.set(e.captuaRecordId, { entry: e, revision: replayed ? null : answered, savedAt: at });
      // With no viewer attached, the queue moves the bases on, as the viewer does.
      if (listeners.size === 0) for (const e of savedEntries) advanceBase(bases, e, waiting.has(e.captuaRecordId));
      if (savedEntries.length > 0) for (const l of listeners) l.onSaved?.(savedEntries, id, replayed ? null : answered);
      if (ops.size > 0) for (const l of listeners) l.onRequestsSaved?.([...ops.values()], settled.answer.body);
      for (const l of listeners) l.onAnswer?.(settled.answer.body);
      if (stop) stopForRead();
    } else {
      const r = settled.refusal;
      if (r.kind === "revision_changed") reported = higher(reported, r.revision);
      const error = errorOf(settled.answer.body);
      if (r.kind === "delivery_changed" || r.kind === "run_started") {
        // The whole delivery: the queue stops and says so, whatever is left.
        refusal = r;
        stopped = true;
        // Every opening of the batch, those a read dropped included: their
        // newer waiting edits can no longer be saved, and are rolled back.
        const strandedEdits = [...dropped].flatMap((id) => {
          const e = waiting.get(id);
          return e ? [e] : [];
        });
        refuseOpenings([...live, ...strandedEdits], r);
        refuseOps([...ops.values()], r, error);
      } else if (r.kind === "revision_changed") {
        // Work on its first conflict is held for the read and sent once
        // more on its revision; work on its second is refused for good, and
        // its openings take no change until a fresh read is applied.
        const final = live.filter((e) => conflicted.has(entryKey(e)));
        const finalOps = [...ops.values()].filter((op) => conflicted.has(opKey(op)));
        const again = live.filter((e) => !conflicted.has(entryKey(e)));
        const againOps = new Map([...ops].filter(([, op]) => !conflicted.has(opKey(op))));
        for (const e of again) conflicted.add(entryKey(e));
        for (const op of againOps.values()) conflicted.add(opKey(op));
        if (final.length > 0 || finalOps.length > 0) {
          refusal = r;
          for (const e of final) frozen.add(e.captuaRecordId);
          refuseOpenings(final, r);
          refuseOps(finalOps, r, error);
        }
        putBack(again, againOps);
        stopForRead();
      } else if (r.kind === "request_conflict") {
        // The requests named are handed back; the rest is sent again.
        refusal = r;
        const named = new Set(r.requestIds);
        const opId = (op: RequestOp) => (op.kind === "add" ? op.request.id : op.id);
        const all = [...ops.values()];
        const bad = all.some((op) => named.has(opId(op))) ? all.filter((op) => named.has(opId(op))) : all;
        putBack(live, new Map([...ops].filter(([, op]) => !bad.includes(op))));
        refuseOps(bad, r, "request_id_conflict");
      } else if (live.length === 0 && ops.size === 0) {
        // Nothing of the batch is left for an entry's refusal to be about;
        // only the read it calls for is still wanted.
        if (rereads(r)) for (const l of listeners) l.onReread?.();
      } else {
        // Only the openings the refusal names were refused; the rest goes
        // back to waiting, under any newer change. The refused openings go
        // back to their saved state, so a newer change to them goes too.
        refusal = r;
        const causes = causesOf(settled.answer, entries);
        const refused = causes === null ? live : live.filter((e) => causes.has(e.captuaRecordId));
        if (causes !== null) putBack(live.filter((e) => !causes.has(e.captuaRecordId)), new Map());
        refuseOpenings(refused, r);
        // A refusal that names openings was not caused by the requests: they
        // are sent again. Any other refusal refuses them with the batch.
        if (ops.size > 0) {
          if (causes !== null) putBack([], ops);
          else refuseOps([...ops.values()], r, error);
        }
        // The page reads the volume again, which shows the decision as fetched.
        if (rereads(r)) for (const l of listeners) l.onReread?.();
      }
      if (dropped.size > 0 && unread() && !needRead && !stopped) stopForRead();
    }
    emit();
    schedule();
  }

  async function retry(): Promise<void> {
    if (stopped || disposed) return;
    failed = false;
    // With nothing to send, the status leaves `error` here.
    if (nothingWaiting()) emit();
    await flush();
  }

  /**
   * Waits until nothing is waiting or out: a batch in flight is awaited,
   * then whatever waits is sent at once, a failed batch tried again,
   * until the queue is saved, stopped, failed again or waiting for a
   * fresh read. Each pass sends one batch or waits for one, and the
   * passes are bounded.
   */
  async function settleQueue(): Promise<void> {
    // A batch that had already failed is tried again once; one that fails
    // while this waits ends the wait, with the queue in its failed state.
    let mayRetry = failed;
    for (let pass = 0; pass < 50; pass++) {
      if (disposed || stopped) return;
      if (inFlight) {
        await new Promise<void>((resolve) => idleWaiters.push(resolve));
        continue;
      }
      if (failed) {
        if (!mayRetry) return;
        mayRetry = false;
        await retry();
        continue;
      }
      if (needRead || nothingWaiting()) return;
      await flush();
    }
  }

  return {
    manifestId: deps.manifestId,
    enqueue(input) {
      if (stopped || disposed) return;
      const list = (Array.isArray(input) ? input : [input]).filter((e) => !frozen.has(e.captuaRecordId));
      if (list.length === 0) return;
      for (const entry of list) waiting.set(entry.captuaRecordId, entry);
      emit();
      schedule();
    },
    enqueueRequest(op) {
      if (stopped || disposed) return;
      const id = op.kind === "add" ? op.request.id : op.id;
      // Removing a request not yet sent takes it out of the queue, with its
      // conflict allowance; nothing reaches the route.
      if (op.kind === "clear" && waitingOps.get(id)?.kind === "add") {
        waitingOps.delete(id);
        conflicted.delete(`q:${id}`);
      }
      else waitingOps.set(id, op);
      emit();
      schedule();
    },
    flush,
    retry,
    settle: settleQueue,
    snapshot,
    knownRevision: () => (revision === null ? reported : reported === null ? revision : Math.max(revision, reported)),
    knowRevision: (n) => {
      reported = higher(reported, n);
    },
    accepts: (id) => !frozen.has(id),
    readApplied(readRevision, drop) {
      if (readRevision !== undefined) revision = higher(revision, readRevision);
      frozen.clear();
      for (const id of drop ?? []) {
        waiting.delete(id);
        conflicted.delete(`r:${id}`);
        if (sending?.has(id)) droppedInFlight.add(id);
      }
      emit();
      // Sending goes on at once only when this read releases a stop; a
      // failed queue stays in `error` until Retry.
      if (needRead && !unread()) {
        needRead = false;
        void flush();
      } else schedule();
    },
    saved() {
      return [...savedOf.values()];
    },
    outstanding() {
      const all = new Map([...(sending ?? [])].filter(([id]) => !droppedInFlight.has(id)));
      for (const [id, e] of waiting) all.set(id, e);
      return [...all.values()];
    },
    bases,
    holdForRead(readRevision) {
      if (reported !== null && readRevision < reported) needRead = true;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    clearRefusal() {
      // A final conflict's refusal stays while its openings wait for a fresh read.
      if (stopped || refusal === null || frozen.size > 0) return;
      refusal = null;
      emit();
    },
    dispose() {
      disposed = true;
      wakeIdle();
      if (timer !== null) clearTimeout(timer);
      timer = null;
      abort.abort();
      listeners.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// One queue per volume
// ---------------------------------------------------------------------------

const registry = new Map<string, DecisionQueue>();

/**
 * The volume's queue for a delivery: the one already serving it, or a
 * new one, disposing a queue left from an earlier delivery.
 */
export function queueFor(
  volumeId: string,
  manifestId: string,
  make: () => DecisionQueue,
): DecisionQueue {
  const existing = registry.get(volumeId);
  if (existing && existing.manifestId === manifestId) return existing;
  existing?.dispose();
  const queue = make();
  registry.set(volumeId, queue);
  return queue;
}

/** Disposes and forgets every queue; for tests. */
export function resetDecisionQueues(): void {
  for (const q of registry.values()) q.dispose();
  registry.clear();
}

export interface AttachOptions {
  volumeId: string;
  manifestId: string;
  /** The set's revision the attaching page read. */
  revision?: number;
  send: DecisionQueueDeps["send"];
  listener: QueueListener;
  /** Queue settings other than the sender, for tests. */
  windowMs?: number;
  retry?: DecisionQueueDeps["retry"];
}

/**
 * What a mounted viewer does with its volume's queue: take it, listen,
 * and on detach stop listening and send what is left.
 */
export function attachDecisionQueue(options: AttachOptions): { queue: DecisionQueue; detach: () => void } {
  const queue = queueFor(options.volumeId, options.manifestId, () =>
    createDecisionQueue({
      manifestId: options.manifestId,
      revision: options.revision,
      send: options.send,
      windowMs: options.windowMs,
      retry: options.retry,
    }),
  );
  if (options.revision !== undefined) {
    queue.knowRevision(options.revision);
    queue.holdForRead(options.revision);
  }
  queue.clearRefusal();
  const unsubscribe = queue.subscribe(options.listener);
  options.listener.onAttach?.(queue.outstanding(), queue.saved());
  options.listener.onChange?.(queue.snapshot());
  return {
    queue,
    detach: () => {
      unsubscribe();
      void queue.settle();
    },
  };
}

/**
 * The route each volume's queue posts to, read when a batch is sent, so
 * a queue kept for the life of the page follows the review as the
 * viewer last read it (`setDecisionRoute`).
 */
const routeOf = new Map<string, "decisions" | "drafts">();

/** Sets the route a volume's queue posts to; the viewer calls it with what its read says. */
export function setDecisionRoute(volumeId: string, route: "decisions" | "drafts"): void {
  routeOf.set(volumeId, route);
}

/**
 * Posts a decisions body to the route, as JSON: the decisions route, or,
 * while a review holds the delivery and the reader is its doer, the
 * drafts route, which takes the same body and answers no revision.
 */
export function postDecisions(volumeId: string) {
  return async (body: DecisionsBody, signal?: AbortSignal): Promise<QueueAnswer> => {
    const route = routeOf.get(volumeId) ?? "decisions";
    const res = await fetch(`/admin/capture/volumes/${encodeURIComponent(volumeId)}/${route}`, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body),
    });
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
  };
}

export interface UseDecisionQueueOptions {
  volumeId: string;
  manifestId: string;
  onSaved?: QueueListener["onSaved"];
  onRefused?: QueueListener["onRefused"];
  onAttach?: QueueListener["onAttach"];
  onReread?: QueueListener["onReread"];
  onRequestsSaved?: QueueListener["onRequestsSaved"];
  onRequestsRefused?: QueueListener["onRequestsRefused"];
  onAnswer?: QueueListener["onAnswer"];
  /** The set's revision the page read. */
  revision?: number;
  /** A sender other than `fetch`, for tests. */
  send?: DecisionQueueDeps["send"];
}

export function useDecisionQueue(options: UseDecisionQueueOptions) {
  const pick = () => ({
    onSaved: options.onSaved,
    onRefused: options.onRefused,
    onAttach: options.onAttach,
    onReread: options.onReread,
    onRequestsSaved: options.onRequestsSaved,
    onRequestsRefused: options.onRequestsRefused,
    onAnswer: options.onAnswer,
  });
  const callbacks = useRef(pick());
  callbacks.current = pick();
  const [snap, setSnap] = useState<QueueSnapshot>({ status: "saved", refusal: null, stopped: false });
  const queueRef = useRef<DecisionQueue | null>(null);
  const { volumeId, manifestId, send } = options;
  const revisionRef = useRef(options.revision);
  revisionRef.current = options.revision;
  // A fresh read of the volume brings its revision to the queue.
  useEffect(() => {
    if (options.revision !== undefined) queueRef.current?.knowRevision(options.revision);
  }, [options.revision]);

  // Taken in an effect, so a server render never touches the registry
  // and a development double mount attaches again to the same queue.
  useEffect(() => {
    // The attach handover is passed on once the queue is in place, so the
    // viewer can already ask the queue about it.
    let handover: [DecisionEntry[], SavedEntry[]] | null = null;
    const { queue, detach } = attachDecisionQueue({
      volumeId,
      manifestId,
      send: send ?? postDecisions(volumeId),
      listener: {
        onChange: setSnap,
        onSaved: (entries, id, revision) => callbacks.current.onSaved?.(entries, id, revision),
        onRefused: (entries, r) => callbacks.current.onRefused?.(entries, r),
        onAttach: (entries, saved) => {
          handover = [entries, saved];
        },
        onReread: () => callbacks.current.onReread?.(),
        onRequestsSaved: (ops, answer) => callbacks.current.onRequestsSaved?.(ops, answer),
        onRequestsRefused: (ops, r, error) => callbacks.current.onRequestsRefused?.(ops, r, error),
        onAnswer: (body) => callbacks.current.onAnswer?.(body),
      },
      revision: revisionRef.current,
    });
    queueRef.current = queue;
    if (handover) callbacks.current.onAttach?.(handover[0], handover[1]);
    return () => {
      queueRef.current = null;
      detach();
    };
  }, [volumeId, manifestId, send]);

  const enqueue = useCallback((entries: DecisionEntry | DecisionEntry[]) => queueRef.current?.enqueue(entries), []);
  const enqueueRequest = useCallback((op: RequestOp) => queueRef.current?.enqueueRequest(op), []);
  const retry = useCallback(async () => {
    await queueRef.current?.retry();
  }, []);
  const outstanding = useCallback(() => queueRef.current?.outstanding() ?? [], []);
  const saved = useCallback(() => queueRef.current?.saved() ?? [], []);
  const knownRevision = useCallback(() => queueRef.current?.knownRevision() ?? null, []);
  const bases = useCallback(() => queueRef.current?.bases ?? new Map<number, OpeningState>(), []);
  const accepts = useCallback((id: number) => queueRef.current?.accepts(id) ?? true, []);
  const readApplied = useCallback(
    (revision?: number, drop?: Iterable<number>) => queueRef.current?.readApplied(revision, drop),
    [],
  );
  const settle = useCallback(async () => {
    await queueRef.current?.settle();
  }, []);
  const isSaved = useCallback(() => (queueRef.current?.snapshot().status ?? "saved") === "saved", []);
  return { ...snap, enqueue, enqueueRequest, isSaved, retry, settle, outstanding, saved, knownRevision, bases, accepts, readApplied };
}

// @version v0.12.0
