/**
 * TaskComments — the comments on a task
 *
 * This component is the section of a task's page where the people who
 * open it write to each other: the comments, oldest first, drawn as on a
 * record's threads (`DecisionThread`), with the author's edit and the
 * delete of the author or an authorities admin, and a box to add one.
 * Once the task is closed, the comments are shown to be read only, or
 * the section says that there are none.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import type { TaskComments as Comments } from "../../lib/tasks/task-comments.server";
import { CommentBox } from "../admin/record-comments";
import { DecisionThread } from "../admin/decision-comment";

export function TaskComments({ comments }: { comments: Comments }) {
  const { t } = useTranslation("threads");
  const { list, open } = comments;
  return (
    <>
      <p className="font-sans text-13 text-stone-500">{t(open ? "onTask.intro" : list.length > 0 ? "onTask.closed" : "onTask.none")}</p>
      {list.length > 0 && (
        <div className="mt-3 rounded-lg border border-stone-200 px-4 py-3">
          <DecisionThread comments={list} viewer={open ? comments.viewer : undefined} quoteRefIds={comments.refIds} />
        </div>
      )}
      {open && (
        <div className="mt-4">
          <CommentBox action="addComment" label={t("onTask.label")} submit={t("onTask.add")} />
        </div>
      )}
    </>
  );
}

// @version v0.12.0
