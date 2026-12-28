/**
 * Tests — dragging an entry's start in the page viewer
 *
 * This suite mounts the real page viewer over ten pages and drags the
 * marker of an entry with an end of its own. A target the outline would
 * refuse (`boundary-reducer.ts`) is drawn as refused while the marker is
 * over it, and letting go there moves nothing; a target it accepts is
 * drawn as accepted and is moved to.
 *
 * LinkeDOM lays nothing out, so every element's top is 0 and the
 * container keeps its default width: a page of 600 by 1000 is drawn 1000
 * pixels high, 48 pixels from the next.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import React, { act } from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { mount, mountDom } from "./dom";
import { IIIFViewer } from "../../app/components/viewer/iiif-viewer";
import { boundaryReducer, createInitialState } from "../../app/lib/boundary-reducer";
import type { Entry } from "../../app/lib/boundary-types";

let resources: any;
beforeAll(async () => {
  mountDom("https://neogranadina.fisqua.test/viewer/p-1/v-1");
  const g = globalThis as any;
  g.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  // The viewer makes its own scroll event, which has to be the document's.
  g.Event = g.window.Event;
  g.requestAnimationFrame = () => 0;
  g.cancelAnimationFrame = () => {};
  const proto = g.window.HTMLElement.prototype;
  proto.getBoundingClientRect = () => ({ top: 0, left: 0, right: 800, bottom: 100_000, width: 800, height: 100_000 });
  proto.setPointerCapture = () => {};
  proto.scrollTop = 0;
  proto.clientHeight = 100_000;
  resources = (await import("../../app/locales")).default;
});

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
});

const pages = Array.from({ length: 10 }, (_, i) => ({ id: `p${i + 1}`, position: i + 1, imageUrl: `https://i.example.test/${i + 1}`, width: 600, height: 1000, label: `img ${i + 1}` }));
const entry = (id: string, parentId: string | null, position: number, startPage: number, endPage: number | null): Entry =>
  ({ id, volumeId: "v-1", parentId, position, startPage, startY: 0, endPage, endY: null, type: "item", title: id }) as unknown as Entry;
const outline = [entry("first", null, 0, 1, null), entry("parent", null, 1, 4, null), entry("child", "parent", 0, 6, 8)];
/** The pixel at `y` of the way down `page`. */
const at = (page: number, y: number) => (page - 1) * 1048 + y * 1000;

/** Drags the child's marker over `to`: how the target is drawn, and what letting go there moves. */
async function drag(to: number) {
  const moves: Array<[string, number, number]> = [];
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const mounted = await mount(
    <I18nextProvider i18n={inst}>
      <IIIFViewer pages={pages as any} boundaries={outline} onMoveBoundary={(...move) => moves.push(move)} />
    </I18nextProvider>,
  );
  unmount = mounted.unmount;
  // The markers are the elements 20 pixels high, by their top: the child's is in the gap before page 6.
  const styled = (test: (style: string) => boolean) => (Array.from(mounted.container.querySelectorAll("div")) as any[]).filter((d) => test(d.getAttribute("style") ?? ""));
  const marker = styled((s) => s.includes(`top:${at(6, 0) - 26}px`) && s.includes("height:20px"))[0];
  const point = (type: string, y: number) =>
    act(async () => {
      marker.dispatchEvent(Object.assign(new (globalThis as any).window.Event(type, { bubbles: true, cancelable: true }), { clientX: 10, clientY: y, pointerId: 1 }));
    });
  await point("pointerdown", at(6, 0));
  // The first move starts the drag, and the next ones draw the target.
  await point("pointermove", to - 1);
  await point("pointermove", to);
  const ghost = styled((s) => s.includes("opacity:0.5"))[0];
  const refused = ghost.innerHTML.includes("bg-madder");
  await point("pointerup", to);
  await unmount();
  unmount = null;
  return { refused, moves };
}

describe("dragging the start of an entry with an end of its own", () => {
  const accepted = (page: number, y: number) => {
    const state = createInitialState(outline);
    return boundaryReducer(state, { type: "MOVE_BOUNDARY", entryId: "child", startPage: page, toY: y }) !== state;
  };

  it("draws a target past its end as refused, as the outline refuses it, and moves nothing there", async () => {
    expect(accepted(9, 0.25)).toBe(false);
    expect(await drag(at(9, 0.25))).toEqual({ refused: true, moves: [] });
  });

  it("draws a target before its end as accepted, and moves there", async () => {
    expect(accepted(7, 0.25)).toBe(true);
    expect(await drag(at(7, 0.25))).toEqual({ refused: false, moves: [["child", 7, 0.25]] });
  });
});

// @version v0.12.0
