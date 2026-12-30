/**
 * Entity Linker
 *
 * This dialog deals with linking an entity authority record to the current
 * description, with typeahead search, role picker, and inline create-new
 * flow.
 *
 * An edit or a removal sends back the link's relation as the loader read
 * it (`relationAsReadFields`), so the action can refuse a link whose
 * relation changed since. A link that is a relation side is refused by
 * the action; that refusal, and one for a relation changed since the
 * read, is shown above the list under its own message
 * (`link_error_<code>`).
 *
 * The role picker offers the federation's approved roles, grouped as its
 * lists group them (`roles`, from the page's loader), and a new link
 * starts on the first of them. A link shows its role's label from the
 * federation's lists: a relation side from the relation roles, any other
 * link from the document roles, and a code the lists do not hold as the
 * code. A link says it is a relation side by its relation as read, or,
 * on the Reader page, which reads no relation, by `relationSide`. An edit also offers the link's current code when the list does
 * not.
 *
 * A new link and an edit each set the link's attribution certainty
 * (`AttributionCertaintySelect`); an edit sends it only when the person
 * changed it from the value read when the editor opened
 * (`certaintyEditField`), not from links reloaded since. A link
 * marked probable or possible shows the qualifier next to the person's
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

import { Fragment, useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import {
  ArrowUp,
  ArrowDown,
  Pencil,
  X,
  Plus,
} from "lucide-react";
import { SearchPopover } from "./search-popover";
import { PendingProposals, type PendingItem } from "~/components/authorities/pending-proposals";
import {
  AttributionCertaintyQualifier,
  AttributionCertaintySelect,
  certaintyEditField,
  startCertaintyEdit,
  type CertaintyEdit,
} from "./attribution-certainty";
import {
  entityRoleLabel,
  entityRoleOptions,
  withCurrentGroup,
  type RoleOptionGroup,
  type RolePickers,
} from "~/lib/role-options";
import { isRelationRefusal, isRelationSide, relationAsReadFields } from "~/lib/relation-as-read";
import { isEntryLinkRefusal } from "~/lib/entry-link-refusals";

export interface DescriptionEntityLink {
  id: string;
  descriptionId: string;
  entityId: string;
  role: string;
  roleNote: string | null;
  sequence: number;
  honorific: string | null;
  function: string | null;
  nameAsRecorded: string | null;
  attributionCertainty?: string | null;
  /** On an entry's link: the link as the page read it, JSON, sent back with an edit or a removal. */
  asRead?: string;
  createdAt: number;
  entityDisplayName: string;
  entityCode: string | null;
  /** The link it names, as read: set on a relation side. */
  relatedTo?: string | null;
  /** The links naming it, as read, sorted. */
  namedBy?: string[];
  /** Whether it is a relation side, for a page that reads no relation (the Reader page). */
  relationSide?: boolean;
}

