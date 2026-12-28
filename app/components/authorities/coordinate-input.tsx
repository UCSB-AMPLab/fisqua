/**
 * A coordinate input: latitude or longitude, in decimal degrees
 *
 * This component deals with typing one coordinate of a place. It keeps
 * what the person typed as they typed it and reads it as a plain decimal,
 * with a point or a comma as the decimal mark and an optional sign
 * (`parseDecimal`, `../../lib/radius.ts`):
 *
 *   - a coordinate: `onChange` gets the number, and given `name`, a
 *     hidden field of that name posts it as a plain decimal;
 *   - a cleared field: `onChange` gets null, and the hidden field posts
 *     nothing, which removes the coordinate;
 *   - anything else (`12abc`, `1e309`, digits past what a number holds):
 *     the field shows `invalidMessage` and is marked invalid, so the
 *     browser does not submit its form, `onChange` is not called, so the page keeps the coordinate it
 *     had, and the hidden field posts `invalid`, which the server
 *     answers with a field error, for a form sent some other way. Invalid
 *     input never becomes a blank field or a removal.
 *
 * A coordinate set elsewhere on the page (a pin dragged, a geocode
 * picked) replaces what was typed.
 *
 * @version v0.12.0
 */
import { useEffect, useRef, useState } from "react";
import { parseDecimal, plainDecimal } from "../../lib/radius";

type Read = { kind: "empty" } | { kind: "invalid" } | { kind: "ok"; value: number };

/** What the person typed, read as a coordinate (module header). */
export function readCoordinate(text: string): Read {
  const trimmed = text.trim().replace(",", ".");
  if (trimmed === "") return { kind: "empty" };
  const value = parseDecimal(trimmed);
  return value === null ? { kind: "invalid" } : { kind: "ok", value };
}

const shown = (value: number | null) => (value == null || !Number.isFinite(value) ? "" : plainDecimal(value));

export function CoordinateInput({
  id,
  name,
  value,
  onChange,
  invalidMessage,
  className,
}: {
  id?: string;
  /** The hidden field that posts the coordinate. */
  name?: string;
  /** The coordinate, as stored or as set elsewhere on the page. */
  value: number | null;
  onChange?: (value: number | null) => void;
  /** The message for an invalid entry, shown under the field and by the browser. */
  invalidMessage: string;
  className?: string;
}) {
  const [text, setText] = useState(shown(value));
  const reported = useRef<number | null>(value);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (value !== reported.current) {
      reported.current = value;
      setText(shown(value));
    }
  }, [value]);
  const read = readCoordinate(text);
  const invalid = read.kind === "invalid";
  useEffect(() => {
    inputRef.current?.setCustomValidity?.(invalid ? invalidMessage : "");
  }, [invalid, invalidMessage]);
  const posted = invalid ? "invalid" : read.kind === "ok" ? plainDecimal(read.value) : "";
  return (
    <>
      <input
        ref={inputRef}
        id={id}
        type="text"
        inputMode="decimal"
        placeholder={"—"}
        value={text}
        aria-invalid={invalid || undefined}
        onChange={(e) => {
          setText(e.target.value);
          const next = readCoordinate(e.target.value);
          if (next.kind === "invalid") return;
          const v = next.kind === "ok" ? next.value : null;
          reported.current = v;
          onChange?.(v);
        }}
        className={className}
      />
      {invalid && <p className="mt-1 text-11 text-madder-deep">{invalidMessage}</p>}
      {name && <input type="hidden" name={name} value={posted} />}
    </>
  );
}

// @version v0.12.0
