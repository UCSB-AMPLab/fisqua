/**
 * Queries — raising a query from a passage selected in a field
 *
 * This module deals with where a person starts a query, as the design
 * settled: from a passage selected in a record's field. `RaiseQueryArea`
 * wraps a record's fields as they are read (not edited). Each field
 * that can hold a query marks its value with `data-query-field` (its
 * column, as the editor names it); when the person selects text inside
 * one value, the area shows a "Raise a query" button beside the
 * selection, which opens `RaiseQueryDialog` with the record, the field
 * and the passage filled in. The passage is the selection widened to
 * whole words (`wordSpan`), so a selection that starts or ends mid-word
 * takes in the rest of the word; the server refuses a passage that does
 * not start and end on word boundaries.
 *
 * The dialog reads what it needs from `/api/queries/raise` (the
 * record's code, the field's label and value, the projects the query
 * can go to) and offers: the kind (a reading or a name form); the
 * passage; boxes on the record's images, each marked on a canvas of its
 * manifest by dragging over the image (`BoxPicker`); the filer's
 * reading; an optional recommendation; and the project, the first one
 * chosen. Filing posts the query; a refusal is shown in the dialog, and
 * a value changed since it was read is shown with the field's current
 * text. Once filed, the dialog says where the query went and links to
 * the task.
 *
 * A box is measured on the image as the page shows it, so it carries
 * that image's pixel size as its `frame`, and the filing scales it to
 * the image service's pixels.
 *
 * @version v0.12.0
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { PassageValue } from "./passage-value";
import { wordSpan } from "../../lib/queries/passage";
import { accessRefusalKey } from "../../lib/access-refusal";
import { columnOf } from "../../lib/queries/fields";
import { outcomeKey, READING_OUTCOMES, type ReadingOutcome } from "./outcome-rows";

export interface RaiseRecord {
  type: "description" | "entity" | "place";
  id: string;
}

interface Selected {
  field: string;
  passage: string;
  value: string;
  top: number;
  left: number;
}


/** The field and passage a selection inside one marked value gives; null for any other selection. */
export function selectedPassage(selection: Pick<Selection, "isCollapsed" | "anchorNode" | "focusNode" | "toString"> | null): { element: HTMLElement; passage: string } | null {
  if (!selection || selection.isCollapsed) return null;
  const owner = (n: Node | null) => (n ? ((n.nodeType === 1 ? (n as Element) : n.parentElement)?.closest("[data-query-field]") as HTMLElement | null) : null);
  const a = owner(selection.anchorNode);
  const b = owner(selection.focusNode);
  const passage = selection.toString();
  if (!a || a !== b || !passage.trim()) return null;
  return { element: a, passage };
}

export function RaiseQueryArea({ record, enabled, children }: { record: RaiseRecord; enabled: boolean; children: ReactNode }) {
  const { t } = useTranslation("queries");
  const host = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<Selected | null>(null);
  const [open, setOpen] = useState<Selected | null>(null);

  if (!enabled) return <>{children}</>;

  const onMouseUp = () => {
    const found = selectedPassage(window.getSelection());
    if (!found || !host.current) return setSelected(null);
    const selection = window.getSelection()!.getRangeAt(0);
    // The passage is widened to whole words before the window opens: a
    // selection that starts or ends mid-word takes in the rest of the word.
    const value = found.element.textContent ?? "";
    const before = document.createRange();
    before.selectNodeContents(found.element);
    before.setEnd(selection.startContainer, selection.startOffset);
    const start = before.toString().length;
    const [from, to] = wordSpan(value, start, start + selection.toString().length);
    const passage = value.slice(from, to);
    if (!passage) return setSelected(null);
    const range = selection.getBoundingClientRect();
    const box = host.current.getBoundingClientRect();
    setSelected({
      field: columnOf(found.element.dataset.queryField!),
      passage,
      value,
      top: range.bottom - box.top + 6,
      left: Math.max(0, range.left - box.left),
    });
  };

  return (
    <div ref={host} className="relative" onMouseUp={onMouseUp}>
      {children}
      {selected && (
        <button
          type="button"
          className="absolute z-20 rounded-md bg-indigo px-3 py-1.5 font-sans text-13 font-semibold text-parchment shadow-md hover:bg-indigo-deep"
          style={{ top: selected.top, left: selected.left }}
          onMouseUp={(e) => e.stopPropagation()}
          onClick={() => {
            setOpen(selected);
            setSelected(null);
          }}
        >
          {t("raiseQuery")}
        </button>
      )}
      {open && <RaiseQueryDialog record={record} field={open.field} passage={open.passage} value={open.value} onClose={() => setOpen(null)} />}
    </div>
  );
}

