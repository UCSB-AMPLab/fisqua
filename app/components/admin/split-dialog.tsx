/**
 * Split Dialog
 *
 * This dialog deals with splitting one record into two for vocabulary
 * terms. Walks the operator through picking which linked descriptions
 * follow which side of the split, validates both halves are non-empty,
 * and emits the split payload. Its name and selection reset whenever it
 * opens or is shown for another source, and a consumer can add hidden
 * fields to the submission (`hiddenFields`, as they were when the
 * dialog opened or was shown for its source) and its address
 * (`formAction`). "Select all" chooses every link of the record, loaded
 * or not (`useLinkSelection`, with `totalLinks`). With
 * `requireSelection`, the confirmation stays disabled while no link is
 * chosen. The confirmation is disabled from submission until the
 * navigation it started ends, so it cannot be submitted twice.
 *
 * @version v0.12.0
 */

import { useState, useEffect, useRef } from "react";
import { Form, useNavigation } from "react-router";
import { useTranslation } from "react-i18next";
import {
  LinkReassignmentList,
  SelectionFields,
  useLinkSelection,
  type DescriptionLink,
} from "./link-reassignment-list";

interface SplitDialogProps {
  isOpen: boolean;
  onClose: () => void;
  sourceId: string;
  sourceName: string;
  /**
   * Informational only — the component body does NOT branch on this
   * value. It records which authority surface the dialog is serving
   * (entities, places, or vocabulary terms) for the consumer's own
   * clarity; all label resolution flows through `i18nNamespace`.
   */
  entityType: "entity" | "place" | "vocabulary";
  links: DescriptionLink[];
  i18nNamespace: string;
  /**
   * When provided, the dialog renders a labelled, required text input
   * for the new record's canonical name and submits it as `newName`.
   * The confirm button is disabled while the field is empty. When
   * omitted (entities/places), no name field is rendered and behaviour
   * is unchanged — the split target's name is derived server-side.
   */
  splitNameField?: { label: string; placeholder: string };
  /**
   * The source record's `updatedAt`. When provided (entities/places), it
   * rides the split submission as a hidden `_updatedAt` so the server can
   * reject a split staged against a record modified since the form loaded
   * — the same optimistic-lock guard the update intent uses. Omitted for
   * vocabulary terms, whose action does not carry the guard.
   */
  recordUpdatedAt?: number | string;
  /**
   * Further fields the split submits as hidden inputs, such as the state
   * of the source the page showed, for a server that refuses a split of
   * a source changed since.
   */
  hiddenFields?: Record<string, string>;
  /** The record's full number of links, when `links` is only the loaded page of them. */
  totalLinks?: number;
  /** The address the split submits to; the current address when omitted. */
  formAction?: string;
  /** Whether the split needs at least one link chosen. */
  requireSelection?: boolean;
}

export function SplitDialog({
  isOpen,
  onClose,
  sourceId,
  sourceName,
  entityType,
  links,
  i18nNamespace,
  splitNameField,
  recordUpdatedAt,
  hiddenFields,
  totalLinks,
  formAction,
  requireSelection,
}: SplitDialogProps) {
  const { t } = useTranslation(i18nNamespace);
  const dialogRef = useRef<HTMLDivElement>(null);

  const total = totalLinks ?? links.length;
  // defaultChecked=false: no links selected by default
  const linkSelection = useLinkSelection(links, total, false);
  const { reset: resetSelection } = linkSelection;
  // The page's fields (`hiddenFields`, such as the source's status) as
  // they were when the dialog opened or was shown for this source: a
  // revalidation while it is open does not change what it submits.
  const latestFields = useRef(hiddenFields);
  latestFields.current = hiddenFields;
  const [fieldsAsOpened, setFieldsAsOpened] = useState(hiddenFields);
  const [newName, setNewName] = useState("");

  const navigation = useNavigation();
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => {
    if (navigation.state === "idle") setSubmitted(false);
  }, [navigation.state]);

  // Reset when the dialog opens, and when it is shown for another
  // source, so no name or selection made for one record is submitted
  // for another.
  useEffect(() => {
    resetSelection();
    setNewName("");
    setSubmitted(false);
    setFieldsAsOpened(latestFields.current);
  }, [isOpen, sourceId, resetSelection]);

  // Focus trap
  useEffect(() => {
    if (isOpen && dialogRef.current) {
      dialogRef.current.focus();
    }
  }, [isOpen]);

  // Handle Escape key
  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-labelledby="split-dialog-title"
        tabIndex={-1}
        className="max-w-2xl rounded-lg bg-white p-6 shadow-lg focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <h2
          id="split-dialog-title"
          className="font-serif text-lg font-semibold text-stone-700"
        >
          {t("splitTitle")}
        </h2>
        <p className="mt-1 text-sm text-stone-500">
          {t("splitSubtitle", { name: sourceName })}
        </p>

        {splitNameField && (
          <div className="mt-4">
            <label
              htmlFor="split-new-name"
              className="block text-sm font-medium text-indigo"
            >
              {splitNameField.label}
            </label>
            <input
              id="split-new-name"
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={splitNameField.placeholder}
              required
              autoFocus
              className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            />
          </div>
        )}

        {links.length > 0 && (
          <div className="mt-4">
            <LinkReassignmentList
              links={links}
              selectedIds={linkSelection.selectedIds}
              onToggle={linkSelection.toggle}
              defaultChecked={false}
              loadMoreLabel={t("loadMore")}
              selectAllLabel={t("selectAll")}
              deselectAllLabel={t("deselectAll")}
              onSelectAll={linkSelection.selectAll}
              onDeselectAll={linkSelection.deselectAll}
            />
          </div>
        )}

        <div className="mt-4 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
          >
            {t("splitCancel")}
          </button>
          <Form method="post" action={formAction} onSubmit={() => setSubmitted(true)}>
            <input type="hidden" name="_action" value="split" />
            {recordUpdatedAt != null && (
              <input
                type="hidden"
                name="_updatedAt"
                value={String(recordUpdatedAt)}
              />
            )}
            {Object.entries(fieldsAsOpened ?? {}).map(([name, value]) => (
              <input key={name} type="hidden" name={name} value={value} />
            ))}
            <SelectionFields selection={linkSelection.selection} total={total} />
            {splitNameField && (
              <input type="hidden" name="newName" value={newName} />
            )}
            <button
              type="submit"
              disabled={
                submitted ||
                (splitNameField ? !newName.trim() : false) ||
                (requireSelection ? linkSelection.count === 0 : false)
              }
              className="rounded-md bg-indigo px-4 py-2 text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t("splitConfirm")}
            </button>
          </Form>
        </div>
      </div>
    </div>
  );
}

// @version v0.12.0
