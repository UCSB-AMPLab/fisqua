/**
 * Admin — Autosave Draft Hook
 *
 * Debounced draft autosave shared by the four admin detail editors
 * (`entities.$id`, `places.$id`, `descriptions.$id`,
 * `repositories.$id`): a
 * `useFetcher` that POSTs a `_action=autosave` snapshot 2s after the
 * last form change, a form ref, a debounce ref cleaned up on unmount /
 * mode change, and a derived saving/saved status.
 *
 * The snapshot contract: every non-underscore-prefixed form field is
 * captured; `_`-prefixed control fields (`_action`, `_updatedAt`,
 * `_force`) are excluded. That filter and the status derivation are
 * exported as pure helpers (`buildDraftSnapshot`, `deriveDraftStatus`)
 * so they can be pinned without rendering — see
 * `tests/components/use-autosave-draft.test.ts`.
 *
 * Nothing is sent while the page submits a form: what is being saved is
 * the later version, and a draft written behind it would outlive the
 * save (`composeDraftDelete` leaves a draft newer than the save). Once
 * the submission settles, what was typed and not sent is sent at once,
 * unless a successful save (`_action=update`) wrote it. What is typed
 * during a submission is captured as it is typed, since the page closes
 * the form after a save.
 *
 * Every draft, and every submission of the form, carries when the form
 * was opened (`_openedAt`), so that a save from an older tab leaves the
 * draft of a later one.
 *
 * @version v0.12.0
 */

import { useCallback, useEffect, useRef } from "react";
import { useActionData, useFetcher, useLocation, useNavigation } from "react-router";

/**
 * Build the draft snapshot from a form's FormData: capture every field
 * whose name does not start with `_`. The `_`-prefixed fields
 * (`_action`, `_updatedAt`, `_force`) are transport/control fields and
 * are intentionally excluded from the persisted draft.
 */
export function buildDraftSnapshot(
  formData: FormData,
): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const [key, value] of formData.entries()) {
    if (!key.startsWith("_")) {
      snapshot[key] = value as string;
    }
  }
  return snapshot;
}

/**
 * Derive the autosave status pill value from the fetcher state and its
 * returned data. `submitting` -> "saving"; a settled response carrying
 * an `autosaved` flag -> "saved"; otherwise no pill.
 */
export function deriveDraftStatus(
  state: "idle" | "loading" | "submitting",
  data: unknown,
): "saving" | "saved" | null {
  if (state === "submitting") return "saving";
  if (data && typeof data === "object" && "autosaved" in data) return "saved";
  return null;
}

/**
 * Wire debounced draft autosave for an admin detail form. Attach the
 * returned `formRef` to the `<Form>` and `handleFormChange` to its
 * `onChange`; render the `draftStatus` pill. Autosave only fires while
 * `isEditing` is true.
 */
export function useAutosaveDraft(isEditing: boolean) {
  const draftFetcher = useFetcher();
  const formRef = useRef<HTMLFormElement>(null);
  const openedAt = useRef(0);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(null);

  const navigation = useNavigation();
  const { pathname } = useLocation();
  const result = useActionData() as { ok?: boolean } | undefined;
  const submitting = useRef(false);
  submitting.current = navigation.formMethod !== undefined;
  // Whether something typed has been neither sent nor submitted, and the
  // form as last typed in during a submission.
  const pending = useRef(false);
  const typed = useRef<Record<string, string> | null>(null);
  const submission = useRef<{ pending: boolean; isSave: boolean; pathname: string } | null>(null);

  const readForm = () => (formRef.current ? buildDraftSnapshot(new FormData(formRef.current)) : null);

  const send = (snapshot: Record<string, string> | null) => {
    if (!snapshot) return;
    pending.current = false;
    draftFetcher.submit(
      { _action: "autosave", snapshot: JSON.stringify(snapshot), _openedAt: String(openedAt.current) },
      { method: "post" },
    );
  };

  const triggerAutosave = useCallback(() => {
    if (!isEditing || submitting.current) return;
    send(readForm());
  }, [isEditing, draftFetcher]);

  useEffect(() => {
    if (navigation.formData) {
      // What was typed before is in the submission, or is sent once it settles.
      if (debounceRef.current) clearTimeout(debounceRef.current);
      submission.current = {
        pending: pending.current || (submission.current?.pending ?? false),
        isSave: navigation.formData.get("_action") === "update",
        pathname,
      };
      pending.current = false;
      return;
    }
    const settled = submission.current;
    if (!settled) return;
    submission.current = null;
    const snapshot = typed.current ?? readForm();
    typed.current = null;
    const saved = settled.isSave && result?.ok === true;
    if (settled.pathname !== pathname || !(pending.current || (settled.pending && !saved))) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    send(snapshot);
  }, [navigation.formData]);

  // Leaving edit mode drops what was typed and not sent.
  useEffect(() => {
    if (!isEditing) pending.current = false;
  }, [isEditing]);

  const handleFormChange = useCallback(() => {
    if (!isEditing) return;
    pending.current = true;
    if (submitting.current) {
      // After the change has been rendered, so that the hidden inputs hold it too.
      setTimeout(() => {
        if (submitting.current) typed.current = readForm() ?? typed.current;
      }, 0);
    }
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(triggerAutosave, 2000);
  }, [isEditing, triggerAutosave]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [isEditing]);

  // The form's own submission is read from it as it is submitted, and takes the moment then.
  useEffect(() => {
    if (!isEditing) return;
    openedAt.current = Date.now();
    const form = formRef.current;
    const stamp = (event: FormDataEvent) => event.formData.set("_openedAt", String(openedAt.current));
    form?.addEventListener("formdata", stamp);
    return () => form?.removeEventListener("formdata", stamp);
  }, [isEditing]);

  const draftStatus = deriveDraftStatus(draftFetcher.state, draftFetcher.data);

  return { formRef, handleFormChange, draftStatus };
}

// @version v0.12.0
