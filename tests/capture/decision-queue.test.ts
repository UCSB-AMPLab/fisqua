/**
 * Tests — the capture QC viewer's decision queue
 *
 * This suite drives `createDecisionQueue` (`use-decision-queue.ts`) with
 * a stand-in sender and fake timers, and pins how the viewer's changes
 * reach the decisions route:
 *
 *   - batching: changes made within 500 ms go in one request, with the
 *     delivery's id as `manifestId`, and an opening changed twice is
 *     sent once, as last left; changes made while a request is out go
 *     in the next one;
 *   - retry: a network failure, a 5xx or a 429 is tried again with
 *     bounded backoff; when the tries run out the status is `error`,
 *     nothing more is sent on its own, and `retry` sends the entries
 *     again under any newer change;
 *   - each refusal: 409 `delivery_changed` and 409 `run_started` stop
 *     the queue, and nothing more is sent; 413 and 422 hand the entries
 *     back to be put back as last saved and leave the queue working;
 *     any other refusal does the same; 409 `decision_sent` does too, and
 *     also asks the page to read the volume again; a refusal that names
 *     its openings (record ids, captures, `records.<i>` paths) hands
 *     back only those and sends the rest of the batch again, and one
 *     that names none of the batch, or cuts its list short, hands back
 *     all of it;
 *   - the status the save indicator shows at each step;
 *   - a replayed answer: its revision is taken, the page is asked to
 *     read the volume again, and nothing more is sent until that read is
 *     applied; the viewer's reconciliation (`conflictedOpenings`) finds
 *     the change another reviewer overtook, and only the rest is sent;
 *   - a retry after a fresh read: an attempt that timed out is sent again
 *     on the revision its batch was built against, without the openings
 *     the read found changed by someone else;
 *   - openings a fresh read dropped while their batch was out: no path
 *     sends them again (a partial refusal included), `outstanding` leaves
 *     them out at once and keeps a newer change, a wholly dropped batch
 *     ends as a success that leaves `error`, and the next batch keeps its
 *     own conflict retry;
 *   - a save that never answers: each attempt is aborted at its
 *     deadline, the changes are kept, the status is `error`, and
 *     `settle` ends;
 *   - final refusals take the refused openings' newer waiting edits with
 *     them; the conflict allowance is per opening and survives a failed
 *     send, a Retry and a request id refusal; a read that releases no
 *     stop leaves a failed queue in `error`; an entry's refusal is not
 *     reported when nothing of its batch is left;
 *   - a delivery-wide refusal rolls back edits of every opening of its
 *     batch, a dropped one included; a cancelled request loses its
 *     conflict allowance; the stop for a read is set before listeners
 *     hear the answer;
 *   - `request_id_conflict`: the conflicting request is handed back, the
 *     rest of the batch is sent again, and the queue does not stop;
 *   - the revision: each request carries the set's revision the queue
 *     last knew, adopted from every 200 answer; a `revision_changed`
 *     refusal asks the page to read the volume again, holds the batch
 *     until that read is applied, drops the entries for openings another
 *     reviewer changed, and sends the rest once more on the read's revision, and a second refusal is shown, not
 *     retried, asks for a fresh read, and freezes its openings until
 *     that read is applied, even for a viewer that attaches later with
 *     an older snapshot; the revision the queue knows never falls, and
 *     a save answered after a newer read gives way to the read's state;
 *   - leaving the viewer: detaching sends what is waiting at once,
 *     without waiting for the window, and tries a failed batch again;
 *   - a disposed queue: a request answering late sends nothing more,
 *     and a backoff between retries is cut short;
 *   - one queue per volume: a viewer opened again takes the same queue,
 *     so an earlier mount's late write goes first and the new one's
 *     last, and is handed the entries still on their way and told
 *     when they are saved, and what was saved before it attached; a new delivery disposes the old queue;
 *   - a refused batch dropping the newer changes to the same openings
 *     still waiting, so nothing is saved that the screen put back;
 *   - React's development double mount (attach, detach, attach again)
 *     leaving a queue that still sends. The suite has no DOM renderer,
 *     so the double mount is driven through `attachDecisionQueue`, the
 *     function the hook's effect runs;
 *   - missing-opening requests: a request pressed twice goes once under
 *     its id and stays pending until saved, a retry keeps the id, a
 *     removal waiting goes out when Send settles the queue, a request
 *     removed before it was sent sends nothing, and a refused request is
 *     handed back with the refusal's error.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  attachDecisionQueue,
  BATCH_WINDOW_MS,
  createDecisionQueue,
  queueFor,
  refusalOf,
  resetDecisionQueues,
  type QueueAnswer,
  type QueueSnapshot,
} from "../../app/lib/capture/use-decision-queue";
import {
  afterSaved,
  conflictedOpenings,
  overlayEntries,
  reconcile,
  saveOvertaken,
  staleRead,
  type DecisionEntry,
  type OpeningState,
} from "../../app/lib/capture/viewer";

const approve = (id: number): DecisionEntry => ({ captuaRecordId: id, decision: "approved", rotations: [] });
const reject = (id: number): DecisionEntry => ({ captuaRecordId: id, decision: "rejected", reason: "glare", rotations: [] });

type Body = { manifestId: string; records: DecisionEntry[]; expectedRevision?: number };

function harness(answers: Array<QueueAnswer | Error>) {
  const sent: Body[] = [];
  const snapshots: QueueSnapshot[] = [];
  const saved: DecisionEntry[][] = [];
  const refused: Array<{ entries: DecisionEntry[]; kind: string }> = [];
  const queue = createDecisionQueue({
    manifestId: "delivery-1",
    send: async (body) => {
      sent.push(JSON.parse(JSON.stringify(body)));
      const next = answers.shift() ?? { status: 200, body: { decisionsId: "d-x" } };
      if (next instanceof Error) throw next;
      return next;
    },
    onChange: (s) => snapshots.push(s),
    onSaved: (entries) => saved.push(entries),
    onRefused: (entries, r) => refused.push({ entries, kind: r.kind }),
    retry: { maxAttempts: 3, baseMs: 100 },
  });
  return { queue, sent, snapshots, saved, refused };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetDecisionQueues();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("batching", () => {
  it("sends the changes of one window in one request, each opening as last left", async () => {
    const h = harness([]);
    h.queue.enqueue(approve(1));
    expect(h.queue.snapshot().status).toBe("unsaved");
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS - 100);
    h.queue.enqueue([approve(2), reject(1)]);
    expect(h.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].manifestId).toBe("delivery-1");
    expect(h.sent[0].records).toEqual([reject(1), approve(2)]);
    expect(h.saved).toEqual([[reject(1), approve(2)]]);
    expect(h.queue.snapshot().status).toBe("saved");
  });

  it("holds changes made while a request is out for the next one", async () => {
    let release: (a: QueueAnswer) => void = () => {};
    const sent: Body[] = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      send: (body) => {
        sent.push(JSON.parse(JSON.stringify(body)));
        return new Promise<QueueAnswer>((resolve) => {
          release = resolve;
        });
      },
    });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(queue.snapshot().status).toBe("saving");
    queue.enqueue(approve(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 2);
    expect(sent).toHaveLength(1);
    release({ status: 200, body: { decisionsId: "d-1" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.snapshot().status).toBe("unsaved");
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(sent).toHaveLength(2);
    expect(sent[1].records).toEqual([approve(2)]);
    release({ status: 200, body: { decisionsId: "d-2" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.snapshot().status).toBe("saved");
  });
});

describe("retry", () => {
  it("tries a failed request again with backoff", async () => {
    const h = harness([new Error("network"), { status: 503, body: null }, { status: 200, body: { decisionsId: "d-1" } }]);
    h.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.sent).toHaveLength(3);
    expect(h.saved).toHaveLength(1);
    expect(h.queue.snapshot().status).toBe("saved");
  });

  it("stops at the bound, shows the error, and sends again on retry", async () => {
    const h = harness([
      { status: 500, body: null },
      { status: 429, body: null },
      new Error("network"),
      { status: 200, body: { decisionsId: "d-1" } },
    ]);
    h.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 100 + 200);
    expect(h.sent).toHaveLength(3);
    expect(h.queue.snapshot().status).toBe("error");
    h.queue.enqueue(reject(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(h.sent).toHaveLength(3);
    await h.queue.retry();
    expect(h.sent).toHaveLength(4);
    expect(h.sent[3].records.map((r) => r.captuaRecordId).sort()).toEqual([1, 2]);
    expect(h.queue.snapshot().status).toBe("saved");
  });

  it("keeps a newer change over the failed one when it puts the batch back", async () => {
    const h = harness([new Error("a"), new Error("b"), new Error("c")]);
    h.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 50);
    h.queue.enqueue(reject(1));
    await vi.advanceTimersByTimeAsync(400);
    expect(h.queue.snapshot().status).toBe("error");
    await h.queue.retry();
    expect(h.sent[3].records).toEqual([reject(1)]);
  });
});

describe("refusals", () => {
  it("stops on a new handover, and sends nothing more", async () => {
    const h = harness([{ status: 409, body: { error: "delivery_changed", manifest_id: "delivery-2" } }]);
    h.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent).toHaveLength(1);
    const snap = h.queue.snapshot();
    expect(snap.stopped).toBe(true);
    expect(snap.refusal).toEqual({ kind: "delivery_changed", manifestId: "delivery-2" });
    h.queue.enqueue(approve(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 2);
    await h.queue.retry();
    expect(h.sent).toHaveLength(1);
  });

  it("stops once a run has started", async () => {
    const h = harness([{ status: 409, body: { error: "run_started", volume_id: "v-1" } }]);
    h.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.queue.snapshot()).toMatchObject({ stopped: true, refusal: { kind: "run_started" } });
    expect(h.refused).toEqual([{ entries: [approve(1)], kind: "run_started" }]);
    h.queue.enqueue(approve(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 2);
    expect(h.sent).toHaveLength(1);
  });

  it("hands back a batch refused with 422 or 413, without retrying, and keeps working", async () => {
    const h = harness([
      { status: 422, body: { error: "unknown_records", captua_record_ids: [9] } },
      { status: 413, body: { error: "decisions_too_large" } },
      { status: 200, body: { decisionsId: "d-1" } },
    ]);
    h.queue.enqueue(approve(9));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent).toHaveLength(1);
    expect(h.refused).toEqual([{ entries: [approve(9)], kind: "unknown" }]);
    expect(h.queue.snapshot()).toMatchObject({ status: "saved", stopped: false, refusal: { kind: "unknown" } });

    h.queue.enqueue(reject(3));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent).toHaveLength(2);
    expect(h.refused[1]).toEqual({ entries: [reject(3)], kind: "too_large" });

    h.queue.enqueue(approve(4));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent).toHaveLength(3);
    expect(h.saved).toEqual([[approve(4)]]);
  });

  it("hands back a clear refused because the unit has the decision, and asks for a fresh read", async () => {
    const clear: DecisionEntry = { captuaRecordId: 7, decision: null, rotations: [] };
    const h = harness([
      { status: 409, body: { error: "decision_sent", captua_record_ids: [7] } },
      { status: 200, body: { decisionsId: "d-1" } },
    ]);
    let rereads = 0;
    h.queue.subscribe({ onReread: () => (rereads += 1) });
    h.queue.enqueue([clear, approve(8)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent[0].records).toEqual([clear, approve(8)]);
    // Only the clear is handed back to be put back as last saved; never retried.
    expect(h.refused).toEqual([{ entries: [clear], kind: "decision_sent" }]);
    expect(rereads).toBe(1);
    expect(h.queue.snapshot()).toMatchObject({ stopped: false, refusal: { kind: "decision_sent", captuaRecordIds: [7] } });
    // The approval the refusal did not name is sent again on its own.
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].records).toEqual([approve(8)]);
    expect(h.saved).toEqual([[approve(8)]]);
    // The queue keeps working.
    h.queue.enqueue(approve(9));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.saved).toEqual([[approve(8)], [approve(9)]]);
  });

  it("hands back the openings whose new image is still to come, says which is the first, and asks for a fresh read", async () => {
    const h = harness([
      { status: 409, body: { error: "awaiting_retake", captua_record_ids: [9, 7], opening: 2, clearing: false } },
      { status: 200, body: { decisionsId: "d-1" } },
    ]);
    let rereads = 0;
    h.queue.subscribe({ onReread: () => (rereads += 1) });
    h.queue.enqueue([approve(7), approve(8), approve(9)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.refused).toEqual([{ entries: [approve(7), approve(9)], kind: "awaiting_retake" }]);
    expect(rereads).toBe(1);
    expect(h.queue.snapshot()).toMatchObject({ stopped: false, refusal: { kind: "awaiting_retake", opening: 2, clearing: false } });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.saved).toEqual([[approve(8)]]);
  });

  it("hands back only the openings a refusal names, and sends the rest again", async () => {
    const h = harness([
      { status: 400, body: { error: "invalid_request", detail: "records.1.side" } },
      { status: 200, body: { decisionsId: "d-1" } },
      { status: 422, body: { error: "unknown_captures", captures: [{ captua_record_id: 5, capture_id: "c", role: "left" }] } },
      { status: 200, body: { decisionsId: "d-2" } },
    ]);
    h.queue.enqueue([approve(1), reject(2), approve(3)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.refused).toEqual([{ entries: [reject(2)], kind: "refused" }]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent[1].records).toEqual([approve(1), approve(3)]);
    h.queue.enqueue([approve(5), approve(6)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.refused[1]).toEqual({ entries: [approve(5)], kind: "unknown" });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent[3].records).toEqual([approve(6)]);
    expect(h.saved).toEqual([[approve(1), approve(3)], [approve(6)]]);
  });

  it("hands back the whole batch when a refusal names none of it, or cuts its list short", async () => {
    const h = harness([
      { status: 422, body: { error: "unknown_records", captua_record_ids: [1], omitted: 3 } },
      { status: 403, body: null },
    ]);
    h.queue.enqueue([approve(1), approve(2)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.refused[0].entries).toEqual([approve(1), approve(2)]);
    h.queue.enqueue([approve(3), approve(4)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.refused[1].entries).toEqual([approve(3), approve(4)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent).toHaveLength(2);
  });

  it("names every final answer", () => {
    expect(refusalOf({ status: 409, body: { error: "decision_sent", captua_record_ids: [3, 4] } })).toEqual({
      kind: "decision_sent",
      captuaRecordIds: [3, 4],
    });
    expect(refusalOf({ status: 500, body: null })).toBeNull();
    expect(refusalOf({ status: 429, body: null })).toBeNull();
    expect(refusalOf({ status: 409, body: { error: "no_capture_delivery" } })).toEqual({
      kind: "delivery_changed",
      manifestId: null,
    });
    expect(refusalOf({ status: 413, body: { error: "too_large" } })).toEqual({ kind: "too_large" });
    expect(refusalOf({ status: 400, body: { error: "invalid_request" } })).toEqual({ kind: "refused", status: 400 });
    expect(refusalOf({ status: 403, body: null })).toEqual({ kind: "refused", status: 403 });
    expect(refusalOf({ status: 403, body: { error: "access_changed" } })).toEqual({ kind: "access_changed" });
  });
});

/** A sender whose answers the test releases one by one. */
function gated() {
  const sent: Body[] = [];
  const pending: Array<(a: QueueAnswer | Error) => void> = [];
  const send = (body: Body) => {
    sent.push(JSON.parse(JSON.stringify(body)));
    return new Promise<QueueAnswer>((resolve, reject) => {
      pending.push((a) => (a instanceof Error ? reject(a) : resolve(a)));
    });
  };
  const release = async (a: QueueAnswer | Error = { status: 200, body: { decisionsId: "d" } }) => {
    pending.shift()!(a);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { sent, send, release };
}

describe("the revision", () => {
  it("sends the revision it last knew and takes each answer's", async () => {
    const g = gated();
    const queue = createDecisionQueue({ manifestId: "delivery-1", revision: 4, send: g.send });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent[0].expectedRevision).toBe(4);
    await g.release({ status: 200, body: { decisionsId: "d-1", revision: 5 } });
    queue.knowRevision(3);
    queue.enqueue(approve(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent[1].expectedRevision).toBe(5);
    await g.release({ status: 200, body: { decisionsId: "d-2", revision: 6 } });
    // A revision only reported (a loader's) moves nothing; an applied read does.
    queue.knowRevision(9);
    queue.enqueue(approve(3));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent[2].expectedRevision).toBe(6);
    await g.release({ status: 200, body: { decisionsId: "d-3", revision: 7 } });
    queue.readApplied(9);
    queue.enqueue(approve(4));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent[3].expectedRevision).toBe(9);
  });

  it("sends no revision when it knows none", async () => {
    const h = harness([]);
    h.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect("expectedRevision" in h.sent[0]).toBe(false);
  });

  it("reads again and resends once on the new revision when another write moved the set on", async () => {
    const g = gated();
    let rereads = 0;
    const saved: DecisionEntry[][] = [];
    const queue = createDecisionQueue({ manifestId: "delivery-1", revision: 1, send: g.send });
    queue.subscribe({ onReread: () => (rereads += 1), onSaved: (e) => saved.push(e) });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await g.release({ status: 409, body: { error: "revision_changed", revision: 2 } });
    // The page applies its fresh read; the held batch is sent.
    queue.readApplied(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(rereads).toBe(1);
    expect(g.sent).toHaveLength(2);
    expect(g.sent[1]).toEqual({ manifestId: "delivery-1", records: [approve(1)], expectedRevision: 2 });
    await g.release({ status: 200, body: { decisionsId: "d-1", revision: 3 } });
    expect(saved).toEqual([[approve(1)]]);
    expect(queue.snapshot()).toMatchObject({ status: "saved", refusal: null });
  });

  it("records each save's revision, so a read taken before the resend landed is set aside", async () => {
    const g = gated();
    let rereads = 0;
    const queue = createDecisionQueue({ manifestId: "delivery-1", revision: 1, send: g.send });
    queue.subscribe({ onReread: () => (rereads += 1) });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await g.release({ status: 409, body: { error: "revision_changed", revision: 2 } });
    // The page applies its fresh read; the held batch is sent.
    queue.readApplied(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(rereads).toBe(1);
    // The page's read is taken now, at revision 2; the resend then lands at 3.
    const readRevision = 2;
    await g.release({ status: 200, body: { decisionsId: "d-1", revision: 3 } });
    expect(queue.knownRevision()).toBe(3);
    expect(queue.saved()).toEqual([{ entry: approve(1), revision: 3, savedAt: expect.any(Number) }]);
    expect(staleRead(readRevision, queue.knownRevision())).toBe(true);
    expect(staleRead(3, queue.knownRevision())).toBe(false);
  });

  it("never lowers its revision, and keeps a save answered after a newer read off the screen", async () => {
    const g = gated();
    const saves: Array<number | null> = [];
    const queue = createDecisionQueue({ manifestId: "delivery-1", revision: 1, send: g.send });
    queue.subscribe({ onSaved: (_e, _id, revision) => saves.push(revision) });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await g.release({ status: 409, body: { error: "revision_changed", revision: 2 } });
    // The page applies its fresh read; the held batch is sent.
    queue.readApplied(2);
    await vi.advanceTimersByTimeAsync(0);
    // The resend commits the approval at 3, but its answer is late: another
    // reviewer rejects the opening at 4, and the page applies that read first.
    queue.knowRevision(4);
    await g.release({ status: 200, body: { decisionsId: "d-1", revision: 3 } });
    expect(queue.knownRevision()).toBe(4);
    expect(saves).toEqual([3]);
    expect(saveOvertaken(3, 4)).toBe(true);
    expect(saveOvertaken(5, 4)).toBe(false);
    const read = new Map<number, OpeningState>([[1, { decision: { decision: "rejected", reason: "blur", side: null, note: null, decidedBy: "Other", decidedAt: 1 }, turns: {} }]]);
    expect(afterSaved(read, [approve(1)], new Set(), { saved: 3, read: 4 }).get(1)).toBe(read.get(1));
    expect(afterSaved(read, [approve(1)], new Set(), { saved: 5, read: 4 }).get(1)!.decision?.decision).toBe("approved");
  });

  it("asks for a fresh read after a final conflict, and takes no change to its openings until it is applied", async () => {
    const g = gated();
    let rereads = 0;
    const queue = createDecisionQueue({ manifestId: "delivery-1", revision: 1, send: g.send });
    queue.subscribe({ onReread: () => (rereads += 1) });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await g.release({ status: 409, body: { error: "revision_changed", revision: 2 } });
    // The page applies its fresh read; the held batch is sent.
    queue.readApplied(2);
    await vi.advanceTimersByTimeAsync(0);
    await g.release({ status: 409, body: { error: "revision_changed", revision: 3 } });
    expect(rereads).toBe(2);
    expect(queue.snapshot().refusal).toEqual({ kind: "revision_changed", revision: 3 });
    expect(queue.accepts(1)).toBe(false);
    expect(queue.accepts(2)).toBe(true);
    // A rotation on the refused opening is not taken; another opening's change is.
    queue.enqueue({ captuaRecordId: 1, decision: "approved", rotations: [{ captureId: "c", role: "left", quarterTurns: 1 }] });
    queue.enqueue(approve(2));
    // Nothing is sent until a read at least as fresh as the conflict is applied.
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(g.sent).toHaveLength(2);
    queue.readApplied(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(g.sent).toHaveLength(3);
    expect(g.sent[2]).toEqual({ manifestId: "delivery-1", records: [approve(2)], expectedRevision: 3 });
    await g.release({ status: 200, body: { decisionsId: "d-2", revision: 4 } });
    // The opening takes changes again.
    expect(queue.accepts(1)).toBe(true);
    queue.enqueue(reject(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent[3]).toEqual({ manifestId: "delivery-1", records: [reject(1)], expectedRevision: 4 });
  });

  it("puts the newer read back on screen when an outstanding entry turns out overtaken", () => {
    const rejected: OpeningState = { decision: { decision: "rejected", reason: "blur", side: null, note: null, decidedBy: "Other", decidedAt: 1 }, turns: {} };
    // The read at 4 was installed with the outstanding approval laid over it.
    const confirmed = new Map<number, OpeningState>([[1, rejected]]);
    const shown = overlayEntries(confirmed, [approve(1)]);
    expect(shown.get(1)!.decision?.decision).toBe("approved");
    // The approval's answer arrives: saved at 3, below the read.
    const after = afterSaved(shown, [approve(1)], new Set(), { saved: 3, read: 4, confirmed });
    expect(after.get(1)).toBe(rejected);
    // A newer change still outstanding for the opening stays.
    expect(afterSaved(shown, [approve(1)], new Set([1]), { saved: 3, read: 4, confirmed }).get(1)!.decision?.decision).toBe(
      "approved",
    );
  });

  it("keeps a final conflict's refusal and frozen openings for a viewer that attaches after it", async () => {
    const g = gated();
    const first = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", revision: 1, send: g.send, listener: {} });
    first.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    first.detach();
    // The conflicts are answered with no viewer attached (the first read
    // applied as the viewer left).
    await g.release({ status: 409, body: { error: "revision_changed", revision: 2 } });
    // The page applies its fresh read; the held batch is sent.
    first.queue.readApplied(2);
    await vi.advanceTimersByTimeAsync(0);
    await g.release({ status: 409, body: { error: "revision_changed", revision: 3 } });

    // A viewer attaches with a snapshot read at 2, older than the conflict.
    const second = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", revision: 2, send: g.send, listener: {} });
    expect(second.queue.snapshot().refusal).toEqual({ kind: "revision_changed", revision: 3 });
    expect(second.queue.accepts(1)).toBe(false);
    // The viewer sees its snapshot is stale and reads again.
    expect(staleRead(2, second.queue.knownRevision())).toBe(true);
    // The fresh read at 3 is applied: the opening takes changes, and the refusal can go.
    expect(staleRead(3, second.queue.knownRevision())).toBe(false);
    second.queue.readApplied(3);
    expect(second.queue.accepts(1)).toBe(true);
    second.queue.clearRefusal();
    expect(second.queue.snapshot().refusal).toBeNull();
  });

  it("holds what a viewer opened again on an older read sends, until a read as fresh as the newest is applied", async () => {
    const g = gated();
    const first = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", revision: 4, send: g.send, listener: {} });
    // A read at 5 is applied, and the viewer is left with nothing waiting.
    first.queue.knowRevision(5);
    first.queue.readApplied(5);
    first.detach();

    // It is opened again on a read at 4, and the reviewer approves.
    const second = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", revision: 4, send: g.send, listener: {} });
    second.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(g.sent).toEqual([]);
    second.queue.readApplied(5);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent.map((b) => [b.records[0].captuaRecordId, b.expectedRevision])).toEqual([[1, 5]]);

    // A viewer opened on a read as fresh sends at once.
    await g.release({ status: 200, body: { decisionsId: "d-x", revision: 6 } });
    second.detach();
    const third = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", revision: 6, send: g.send, listener: {} });
    third.queue.enqueue(approve(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent).toHaveLength(2);
  });

  it("keeps what each waiting change was made against while no viewer is attached", async () => {
    const g = gated();
    const undecided: OpeningState = { decision: null, turns: {} };
    const first = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", revision: 1, send: g.send, listener: {} });
    first.queue.bases.set(1, undecided);
    first.queue.bases.set(2, undecided);
    first.queue.enqueue(reject(1));
    first.queue.enqueue(approve(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    first.queue.enqueue(approve(1));
    first.detach();
    // The save is answered with no viewer: 2 is done, and 1 is now against its saved rejection.
    await g.release({ status: 200, body: { decisionsId: "d-x", revision: 2 } });
    const second = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", revision: 2, send: g.send, listener: {} });
    expect([...second.queue.bases.keys()]).toEqual([1]);
    expect(second.queue.bases.get(1)).toMatchObject({ decision: { decision: "rejected", reason: "glare" } });
  });

  it("holds a conflicted batch for the fresh read, and sends only what no one else changed", async () => {
    const g = gated();
    let rereads = 0;
    const queue = createDecisionQueue({ manifestId: "delivery-1", revision: 1, send: g.send });
    queue.subscribe({ onReread: () => (rereads += 1) });
    queue.enqueue([approve(1), approve(2)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await g.release({ status: 409, body: { error: "revision_changed", revision: 2 } });
    expect(rereads).toBe(1);
    // Nothing goes until the read is applied.
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    await queue.retry();
    expect(g.sent).toHaveLength(1);
    expect(queue.snapshot().status).toBe("unsaved");
    // The read shows another reviewer changed opening 1: its entry is dropped.
    queue.readApplied(2, [1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(g.sent[1]).toEqual({ manifestId: "delivery-1", records: [approve(2)], expectedRevision: 2 });
    expect(queue.outstanding()).toEqual([approve(2)]);
  });

  it("sends a held batch on the revision of the read that released it", async () => {
    const g = gated();
    const queue = createDecisionQueue({ manifestId: "delivery-1", revision: 1, send: g.send });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await g.release({ status: 409, body: { error: "revision_changed", revision: 2 } });
    // Another write lands before the read; the read applied is at 3.
    queue.readApplied(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(g.sent[1]).toEqual({ manifestId: "delivery-1", records: [approve(1)], expectedRevision: 3 });
  });

  it("shows a second conflict instead of looping", async () => {
    const g = gated();
    const refused: string[] = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      revision: 1,
      send: g.send,
      onRefused: (_e, r) => refused.push(r.kind),
    });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await g.release({ status: 409, body: { error: "revision_changed", revision: 2 } });
    // The page applies its fresh read; the held batch is sent.
    queue.readApplied(2);
    await vi.advanceTimersByTimeAsync(0);
    await g.release({ status: 409, body: { error: "revision_changed", revision: 3 } });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(g.sent).toHaveLength(2);
    expect(refused).toEqual(["revision_changed"]);
    expect(queue.snapshot()).toMatchObject({ status: "saved", stopped: false, refusal: { kind: "revision_changed", revision: 3 } });
    // The next change waits for a read as fresh as the refusal, and goes on its revision.
    queue.enqueue(approve(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent).toHaveLength(2);
    queue.readApplied(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(g.sent[2].expectedRevision).toBe(3);
  });
});

describe("leaving the viewer", () => {
  it("sends a decision made just before leaving at once", async () => {
    const g = gated();
    const { queue, detach } = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", send: g.send, listener: {} });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(100);
    detach();
    await vi.advanceTimersByTimeAsync(0);
    expect(g.sent).toHaveLength(1);
    expect(g.sent[0].records).toEqual([approve(1)]);
  });

  it("tries a failed batch again on leaving", async () => {
    const h = harness([new Error("a"), new Error("b"), new Error("c")]);
    h.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 300);
    expect(h.queue.snapshot().status).toBe("error");
    await h.queue.settle();
    expect(h.sent).toHaveLength(4);
    expect(h.queue.snapshot().status).toBe("saved");
  });
});

describe("a disposed queue", () => {
  it("sends nothing more when a request answers after it was disposed", async () => {
    const g = gated();
    const queue = createDecisionQueue({ manifestId: "delivery-1", send: g.send });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    queue.enqueue(approve(2));
    queue.dispose();
    await g.release();
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(g.sent).toHaveLength(1);
    queue.enqueue(approve(3));
    await queue.retry();
    await queue.settle();
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(g.sent).toHaveLength(1);
  });

  it("cuts a backoff short", async () => {
    const h = harness([new Error("a"), new Error("b"), new Error("c")]);
    h.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent).toHaveLength(1);
    h.queue.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sent).toHaveLength(1);
  });
});

describe("one queue per volume", () => {
  it("gives a viewer opened again the same queue, so a late write cannot overwrite a newer one", async () => {
    const g = gated();
    const first = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", send: g.send, listener: {} });
    first.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent).toHaveLength(1);
    first.detach();

    const second = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", send: g.send, listener: {} });
    expect(second.queue).toBe(first.queue);
    second.queue.enqueue(reject(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent).toHaveLength(1);

    await g.release();
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent.map((b) => b.records[0].decision)).toEqual(["approved", "rejected"]);
    await g.release();
    expect(second.queue.snapshot().status).toBe("saved");
  });

  it("hands a viewer opened during a save the entries still on their way, then tells it they were saved", async () => {
    const g = gated();
    const first = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", send: g.send, listener: {} });
    first.queue.enqueue(reject(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    first.detach();

    const attached: DecisionEntry[][] = [];
    const saved: DecisionEntry[][] = [];
    const second = attachDecisionQueue({
      volumeId: "v-1",
      manifestId: "delivery-1",
      send: g.send,
      listener: { onAttach: (e) => attached.push(e), onSaved: (e) => saved.push(e) },
    });
    expect(attached).toEqual([[reject(1)]]);
    expect(second.queue.outstanding()).toEqual([reject(1)]);
    await g.release();
    expect(saved).toEqual([[reject(1)]]);
    expect(second.queue.outstanding()).toEqual([]);
  });

  it("hands a viewer opened after a save it did not see what was saved", async () => {
    const g = gated();
    const first = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", send: g.send, listener: {} });
    first.queue.enqueue(reject(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    first.detach();
    // The save lands between the loader's read and the new viewer attaching.
    await g.release();

    let attached: { outstanding: DecisionEntry[]; saved: DecisionEntry[] } | null = null;
    attachDecisionQueue({
      volumeId: "v-1",
      manifestId: "delivery-1",
      send: g.send,
      listener: { onAttach: (o, s) => (attached = { outstanding: o, saved: s.map((x) => x.entry) }) },
    });
    expect(attached).toEqual({ outstanding: [], saved: [reject(1)] });

    // The loader read the earlier approval; the screen shows the rejection.
    const loaded = new Map<number, OpeningState>([
      [1, { decision: { decision: "approved", reason: null, side: null, note: null, decidedBy: "R", decidedAt: 1 }, turns: {} }],
    ]);
    const shown = overlayEntries(loaded, [...attached!.saved, ...attached!.outstanding]);
    expect(shown.get(1)!.decision).toMatchObject({ decision: "rejected", reason: "glare" });
  });

  it("disposes the queue of an earlier delivery", async () => {
    const g = gated();
    const old = queueFor("v-1", "delivery-1", () => createDecisionQueue({ manifestId: "delivery-1", send: g.send }));
    const fresh = queueFor("v-1", "delivery-2", () => createDecisionQueue({ manifestId: "delivery-2", send: g.send }));
    expect(fresh).not.toBe(old);
    old.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 2);
    expect(g.sent).toHaveLength(0);
    expect(queueFor("v-1", "delivery-2", () => createDecisionQueue({ manifestId: "x", send: g.send }))).toBe(fresh);
  });
});

describe("a refused batch", () => {
  it("drops the newer changes to its openings still waiting", async () => {
    const g = gated();
    const refused: DecisionEntry[][] = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      send: g.send,
      onRefused: (entries) => refused.push(entries),
    });
    queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    queue.enqueue([reject(1), approve(2)]);
    await g.release({ status: 413, body: { error: "decisions_too_large" } });
    expect(refused).toEqual([[approve(1)]]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent).toHaveLength(2);
    expect(g.sent[1].records).toEqual([approve(2)]);
    await g.release();
    expect(queue.snapshot().status).toBe("saved");
  });
});

describe("the development double mount", () => {
  it("leaves a queue that still sends after attach, detach and attach again", async () => {
    const g = gated();
    const statuses: string[] = [];
    const listener = { onChange: (s: QueueSnapshot) => statuses.push(s.status) };
    const a = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", send: g.send, listener });
    a.detach();
    const b = attachDecisionQueue({ volumeId: "v-1", manifestId: "delivery-1", send: g.send, listener });
    expect(b.queue).toBe(a.queue);
    b.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent).toHaveLength(1);
    await g.release();
    expect(statuses.at(-1)).toBe("saved");
    expect(statuses).toContain("saving");
  });
});

describe("missing-opening requests", () => {
  const ask = (id: string) => ({ kind: "add" as const, request: { id, afterRecordId: 14, note: "Two leaves skipped" } });

  function requestHarness(answers: Array<QueueAnswer | Error>) {
    const sent: any[] = [];
    const saved: string[][] = [];
    const refused: Array<{ ids: string[]; error: string | null }> = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      send: async (body) => {
        sent.push(JSON.parse(JSON.stringify(body)));
        const next = answers.shift() ?? { status: 200, body: { drafts: 0, moved: false } };
        if (next instanceof Error) throw next;
        return next;
      },
      onRequestsSaved: (ops) => saved.push(ops.map((op) => (op.kind === "add" ? op.request.id : `clear:${op.id}`))),
      onRequestsRefused: (ops, _r, error) => refused.push({ ids: ops.map((op) => (op.kind === "add" ? op.request.id : op.id)), error }),
      retry: { maxAttempts: 3, baseMs: 100 },
    });
    return { queue, sent, saved, refused };
  }

  it("sends a request pressed twice once, under the id it was made with, and keeps it pending until saved", async () => {
    const h = requestHarness([]);
    h.queue.enqueueRequest(ask("req-00000001"));
    h.queue.enqueueRequest(ask("req-00000001"));
    expect(h.queue.snapshot()).toMatchObject({ status: "unsaved", requestPending: true });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toEqual({ manifestId: "delivery-1", records: [], requests: [ask("req-00000001").request] });
    expect(h.saved).toEqual([["req-00000001"]]);
    expect(h.queue.snapshot()).toMatchObject({ status: "saved", requestPending: false });
  });

  it("retries a request under the same id after a network failure", async () => {
    const h = requestHarness([new Error("offline")]);
    h.queue.enqueueRequest(ask("req-00000002"));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS + 1000);
    expect(h.sent.map((b) => b.requests[0].id)).toEqual(["req-00000002", "req-00000002"]);
    expect(h.saved).toEqual([["req-00000002"]]);
  });

  it("sends a removal waiting when Send settles the queue, before anything else", async () => {
    const h = requestHarness([]);
    h.queue.enqueueRequest({ kind: "clear", id: "req-sent-to-drafts" });
    expect(h.queue.snapshot().status).toBe("unsaved");
    // Send settles the queue first: the removal goes out at once, not after the window.
    await h.queue.settle();
    expect(h.sent).toEqual([{ manifestId: "delivery-1", records: [], clearRequests: ["req-sent-to-drafts"] }]);
    expect(h.queue.snapshot().status).toBe("saved");
  });

  it("drops a request removed before it was sent, sending neither", async () => {
    const h = requestHarness([]);
    h.queue.enqueueRequest(ask("req-00000003"));
    h.queue.enqueueRequest({ kind: "clear", id: "req-00000003" });
    expect(h.queue.snapshot().status).toBe("saved");
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.sent).toEqual([]);
  });

  it("hands a refused request back with the refusal's error", async () => {
    const h = requestHarness([{ status: 409, body: { error: "contract_too_old" } }]);
    h.queue.enqueueRequest(ask("req-00000004"));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(h.refused).toEqual([{ ids: ["req-00000004"], error: "contract_too_old" }]);
    expect(h.queue.snapshot().requestPending).toBe(false);
  });
});

describe("a replayed answer", () => {
  it("takes the answer's revision but sends nothing more until a fresh read is applied, whose reconciliation drops the change another reviewer overtook", async () => {
    const g = gated();
    const rereads: number[] = [];
    const queue = createDecisionQueue({ manifestId: "delivery-1", revision: 4, send: g.send });
    queue.subscribe({ onReread: () => rereads.push(1) });
    queue.enqueueRequest({ kind: "add", request: { id: "req-00000010", afterRecordId: 14, note: "Two leaves skipped" } });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    // The route answers a replay: the set as it stands, moved on by another reviewer.
    await g.release({ status: 200, body: { decisionsId: "d-9", revision: 9, replayed: true } });
    expect(rereads).toHaveLength(1);
    expect(queue.knownRevision()).toBe(9);
    // The reviewer approves openings 1 and 2, both undecided when they changed them.
    const undecided: OpeningState = { decision: null, turns: {} };
    const base = new Map<number, OpeningState>([[1, undecided], [2, undecided]]);
    queue.enqueue([approve(1), approve(2)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(g.sent).toHaveLength(1);
    // The fresh read: another reviewer rejected opening 1. The viewer's reconciliation finds it.
    const fresh = new Map<number, OpeningState>([[1, { decision: { decision: "rejected", reason: "glare" } as any, turns: {} }], [2, undecided]]);
    const conflicted = conflictedOpenings(queue.outstanding().map((e) => e.captuaRecordId), base, fresh);
    expect([...conflicted]).toEqual([1]);
    queue.readApplied(9, conflicted);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    // Only the opening nobody else changed goes out, on the read's revision.
    expect(g.sent).toHaveLength(2);
    expect(g.sent[1]).toMatchObject({ records: [approve(2)], expectedRevision: 9 });
  });
});

describe("a retry after a fresh read", () => {
  it("resends the batch on the revision it was built against, without the opening the read found changed", async () => {
    const sent: Body[] = [];
    const answers: Array<(a: QueueAnswer) => void> = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      revision: 4,
      send: (body) => {
        sent.push(JSON.parse(JSON.stringify(body)));
        return new Promise<QueueAnswer>((resolve) => answers.push(resolve));
      },
      attemptTimeoutMs: 1000,
      retry: { maxAttempts: 2, baseMs: 100 },
    });
    queue.enqueue([approve(1), approve(2)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(sent).toHaveLength(1);
    // While the first attempt stalls, a fresh read at revision 9 finds opening 1 rejected by another reviewer.
    queue.readApplied(9, new Set([1]));
    await vi.advanceTimersByTimeAsync(1000 + 100);
    expect(sent).toEqual([
      { manifestId: "delivery-1", records: [approve(1), approve(2)], expectedRevision: 4 },
      { manifestId: "delivery-1", records: [approve(2)], expectedRevision: 4 },
    ]);
  });
});

describe("a save that never answers", () => {
  it("aborts each attempt at its deadline, keeps the changes and shows the failed state, so settle ends", async () => {
    const sent: Body[] = [];
    const signals: AbortSignal[] = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      send: (body, signal) => {
        sent.push(body);
        if (signal) signals.push(signal);
        return new Promise<QueueAnswer>(() => {});
      },
      attemptTimeoutMs: 1000,
      retry: { maxAttempts: 2, baseMs: 100 },
    });
    queue.enqueue(approve(1));
    let settled = false;
    void queue.settle().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toHaveLength(2);
    expect(signals).toHaveLength(2);
    expect(signals.every((sg) => sg.aborted)).toBe(true);
    expect(settled).toBe(true);
    expect(queue.snapshot().status).toBe("error");
    expect(queue.outstanding()).toEqual([approve(1)]);
  });
});

describe("a request id saved with other details", () => {
  it("hands back the conflicting request, sends the decisions and other requests again, and does not stop", async () => {
    const g = gated();
    const refused: Array<{ ids: string[]; error: string | null }> = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      send: g.send,
      onRequestsRefused: (ops, _r, error) => refused.push({ ids: ops.map((op) => (op.kind === "add" ? op.request.id : op.id)), error }),
    });
    queue.enqueue(approve(1));
    queue.enqueueRequest({ kind: "add", request: { id: "req-00000011", afterRecordId: 14, note: "One" } });
    queue.enqueueRequest({ kind: "add", request: { id: "req-00000012", afterRecordId: 12, note: "Two" } });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await g.release({ status: 409, body: { error: "request_id_conflict", request_ids: ["req-00000011"] } });
    expect(refused).toEqual([{ ids: ["req-00000011"], error: "request_id_conflict" }]);
    expect(queue.snapshot().stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(g.sent[1]).toMatchObject({ records: [approve(1)], requests: [{ id: "req-00000012" }] });
    await g.release({ status: 200, body: { drafts: 1, moved: false } });
    expect(queue.snapshot()).toMatchObject({ status: "saved", stopped: false });
  });
});

describe("openings a fresh read dropped while their batch was out", () => {
  const clear = (id: number): DecisionEntry => ({ captuaRecordId: id, decision: null, rotations: [] });
  /** A sender whose answers the test gives one by one; each attempt times out after a second. */
  function stalled(revision = 4) {
    const sent: Body[] = [];
    const answers: Array<(a: QueueAnswer) => void> = [];
    const snaps: QueueSnapshot[] = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      revision,
      send: (body) => {
        sent.push(JSON.parse(JSON.stringify(body)));
        return new Promise<QueueAnswer>((resolve) => answers.push(resolve));
      },
      onChange: (snap) => snaps.push(snap),
      attemptTimeoutMs: 1000,
      retry: { maxAttempts: 2, baseMs: 100 },
    });
    const answer = async (a: QueueAnswer) => {
      answers.at(-1)!(a);
      await vi.advanceTimersByTimeAsync(0);
    };
    return { queue, sent, answer, snaps };
  }

  it("never sends a dropped approval again after the batch's partial refusal", async () => {
    const q = stalled();
    q.queue.enqueue([approve(1), clear(2)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    // The first attempt times out; the retry goes out on revision 4.
    await vi.advanceTimersByTimeAsync(1000 + 100);
    expect(q.sent.map((b) => b.expectedRevision)).toEqual([4, 4]);
    // During the retry, a read at revision 9 finds opening 1 rejected by another reviewer.
    q.queue.readApplied(9, new Set([1]));
    // The route refuses the clear of opening 2, which the unit had fetched.
    await q.answer({ status: 409, body: { error: "decision_sent", captua_record_ids: [2] } });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(q.sent.map((b) => b.expectedRevision)).toEqual([4, 4]);
    expect(q.sent.slice(2).some((b) => b.records.some((r) => r.captuaRecordId === 1))).toBe(false);
    expect(q.queue.outstanding()).toEqual([]);
  });

  it("leaves a dropped opening out of what is outstanding at once, so a second read shows the other reviewer's rejection, and keeps a newer change", async () => {
    const q = stalled();
    q.queue.enqueue([approve(1), approve(2)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    const rejected: OpeningState = { decision: { decision: "rejected", reason: "glare" } as any, turns: {} };
    const undecided: OpeningState = { decision: null, turns: {} };
    q.queue.readApplied(9, new Set([1]));
    // A second read before the timeout, laid under what the queue still holds, as the viewer installs it.
    const second = new Map<number, OpeningState>([[1, rejected], [2, undecided]]);
    const shown = reconcile({ loaded: second, loadedRevision: 9, saved: q.queue.saved(), outstanding: q.queue.outstanding() }).shown;
    expect(shown.get(1)!.decision?.decision).toBe("rejected");
    expect(shown.get(2)!.decision?.decision).toBe("approved");
    // A newer change to opening 1, made on the read's state, stays outstanding.
    q.queue.enqueue(reject(1));
    expect(q.queue.outstanding()).toEqual([approve(2), reject(1)]);
  });

  it("holds for a read after a wholly dropped batch's conflict, then gives the next work its own conflict retry", async () => {
    const q = stalled();
    const rereads: number[] = [];
    q.queue.subscribe({ onReread: () => rereads.push(1) });
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    q.queue.readApplied(9, new Set([1]));
    await q.answer({ status: 409, body: { error: "revision_changed", revision: 9 } });
    expect(q.queue.snapshot()).toMatchObject({ status: "saved", refusal: null });
    expect(rereads).toEqual([1]);
    // New work waits for the read, then goes on its revision.
    q.queue.enqueue(approve(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 2);
    expect(q.sent).toHaveLength(1);
    q.queue.readApplied(9, new Set());
    await vi.advanceTimersByTimeAsync(0);
    expect(q.sent.at(-1)).toMatchObject({ records: [approve(2)], expectedRevision: 9 });
    // Its first conflict is not final: it asks for a read and holds the work.
    await q.answer({ status: 409, body: { error: "revision_changed", revision: 10 } });
    expect(rereads).toEqual([1, 1]);
    expect(q.queue.snapshot().refusal).toBeNull();
    expect(q.queue.outstanding()).toEqual([approve(2)]);
    q.queue.readApplied(10, new Set());
    await vi.advanceTimersByTimeAsync(0);
    expect(q.sent.at(-1)).toMatchObject({ records: [approve(2)], expectedRevision: 10 });
  });

  it("leaves the error state when the failed batch's last opening was dropped", async () => {
    const q = stalled();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    // First attempt times out; during the second, a read drops opening 1, and that attempt times out too.
    await vi.advanceTimersByTimeAsync(1000 + 100);
    q.queue.readApplied(9, new Set([1]));
    await vi.advanceTimersByTimeAsync(1000);
    expect(q.sent).toHaveLength(2);
    expect(q.queue.snapshot().status).toBe("saved");
    expect(q.snaps.at(-1)?.status).toBe("saved");
    expect(q.queue.outstanding()).toEqual([]);
  });
});

describe("the revision rule", () => {
  const clear = (id: number): DecisionEntry => ({ captuaRecordId: id, decision: null, rotations: [] });
  function stalled(revision = 4) {
    const sent: Body[] = [];
    const answers: Array<(a: QueueAnswer) => void> = [];
    const snaps: QueueSnapshot[] = [];
    const rereads: number[] = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      revision,
      send: (body) => {
        sent.push(JSON.parse(JSON.stringify(body)));
        return new Promise<QueueAnswer>((resolve) => answers.push(resolve));
      },
      onChange: (snap) => snaps.push(snap),
      attemptTimeoutMs: 1000,
      retry: { maxAttempts: 2, baseMs: 100 },
    });
    queue.subscribe({ onReread: () => rereads.push(1) });
    const answer = async (a: QueueAnswer) => {
      answers.at(-1)!(a);
      await vi.advanceTimersByTimeAsync(0);
    };
    return { queue, sent, answer, snaps, rereads };
  }

  it("moves the sent revision only on an applied read: 4, 4, then nothing approving the dropped opening (rounds 4 and 5)", async () => {
    const q = stalled();
    q.queue.enqueue([approve(1), clear(2)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await vi.advanceTimersByTimeAsync(1000 + 100);
    q.queue.readApplied(9, new Set([1]));
    await q.answer({ status: 409, body: { error: "decision_sent", captua_record_ids: [2] } });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(q.sent).toEqual([
      { manifestId: "delivery-1", records: [approve(1), clear(2)], expectedRevision: 4 },
      { manifestId: "delivery-1", records: [approve(1), clear(2)], expectedRevision: 4 },
    ]);
  });

  it("stops all sending after a conflict until a read as fresh as it is applied: no post at 10 before the read", async () => {
    const q = stalled();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    // A read at 9 drops opening 1; the reviewer then approves opening 2.
    q.queue.readApplied(9, new Set([1]));
    q.queue.enqueue(approve(2));
    // The first batch comes back: another write took the set to 10.
    await q.answer({ status: 409, body: { error: "revision_changed", revision: 10 } });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(q.sent.map((b) => b.expectedRevision)).toEqual([4]);
    expect(q.rereads.length).toBeGreaterThan(0);
    // A read at 9 is not fresh enough; nothing goes.
    q.queue.readApplied(9, new Set());
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(q.sent).toHaveLength(1);
    // The read at 10 shows opening 2 changed by the other reviewer: dropped, nothing sent.
    q.queue.readApplied(10, new Set([2]));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(q.sent).toHaveLength(1);
    expect(q.queue.outstanding()).toEqual([]);
  });

  it("gives work waiting when the conflicted work was dropped its own conflict retry", async () => {
    const q = stalled();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    q.queue.enqueue(approve(2));
    await q.answer({ status: 409, body: { error: "revision_changed", revision: 9 } });
    // The read drops opening 1, the conflicted work; opening 2 was waiting all along.
    q.queue.readApplied(9, new Set([1]));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(q.sent.at(-1)).toMatchObject({ records: [approve(2)], expectedRevision: 9 });
    await q.answer({ status: 409, body: { error: "revision_changed", revision: 10 } });
    // Not final: held for the read, and sent once more after it.
    expect(q.queue.snapshot().refusal).toBeNull();
    q.queue.readApplied(10, new Set());
    await vi.advanceTimersByTimeAsync(0);
    expect(q.sent.at(-1)).toMatchObject({ records: [approve(2)], expectedRevision: 10 });
  });

  it("stops and reports a delivery-wide refusal even when every opening was dropped", async () => {
    const q = stalled();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    q.queue.readApplied(9, new Set([1]));
    await q.answer({ status: 409, body: { error: "run_started", volume_id: "v-1" } });
    expect(q.queue.snapshot()).toMatchObject({ stopped: true, refusal: { kind: "run_started" } });
    expect(q.snaps.at(-1)).toMatchObject({ stopped: true, refusal: { kind: "run_started" } });
    q.queue.enqueue(approve(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 2);
    expect(q.sent).toHaveLength(1);
  });

  it("tells the subscriber the status left error after a retry with nothing left to send", async () => {
    const q = stalled();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    // Both attempts time out: the opening waits again, and the status is error.
    await vi.advanceTimersByTimeAsync(1000 + 100 + 1000);
    expect(q.snaps.at(-1)?.status).toBe("error");
    // A read drops the waiting opening; the status is still error until Retry.
    q.queue.readApplied(9, new Set([1]));
    expect(q.queue.outstanding()).toEqual([]);
    const before = q.snaps.length;
    await q.queue.retry();
    expect(q.snaps.slice(before).map((s) => s.status)).toContain("saved");
    expect(q.snaps.at(-1)?.status).toBe("saved");
    expect(q.sent).toHaveLength(2);
  });
});

describe("final refusals and the per-opening conflict allowance", () => {
  const rotated = (id: number): DecisionEntry => ({ captuaRecordId: id, decision: "approved", rotations: [{ captureId: "c", role: "left", quarterTurns: 1 }] });
  function queued(retry = { maxAttempts: 1, baseMs: 100 }) {
    const sent: Body[] = [];
    const answers: Array<(a: QueueAnswer | Error) => void> = [];
    const snaps: QueueSnapshot[] = [];
    const refused: Array<[number[], string]> = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      revision: 4,
      send: (body) => {
        sent.push(JSON.parse(JSON.stringify(body)));
        return new Promise<QueueAnswer>((resolve, reject) => answers.push((a) => (a instanceof Error ? reject(a) : resolve(a))));
      },
      onChange: (snap) => snaps.push(snap),
      onRefused: (entries, r) => refused.push([entries.map((e) => e.captuaRecordId), r.kind]),
      attemptTimeoutMs: 10_000,
      retry,
    });
    const answer = async (a: QueueAnswer | Error) => {
      answers.at(-1)!(a);
      await vi.advanceTimersByTimeAsync(0);
    };
    const conflict = (revision: number) => answer({ status: 409, body: { error: "revision_changed", revision } });
    return { queue, sent, answer, conflict, snaps, refused };
  }

  it("discards a newer edit of an opening refused at its second conflict: 4, 5 and nothing at 6", async () => {
    const q = queued();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await q.conflict(5);
    q.queue.readApplied(5, new Set());
    await vi.advanceTimersByTimeAsync(0);
    // The approval is rotated while the resend is out; another reviewer rejects the opening at 6.
    q.queue.enqueue(rotated(1));
    await q.conflict(6);
    expect(q.refused).toEqual([[[1], "revision_changed"]]);
    expect(q.queue.outstanding()).toEqual([]);
    q.queue.readApplied(6, new Set());
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 2);
    expect(q.sent.map((b) => b.expectedRevision)).toEqual([4, 5]);
  });

  it("ends a delivery-wide refusal reported with nothing outstanding, a newer edit of the refused opening included", async () => {
    const q = queued();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    q.queue.enqueue(rotated(1));
    await q.answer({ status: 409, body: { error: "run_started", volume_id: "v-1" } });
    expect(q.queue.snapshot()).toMatchObject({ status: "saved", stopped: true, refusal: { kind: "run_started" } });
    expect(q.queue.outstanding()).toEqual([]);
  });

  it("keeps the allowance through a failed send and a Retry: 4, 5, 5, then refused at 6", async () => {
    const q = queued();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await q.conflict(5);
    q.queue.readApplied(5, new Set());
    await vi.advanceTimersByTimeAsync(0);
    // The resend fails on the network; its one attempt is spent.
    await q.answer(new Error("offline"));
    expect(q.queue.snapshot().status).toBe("error");
    void q.queue.retry();
    await vi.advanceTimersByTimeAsync(0);
    await q.conflict(6);
    expect(q.refused).toEqual([[[1], "revision_changed"]]);
    q.queue.readApplied(6, new Set());
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 2);
    expect(q.sent.map((b) => b.expectedRevision)).toEqual([4, 5, 5]);
  });

  it("refuses the twice-conflicted opening and sends the one queued after the first conflict once more", async () => {
    const q = queued();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await q.conflict(5);
    // B is queued while the queue waits for the read.
    q.queue.enqueue(approve(2));
    q.queue.readApplied(5, new Set());
    await vi.advanceTimersByTimeAsync(0);
    expect(q.sent[1]).toMatchObject({ records: [approve(1), approve(2)], expectedRevision: 5 });
    await q.conflict(6);
    // A is refused for good; B has had its first conflict and waits for the read.
    expect(q.refused).toEqual([[[1], "revision_changed"]]);
    expect(q.queue.outstanding()).toEqual([approve(2)]);
    q.queue.readApplied(6, new Set());
    await vi.advanceTimersByTimeAsync(0);
    expect(q.sent[2]).toEqual({ manifestId: "delivery-1", records: [approve(2)], expectedRevision: 6 });
    // B's second conflict is final.
    await q.conflict(7);
    expect(q.refused).toEqual([[[1], "revision_changed"], [[2], "revision_changed"]]);
  });

  it("leaves a failed queue in error after a read that releases no stop: nothing is posted", async () => {
    const q = queued();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await q.answer(new Error("offline"));
    expect(q.queue.snapshot().status).toBe("error");
    q.queue.readApplied(5, new Set());
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 4);
    expect(q.sent).toHaveLength(1);
    expect(q.queue.snapshot().status).toBe("error");
    expect(q.queue.outstanding()).toEqual([approve(1)]);
  });

  it("reports no entry's refusal when a read dropped every entry of the batch", async () => {
    const q = queued();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    q.queue.readApplied(4, new Set([1]));
    await q.answer({ status: 413, body: { error: "decisions_too_large" } });
    expect(q.queue.snapshot()).toMatchObject({ status: "saved", refusal: null, stopped: false });
    expect(q.refused).toEqual([]);
  });
});