interface EntityLinkerProps {
  descriptionId: string;
  links: DescriptionEntityLink[];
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

interface SelectedEntity {
  id: string;
  name: string;
  code: string;
}

export function EntityLinker({
  descriptionId,
  links,
  roles,
  isEditing,
  onPropose,
  pending = [],
  onResend,
  entryId,
  roleFixIds,
}: EntityLinkerProps) {
  const { t } = useTranslation("descriptions_admin");
  const fetcher = useFetcher();
  // The federation's approved roles, grouped; a new link starts on the first.
  const roleGroups = roles.entityGroups;
  const firstRole = entityRoleOptions(roles)[0]?.value ?? "";
  const labelOf = (link: DescriptionEntityLink) =>
    entityRoleLabel(
      roles.labels,
      link.role,
      link.relationSide ?? isRelationSide({ relatedTo: link.relatedTo ?? null, namedBy: link.namedBy ?? [] }),
    );
  const [showSearch, setShowSearch] = useState(false);
  const [selectedEntity, setSelectedEntity] = useState<SelectedEntity | null>(
    null
  );
  const [addRole, setAddRole] = useState<string>(firstRole);
  const [addHonorific, setAddHonorific] = useState("");
  const [addFunction, setAddFunction] = useState("");
  const [addNameAsRecorded, setAddNameAsRecorded] = useState("");
  const [addCertainty, setAddCertainty] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  // An entry link's values as read when editing began; the save sends them back.
  const [editAsRead, setEditAsRead] = useState<string | undefined>(undefined);
  const [editRole, setEditRole] = useState("");
  const [editHonorific, setEditHonorific] = useState("");
  const [editFunction, setEditFunction] = useState("");
  const [editNameAsRecorded, setEditNameAsRecorded] = useState("");
  // The certainty read when the editor opened, and the draft.
  const [editCertainty, setEditCertainty] = useState<CertaintyEdit>(startCertaintyEdit(null));
  // The link whose removal waits for confirmation, with its values as read when the confirmation opened.
  const [confirmRemove, setConfirmRemove] = useState<{ id: string; asRead: string | undefined } | null>(null);
  // A confirmation closes when the page reloads the link with other values (a split or a merge repointed it, say).
  const confirmRemoveId = confirmRemove && links.some((l) => l.id === confirmRemove.id && l.asRead === confirmRemove.asRead) ? confirmRemove.id : null;
  if (confirmRemove && !confirmRemoveId) setConfirmRemove(null);

  const existingEntityIds = links.map((l) => l.entityId);

  function handleSelect(item: { id: string; name: string; code: string }) {
    setSelectedEntity(item);
    setShowSearch(false);
  }

  function handleConfirmAdd() {
    if (!selectedEntity) return;
    const maxSeq = links.length > 0 ? Math.max(...links.map((l) => l.sequence)) : -1;
    fetcher.submit(
      {
        _action: "link_entity",
        descriptionId,
        entityId: selectedEntity.id,
        role: addRole,
        sequence: String(maxSeq + 1),
        honorific: addHonorific,
        function: addFunction,
        nameAsRecorded: addNameAsRecorded,
        attributionCertainty: addCertainty,
      },
      { method: "post" }
    );
    resetAddForm();
  }

  function resetAddForm() {
    setSelectedEntity(null);
    setShowSearch(false);
    setAddRole(firstRole);
    setAddHonorific("");
    setAddFunction("");
    setAddNameAsRecorded("");
    setAddCertainty("");
  }

  function startEdit(link: DescriptionEntityLink) {
    setEditingId(link.id);
    setEditAsRead(link.asRead);
    setEditRole(link.role);
    setEditHonorific(link.honorific ?? "");
    setEditFunction(link.function ?? "");
    setEditNameAsRecorded(link.nameAsRecorded ?? "");
    setEditCertainty(startCertaintyEdit(link.attributionCertainty));
  }

  function handleSaveEdit() {
    if (!editingId) return;
    const link = links.find((l) => l.id === editingId);
    fetcher.submit(
      {
        _action: "update_entity_link",
        linkId: editingId,
        ...(editAsRead !== undefined ? { asRead: editAsRead } : relationAsReadFields(link ?? {})),
        role: editRole,
        honorific: editHonorific,
        function: editFunction,
        nameAsRecorded: editNameAsRecorded,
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
      { _action: "remove_entity_link", linkId, ...(asRead !== undefined ? { asRead } : relationAsReadFields(link ?? {})) },
      { method: "post" }
    );
    setConfirmRemove(null);
  }

  function handleReorder(linkId: string, direction: "up" | "down") {
    // On an entry, the whole order goes: the one shown and the one wanted.
    if (entryId) {
      const seen = links.map((l) => l.id);
      const at = seen.indexOf(linkId);
      const to = direction === "up" ? at - 1 : at + 1;
      if (at < 0 || to < 0 || to >= seen.length) return;
      const order = [...seen];
      [order[at], order[to]] = [order[to], order[at]];
      fetcher.submit(
        { _action: "reorder_entity_link", asReadOrder: JSON.stringify(seen), order: JSON.stringify(order) },
        { method: "post" }
      );
      return;
    }
    fetcher.submit(
      { _action: "reorder_entity_link", linkId, direction },
      { method: "post" }
    );
  }

  // Styling preview string
  function stylingPreview(link: DescriptionEntityLink) {
    const parts = [link.honorific, link.function, link.nameAsRecorded].filter(
      Boolean
    );
    return parts.length > 0 ? parts.join(" ") : null;
  }

  // A refusal the action gives because of a link's relation.
  const refusal = (fetcher.data as { error?: unknown } | undefined)?.error;

  return (
    <div>
      {isRelationRefusal(refusal) && fetcher.state === "idle" && (
        <p role="alert" className="mb-2 rounded border border-madder-soft bg-madder-tint px-3 py-2 text-sm text-madder-deep">
          {t(`link_error_${refusal}`)}
        </p>
      )}
      {isEntryLinkRefusal(refusal) && fetcher.state === "idle" && (
        <p role="alert" className="mb-2 rounded border border-madder-soft bg-madder-tint px-3 py-2 text-sm text-madder-deep">
          {t(`entry_link_error_${refusal}`)}
        </p>
      )}

      {/* Linked entity list */}
      {links.length > 0 && (
        <ul className="space-y-2">
          {links.map((link, idx) => (
            <li
              key={link.id}
              className="flex items-start gap-2 rounded border border-stone-200 px-3 py-2"
            >
              {/* Reorder arrows (edit mode only) */}
              {isEditing && (
                <div className="flex flex-col gap-0.5 pt-0.5">
                  <button
                    type="button"
                    disabled={idx === 0}
                    aria-label={t("aria_move_up")}
                    onClick={() => handleReorder(link.id, "up")}
                    className={
                      idx === 0
                        ? "cursor-not-allowed text-stone-300"
                        : "text-stone-500 hover:text-stone-700"
                    }
                  >
                    <ArrowUp className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === links.length - 1}
                    aria-label={t("aria_move_down")}
                    onClick={() => handleReorder(link.id, "down")}
                    className={
                      idx === links.length - 1
                        ? "cursor-not-allowed text-stone-300"
                        : "text-stone-500 hover:text-stone-700"
                    }
                  >
                    <ArrowDown className="h-4 w-4" />
                  </button>
                </div>
              )}

              {/* Content area */}
              {editingId === link.id ? (
                /* Inline edit mode */
                <div className="flex-1 space-y-2">
                  <select
                    value={editRole}
                    onChange={(e) => setEditRole(e.target.value)}
                    className="w-full rounded border border-stone-200 px-2 py-1 text-sm"
                  >
                    <RoleGroupOptions groups={withCurrentGroup(roleGroups, link.role, labelOf(link))} />
                  </select>
                  {isEditing && (<>
                  <input
                    type="text"
                    value={editHonorific}
                    onChange={(e) => setEditHonorific(e.target.value)}
                    placeholder={t("honorific_label")}
                    className="w-full rounded border border-stone-200 px-2 py-1 text-sm"
                  />
                  <input
                    type="text"
                    value={editFunction}
                    onChange={(e) => setEditFunction(e.target.value)}
                    placeholder={t("function_label")}
                    className="w-full rounded border border-stone-200 px-2 py-1 text-sm"
                  />
                  <input
                    type="text"
                    value={editNameAsRecorded}
                    onChange={(e) => setEditNameAsRecorded(e.target.value)}
                    placeholder={t("name_as_recorded_label")}
                    className="w-full rounded border border-stone-200 px-2 py-1 text-sm"
                  />
                  <AttributionCertaintySelect value={editCertainty.draft} onChange={(draft) => setEditCertainty({ ...editCertainty, draft })} />
                  </>)}
                  <div className="flex gap-2">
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
                </div>
              ) : (
                /* Display mode */
                <div className="flex flex-1 items-center gap-2">
                  <span className="text-sm text-stone-700">
                    {link.entityDisplayName}
                  </span>
                  <AttributionCertaintyQualifier value={link.attributionCertainty} />
                  <span className="rounded bg-indigo-tint px-1.5 py-0.5 text-xs font-medium text-indigo-deep">
                    {labelOf(link)}
                  </span>
                  {stylingPreview(link) && (
                    <span className="text-xs italic text-stone-500">
                      {stylingPreview(link)}
                    </span>
                  )}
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
                        name: link.entityDisplayName,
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

      <PendingProposals items={pending} onResend={onResend} />

      {/* Add entity flow */}
      {isEditing && !selectedEntity && (
        <div className="relative mt-3">
          <button
            type="button"
            onClick={() => setShowSearch(!showSearch)}
            className="inline-flex items-center gap-1 text-sm font-semibold text-indigo-deep hover:text-indigo"
          >
            <Plus className="h-4 w-4" />
            {t("add_entity")}
          </button>
          {showSearch && (
            <SearchPopover
              type="entity"
              onSelect={handleSelect}
              onClose={() => setShowSearch(false)}
              entryId={entryId}
              excludeIds={existingEntityIds}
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

      {/* Selected entity — role + styling form */}
      {isEditing && selectedEntity && (
        <div className="mt-3 space-y-2 rounded border border-stone-200 p-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-stone-700">
              {selectedEntity.name}
            </span>
            <button
              type="button"
              onClick={() => setSelectedEntity(null)}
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
              <RoleGroupOptions groups={roleGroups} />
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-indigo">
              {t("honorific_label")}
            </label>
            <input
              type="text"
              value={addHonorific}
              onChange={(e) => setAddHonorific(e.target.value)}
              className="w-full rounded border border-stone-200 px-2 py-1 text-sm"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-indigo">
              {t("function_label")}
            </label>
            <input
              type="text"
              value={addFunction}
              onChange={(e) => setAddFunction(e.target.value)}
              className="w-full rounded border border-stone-200 px-2 py-1 text-sm"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-indigo">
              {t("name_as_recorded_label")}
            </label>
            <input
              type="text"
              value={addNameAsRecorded}
              onChange={(e) => setAddNameAsRecorded(e.target.value)}
              className="w-full rounded border border-stone-200 px-2 py-1 text-sm"
            />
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

/** A role picker's options: a group with a key under its heading, the codes with no held group without one. */
export function RoleGroupOptions({ groups }: { groups: RoleOptionGroup[] }) {
  return (
    <>
      {groups.map((g, i) =>
        g.key === null ? (
          <Fragment key={`ungrouped-${i}`}>
            {g.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Fragment>
        ) : (
          <optgroup key={g.key} label={g.label}>
            {g.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </optgroup>
        ),
      )}
    </>
  );
}

/* @version v0.12.0 */
