/**
 * ChangeReviewer — who reviews a task that waits for review
 *
 * This component goes on the page of a task that waits for review, and
 * on its row in the project's backlog, for whoever may assign the
 * project's work (`change`, null for anyone else and on work the
 * federation's stewards review; it then draws nothing). When the person
 * named can no longer review the task, it says so and asks for someone
 * else. Its button opens a window with the people who can review the
 * task now, read when the window is opened, and "Anyone who can review
 * it", which names no one. When the person chosen can no longer review it
 * by the time the change is saved, the window says so of them.
 *
 * `disabledFor` is a sentence that says why the reviewer cannot be changed
 * now; the button is then disabled and the sentence is beside it.
 *
 * `showReviewer` adds who is named, for the pages that do not say it.
 * After a change React Router reads the page's data again, so the page
 * shows the new name without a reload.
 *
 * @version v0.12.0
 */
import { useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { freshAnswer, personName, type ReviewerChange } from "../../lib/tasks/cards";
import { accessRefusalKey } from "../../lib/access-refusal";
import { DialogCancelButton, DialogConfirmButton, HandlistDialogShell } from "../handlists/handlist-dialog-shell";
import { PeoplePicker, type PickablePerson } from "./people-picker";

type Offered = { ok: boolean; reason?: string; people: PickablePerson[]; reviewerId: string | null };
type Changed = { ok: boolean; reason?: string };

export function ChangeReviewer({ change, showReviewer, disabledFor, className = "mt-2" }: { change: ReviewerChange | null | undefined; showReviewer?: boolean; disabledFor?: string | null; className?: string }) {
  const { t } = useTranslation("work");
  const [open, setOpen] = useState(false);
  if (!change) return null;
  return (
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 font-sans text-13 text-stone-600 ${className}`}>
      {change.cannot ? (
        <p className="text-madder-deep">{t("reviewer.cannot", { name: change.name })}</p>
      ) : (
        showReviewer && <p>{change.name === null ? t("card.no_reviewer") : `${t("card.review_by")} ${change.name}`}</p>
      )}
      <button
        type="button"
        disabled={Boolean(disabledFor)}
        onClick={() => setOpen(true)}
        className="inline-flex h-8 items-center rounded-md border border-stone-300 bg-white px-3 font-sans text-sm font-semibold text-stone-700 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {t("reviewer.change")}
      </button>
      {disabledFor && <p>{disabledFor}</p>}
      {open && <ReviewerDialog change={change} onClose={() => setOpen(false)} />}
    </div>
  );
}

function ReviewerDialog({ change, onClose }: { change: ReviewerChange; onClose: () => void }) {
  const { t } = useTranslation(["work", "queries", "common"]);
  const offered = useFetcher<Offered>();
  const save = useFetcher<Changed>();
  const [chosen, setChosen] = useState<string | null>(null);
  const action = `/api/tasks/${change.taskId}/reviewer`;

  useEffect(() => {
    offered.load(action);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action]);

  const taken = useRef<Changed | undefined>(undefined);
  const [refused, setRefused] = useState<string | null>(null);
  const [asked, setAsked] = useState("");
  useEffect(() => {
    const answer = freshAnswer(save.state, save.data, taken.current);
    if (!answer) return;
    taken.current = answer;
    if (answer.ok) onClose();
    else setRefused(answer.reason ?? "failed");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [save.state, save.data]);

  const list = offered.data;
  // The person named is chosen at first, unless they can no longer review the task and so are not in the list.
  const current = list?.people.some((p) => p.id === list.reviewerId) ? list.reviewerId! : "";
  const value = chosen ?? current;
  const choose = (id: string) => {
    setRefused(null);
    setChosen(id);
  };
  const unchanged = value === (list?.reviewerId ?? "");
  const reason = refused ?? (list && !list.ok ? (list.reason ?? "failed") : null);
  return (
    <HandlistDialogShell
      provenance={t(`work:kind.${change.kind}`)}
      title={t("work:reviewer.change")}
      titleId="change-reviewer-title"
      onDismiss={onClose}
      footer={
        <>
          <DialogCancelButton label={t("common:button.cancel")} onClick={onClose} />
          <DialogConfirmButton
            label={t("common:button.save")}
            disabled={!list?.ok || unchanged || save.state !== "idle"}
            onClick={() => {
              setRefused(null);
              setAsked(list!.people.filter((p) => p.id === value).map(personName).join());
              save.submit({ reviewerId: value, writeId: change.writeId }, { method: "post", action });
            }}
          />
        </>
      }
    >
      {!list && <p className="mt-4 font-sans text-sm text-stone-500">{t("common:label.loading")}</p>}
      {list?.ok && (
        <PeoplePicker name="reviewerId" legend={t("work:new.reviewer")} noneLabel={t("work:reviewer.anyone")} people={list.people} value={value} onChange={choose} showLead />
      )}
      {reason && (
        <p role="alert" className="mt-3 font-sans text-sm text-madder-deep">
          {reason === "cannot" ? t("work:reviewer.cannot", { name: asked }) : t(accessRefusalKey(reason) ?? (["changed", "not_allowed"].includes(reason) ? `queries:error_${reason}` : "queries:error_failed"))}
        </p>
      )}
    </HandlistDialogShell>
  );
}

// @version v0.12.0
