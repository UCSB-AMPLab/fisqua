/**
 * Preservation — OCFL validation reports
 *
 * This module deals with the report that every OCFL check in this folder
 * returns.
 *
 * Every check in this folder returns an `OcflReport`: the errors (a MUST
 * of OCFL 1.1 broken) and the warnings (a SHOULD), each tagged with the
 * spec's validation code (`E001`…, `W001`…, from
 * https://ocfl.io/1.1/spec/validation-codes.html) and a message that
 * names what was found. A report with no errors is a pass; warnings do
 * not fail it.
 *
 * `reporter()` gives a check its two lists and the functions that fill
 * them.
 *
 * @version v0.11.0
 */

/** One finding, tagged with the spec's validation code. */
export interface OcflIssue {
  code: string;
  message: string;
}

export interface OcflReport {
  errors: OcflIssue[];
  warnings: OcflIssue[];
}

export function reporter() {
  const report: OcflReport = { errors: [], warnings: [] };
  return {
    report,
    error: (code: string, message: string) => void report.errors.push({ code, message }),
    warn: (code: string, message: string) => void report.warnings.push({ code, message }),
  };
}

// @version v0.11.0
