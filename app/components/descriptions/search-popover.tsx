/**
 * Search Popover
 *
 * This popover is the keyboard-driven search dropdown that queries the
 * descriptions FTS5 index as the user types and surfaces matching records.
 *
 * When no record matches and the page offers it (`onPropose`), the
 * no-match line is followed by "Propose a new record…", which hands the
 * typed name to the page's proposal window.
 *
 * On the project description editor the search names the entry being
 * described (`entryId`), so Fisqua answers whoever may edit that entry's
 * links, a volunteer included, without the records area. On the page of a
 * heading it names the task (`taskId`), for whoever is answering it.
 *
 * @version v0.12.0
 */

import { useState, useEffect, useRef, useCallback } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { Search, Loader2 } from "lucide-react";

interface SearchResult {
  id: string;
  displayName: string;
  code: string | null;
}

interface SearchPopoverProps {
  type: "entity" | "place";
  onSelect: (item: { id: string; name: string; code: string }) => void;
  onClose: () => void;
  excludeIds?: string[];
  /** Offered when no record matches: the typed name, for a record proposal. */
  onPropose?: (query: string) => void;
  /** The entry whose links the search is for, on the project description editor. */
  entryId?: string;
  /** The heading's task the search is for, on its page. */
  taskId?: string;
}

export function SearchPopover({
  type,
  onSelect,
  onClose,
  excludeIds = [],
  onPropose,
  entryId,
  taskId,
}: SearchPopoverProps) {
  const { t } = useTranslation("descriptions_admin");
  const fetcher = useFetcher<SearchResult[]>();
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Close on click outside
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node)
      ) {
        onClose();
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [onClose]);

  const doSearch = useCallback(
    (q: string) => {
      const scope = entryId ? `&entryId=${encodeURIComponent(entryId)}` : taskId ? `&taskId=${encodeURIComponent(taskId)}` : "";
      const endpoint =
        type === "entity"
          ? `/admin/entities?_search=true&q=${encodeURIComponent(q)}${scope}`
          : `/admin/places?_search=true&q=${encodeURIComponent(q)}${scope}`;
      fetcher.load(endpoint);
    },
    [type, fetcher, entryId, taskId]
  );

  function handleChange(value: string) {
    setQuery(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (value.trim().length >= 2) {
      debounceRef.current = setTimeout(() => doSearch(value.trim()), 300);
    }
  }

  const results = (fetcher.data ?? []).filter(
    (r) => !excludeIds.includes(r.id)
  );
  const isLoading = fetcher.state === "loading";

  return (
    <div
      ref={popoverRef}
      className="absolute z-50 mt-1 w-96 rounded-lg border border-stone-200 bg-white p-4 shadow-lg"
    >
      <div className="relative">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => handleChange(e.target.value)}
          placeholder={
            type === "entity" ? t("search_entity") : t("search_place")
          }
          className="w-full rounded-lg border border-stone-200 py-2 pl-10 pr-3 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
        />
      </div>

      <div className="mt-2 max-h-64 overflow-y-auto">
        {isLoading && (
          <div className="flex items-center justify-center py-4">
            <Loader2 className="h-5 w-5 animate-spin text-stone-400" />
          </div>
        )}

        {!isLoading && query.trim().length >= 2 && results.length === 0 && (
          <div className="py-4 text-center">
            <p className="text-sm text-stone-500">{onPropose ? t("proposals:noMatch") : t("no_results")}</p>
            {onPropose && (
              <button
                type="button"
                onClick={() => onPropose(query.trim())}
                className="mt-2 font-sans text-sm font-semibold text-indigo hover:underline"
              >
                {t("proposals:proposeNew")}
              </button>
            )}
          </div>
        )}

        {!isLoading &&
          results.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() =>
                onSelect({
                  id: item.id,
                  name: item.displayName,
                  code: item.code ?? "",
                })
              }
              className="flex w-full items-center justify-between rounded px-3 py-2 text-left hover:bg-stone-50"
            >
              <span className="text-sm text-stone-700">
                {item.displayName}
              </span>
              {item.code && (
                <span className="text-xs text-stone-400">{item.code}</span>
              )}
            </button>
          ))}
      </div>
    </div>
  );
}

// @version v0.12.0
