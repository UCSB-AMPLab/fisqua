/**
 * Tests — the capture QC viewer reads again until a fresh read is applied
 *
 * This suite mounts the real capture QC viewer route in a router stub
 * whose loader counts its calls. Before it mounts, the volume's decision
 * queue already knows a newer revision (5) than the loader's first
 * snapshot (1), as after a conflict answered while no viewer was
 * attached, so the viewer asks for a fresh read on attaching. The loader
 * answers stale snapshots before a fresh one, either at once (no loading
 * state is drawn) or after a delay. It pins, for both, that the viewer
 * reads again after each stale answer, exactly once each, and stops once
 * the fresh snapshot (5) is applied.
 *
 * It also pins that a viewer opened again with a change still waiting
 * compares it with what it was made against, kept by the queue: when
 * another reviewer has changed the opening since, the change is dropped
 * and the reviewer is told, and it is sent otherwise.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import React from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub, useLoaderData } from "react-router";
import { mount, mountDom, settle } from "./dom";
import ViewerPage from "../../app/routes/_auth.admin.capture.qc.$volumeId";
import { createDecisionQueue, queueFor, resetDecisionQueues } from "../../app/lib/capture/use-decision-queue";
import { initialState, type CaptureQcVolume, type ViewerOpening } from "../../app/lib/capture/viewer";

let resources: any;
beforeAll(async () => {
  mountDom("https://neogranadina.fisqua.test/admin/capture/qc/v-1");
  resources = (await import("../../app/locales")).default;
  // The review-access route and anything else the viewer asks for: nothing to say.
  (globalThis as any).fetch = async () => new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
});

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  resetDecisionQueues();
});

const T0 = Date.UTC(2026, 9, 20, 12);
const opening = (i: number): ViewerOpening => ({
  captuaRecordId: 1000 + i,
  sequence: i,
  scannerStatus: "in_review",
  images: [
    { captureId: `cap-${i}`, role: "left", pageKey: `co-test-img_${i}_c1` },
    { captureId: `cap-${i}`, role: "right", pageKey: `co-test-img_${i}_c2` },
  ],
  decision: null,
  rotations: [],
  earlier: null,
});
const snapshot = (revision: number): CaptureQcVolume =>
  ({
    volume: { id: "v-1", referenceCode: "co-test-0001", title: "Test volume one" },
    reviewer: { id: "u-1", name: "Test Reviewer" },
    delivery: { manifestId: "delivery-1", handover: 1, receivedAt: T0, rejectedRecords: 0 },
    openings: [opening(1), opening(2)],
    counts: { openings: 2, images: 4, approved: 0, rejected: 0, excluded: 0, decided: 0 },
    revision,
    canDecide: true,
    locked: false,
    tiles: { state: "none" },
  }) as CaptureQcVolume;

/** Mounts the viewer; the loader answers `revisions` in turn (the last one from then on), after `delayMs`. */
async function mountViewer(revisions: number[], delayMs: number, change: (o: ViewerOpening) => ViewerOpening = (o) => o) {
  let calls = 0;
  // The queue already knows revision 5.
  queueFor("v-1", "delivery-1", () => createDecisionQueue({ manifestId: "delivery-1", revision: 5, send: async () => ({ status: 200, body: {} }) }));
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  function Route() {
    const data = useLoaderData() as CaptureQcVolume;
    return <ViewerPage {...({ loaderData: data, actionData: undefined, params: { volumeId: "v-1" }, matches: [] } as any)} />;
  }
  const Stub = createRoutesStub([
    {
      path: "/admin/capture/qc/:volumeId",
      Component: Route,
      loader: async () => {
        const revision = revisions[Math.min(calls, revisions.length - 1)];
        calls += 1;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        const read = snapshot(revision);
        return { ...read, openings: read.openings.map(change) };
      },
    } as any,
  ]);
  const m = await mount(
    <I18nextProvider i18n={inst}>
      <Stub initialEntries={["/admin/capture/qc/v-1"]} />
    </I18nextProvider>,
  );
  unmount = m.unmount;
  return { calls: () => calls };
}

async function settleUntil(done: () => boolean) {
  for (let i = 0; i < 30 && !done(); i++) await settle(100);
  await settle(300);
}

describe("the viewer's fresh read", () => {
  it("reads again after each fast stale answer, once each, until the fresh one is applied", async () => {
    const v = await mountViewer([1, 1, 2, 5], 0);
    await settleUntil(() => v.calls() >= 4);
    // The first snapshot, two stale rereads, then the fresh one; nothing after it.
    expect(v.calls()).toBe(4);
  });

  it("does the same with answers that take a while", async () => {
    const v = await mountViewer([1, 1, 2, 5], 40);
    await settleUntil(() => v.calls() >= 4);
    expect(v.calls()).toBe(4);
  });
});

describe("a viewer opened again with a change waiting", () => {
  for (const [what, decision, sends] of [
    ["drops a change to an opening another reviewer decided since", "approved", 0],
    ["sends a change to an opening nobody else changed", null, 1],
  ] as const) {
    it(what, async () => {
      const sent: any[] = [];
      const queue = queueFor("v-1", "delivery-1", () =>
        createDecisionQueue({ manifestId: "delivery-1", revision: 4, send: async (body: any) => (sent.push(body), { status: 200, body: { decisionsId: "d", revision: 6 } }) }),
      );
      // The earlier viewer left it: rejected at 4, when the opening was undecided.
      queue.bases.set(1001, initialState(opening(1)));
      queue.enqueue({ captuaRecordId: 1001, decision: "rejected", reason: "blur", side: "left", rotations: [] } as any);
      await mountViewer([5], 0, (o) => (o.captuaRecordId === 1001 ? ({ ...o, decision: decision && { decision, reason: null, side: null, note: null, problem: null, decidedBy: "Other", decidedAt: T0 } } as any) : o));
      await settle(1200);
      expect(sent.map((b) => [b.records.map((r: any) => r.captuaRecordId), b.expectedRevision])).toEqual(sends ? [[[1001], 5]] : []);
      expect(queue.outstanding()).toEqual([]);
    });
  }
});

// @version v0.12.0
