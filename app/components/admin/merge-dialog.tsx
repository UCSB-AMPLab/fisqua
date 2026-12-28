/**
 * Merge Dialog
 *
 * This dialog deals with merging two records — used across entities,
 * places, and vocabulary terms. Shows a side-by-side comparison, collects
 * the winning field values, and emits the merge payload; the commit itself
 * runs through the parent form action so the audit log stays owned by the
 * server.
 *
 * The search for the record or term to merge into loads the list
 * route's `_search` JSON through a fetcher (`mergeSearchPath`), which
 * runs that route's loader alone; a plain fetch of the address would be
 * a document request, which renders the list page and fails.
 *
 * The dialog resets only when it opens or is shown for another source:
 * the parent's renders, such as the one each search answer causes, keep
 * the search text, its results and the selection. Its count is the
 * record's full number of links (`totalLinks`), and "select all" chooses
 * every one of them, loaded or not (`useLinkSelection`). The confirmation
 * carries the target's status as its search result showed it
 * (`targetStatusAsRead`) and any fields the page adds (`hiddenFields`),
 * as they were when the dialog opened or was shown for its source,
 * submits to `formAction` when given, and stays disabled from submission
 * until the navigation it started ends.
 *
 * @version v0.12.0
 */

import { useState, useEffect, useCallback, useRef } from "react";
import { Form, useFetcher, useNavigation } from "react-router";
import { currentSearchResults, mergeSearchPath } from "~/lib/merge-search";
import { useTranslation } from "react-i18next";
import { Search } from "lucide-react";
import {
  LinkReassignmentList,
  SelectionFields,
  useLinkSelection,
  type DescriptionLink,
} from "./link-reassignment-list";

interface SearchResult {
  id: string;
  displayName: string;
  code: string;
  /** The target's status as the search read it, carried as `targetStatusAsRead`. */
  status?: string;
}

interface MergeDialogProps {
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
  searchEndpoint: string;
  i18nNamespace: string;
  /**
   * The source record's `updatedAt`. When provided (entities/places), it
   * rides the merge submission as a hidden `_updatedAt` so the server can
   * reject a merge staged against a record modified since the form loaded
   * — the same optimistic-lock guard the update intent uses. Omitted for
   * vocabulary terms, whose action does not carry the guard.
   */
  recordUpdatedAt?: number | string;
  /** The record's full number of links, when `links` is only the loaded page of them. */
  totalLinks?: number;
  /** The address the merge submits to; the current address when omitted. */
  formAction?: string;
  /** Further fields the merge submits as hidden inputs, such as the source's state as the page showed it. */
  hiddenFields?: Record<string, string>;
}

