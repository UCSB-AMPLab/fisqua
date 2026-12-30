/**
 * Tests — the decision queue's barrier before Send, through the review bar
 *
 * This suite mounts the capture QC review bar (`QcReviewBar`) with the
 * viewer's save queue (`useDecisionQueue`) wired to it as the viewer
 * wires them: the bar's `saved` is the queue's status being `saved`,
 * and its `settle` sends what waits and answers whether every change is
 * saved. A button beside it removes a missing-opening request. The
 * queue's sender holds its answers until the test releases them, and
 * the review's move (`/qc-task`) goes through a stubbed `fetch`. It pins:
 *
 *   - while a removal waits for its answer, Send is disabled, and a click
 *     on it posts nothing; once the answer comes, Send posts the move;
 *   - a removal made in the same moment as the click on Send, before the
 *     bar has drawn again, is sent and answered before the move is posted;
 *   - a removal that fails (every attempt answered 500) is tried exactly
 *     three times, the bar's wait ends unsaved with the queue in `error`,
 *     Send stays disabled, and
 *     the click made with it pending posts no move;
 *   - a removal made while an earlier save is out is sent after that
 *     save, and the move is posted only after both are answered.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import React, { act } from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub } from "react-router";
import { mount, mountDom, settle } from "./dom";
import { BATCH_WINDOW_MS, resetDecisionQueues, useDecisionQueue, type QueueAnswer } from "../../app/lib/capture/use-decision-queue";
import { QcReviewBar } from "../../app/components/capture/viewer/qc-review-bar";

let resources: any;
const moves: string[] = [];

beforeAll(async () => {
  mountDom("https://neogranadina.fisqua.test/admin/capture/qc/v-1");
  resources = (await import("../../app/locales")).default;
  // The review's move: recorded, and answered as accepted.
  (globalThis as any).fetch = async (url: string, init?: { body?: string }) => {
    moves.push(`${String(url).replace(/^.*\/volumes\/[^/]+\//, "")} ${JSON.parse(init?.body ?? "{}").intent}`);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
});

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  resetDecisionQueues();
  moves.length = 0;
  settled.length = 0;
});

/** A sender whose answers wait until the test releases them, one by one; `answer` is what each release answers. */
function heldSend(log: string[], answer: QueueAnswer = { status: 200, body: { drafts: 0, moved: false } }) {
  const waiting: Array<() => void> = [];
  const send = async (body: any): Promise<QueueAnswer> => {
    const what = body.clearRequests ? `clear ${body.clearRequests.join(",")}` : `records ${body.records.length}`;
    log.push(`post ${what}`);
    await new Promise<void>((resolve) => waiting.push(resolve));
    log.push(`answer ${what} ${answer.status}`);
    return answer;
  };
  return { send, release: () => waiting.shift()?.(), held: () => waiting.length };
}

const REVIEW = { taskId: "task-1", state: "in_progress" as const, writeId: "w-1", assignee: { id: "u-1", name: "Test Doer" }, isDoer: true, mayReview: false };
const COUNTS = { approved: 3, rejected: 0, excluded: 0, undecided: 0 };

/** What the bar's `settle` answered, in order. */
const settled: boolean[] = [];

function Harness(props: { volumeId: string; send: (body: any) => Promise<QueueAnswer> }) {
  const queue = useDecisionQueue({ volumeId: props.volumeId, manifestId: "delivery-1", send: props.send });
  return (
    <div data-status={queue.status}>
      <button type="button" data-approve="" onClick={() => queue.enqueue({ captuaRecordId: 11, decision: "approved", rotations: [] } as any)}>
        Approve
      </button>
      <button type="button" data-remove="" onClick={() => queue.enqueueRequest({ kind: "clear", id: "req-00000001" })}>
        Remove
      </button>
      <QcReviewBar
        volumeId={props.volumeId}
        review={REVIEW}
        counts={COUNTS}
        saved={queue.status === "saved"}
        settle={async () => {
          await queue.settle();
          const ok = queue.isSaved();
          settled.push(ok);
          return ok;
        }}
        onShowRejected={() => {}}
      />
    </div>
  );
}

async function mountBar(volumeId: string, send: (body: any) => Promise<QueueAnswer>) {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const path = `/admin/capture/qc/${volumeId}`;
  const Stub = createRoutesStub([{ path, Component: () => <Harness volumeId={volumeId} send={send} /> }]);
  const m = await mount(
    <I18nextProvider i18n={inst}>
      <Stub initialEntries={[path]} />
    </I18nextProvider>,
  );
  unmount = m.unmount;
  // The summary, with Send in it.
  await click(buttonNamed(m.container, resources.en.capture.finish));
  return m;
}

