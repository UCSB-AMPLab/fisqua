/**
 * Place Linker
 *
 * This dialog deals with linking a place authority record to the current
 * description, with typeahead search, role picker, and inline create-new
 * flow.
 *
 * The role picker offers the federation's approved place roles, in
 * order (`roles`, from the page's loader), and a new link starts on the
 * first of them. A link shows its role's label from the federation's
 * list, and a code the list does not hold as the code. An edit also
 * offers the link's current code when the list does not.
 *
 * A new link and an edit each set the link's attribution certainty
 * (`AttributionCertaintySelect`); an edit sends it only when the person
 * changed it from the value read when the editor opened
 * (`certaintyEditField`), not from links reloaded since. A link
 * marked probable or possible shows the qualifier next to the place's
 * name.
 *
 * When no record matches the search, the page may offer a record proposal
 * (`onPropose`), and the names proposed from the description that wait
 * for review are listed with «Por aprobar» (`PendingProposals`).
 *
 * On the project description editor the linker edits an entry's links
 * (`entryId`): the search names the entry, each link carries the values
 * the page read (`asRead`), which an edit or a removal sends back so the
 * action can refuse a link changed since, and the action's refusals
 * (`entry_link_error_<code>`) are shown above the list. A removal sends
 * the values read when its confirmation opened, and the confirmation
 * closes once the page reloads the link with other values.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { Pencil, X, Plus } from "lucide-react";
import { SearchPopover } from "./search-popover";
import { PendingProposals, type PendingItem } from "~/components/authorities/pending-proposals";
import {
  AttributionCertaintyQualifier,
  AttributionCertaintySelect,
  certaintyEditField,
  startCertaintyEdit,
  type CertaintyEdit,
} from "./attribution-certainty";
import { placeRoleLabel, withCurrentOption, type RolePickers } from "~/lib/role-options";
import { isEntryLinkRefusal } from "~/lib/entry-link-refusals";

export interface DescriptionPlaceLink {
  id: string;
  descriptionId: string;
  placeId: string;
  role: string;
  roleNote: string | null;
  attributionCertainty?: string | null;
  /** On an entry's link: the link as the page read it, JSON, sent back with an edit or a removal. */
  asRead?: string;
  createdAt: number;
  placeLabel: string;
  placeCode: string | null;
}

interface PlaceLinkerProps {
  descriptionId: string;
  links: DescriptionPlaceLink[];
  roles: RolePickers;
  isEditing: boolean;
  /** Offered in the search when no record matches: opens the page's record proposal window. */
  onPropose?: (name: string) => void;
  /** The proposals citing this description that wait on someone. */
  pending?: PendingItem[];
  /** Reopens a sent-back proposal, prefilled, for its proposer to resend. */
  onResend?: (taskId: string) => void;
  /** The entry whose links these are, on the project description editor. */
  entryId?: string;
  /**
   * On an approved entry, the links whose role the federation no longer
   * approves, which an admin or a lead may give another role and nothing
   * else (`../../lib/entry-links.server.ts`).
   */
  roleFixIds?: readonly string[];
}

interface SelectedPlace {
  id: string;
  name: string;
  code: string;
}

