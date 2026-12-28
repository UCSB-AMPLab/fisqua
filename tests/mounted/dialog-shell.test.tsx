/**
 * Tests — the dialog shell's keyboard focus
 *
 * This suite mounts the shell every small dialog uses, with a `focus`
 * and an `inert` of its own, since LinkeDOM has neither. It pins that
 * the focus goes into the dialog when it opens, to the field that asks
 * for it if there is one; that the page behind is inert while it is
 * open; that Tab goes round inside it; that Escape cancels, wherever the
 * focus is; and that closing it gives the focus back to the control
 * that opened it. Its header and its buttons are outside the part that
 * scrolls.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import React, { act, useState } from "react";
import { DialogCancelButton, DialogConfirmButton, HandlistDialogShell } from "../../app/components/handlists/handlist-dialog-shell";
import { mount, mountDom, settle } from "./dom";

let active: any = null;
beforeAll(() => {
  mountDom("http://localhost/");
  const g = globalThis as any;
  Object.defineProperty(g.document, "activeElement", { get: () => (active?.isConnected ? active : g.document.body), configurable: true });
  g.window.HTMLElement.prototype.focus = function () {
    if (!this.hasAttribute("disabled")) active = this;
  };
});

const cancelled = vi.fn();
function Page({ field = false }: { field?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <nav>Menu</nav>
      <main>
        <button type="button" id="opener" onClick={() => setOpen(true)}>Open</button>
        {open ? (
          <HandlistDialogShell
            provenance="Test"
            title="Test dialog"
            titleId="t"
            onDismiss={() => {
              cancelled();
              setOpen(false);
            }}
            footer={
              <>
                <DialogCancelButton label="Cancel" onClick={() => setOpen(false)} />
                <DialogConfirmButton label="Go" onClick={() => undefined} />
              </>
            }
          >
            {field ? <><button type="button">Before it</button><input id="field" autoFocus /></> : null}
          </HandlistDialogShell>
        ) : null}
      </main>
    </>
  );
}

async function openDialog(field = false) {
  cancelled.mockClear();
  const v = await mount(<Page field={field} />);
  const opener = v.container.querySelector("#opener") as any;
  opener.focus();
  await act(async () => void opener.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
  await settle();
  const key = async (name: string, on: any = active, shiftKey = false) => {
    const e = new (globalThis as any).window.Event("keydown", { bubbles: true, cancelable: true });
    Object.assign(e, { key: name, shiftKey });
    await act(async () => void on.dispatchEvent(e));
    return e.defaultPrevented as boolean;
  };
  return { ...v, opener, key, dialog: () => v.container.querySelector("[role=dialog]") as any };
}

describe("the dialog shell", () => {
  it("takes the focus, keeps it, and gives it back", async () => {
    const v = await openDialog();
    expect(active.textContent).toBe("Cancel");
    expect(v.opener.hasAttribute("inert")).toBe(true);
    expect(v.container.querySelector("nav")!.hasAttribute("inert")).toBe(true);
    expect(v.dialog().closest("[inert]")).toBeNull();
    // From the first control back to the last, and from the last on to the first.
    expect(await v.key("Tab", active, true)).toBe(true);
    expect(active.textContent).toBe("Go");
    expect(await v.key("Tab")).toBe(true);
    expect(active.textContent).toBe("Cancel");
    expect(await v.key("Tab")).toBe(false);
    await v.key("Escape", document.body);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(v.dialog()).toBeNull();
    expect(v.container.querySelector("[inert]")).toBeNull();
    expect(active).toBe(v.opener);
    await v.unmount();
  });

  it("scrolls only what is between its header and its buttons", async () => {
    const v = await openDialog(true);
    const scroll = v.dialog().querySelector(".overflow-y-auto") as any;
    expect(scroll.querySelector("#field")).not.toBeNull();
    expect(scroll.textContent).not.toContain("Test dialog");
    expect(scroll.textContent).not.toContain("Cancel");
    expect(v.dialog().querySelectorAll(".overflow-y-auto")).toHaveLength(1);
    await v.unmount();
  });

  it("leaves the focus on the field that asks for it", async () => {
    const v = await openDialog(true);
    // It is not the first control of the dialog, which has the focus otherwise.
    expect(v.dialog().querySelector("button, input").textContent).toBe("Before it");
    expect(active.getAttribute("id")).toBe("field");
    await v.key("Escape");
    expect(active).toBe(v.opener);
    await v.unmount();
  });
});

// @version v0.12.0