function buttonNamed(container: HTMLElement, name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) => b.textContent === name);
  if (!found) throw new Error(`no button named ${name}`);
  return found as HTMLButtonElement;
}

const sendButton = (container: HTMLElement) => buttonNamed(container, resources.en.capture.send);

async function click(el: Element, also?: () => void): Promise<void> {
  await act(async () => {
    also?.();
    el.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true }));
  });
}

describe("Send and a removal of a request", () => {
  it("keeps Send disabled while the removal waits for its answer, and posts the move once it is saved", async () => {
    const log: string[] = [];
    const held = heldSend(log);
    const m = await mountBar("v-barrier-1", held.send);
    expect(sendButton(m.container).disabled).toBe(false);
    await click(m.container.querySelector("[data-remove]")!);
    await settle(BATCH_WINDOW_MS + 50);
    expect(log).toEqual(["post clear req-00000001"]);
    expect(sendButton(m.container).disabled).toBe(true);
    await click(sendButton(m.container));
    await settle(50);
    expect(moves).toEqual([]);
    await act(async () => held.release());
    await settle(50);
    expect(sendButton(m.container).disabled).toBe(false);
    await click(sendButton(m.container));
    await settle(50);
    expect(log).toEqual(["post clear req-00000001", "answer clear req-00000001 200"]);
    expect(moves).toEqual(["qc-task send"]);
  });

  it("sends a removal made in the same moment as the click on Send, and posts the move only after its answer", async () => {
    const log: string[] = [];
    const held = heldSend(log);
    const m = await mountBar("v-barrier-2", held.send);
    const send = sendButton(m.container);
    // The removal and the click land before the bar draws again, so Send is still enabled.
    await click(send, () => (m.container.querySelector("[data-remove]") as HTMLButtonElement).click());
    await settle(50);
    expect(log).toEqual(["post clear req-00000001"]);
    expect(moves).toEqual([]);
    await act(async () => held.release());
    await settle(50);
    expect(log).toEqual(["post clear req-00000001", "answer clear req-00000001 200"]);
    expect(moves).toEqual(["qc-task send"]);
  });

  it("posts no move when the removal fails, and leaves Send disabled", async () => {
    const log: string[] = [];
    const held = heldSend(log, { status: 500, body: null });
    const m = await mountBar("v-barrier-3", held.send);
    const send = sendButton(m.container);
    await click(send, () => (m.container.querySelector("[data-remove]") as HTMLButtonElement).click());
    // Each of the three attempts is answered 500, after the queue's backoff between them.
    for (let attempt = 0; attempt < 3; attempt++) {
      for (let wait = 0; wait < 40 && held.held() === 0; wait++) await settle(100);
      await act(async () => held.release());
    }
    await settle(100);
    // Exactly three attempts, none still out, and the bar's wait ended unsaved.
    expect(log).toEqual(Array(3).fill(["post clear req-00000001", "answer clear req-00000001 500"]).flat());
    expect(held.held()).toBe(0);
    expect(settled).toEqual([false]);
    // Failed, not merely unsaved.
    expect(m.container.querySelector("[data-status]")?.getAttribute("data-status")).toBe("error");
    expect(moves).toEqual([]);
    expect(sendButton(m.container).disabled).toBe(true);
  });

  it("sends a removal made while an earlier save is out after that save, and only then the move", async () => {
    const log: string[] = [];
    const held = heldSend(log);
    const m = await mountBar("v-barrier-4", held.send);
    // An approval and the click on Send land together; the bar's wait sends the approval at once.
    await click(sendButton(m.container), () => (m.container.querySelector("[data-approve]") as HTMLButtonElement).click());
    await settle(50);
    expect(log).toEqual(["post records 1"]);
    // The removal is made while the approval is out.
    await click(m.container.querySelector("[data-remove]")!);
    await settle(50);
    expect(log).toEqual(["post records 1"]);
    await act(async () => held.release());
    await settle(50);
    expect(log).toEqual(["post records 1", "answer records 1 200", "post clear req-00000001"]);
    expect(moves).toEqual([]);
    await act(async () => held.release());
    await settle(50);
    expect(log).toEqual(["post records 1", "answer records 1 200", "post clear req-00000001", "answer clear req-00000001 200"]);
    expect(settled).toEqual([true]);
    expect(moves).toEqual(["qc-task send"]);
  });
});

// @version v0.12.0
