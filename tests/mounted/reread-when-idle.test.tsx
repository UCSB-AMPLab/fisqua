/**
 * Tests — a wanted fresh read that a navigation cancelled
 *
 * This suite mounts a route with a counting loader and the viewer's
 * `shouldRevalidate` rule (a search-only navigation runs no loader),
 * and a component that asks for a fresh read the way the viewer does
 * (a wanted flag, then a revalidation) and uses `useRereadWhenIdle`.
 * The revalidation is cancelled at once by a change of the address's
 * search, as a change of opening does. It pins that the read is started
 * again once all is idle and arrives, and that, without the hook, the
 * cancelled read never arrives. A read that comes back stale starts
 * exactly one more, whether it answered after a while or at once.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import React, { act, useEffect, useRef } from "react";
import { createRoutesStub, useLoaderData, useRevalidator, useSearchParams } from "react-router";
import { mount, mountDom, settle } from "./dom";
import { useRereadWhenIdle } from "../../app/components/capture/viewer/use-reread-when-idle";

beforeAll(() => {
  mountDom("https://neogranadina.fisqua.test/admin/capture/qc/v-1");
});

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
});

/** A route whose loader answers the number of reads so far, slowly enough to be cancelled. */
function world(withHook: boolean, freshFrom = 2, delayMs = 30) {
  let reads = 0;
  let ask: () => void = () => {};
  let askOnly: () => void = () => {};
  const applied: number[] = [];
  function Page() {
    const data = useLoaderData() as { read: number };
    const revalidator = useRevalidator();
    const [params, setParams] = useSearchParams();
    const wanted = useRef(false);
    useEffect(() => {
      // A read at least as fresh as the one asked for clears the wish.
      // As in the viewer, a stale read is set aside and starts nothing itself.
      if (data.read >= freshFrom) wanted.current = false;
      applied.push(data.read);
    }, [data]);
    // After the read's own effect, as in the viewer; the same on every render of one mount.
    const off = useRef({ current: false }).current;
    useRereadWhenIdle(withHook ? wanted : off, data);
    askOnly = () => {
      wanted.current = true;
      void revalidator.revalidate();
    };
    ask = () => {
      wanted.current = true;
      void revalidator.revalidate();
      // A change of opening in the address, at once.
      const next = new URLSearchParams(params);
      next.set("opening", String(Number(params.get("opening") ?? "1") + 1));
      setParams(next, { replace: true });
    };
    return null;
  }
  const Stub = createRoutesStub([
    {
      path: "/admin/capture/qc/v-1",
      Component: Page,
      loader: async () => {
        reads += 1;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        return { read: reads };
      },
      shouldRevalidate: ({ currentUrl, nextUrl, formMethod, defaultShouldRevalidate }: any) => {
        if (!formMethod && currentUrl.pathname === nextUrl.pathname && currentUrl.search !== nextUrl.search) return false;
        return defaultShouldRevalidate;
      },
    } as any,
  ]);
  return { Stub, applied, ask: () => ask(), askOnly: () => askOnly(), reads: () => reads };
}

describe("a wanted read cancelled by a navigation", () => {
  it("is started again once all is idle, and arrives", async () => {
    const w = world(true);
    const m = await mount(<w.Stub initialEntries={["/admin/capture/qc/v-1?opening=1"]} />);
    unmount = m.unmount;
    await settle(100);
    expect(w.applied).toEqual([1]);
    await act(async () => w.ask());
    await settle(300);
    // Read 2 was cancelled and never applied; read 3 is the one started again.
    expect(w.applied).toEqual([1, 3]);
    expect(w.reads()).toBe(3);
  });

  it("starts exactly one more read after a stale one", async () => {
    // Read 2 is older than the queue knows; read 3 is fresh.
    const w = world(true, 3);
    const m = await mount(<w.Stub initialEntries={["/admin/capture/qc/v-1?opening=1"]} />);
    unmount = m.unmount;
    await settle(100);
    await act(async () => w.askOnly());
    // The second read is started from an effect, outside the test's act, so its result is drawn at a later act.
    for (let i = 0; i < 20 && w.applied.length < 3; i++) await settle(100);
    await settle(300);
    expect(w.applied).toEqual([1, 2, 3]);
    expect(w.reads()).toBe(3);
  });

  it("starts exactly one more read after a stale one that answered at once, with no loading state drawn", async () => {
    const w = world(true, 3, 0);
    const m = await mount(<w.Stub initialEntries={["/admin/capture/qc/v-1?opening=1"]} />);
    unmount = m.unmount;
    await settle(100);
    // Asked outside the test's act, as a queue's answer arrives.
    w.askOnly();
    for (let i = 0; i < 20 && w.applied.length < 3; i++) await settle(100);
    await settle(300);
    expect(w.applied).toEqual([1, 2, 3]);
    expect(w.reads()).toBe(3);
  });

  it("never arrives without the hook", async () => {
    const w = world(false);
    const m = await mount(<w.Stub initialEntries={["/admin/capture/qc/v-1?opening=1"]} />);
    unmount = m.unmount;
    await settle(100);
    await act(async () => w.ask());
    await settle(300);
    expect(w.reads()).toBe(2);
    expect(w.applied).toEqual([1]);
  });
});

// @version v0.12.0
