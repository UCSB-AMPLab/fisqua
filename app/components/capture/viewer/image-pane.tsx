/**
 * One image of a page beside another
 *
 * This component draws the original or the processed image of a page
 * under its title, as large as the room it is given, for the screens that
 * compare the two: the page check and the page of a published volume.
 * Without `access` a placeholder is drawn (`review-image.tsx`).
 *
 * @version v0.12.0
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ImageRole } from "../../../lib/capture/viewer";
import { ReviewImage } from "./review-image";

/** The size of the box an image is drawn in, once the page is on screen. */
function usePaneSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 400, height: 560 });
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setSize({ width: Math.floor(width), height: Math.floor(height) });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return { ref, size };
}

export function ImagePane({
  title,
  hint,
  page,
  turns,
  access,
}: {
  title: string;
  /** A line under the title. */
  hint?: string;
  page: { pageKey: string; position: number; role: ImageRole };
  turns: number;
  access: { base: string; token: (() => string | null) | null } | null;
}) {
  const { ref, size } = usePaneSize();
  const { t } = useTranslation("capture");
  return (
    <figure className="flex min-w-0 flex-1 flex-col p-4">
      <figcaption className="mb-2.5 text-center text-[13px] font-semibold text-stone-700">
        {title}
        {hint ? <span className="block font-normal text-stone-600">{hint}</span> : null}
      </figcaption>
      <div ref={ref} className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
        <ReviewImage
          image={{ captureId: page.pageKey, role: page.role, pageKey: page.pageKey }}
          n={page.position}
          label={`${title}, ${t("check.page", { n: page.position })}`}
          width={size.width}
          height={size.height}
          quarterTurns={turns}
          access={access}
        />
      </div>
    </figure>
  );
}

// @version v0.12.0
