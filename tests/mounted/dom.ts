/**
 * Test helper — a LinkeDOM document for mounting pages with React DOM
 *
 * This module deals with giving React DOM a document in the Node pool.
 * `mountDom(url)` puts a LinkeDOM window, document and the DOM classes
 * React reads on `globalThis`, with `location` at `url`, and marks the
 * environment for `act`. `mount(element)` renders into a fresh root
 * inside `act` and returns the container and an `unmount`.
 *
 * LinkeDOM has no form submission, so `mountDom` also gives `FormData` a
 * constructor that reads a form's named fields, as a browser's does, and
 * `submit(form)` dispatches the submit event React and React Router
 * handle. `typeInto(input, value)` changes a controlled input the way
 * typing does; `settle(ms)` lets timers and loads run inside `act`.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ReactElement } from "react";

export function mountDom(url: string): void {
  const { window, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
  const g = globalThis as any;
  const location = new URL(url);
  Object.defineProperty(window, "location", { value: location, configurable: true });
  g.window = window;
  g.document = document;
  for (const name of ["Node", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLSelectElement", "HTMLButtonElement", "Event", "CustomEvent", "MutationObserver"]) {
    if ((window as any)[name] && !g[name]) g[name] = (window as any)[name];
  }
  if (!g.navigator) g.navigator = { userAgent: "node" };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  if (!g.FormData.readsForms) {
    const Base: typeof FormData = g.FormData;
    class FormFormData extends Base {
      static readsForms = true;
      constructor(form?: any, submitter?: any) {
        super();
        if (!form || typeof form.querySelectorAll !== "function") return;
        for (const el of Array.from(form.querySelectorAll("input, select, textarea")) as any[]) {
          const name = el.getAttribute("name");
          const type = (el.getAttribute("type") || "").toLowerCase();
          if (!name || el.hasAttribute("disabled") || type === "submit" || type === "button") continue;
          if ((type === "checkbox" || type === "radio") && !el.checked) continue;
          this.append(name, el.value ?? "");
        }
        if (submitter?.getAttribute?.("name")) this.append(submitter.getAttribute("name"), submitter.value ?? "");
      }
    }
    g.FormData = FormFormData;
  }
}

/** Dispatches the submit event of `form`, as pressing its submit button does. */
export async function submit(form: Element): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new (globalThis as any).window.Event("submit", { bubbles: true, cancelable: true }));
  });
}

/**
 * Changes the controlled input `input` to `value`, as typing does. React
 * DOM, loaded here before the document exists, takes the change from a
 * key event on the focused field rather than from an `input` event, so
 * the field is focused, its value written past React's own record of it,
 * and a key released.
 */
export async function typeInto(input: Element, value: string): Promise<void> {
  const Event = (globalThis as any).window.Event;
  const field = input as any;
  field.attachEvent ??= () => {};
  field.detachEvent ??= () => {};
  await act(async () => {
    input.dispatchEvent(new Event("focusin", { bubbles: true }));
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
    if (setter) setter.call(input, value);
    else field.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("keyup", { bubbles: true }));
    input.dispatchEvent(new Event("focusout", { bubbles: true }));
  });
}

/** Lets timers and loads run for `ms` milliseconds inside `act`. */
export async function settle(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

export async function mount(element: ReactElement): Promise<{ container: HTMLElement; unmount: () => Promise<void> }> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

// @version v0.12.0
