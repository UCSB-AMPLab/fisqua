/**
 * The radius of uncertainty input, in kilometres
 *
 * This component deals with typing a place's radius of uncertainty. The
 * person types kilometres, with decimals; the component keeps what they
 * typed as they typed it and reads it with `parseRadiusKm`
 * (`../../lib/radius.ts`):
 *
 *   - a radius: `onChange` gets the metres, and given `name`, a hidden
 *     field of that name posts them, which is what Fisqua stores;
 *   - a cleared field: `onChange` gets null, and the hidden field posts
 *     nothing, which removes the radius;
 *   - anything else: the field shows the error, `onChange` is not
 *     called, so the page keeps the radius it had, and the input is
 *     marked invalid, so the browser does not submit its form. The hidden
 *     field posts `invalid`, which the server refuses, for a form sent
 *     some other way; `onInvalidChange` tells a page that submits without
 *     a form to hold its button.
 *
 * @version v0.12.0
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { parseRadiusKm, plainDecimal, radiusKmInput } from "../../lib/radius";

export function RadiusKmInput({
  id,
  name,
  metres,
  onChange,
  onInvalidChange,
  disabled,
  className,
}: {
  id?: string;
  /** The hidden field that posts the radius in metres. */
  name?: string;
  /** The radius in metres, as stored or as set elsewhere on the page. */
  metres: number | null;
  onChange?: (metres: number | null) => void;
  onInvalidChange?: (invalid: boolean) => void;
  disabled?: boolean;
  className?: string;
}) {
  const { t } = useTranslation("proposals");
  const [text, setText] = useState(radiusKmInput(metres));
  const reported = useRef<number | null>(metres);
  const inputRef = useRef<HTMLInputElement>(null);
  // A radius set elsewhere (a precision chosen, say) replaces what was typed.
  useEffect(() => {
    if (metres !== reported.current) {
      reported.current = metres;
      setText(radiusKmInput(metres));
    }
  }, [metres]);
  const parsed = parseRadiusKm(text);
  const invalid = !disabled && parsed.kind === "invalid";
  const message = t("radiusInvalid");
  useEffect(() => {
    inputRef.current?.setCustomValidity(invalid ? message : "");
    onInvalidChange?.(invalid);
  }, [invalid, message, onInvalidChange]);
  const posted = disabled ? "" : invalid ? "invalid" : parsed.kind === "ok" ? plainDecimal(parsed.metres) : "";
  return (
    <>
      <input
        ref={inputRef}
        id={id}
        type="text"
        inputMode="decimal"
        value={text}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        onChange={(e) => {
          setText(e.target.value);
          const next = parseRadiusKm(e.target.value);
          if (next.kind === "invalid") return;
          const m = next.kind === "ok" ? next.metres : null;
          reported.current = m;
          onChange?.(m);
        }}
        className={className}
      />
      {invalid && <p className="mt-1 text-11 text-madder-deep">{message}</p>}
      {name && <input type="hidden" name={name} value={posted} />}
    </>
  );
}

// @version v0.12.0
