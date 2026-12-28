/**
 * Changes to a comment from the viewer, and why the last one failed
 *
 * This hook deals with the changes a person makes to a comment that is
 * already on the volume: editing, deleting, resolving or reopening it,
 * and moving its pin. Each is one request (`send`) with the message to
 * show if it fails. Whatever the answer, `reload` reads the comments
 * again, so the outline and the pins show what is stored: a pin the
 * server did not move goes back to its place.
 *
 * `refused` is the message of the last change that failed, for
 * `CommentRefusedBanner`: that the person's access changed, that they
 * may not do it, or the message sent with the change. The next change
 * clears it.
 *
 * @version v0.12.0
 */

import { useCallback, useState } from "react";
import { accessRefusalKey } from "./access-refusal";

type CommentError = "comments:comments.error.delete_failed" | "comments:comments.error.edit_failed" | "comments:comments.error.resolve_failed" | "viewer:move_tool.error_server";
export type CommentRefusal = CommentError | "comments:comments.error.forbidden" | NonNullable<ReturnType<typeof accessRefusalKey>>;

export function useCommentWrites(reload: () => void) {
  const [refused, setRefused] = useState<CommentRefusal | null>(null);
  const send = useCallback(
    async (path: string, method: "PATCH" | "POST" | "DELETE", body: unknown, failed: CommentError) => {
      setRefused(null);
      try {
        const res = await fetch(`/api/comments/${path}`, {
          method,
          ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
        });
        if (!res.ok) {
          const { error } = (await res.json().catch(() => ({}))) as { error?: string };
          setRefused(accessRefusalKey(error) ?? (res.status === 403 ? "comments:comments.error.forbidden" : failed));
        }
      } catch {
        setRefused(failed);
      } finally {
        reload();
      }
    },
    [reload],
  );
  return { refused, send };
}

// @version v0.12.0