export function MergeDialog({
  isOpen,
  onClose,
  sourceId,
  sourceName,
  entityType,
  links,
  searchEndpoint,
  i18nNamespace,
  recordUpdatedAt,
  totalLinks,
  formAction,
  hiddenFields,
}: MergeDialogProps) {
  const { t } = useTranslation(i18nNamespace);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Steps: 1 = select target, 2 = reassign links
  const [step, setStep] = useState<1 | 2>(1);
  const [searchQuery, setSearchQuery] = useState("");
  // The list route answers `_search` with JSON; a fetcher runs its loader
  // alone and returns the array (`mergeSearchPath`).
  const searchFetcher = useFetcher<SearchResult[]>();
  // The query the last load was made for: an earlier query's answer is not shown.
  const [requestedFor, setRequestedFor] = useState<string | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<SearchResult | null>(
    null
  );
  const total = totalLinks ?? links.length;
  const linkSelection = useLinkSelection(links, total, true);
  const { reset: resetSelection } = linkSelection;
  // The page's fields (`hiddenFields`, such as the source's status) as
  // they were when the dialog opened or was shown for this source: a
  // revalidation while it is open does not change what it submits.
  const latestFields = useRef(hiddenFields);
  latestFields.current = hiddenFields;
  const [fieldsAsOpened, setFieldsAsOpened] = useState(hiddenFields);

  // Disabled from submission until the navigation it started ends: on
  // success the page moves to the survivor and closes the dialog; on a
  // refusal the navigation ends on this page and the dialog can be used
  // again.
  const navigation = useNavigation();
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => {
    if (navigation.state === "idle") setSubmitted(false);
  }, [navigation.state]);

  // Reset only when the dialog opens or is shown for another source.
  useEffect(() => {
    setStep(1);
    setSearchQuery("");
    setRequestedFor(null);
    setSelectedTarget(null);
    setSubmitted(false);
    resetSelection();
    setFieldsAsOpened(latestFields.current);
  }, [isOpen, sourceId, resetSelection]);

  // Focus trap: focus the dialog when opened
  useEffect(() => {
    if (isOpen && dialogRef.current) {
      dialogRef.current.focus();
    }
  }, [isOpen, step]);

  // Search with debounce
  useEffect(() => {
    if (!searchQuery.trim() || step !== 1) return;
    const timer = setTimeout(() => {
      setRequestedFor(searchQuery.trim());
      searchFetcher.load(mergeSearchPath(searchEndpoint, searchQuery, sourceId));
    }, 300);
    return () => clearTimeout(timer);
    // `load` is stable across renders; the fetcher object is not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery, searchEndpoint, sourceId, step]);
  const searchResults: SearchResult[] =
    step === 1 ? currentSearchResults<SearchResult>(searchQuery, requestedFor, searchFetcher.data, searchFetcher.state) : [];

  const handleSelectTarget = useCallback(
    (result: SearchResult) => {
      setSelectedTarget(result);
      if (total > 0) {
        setStep(2);
      }
      // If no links, stay on step 1 but show confirm button
    },
    [total]
  );

  /** The hidden fields every confirmation carries. */
  const confirmationFields = (target: SearchResult) => (
    <>
      <input type="hidden" name="_action" value="merge" />
      {recordUpdatedAt != null && (
        <input type="hidden" name="_updatedAt" value={String(recordUpdatedAt)} />
      )}
      {Object.entries(fieldsAsOpened ?? {}).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <input type="hidden" name="targetId" value={target.id} />
      <input type="hidden" name="targetStatusAsRead" value={target.status ?? ""} />
    </>
  );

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

  const showConfirmOnStep1 = selectedTarget && total === 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-labelledby="merge-dialog-title"
        tabIndex={-1}
        className="max-w-2xl rounded-lg bg-white p-6 shadow-lg focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Step 1: Select target */}
        {step === 1 && (
          <>
            <h2
              id="merge-dialog-title"
              className="font-serif text-lg font-semibold text-stone-700"
            >
              {t("mergeTitle")}
            </h2>

            <div className="relative mt-4">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t("mergeSearch")}
                autoFocus
                className="w-full rounded-lg border border-stone-200 py-2 pl-9 pr-3 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
              />
            </div>

            {/* Search results */}
            {searchResults.length > 0 && (
              <div className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-stone-200">
                {searchResults.map((result) => (
                  <button
                    key={result.id}
                    type="button"
                    onClick={() => handleSelectTarget(result)}
                    className="flex w-full items-center justify-between border-b border-stone-200 px-3 py-2 text-left text-sm last:border-b-0 hover:bg-stone-50"
                  >
                    <span className="text-stone-700">
                      {result.displayName}
                    </span>
                    <span className="text-xs text-stone-500">
                      {result.code}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {/* Confirm button when no links to reassign */}
            {showConfirmOnStep1 && (
              <div className="mt-4 rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-700">
                {t("mergeReassignSubtitle", {
                  name: sourceName,
                  count: 0,
                })}
              </div>
            )}

            <div className="mt-4 flex justify-end gap-3">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
              >
                {t("mergeCancel")}
              </button>
              {showConfirmOnStep1 && (
                <Form method="post" action={formAction} onSubmit={() => setSubmitted(true)}>
                  {confirmationFields(selectedTarget)}
                  <input type="hidden" name="linkIds" value="[]" />
                  <button
                    type="submit"
                    disabled={submitted}
                    className="rounded-md bg-indigo px-4 py-2 text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {t("mergeConfirm")}
                  </button>
                </Form>
              )}
            </div>
          </>
        )}

        {/* Step 2: Reassign links */}
        {step === 2 && selectedTarget && (
          <>
            <h2
              id="merge-dialog-title"
              className="font-serif text-lg font-semibold text-stone-700"
            >
              {t("mergeReassignTitle")}
            </h2>
            <p className="mt-1 text-sm text-stone-500">
              {t("mergeReassignSubtitle", {
                name: sourceName,
                count: total,
              })}
            </p>

            <div className="mt-4">
              <LinkReassignmentList
                links={links}
                selectedIds={linkSelection.selectedIds}
                onToggle={linkSelection.toggle}
                defaultChecked={true}
                loadMoreLabel={t("loadMore")}
                selectAllLabel={t("selectAll")}
                deselectAllLabel={t("deselectAll")}
                onSelectAll={linkSelection.selectAll}
                onDeselectAll={linkSelection.deselectAll}
              />
            </div>

            <div className="mt-4 flex justify-end gap-3">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
              >
                {t("mergeCancel")}
              </button>
              <Form method="post" action={formAction} onSubmit={() => setSubmitted(true)}>
                {confirmationFields(selectedTarget)}
                <SelectionFields selection={linkSelection.selection} total={total} />
                <button
                  type="submit"
                  disabled={submitted}
                  className="rounded-md bg-indigo px-4 py-2 text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t("mergeConfirm")}
                </button>
              </Form>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// @version v0.12.0