interface Canvas {
  id: string;
  label: string;
  imageServiceId: string;
  serviceVersion: 2 | 3;
  level: 0 | 1 | 2 | null;
}

interface Box {
  canvas: Canvas;
  region: { x: number; y: number; w: number; h: number };
  frame: { width: number; height: number };
}

/** The address of an image as the box picker shows it: the whole image, at most 1200 pixels a side where the service can scale. */
export function pickerImageUrl(c: Pick<Canvas, "imageServiceId" | "serviceVersion" | "level">): string {
  const base = c.imageServiceId.replace(/\/+$/, "");
  if (c.level === 0 || c.level === null) return `${base}/full/${c.serviceVersion === 3 ? "max" : "full"}/0/default.jpg`;
  return `${base}/full/!1200,1200/0/default.jpg`;
}

function BoxPicker({ canvas, onBox }: { canvas: Canvas; onBox: (b: Box) => void }) {
  const img = useRef<HTMLImageElement>(null);
  const [start, setStart] = useState<{ x: number; y: number } | null>(null);
  const [rect, setRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const at = (e: React.MouseEvent) => {
    const r = img.current!.getBoundingClientRect();
    return { x: Math.min(Math.max(0, e.clientX - r.left), r.width), y: Math.min(Math.max(0, e.clientY - r.top), r.height) };
  };
  return (
    <div
      className="relative mt-2 inline-block cursor-crosshair select-none"
      onMouseDown={(e) => {
        e.preventDefault();
        setStart(at(e));
        setRect(null);
      }}
      onMouseMove={(e) => {
        if (!start) return;
        const p = at(e);
        setRect({ x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) });
      }}
      onMouseUp={(e) => {
        e.stopPropagation();
        setStart(null);
        const el = img.current;
        if (!rect || !el || rect.w < 4 || rect.h < 4) return;
        const r = el.getBoundingClientRect();
        const sx = el.naturalWidth / r.width;
        const sy = el.naturalHeight / r.height;
        onBox({
          canvas,
          frame: { width: el.naturalWidth, height: el.naturalHeight },
          region: { x: Math.floor(rect.x * sx), y: Math.floor(rect.y * sy), w: Math.ceil(rect.w * sx), h: Math.ceil(rect.h * sy) },
        });
        setRect(null);
      }}
    >
      <img ref={img} src={pickerImageUrl(canvas)} alt={canvas.label} draggable={false} className="block max-h-[28rem] w-auto max-w-full" />
      {rect && <div className="pointer-events-none absolute border-2 border-indigo" style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }} />}
    </div>
  );
}

type FiledResult = { ok: true; taskId: string } | { ok: false; reason: string; currentValue?: string };

const inputClass =
  "mt-1.5 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 font-sans text-sm text-stone-800 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";
const labelClass = "mt-4 block font-sans text-13 font-semibold text-stone-700";