export function PlaceLinker({
  descriptionId,
  links,
  roles,
  isEditing,
  onPropose,
  pending = [],
  onResend,
  entryId,
  roleFixIds,
}: PlaceLinkerProps) {
  const { t } = useTranslation("descriptions_admin");
  const fetcher = useFetcher();
  // The federation's approved place roles; a new link starts on the first.
  const roleOptions = roles.placeOptions;
  const firstRole = roleOptions[0]?.value ?? "";
  const labelOf = (link: DescriptionPlaceLink) => placeRoleLabel(roles.labels, link.role);
  const [showSearch, setShowSearch] = useState(false);
  const [selectedPlace, setSelectedPlace] = useState<SelectedPlace | null>(
    null
  );
  const [addRole, setAddRole] = useState<string>(firstRole);
  const [addCertainty, setAddCertainty] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  // An entry link's values as read when editing began; the save sends them back.
  const [editAsRead, setEditAsRead] = useState<string | undefined>(undefined);
  const [editRole, setEditRole] = useState("");
  // The certainty read when the editor opened, and the draft.
  const [editCertainty, setEditCertainty] = useState<CertaintyEdit>(startCertaintyEdit(null));
  // The link whose removal waits for confirmation, with its values as read when the confirmation opened.
  const [confirmRemove, setConfirmRemove] = useState<{ id: string; asRead: string | undefined } | null>(null);
  // A confirmation closes when the page reloads the link with other values (a split or a merge repointed it, say).
  const confirmRemoveId = confirmRemove && links.some((l) => l.id === confirmRemove.id && l.asRead === confirmRemove.asRead) ? confirmRemove.id : null;
  if (confirmRemove && !confirmRemoveId) setConfirmRemove(null);

  const existingPlaceIds = links.map((l) => l.placeId);

  function handleSelect(item: { id: string; name: string; code: string }) {
    setSelectedPlace(item);
    setShowSearch(false);
  }

  function handleConfirmAdd() {
    if (!selectedPlace) return;
    fetcher.submit(
      {
        _action: "link_place",
        descriptionId,
        placeId: selectedPlace.id,
        role: addRole,
        attributionCertainty: addCertainty,
      },
      { method: "post" }
    );
    resetAddForm();
  }

  function resetAddForm() {
    setSelectedPlace(null);
    setShowSearch(false);
    setAddRole(firstRole);
    setAddCertainty("");
  }

  function startEdit(link: DescriptionPlaceLink) {
    setEditingId(link.id);
    setEditAsRead(link.asRead);
    setEditRole(link.role);
    setEditCertainty(startCertaintyEdit(link.attributionCertainty));
  }

  function handleSaveEdit() {
    if (!editingId) return;
    const link = links.find((l) => l.id === editingId);
    fetcher.submit(
      {
        _action: "update_place_link",
        linkId: editingId,
        ...(editAsRead !== undefined ? { asRead: editAsRead } : {}),
        role: editRole,
        ...certaintyEditField(editCertainty),
      },
      { method: "post" }
    );
    setEditingId(null);
  }

  function handleRemove(linkId: string) {
    const link = links.find((l) => l.id === linkId);
    // The values as read when the confirmation opened, so a link changed since is refused, not removed.
    const asRead = confirmRemove?.id === linkId ? confirmRemove.asRead : link?.asRead;
    fetcher.submit(
      { _action: "remove_place_link", linkId, ...(asRead !== undefined ? { asRead } : {}) },
      { method: "post" }
    );
    setConfirmRemove(null);
  }

  // A refusal the action gives for an entry's link.
  const refusal = (fetcher.data as { error?: unknown } | undefined)?.error;

  return (
    <div>
      {isEntryLinkRefusal(refusal) && fetcher.state === "idle" && (
        <p role="alert" className="mb-2 rounded border border-madder-soft bg-madder-tint px-3 py-2 text-sm text-madder-deep">
          {t(`entry_link_error_${refusal}`)}
        </p>
      )}
      {/* Linked place list */}
      {links.length > 0 && (
        <ul className="space-y-2">
          {links.map((link) => (
            <li
              key={link.id}
              className="flex items-center gap-2 rounded border border-stone-200 px-3 py-2"
            >
              {/* Content area */}
              {editingId === link.id ? (
                /* Inline edit mode */
                <div className="flex flex-1 items-center gap-2">
                  <select
                    value={editRole}
                    onChange={(e) => setEditRole(e.target.value)}
                    className="rounded border border-stone-200 px-2 py-1 text-sm"
                  >
                    {withCurrentOption(roleOptions, link.role, labelOf(link)).map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  {isEditing && (
                    <AttributionCertaintySelect
                      value={editCertainty.draft}
                      onChange={(draft) => setEditCertainty({ ...editCertainty, draft })}
                      className="rounded border border-stone-200 px-2 py-1 text-sm"
                    />
                  )}
                  <button
                    type="button"
                    onClick={handleSaveEdit}
                    className="rounded bg-indigo px-3 py-1 text-xs font-semibold text-parchment hover:bg-indigo-deep"
                  >
                    {t("save_changes")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingId(null)}
                    className="text-xs text-stone-500 hover:text-stone-700"
                  >
                    {t("link_cancel")}
                  </button>
                </div>
              ) : (
                /* Display mode */
                <div className="flex flex-1 items-center gap-2">
                  <span className="text-sm text-stone-700">
                    {link.placeLabel}
                  </span>
                  <AttributionCertaintyQualifier value={link.attributionCertainty} />
                  <span className="rounded bg-indigo-tint px-1.5 py-0.5 text-xs font-medium text-indigo-deep">
                    {labelOf(link)}
                  </span>
                </div>
              )}

              {/* Action buttons (edit mode, not inline editing) */}
              {(isEditing || roleFixIds?.includes(link.id)) && editingId !== link.id && (
                <div className="flex gap-1">
                  <button
                    type="button"
                    aria-label={t("aria_edit_link")}
                    onClick={() => startEdit(link)}
                    className="text-stone-500 hover:text-stone-700"
                  >
                    <Pencil className="h-4 w-4" />
                  </button>
                  {!isEditing ? null : confirmRemoveId === link.id ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleRemove(link.id)}
                        className="text-xs font-semibold text-madder hover:underline"
                      >
                        {t("remove_link_button")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRemove(null)}
                        className="text-xs text-stone-500 hover:text-stone-700"
                      >
                        {t("link_cancel")}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      aria-label={t("aria_remove_link", {
                        name: link.placeLabel,
                      })}
                      onClick={() => setConfirmRemove({ id: link.id, asRead: link.asRead })}
                      className="text-stone-500 hover:text-madder"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {links.length === 0 && !isEditing && (
        <p className="text-sm text-stone-500">{"\u2014"}</p>
      )}

      {/* Add place flow */}
      <PendingProposals items={pending} onResend={onResend} />

      {isEditing && !selectedPlace && (
        <div className="relative mt-3">
          <button
            type="button"
            onClick={() => setShowSearch(!showSearch)}
            className="inline-flex items-center gap-1 text-sm font-semibold text-indigo-deep hover:text-indigo"
          >
            <Plus className="h-4 w-4" />
            {t("add_place")}
          </button>
          {showSearch && (
            <SearchPopover
              type="place"
              onSelect={handleSelect}
              onClose={() => setShowSearch(false)}
              entryId={entryId}
              excludeIds={existingPlaceIds}
              onPropose={
                onPropose
                  ? (name) => {
                      setShowSearch(false);
                      onPropose(name);
                    }
                  : undefined
              }
            />
          )}
        </div>
      )}

      {/* Selected place — role form */}
      {isEditing && selectedPlace && (
        <div className="mt-3 space-y-2 rounded border border-stone-200 p-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-stone-700">
              {selectedPlace.name}
            </span>
            <button
              type="button"
              onClick={() => setSelectedPlace(null)}
              className="text-stone-500 hover:text-stone-700"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-indigo">
              {t("role_label")}
            </label>
            <select
              value={addRole}
              onChange={(e) => setAddRole(e.target.value)}
              className="w-full rounded border border-stone-200 px-2 py-1 text-sm"
            >
              {roleOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-indigo">
              {t("attribution_certainty_label")}
            </label>
            <AttributionCertaintySelect value={addCertainty} onChange={setAddCertainty} />
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleConfirmAdd}
              className="rounded bg-indigo px-3 py-1 text-xs font-semibold text-parchment hover:bg-indigo-deep"
            >
              {t("link_confirm")}
            </button>
            <button
              type="button"
              onClick={resetAddForm}
              className="text-xs text-stone-500 hover:text-stone-700"
            >
              {t("link_cancel")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* @version v0.12.0 */
