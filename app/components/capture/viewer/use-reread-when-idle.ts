/**
 * Capture QC Viewer — A Fresh Read That Is Still Wanted
 *
 * The viewer asks for a fresh read of the volume (a revalidation) when
 * the decision queue holds its writes until one is applied: after a
 * conflict, or after a replayed answer. A revalidation can be cancelled
 * by a navigation, such as a change of the opening in the address, and
 * that navigation does not run the loader (its `shouldRevalidate` skips
 * search-only changes), so no read arrives and the queue would wait
 * for good.
 *
 * This hook starts the read again when navigation and revalidation
 * become idle, or the address or the loader's data changes while they
 * are idle (a fast answer can be drawn with no loading state), and the read is still wanted (`wanted.current`, which the
 * viewer clears when it applies a read at least as fresh as the queue
 * knows). A read that arrives older than that (`staleRead`) leaves the
 * read wanted, and this hook, the only place that starts it again, reads
 * once more, until a read is applied.
 *
 * @version v0.12.0
 */
import { useEffect, type MutableRefObject } from "react";
import { useLocation, useNavigation, useRevalidator } from "react-router";

export function useRereadWhenIdle(wanted: MutableRefObject<boolean>, read: unknown): void {
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const location = useLocation();
  const idle = navigation.state === "idle" && revalidator.state === "idle";
  useEffect(() => {
    if (!idle) return;
    if (wanted.current) void revalidator.revalidate();
    // On becoming idle, on a navigation that settled within one render (a
    // search-only change runs no loader, so the state may never be seen
    // leaving idle), or on a new read that came back so fast no loading
    // state was drawn: the viewer starts the first read itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idle, location.key, read]);
}

// @version v0.12.0