export function RaiseQueryDialog({ record, field, passage, value, onClose }: { record: RaiseRecord; field: string; passage: string; value: string; onClose: () => void }) {
  const { t } = useTranslation(["queries", "common"]);
  const options = useFetcher<any>();
  const canvases = useFetcher<any>();
  const [kind, setKind] = useState<"reading" | "name-form">("reading");
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [picking, setPicking] = useState<Canvas | null>(null);
  const [reading, setReading] = useState("");
  const [rec, setRec] = useState<ReadingOutcome | "name-form" | "">("");
  const [recText, setRecText] = useState("");
  const [recNote, setRecNote] = useState("");
  const [projectId, setProjectId] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<FiledResult | null>(null);
  const base = `/api/queries/raise?type=${record.type}&id=${encodeURIComponent(record.id)}&field=${encodeURIComponent(field)}`;

  useEffect(() => {
    options.load(base);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base]);
  const data = options.data;
  useEffect(() => {
    if (data?.projects?.length && !projectId) setProjectId(data.projects[0].id);
  }, [data, projectId]);

  const file = async () => {
    setBusy(true);
    const recommendation =
      rec === "" ? undefined : { ruling: rec, text: rec === "not-settled" ? undefined : recText, note: recNote };
    const body = {
      record,
      field,
      passage,
      currentValue: data?.value ?? value,
      dateValues: data?.dateValues ?? undefined,
      queryKind: kind,
      projectId,
      filerReading: reading,
      recommendation,
      crops: boxes.map((b, i) => ({
        manifestUrl: data.record.manifestUrl,
        canvasId: b.canvas.id,
        imageServiceId: b.canvas.imageServiceId,
        serviceVersion: b.canvas.serviceVersion,
        region: b.region,
        frame: b.frame,
        label: t("raiseBoxLabel", { image: b.canvas.label }) + (boxes.length > 1 ? ` (${i + 1})` : ""),
      })),
    };
    try {
      const res = await fetch("/api/queries/raise", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      setResult((await res.json()) as FiledResult);
    } catch {
      setResult({ ok: false, reason: "failed" });
    } finally {
      setBusy(false);
    }
  };

  const project = data?.projects?.find((p: { id: string }) => p.id === projectId);
  const error = result && !result.ok ? result : null;
  const errorKey = error ? accessRefusalKey(error.reason) ?? (["value_changed", "passage", "passage_words", "crops", "images_changing", "not_allowed"].includes(error.reason) ? `error_${error.reason}` : "error_failed") : null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(20,32,58,0.42)] p-4" role="dialog" aria-modal="true" aria-labelledby="raise-query-title" onMouseUp={(e) => e.stopPropagation()}>
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-stone-200 bg-white p-6 shadow-lg">
        <h2 id="raise-query-title" className="font-serif text-xl font-semibold text-indigo">
          {t("raiseQuery")}
        </h2>
        <p className="mt-2 font-sans text-sm text-stone-600">{t("raiseIntro")}</p>
        {result?.ok ? (
          <div className="mt-5">
            <p className="font-sans text-sm text-stone-800">{t("raiseFiled", { project: project?.name ?? "" })}</p>
            <div className="mt-5 flex justify-end gap-2.5">
              <button type="button" onClick={onClose} className="inline-flex h-10 items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-sm font-semibold text-indigo hover:bg-stone-50">
                {t("cancel")}
              </button>
              <a href={`/tareas/${result.taskId}`} className="inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep">
                {t("raiseOpenTask")}
              </a>
            </div>
          </div>
        ) : (
          <>
            <p className={labelClass}>{t("raiseKind")}</p>
            <div className="mt-1.5 flex gap-4 font-sans text-sm text-stone-800">
              {(["reading", "name-form"] as const).map((k) => (
                <label key={k} className="flex items-center gap-2">
                  <input type="radio" name="raise-kind" checked={kind === k} onChange={() => setKind(k)} className="accent-indigo" />
                  {t(k === "reading" ? "kind_reading" : "kind_nameForm")}
                </label>
              ))}
            </div>
            <p className={labelClass}>{t("raiseRecordField")}</p>
            <p className="mt-1 font-sans text-sm text-stone-700">
              <span className="font-mono">{data?.record?.referenceCode ?? ""}</span>
              {data?.fieldLabelKey && <> · {t(data.fieldLabelKey)}</>}
            </p>
            <p className={labelClass}>{t("raisePassage")}</p>
            <div className="mt-1.5 rounded-lg border border-stone-200 bg-parchment px-3.5 py-2.5">
              <PassageValue value={passage} />
            </div>

            {data?.record?.manifestUrl && (
              <>
                <p className={labelClass}>{t("sectImage")}</p>
                {boxes.map((b, i) => (
                  <div key={i} className="mt-1.5 flex items-center justify-between rounded-lg border border-stone-200 px-3 py-2 font-sans text-13 text-stone-700">
                    <span>
                      {t("raiseBoxLabel", { image: b.canvas.label })} · <span className="font-mono">{`${b.region.x},${b.region.y},${b.region.w},${b.region.h}`}</span>
                    </span>
                    <button type="button" className="font-semibold text-indigo hover:underline" onClick={() => setBoxes((all) => all.filter((_, j) => j !== i))}>
                      {t("raiseRemoveBox")}
                    </button>
                  </div>
                ))}
                {canvases.data?.canvases ? (
                  canvases.data.canvases.length === 0 ? (
                    <p className="mt-1.5 font-sans text-13 text-stone-500">{t("raiseNoImages")}</p>
                  ) : (
                    <>
                      <label className="mt-2 block font-sans text-13 text-stone-700">
                        {t("raiseImage")}
                        <select
                          className={inputClass}
                          value={picking?.id ?? ""}
                          onChange={(e) => setPicking(canvases.data.canvases.find((c: Canvas) => c.id === e.target.value) ?? null)}
                        >
                          <option value="" />
                          {canvases.data.canvases.map((c: Canvas) => (
                            <option key={c.id} value={c.id}>
                              {c.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      {picking && <BoxPicker canvas={picking} onBox={(b) => setBoxes((all) => [...all, b])} />}
                    </>
                  )
                ) : (
                  <button type="button" className="mt-1.5 font-sans text-13 font-semibold text-indigo hover:underline" onClick={() => canvases.load(`${base}&canvases=1`)}>
                    {boxes.length > 0 ? t("raiseDrawAnother") : t("raiseAddBox")}
                  </button>
                )}
              </>
            )}

            <label className={labelClass} htmlFor="raise-reading">
              {t("raiseYourReading")}
            </label>
            <textarea id="raise-reading" className={`${inputClass} h-16`} placeholder={t("raiseYourReadingPlaceholder")} value={reading} onChange={(e) => setReading(e.target.value)} />

            <label className={labelClass} htmlFor="raise-rec">
              {t("raiseRecommendation")}
            </label>
            <select id="raise-rec" className={inputClass} value={rec} onChange={(e) => setRec(e.target.value as typeof rec)}>
              <option value="">{t("raiseRecommendationNone")}</option>
              {kind === "reading" ? (
                READING_OUTCOMES.map((o) => (
                  <option key={o} value={o}>
                    {t(outcomeKey(o))}
                  </option>
                ))
              ) : (
                <option value="name-form">{t("nameFormChosen")}</option>
              )}
            </select>
            {rec !== "" && (
              <>
                {rec !== "not-settled" && (
                  <label className="mt-2 block font-sans text-13 text-stone-700">
                    {t("raiseRecommendationText")}
                    <input className={inputClass} value={recText} onChange={(e) => setRecText(e.target.value)} />
                  </label>
                )}
                <label className="mt-2 block font-sans text-13 text-stone-700">
                  {t("raiseRecommendationNote")}
                  <textarea className={`${inputClass} h-16`} value={recNote} onChange={(e) => setRecNote(e.target.value)} />
                </label>
              </>
            )}

            <label className={labelClass} htmlFor="raise-project">
              {t("raiseProject")}
            </label>
            <select id="raise-project" className={inputClass} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              {(data?.projects ?? []).map((p: { id: string; name: string }) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <p className="mt-1 font-sans text-13 text-stone-500">{t("raiseBacklogHint")}</p>

            {errorKey && (
              <div className="mt-4 rounded-lg border border-stone-200 bg-stone-50 px-3.5 py-2.5 font-sans text-sm text-stone-800">
                <p>{t(errorKey)}</p>
                {error?.reason === "value_changed" && error.currentValue !== undefined && (
                  <p className="mt-1 whitespace-pre-wrap font-serif text-15">{error.currentValue}</p>
                )}
              </div>
            )}

            <div className="mt-5 flex justify-end gap-2.5">
              <button type="button" onClick={onClose} className="inline-flex h-10 items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-sm font-semibold text-indigo hover:bg-stone-50">
                {t("cancel")}
              </button>
              <button
                type="button"
                disabled={busy || !projectId || !data || (rec !== "" && !recNote.trim())}
                onClick={file}
                className="inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30"
              >
                {t("raiseSubmit")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// @version v0.12.0
