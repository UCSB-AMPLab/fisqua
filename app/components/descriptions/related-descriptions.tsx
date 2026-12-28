/**
 * Related Descriptions
 *
 * This component deals with the list of descriptions related to the one
 * open in the description editor, beside its related materials text. A
 * link between two descriptions holds both ways, so the list shows the
 * links made from this description and those made from the other: each
 * row gives the other description's reference code and title and opens
 * it.
 *
 * While the page is in edit mode, "Add related description" opens a
 * search of the workspace's descriptions by title or reference code
 * (two characters at least, sent after a short pause, as the record
 * pages' description search does), which leaves out this description
 * and those already related; choosing one adds the link. The search
 * answer names the query it answers, and results show only while that
 * query is the one in the field; any change to the field drops them, and
 * an answer to a request sent before that change is dropped too, so a
 * retyped query shows nothing until its own answer comes back. Typing in the search does not reach the description
 * form's change handler, so it never autosaves a draft. Each row has
 * Remove. The writes go to the page's own action through fetchers
 * (`link_description`, `remove_description_link`,
 * `search_related_descriptions`), so they never submit the description
 * form around them, and the page's loader reloads the list after each.
 * A refusal (`self`, `duplicate`, `not_found`, `not_linked`) is shown
 * above the list under its own message; a success under its own.
 *
 * Out of edit mode the list is read-only, and an empty list shows a
 * dash, as the other linkers do.
 *
 * @version v0.12.0
 */

import { useEffect, useRef, useState } from "react";
import { Link, useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { Loader2, Plus, Search, X } from "lucide-react";

export interface RelatedDescriptionItem {
  linkId: string;
  id: string;
  referenceCode: string;
  title: string;
}

interface SearchResult {
  id: string;
  referenceCode: string;
  title: string;
  descriptionLevel: string;
}

// A search answer and the query, trimmed, it answers.
interface SearchAnswer {
  q: string;
  results: SearchResult[];
}

type ActionResult = { ok: true; message: string } | { ok: false; error: string };

const REFUSALS = new Set(["self", "duplicate", "not_found", "not_linked"]);

interface RelatedDescriptionsProps {
  descriptionId: string;
  links: RelatedDescriptionItem[];
  isEditing: boolean;
  label: React.ReactNode;
}

export function RelatedDescriptions({ descriptionId, links, isEditing, label }: RelatedDescriptionsProps) {
  const { t } = useTranslation("descriptions_admin");
  const writer = useFetcher<ActionResult>();
  const [adding, setAdding] = useState(false);
  const result = writer.state === "idle" ? writer.data : undefined;

  return (
    <div>
      <span className="mb-1 block text-sm font-medium text-stone-700">{label}</span>
      {result && !result.ok && (
        <p role="alert" className="mb-2 rounded border border-madder-soft bg-madder-tint px-3 py-2 text-sm text-madder-deep">
          {REFUSALS.has(result.error) ? t(`related_description_error_${result.error}`) : t("error_generic")}
        </p>
      )}
      {result && result.ok && (
        <p role="status" className="mb-2 text-sm text-verdigris-deep">
          {t(`success_${result.message}`)}
        </p>
      )}

      {links.length > 0 && (
        <ul className="space-y-2">
          {links.map((link) => (
            <li key={link.linkId} className="flex items-start gap-2 rounded border border-stone-200 px-3 py-2">
              <Link to={`/admin/descriptions/${link.id}`} className="min-w-0 flex-1 text-sm text-stone-700 hover:text-indigo hover:underline">
                <span className="font-mono text-xs text-stone-500">{link.referenceCode}</span>{" "}
                <span>{link.title}</span>
              </Link>
              {isEditing && (
                <button
                  type="button"
                  aria-label={t("aria_remove_link", { name: link.referenceCode })}
                  onClick={() => writer.submit({ _action: "remove_description_link", linkId: link.linkId }, { method: "post" })}
                  className="flex items-center gap-1 text-xs font-semibold text-madder hover:underline"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                  {t("remove_link_button")}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {links.length === 0 && !isEditing && <p className="text-sm text-stone-500">{"—"}</p>}

      {isEditing && (
        <div className="relative mt-2">
          <button
            type="button"
            onClick={() => setAdding((open) => !open)}
            className="flex items-center gap-1 text-sm font-semibold text-indigo hover:underline"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {t("related_description_add")}
          </button>
          {adding && (
            <RelatedDescriptionSearch
              onSelect={(toId) => {
                writer.submit({ _action: "link_description", toId }, { method: "post" });
                setAdding(false);
              }}
              onClose={() => setAdding(false)}
              descriptionId={descriptionId}
            />
          )}
        </div>
      )}
    </div>
  );
}

function RelatedDescriptionSearch({
  onSelect,
  onClose,
  descriptionId,
}: {
  onSelect: (id: string) => void;
  onClose: () => void;
  descriptionId: string;
}) {
  const { t } = useTranslation("descriptions_admin");
  const search = useFetcher<SearchAnswer>();
  const [query, setQuery] = useState("");
  // The answer on show: taken from the fetcher only when it answers the
  // query in the field, and dropped whenever the query changes.
  const [answer, setAnswer] = useState<SearchAnswer | null>(null);
  // Whether the query in the field has been sent. A new request cancels
  // the one before it, so an answer that comes while this is false is to
  // an earlier request, even when it was for the same query.
  const sent = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) onClose();
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [onClose]);

  useEffect(() => {
    setAnswer(null);
    sent.current = false;
    const q = query.trim();
    if (q.length < 2) return;
    const timer = setTimeout(() => {
      sent.current = true;
      search.submit({ _action: "search_related_descriptions", q }, { method: "post" });
    }, 300);
    return () => clearTimeout(timer);
  }, [query]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (sent.current && search.data && search.data.q === query.trim()) setAnswer(search.data);
  }, [search.data]); // eslint-disable-line react-hooks/exhaustive-deps

  // Results show only while they answer the query in the field.
  const current = query.trim();
  const answered = current.length >= 2 && answer !== null && answer.q === current;
  const results = answered ? answer.results.filter((r) => r.id !== descriptionId) : [];
  const isLoading = search.state !== "idle";

  return (
    <div
      ref={popoverRef}
      // The search sits inside the description form: its typing is not a
      // change to the form, so it must not reach the form's autosave.
      onChange={(e) => e.stopPropagation()}
      className="absolute z-50 mt-1 w-96 rounded-lg border border-stone-200 bg-white p-4 shadow-lg"
    >
      <div className="relative">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // Enter would submit the description form around the search.
            if (e.key === "Enter") e.preventDefault();
            if (e.key === "Escape") onClose();
          }}
          placeholder={t("search_descriptions")}
          className="w-full rounded-lg border border-stone-200 py-2 pl-10 pr-3 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
        />
      </div>
      <div className="mt-2 max-h-64 overflow-y-auto">
        {isLoading && (
          <div className="flex items-center justify-center py-4">
            <Loader2 className="h-5 w-5 animate-spin text-stone-400" />
          </div>
        )}
        {!isLoading && answered && results.length === 0 && (
          <p className="py-4 text-center text-sm text-stone-500">{t("no_results")}</p>
        )}
        {!isLoading &&
          results.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelect(item.id)}
              className="flex w-full items-center justify-between gap-3 rounded px-3 py-2 text-left hover:bg-stone-50"
            >
              <span className="min-w-0 truncate text-sm text-stone-700">{item.title}</span>
              <span className="shrink-0 font-mono text-xs text-stone-400">{item.referenceCode}</span>
            </button>
          ))}
      </div>
    </div>
  );
}

// @version v0.12.0
