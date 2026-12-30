/**
 * Link Reassignment List
 *
 * This component is the side-panel list that shows every link the operator
 * has queued for reassignment during a merge or split. Each row carries
 * the source, the proposed new target, and an undo button so the batch can
 * be tweaked before commit.
 *
 * The list shows the links the page loaded, which may be fewer than the
 * record has. `useLinkSelection` holds what a dialog chose: either every
 * link of the record ("select all", however many were loaded) less the
 * rows unticked since, submitted as `selectAll=1` with the count the
 * dialog showed (`expectedCount`) and the unticked ids (`excludedIds`),
 * or the links ticked one by one, submitted as `linkIds`
 * (`SelectionFields`). Unticking or ticking a row after "select all"
 * changes only the exclusions, so the links not loaded stay chosen.
 *
 * @version v0.12.0
 */

import { useState, useCallback, useMemo } from "react";

/** What a merge or split dialog chose (module header). */
export interface LinkSelection {
  /** Every link of the record, loaded or not, less `ids`. */
  all: boolean;
  /** With `all`, the links unticked since; otherwise the links ticked one by one. */
  ids: Set<string>;
}

/**
 * The selection a dialog holds over `links`, the loaded page of a record
 * with `total` links (module header).
 */
export function useLinkSelection(links: DescriptionLink[], total: number, initiallyAll: boolean) {
  const [selection, setSelection] = useState<LinkSelection>(() => ({ all: initiallyAll, ids: new Set() }));
  const reset = useCallback(() => setSelection({ all: initiallyAll, ids: new Set() }), [initiallyAll]);
  const toggle = useCallback(
    (id: string) =>
      setSelection((prev) => {
        const next = new Set(prev.ids);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return { all: prev.all, ids: next };
      }),
    [],
  );
  const selectAll = useCallback(() => setSelection({ all: true, ids: new Set() }), []);
  const deselectAll = useCallback(() => setSelection({ all: false, ids: new Set() }), []);
  const selectedIds = useMemo(
    () => (selection.all ? new Set(links.map((l) => l.id).filter((id) => !selection.ids.has(id))) : selection.ids),
    [selection, links],
  );
  const count = selection.all ? total - selection.ids.size : selection.ids.size;
  return { selection, selectedIds, count, total, reset, toggle, selectAll, deselectAll };
}

/** The hidden inputs that submit `selection` (module header). */
export function SelectionFields({ selection, total }: { selection: LinkSelection; total: number }) {
  return selection.all ? (
    <>
      <input type="hidden" name="selectAll" value="1" />
      <input type="hidden" name="expectedCount" value={String(total)} />
      <input type="hidden" name="excludedIds" value={JSON.stringify(Array.from(selection.ids))} />
      <input type="hidden" name="linkIds" value="[]" />
    </>
  ) : (
    <input type="hidden" name="linkIds" value={JSON.stringify(Array.from(selection.ids))} />
  );
}

export interface DescriptionLink {
  id: string;
  descriptionTitle: string;
  role: string;
}

interface LinkReassignmentListProps {
  links: DescriptionLink[];
  selectedIds: Set<string>;
  onToggle: (id: string) => void;
  defaultChecked: boolean;
  loadMoreLabel: string;
  selectAllLabel: string;
  deselectAllLabel: string;
  onSelectAll: () => void;
  onDeselectAll: () => void;
}

const BATCH_SIZE = 50;

export function LinkReassignmentList({
  links,
  selectedIds,
  onToggle,
  loadMoreLabel,
  selectAllLabel,
  deselectAllLabel,
  onSelectAll,
  onDeselectAll,
}: LinkReassignmentListProps) {
  const [visibleCount, setVisibleCount] = useState(BATCH_SIZE);

  const visibleLinks = links.slice(0, visibleCount);
  const hasMore = links.length > visibleCount;

  const handleLoadMore = useCallback(() => {
    setVisibleCount((prev) => prev + BATCH_SIZE);
  }, []);

  return (
    <div>
      {/* Select all / Deselect all */}
      <div className="mb-2 flex gap-2">
        <button
          type="button"
          onClick={onSelectAll}
          className="text-xs font-medium text-indigo-deep hover:underline"
        >
          {selectAllLabel}
        </button>
        <span className="text-xs text-stone-400">/</span>
        <button
          type="button"
          onClick={onDeselectAll}
          className="text-xs font-medium text-indigo-deep hover:underline"
        >
          {deselectAllLabel}
        </button>
      </div>

      {/* Scrollable list */}
      <div className="max-h-96 overflow-y-auto rounded-lg border border-stone-200">
        {visibleLinks.map((link) => (
          <label
            key={link.id}
            className="font-medium flex cursor-pointer items-center gap-3 border-b border-stone-200 px-3 py-2 last:border-b-0 hover:bg-stone-50"
          >
            <input
              type="checkbox"
              checked={selectedIds.has(link.id)}
              onChange={() => onToggle(link.id)}
              aria-label={link.descriptionTitle}
              className="h-4 w-4 rounded border-stone-200 text-indigo focus:ring-indigo"
            />
            <span className="flex-1 text-sm text-stone-700">
              {link.descriptionTitle}
            </span>
            <span className="rounded bg-stone-100 px-2 py-0.5 text-xs text-stone-700">
              {link.role}
            </span>
          </label>
        ))}
      </div>

      {/* Load more */}
      {hasMore && (
        <button
          type="button"
          onClick={handleLoadMore}
          className="mt-2 text-sm font-medium text-indigo-deep hover:underline"
        >
          {loadMoreLabel}
        </button>
      )}
    </div>
  );
}

// @version v0.12.0