describe("the last cases before merge", () => {
  const rotatedReject = (id: number): DecisionEntry => ({ captuaRecordId: id, decision: "rejected", reason: "glare", rotations: [{ captureId: "c", role: "left", quarterTurns: 1 }] });
  function queued() {
    const sent: Body[] = [];
    const answers: Array<(a: QueueAnswer) => void> = [];
    const refused: Array<[DecisionEntry[], string]> = [];
    const queue = createDecisionQueue({
      manifestId: "delivery-1",
      revision: 4,
      send: (body) => {
        sent.push(JSON.parse(JSON.stringify(body)));
        return new Promise<QueueAnswer>((resolve) => answers.push(resolve));
      },
      onRefused: (entries, r) => refused.push([entries, r.kind]),
      attemptTimeoutMs: 10_000,
      retry: { maxAttempts: 1, baseMs: 100 },
    });
    const answer = async (a: QueueAnswer) => {
      answers.at(-1)!(a);
      await vi.advanceTimersByTimeAsync(0);
    };
    return { queue, sent, answer, refused };
  }

  it("rolls back an edit of an opening a read dropped from the batch a delivery-wide refusal names", async () => {
    const q = queued();
    q.queue.enqueue(approve(1));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    // A read at 6 drops A; the reviewer rotates the rejection the read shows.
    q.queue.readApplied(6, new Set([1]));
    q.queue.enqueue(rotatedReject(1));
    await q.answer({ status: 409, body: { error: "run_started", volume_id: "v-1" } });
    expect(q.queue.snapshot()).toMatchObject({ status: "saved", stopped: true, refusal: { kind: "run_started" } });
    expect(q.queue.outstanding()).toEqual([]);
    expect(q.refused).toEqual([[[rotatedReject(1)], "run_started"]]);
  });

  it("gives a request added again after it was cancelled its own conflict retry", async () => {
    const q = queued();
    const request = { id: "req-00000020", afterRecordId: 14, note: "Two leaves skipped" };
    q.queue.enqueueRequest({ kind: "add", request });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await q.answer({ status: 409, body: { error: "revision_changed", revision: 5 } });
    // Q waits for the read; the reviewer cancels it.
    q.queue.enqueueRequest({ kind: "clear", id: request.id });
    q.queue.readApplied(5, new Set());
    q.queue.enqueue(approve(2));
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await q.answer({ status: 200, body: { decisionsId: "d", revision: 6 } });
    // Q again, under the same id: its first conflict holds it for a read.
    q.queue.enqueueRequest({ kind: "add", request });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await q.answer({ status: 409, body: { error: "revision_changed", revision: 7 } });
    expect(q.queue.snapshot().refusal).toBeNull();
    q.queue.readApplied(7, new Set());
    await vi.advanceTimersByTimeAsync(0);
    expect(q.sent.at(-1)).toMatchObject({ requests: [request], expectedRevision: 7 });
  });

  it("sets the stop for a read before listeners hear the answer, so a settle from onRequestsSaved posts nothing", async () => {
    const sent: Body[] = [];
    const answers: Array<(a: QueueAnswer) => void> = [];
    let queue: ReturnType<typeof createDecisionQueue>;
    queue = createDecisionQueue({
      manifestId: "delivery-1",
      revision: 4,
      send: (body) => {
        sent.push(JSON.parse(JSON.stringify(body)));
        return new Promise<QueueAnswer>((resolve) => answers.push(resolve));
      },
      onRequestsSaved: () => void queue.settle(),
    });
    const request = { id: "req-00000021", afterRecordId: 14, note: "Two leaves skipped" };
    queue.enqueueRequest({ kind: "add", request });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    // A waits while the replay is out.
    queue.enqueue(approve(1));
    answers.at(-1)!({ status: 200, body: { decisionsId: "d", revision: 9, replayed: true } });
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS * 2);
    expect(sent).toHaveLength(1);
    queue.readApplied(9, new Set());
    await vi.advanceTimersByTimeAsync(0);
    expect(sent[1]).toMatchObject({ records: [approve(1)], expectedRevision: 9 });
  });
});

// @version v0.12.0
