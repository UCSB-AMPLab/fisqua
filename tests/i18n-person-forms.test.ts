/**
 * Tests — Spanish person forms
 *
 * Spanish names a person with a gendered noun (revisor, revisora). Fisqua
 * gives a person noun the form that matches the person's pronouns, through
 * i18next context keys (`_she`, `_he`, `_they`), and the combined form
 * (Revisor/a) when no pronouns are set. Text that names a role without
 * naming anyone is reworded so that no person noun remains: «quien
 * coordina el proyecto», not «el coordinador del proyecto».
 *
 * The deny-list case below walks every value of the Spanish bundle and
 * fails on a masculine-only person noun outside a context key. A noun
 * followed by `/a` (or `/as`) is the combined form and passes. A string
 * that must keep such a noun goes in `GENERIC_NOUN_ALLOWLIST` with its
 * reason. An allowlisted key that is missing, or whose value holds no
 * match, fails the second case.
 *
 * The person-form cases pin the forms themselves:
 *
 *   - an es key with one of the three context forms has all three and
 *     the base key;
 *   - every person-noun key in `PERSON_FORM_KEYS` has the four forms in
 *     es;
 *   - the en bundle carries a context key only where its text differs
 *     from the base key's, since English nouns do not change.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import es from "../app/locales/es";
import en from "../app/locales/en";

const PERSON_NOUN_PATTERN =
  /\b(coordinador|revisor|catalogador|administrador|superadministrador|encargado|lector|voluntario|gestor)(es)?\b(?!\/a)/i;

const GENERIC_NOUN_ALLOWLIST: ReadonlyArray<{ key: string; reason: string }> = [
  { key: "settings:pronouns_hint", reason: "names the four forms (revisora, revisor, revisore, revisor/a) as examples of what the choice does" },
];

const CONTEXT_SUFFIX = /_(she|he|they)$/;

type Tree = { [key: string]: unknown };

function flatten(tree: Tree, prefix: string, out: Map<string, string>): void {
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") out.set(path, value);
    else if (value && typeof value === "object") flatten(value as Tree, path, out);
  }
}

/** Every value of a bundle, keyed `namespace:path.to.key`. */
function values(bundle: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [ns, tree] of Object.entries(bundle)) {
    const flat = new Map<string, string>();
    flatten(tree as Tree, "", flat);
    for (const [path, value] of flat) out.set(`${ns}:${path}`, value);
  }
  return out;
}

function offenders(
  bundle: Record<string, unknown>,
  pattern: RegExp,
  allowlist: ReadonlyArray<{ key: string }>,
): string[] {
  const allowed = new Set(allowlist.map((a) => a.key));
  const hits: string[] = [];
  for (const [key, value] of values(bundle)) {
    if (CONTEXT_SUFFIX.test(key) || allowed.has(key)) continue;
    if (pattern.test(value)) hits.push(`${key} = ${value}`);
  }
  return hits;
}

describe("Spanish generic person nouns", () => {
  it("no es value outside a context key names a person with a masculine-only noun", () => {
    expect(offenders(es, PERSON_NOUN_PATTERN, GENERIC_NOUN_ALLOWLIST)).toEqual([]);
  });

  it("every allowlisted key exists and still holds a match", () => {
    const all = values(es);
    const stale = GENERIC_NOUN_ALLOWLIST.filter(
      ({ key }) => !PERSON_NOUN_PATTERN.test(all.get(key) ?? ""),
    ).map(({ key }) => key);
    expect(stale).toEqual([]);
  });

  it("the pattern passes the combined and feminine forms", () => {
    for (const ok of ["Revisor/a", "Coordinadores/as", "la revisora", "una administradora"]) {
      expect(PERSON_NOUN_PATTERN.test(ok), ok).toBe(false);
    }
    for (const bad of ["el revisor", "los catalogadores", "Superadministrador"]) {
      expect(PERSON_NOUN_PATTERN.test(bad), bad).toBe(true);
    }
  });
});

const CONTEXTS = ["_she", "_he", "_they"] as const;

/** Every person-noun key: namespace, then the dotted key of the base form. */
const PERSON_FORM_KEYS = [
  "people:standing.volunteer",
  "people:standing.cataloguer",
  "people:standing.reviewer",
  "people:lead",
  "user_admin:role_super_admin",
  "user_admin:role_user_manager",
  "user_admin:role_steward",
  "user_admin:role_workspace_admin",
  "user_admin:role_records_admin",
  "user_admin:role_archive_user",
  "user_admin:role_authorities_admin",
  "user_admin:role_cataloguing_admin",
  "user_admin:role_cataloguer",
  "user_admin:role_digitization_admin",
  "user_admin:role_imports_admin",
  "user_admin:badge_reader",
  "user_admin:federation_role_steward",
  "project:members.make_lead",
  "project:members.remove_lead",
] as const;

type FormTree = Record<string, unknown>;

function leaves(obj: FormTree, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object") for (const [kk, vv] of leaves(v as FormTree, key)) out.set(kk, vv);
    else if (typeof v === "string") out.set(key, v);
  }
  return out;
}

const bundle = (lang: Record<string, unknown>) => {
  const all = new Map<string, string>();
  for (const [ns, tree] of Object.entries(lang)) for (const [k, v] of leaves(tree as FormTree)) all.set(`${ns}:${k}`, v);
  return all;
};
const ES = bundle(es as unknown as Record<string, unknown>);
const EN = bundle(en as unknown as Record<string, unknown>);
const contextOf = (key: string) => CONTEXTS.find((c) => key.endsWith(c));

describe("Spanish person forms", () => {
  it("every es key with a _she, _he or _they sibling has all three and its base key", () => {
    const broken: string[] = [];
    for (const key of ES.keys()) {
      const c = contextOf(key);
      if (!c) continue;
      const base = key.slice(0, -c.length);
      for (const need of [base, ...CONTEXTS.map((x) => base + x)]) if (!ES.has(need)) broken.push(need);
    }
    expect([...new Set(broken)]).toEqual([]);
  });

  it("every person-noun key in PERSON_FORM_KEYS has the four forms in es", () => {
    const missing: string[] = [];
    for (const key of PERSON_FORM_KEYS) {
      for (const k of [key, ...CONTEXTS.map((c) => key + c)]) if (!ES.has(k)) missing.push(k);
    }
    expect(missing).toEqual([]);
    for (const key of PERSON_FORM_KEYS) {
      expect(ES.get(key), key).toMatch(/\/a\b|\/a /);
      expect(ES.get(`${key}_they`), key).toMatch(/e\b/);
    }
  });

  it("no en key ends in a pronoun context unless its text differs from the base", () => {
    const needless: string[] = [];
    for (const [key, value] of EN) {
      const c = contextOf(key);
      if (c && EN.get(key.slice(0, -c.length)) === value) needless.push(key);
    }
    expect(needless).toEqual([]);
  });
});

// @version v0.12.0
