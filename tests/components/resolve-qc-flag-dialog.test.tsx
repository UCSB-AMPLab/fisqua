/**
 * Tests — resolve QC flag dialog gate
 *
 * This suite pins the pure predicate `isValidResolve` that gates the
 * Confirm button on the resolve-QC-flag dialog. The gate refuses
 * submit unless: a target `status` is picked, a `resolutionAction`
 * is picked, and — when the action is `other` — a non-whitespace
 * `resolverNote` was supplied. The "other" branch is the only one
 * that requires a free-text note because the four canonical actions
 * (`fixed`, `wontfix`, `duplicate`, `retake_requested`) are
 * self-describing; `other` would otherwise close the flag without
 * any explanation in the audit trail.
 *
 * The dialog is also rendered to static markup in both languages, to
 * pin the headings of its two groups of choices.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import resources from "../../app/locales";
import { isValidResolve, ResolveQcFlagDialog } from "../../app/components/qc-flags/resolve-qc-flag-dialog";

describe("isValidResolve", () => {
  it("returns false when status is null", () => {
    expect(isValidResolve(null, "retake_requested", "")).toBe(false);
  });

  it("returns false when resolutionAction is null", () => {
    expect(isValidResolve("resolved", null, "")).toBe(false);
  });

  it("returns false when action='other' and resolverNote is empty", () => {
    expect(isValidResolve("resolved", "other", "")).toBe(false);
  });

  it("returns false when action='other' and resolverNote is only whitespace", () => {
    expect(isValidResolve("resolved", "other", "   \t  \n")).toBe(false);
  });

  it("returns true when action='other' and resolverNote has non-whitespace text", () => {
    expect(
      isValidResolve("resolved", "other", "Duplicate of previous fol.")
    ).toBe(true);
  });

  it("returns true when action='retake_requested' regardless of note", () => {
    expect(isValidResolve("resolved", "retake_requested", "")).toBe(true);
    expect(isValidResolve("resolved", "retake_requested", "context")).toBe(
      true
    );
  });

  it("returns true when action='reordered' with empty note", () => {
    expect(isValidResolve("resolved", "reordered", "")).toBe(true);
  });

  it("returns true when action='marked_duplicate' with empty note", () => {
    expect(isValidResolve("resolved", "marked_duplicate", "")).toBe(true);
  });

  it("returns true when action='ignored' with empty note", () => {
    expect(isValidResolve("wontfix", "ignored", "")).toBe(true);
  });

  it("accepts status='wontfix' for every non-'other' action", () => {
    expect(isValidResolve("wontfix", "retake_requested", "")).toBe(true);
    expect(isValidResolve("wontfix", "reordered", "")).toBe(true);
    expect(isValidResolve("wontfix", "marked_duplicate", "")).toBe(true);
    expect(isValidResolve("wontfix", "ignored", "")).toBe(true);
  });

  it("requires the note even when status='wontfix' and action='other'", () => {
    expect(isValidResolve("wontfix", "other", "")).toBe(false);
    expect(isValidResolve("wontfix", "other", "reason")).toBe(true);
  });
});


describe("the dialog's headings", () => {
  it.each([
    ["en", ["Outcome", "What was done"]],
    ["es", ["Resultado", "Qué se hizo"]],
  ] as const)("name the outcome and what was done (%s)", async (lng, headings) => {
    const i18n = i18next.createInstance();
    await i18n.init({ lng, resources: resources as any, interpolation: { escapeValue: false } });
    const Stub = createRoutesStub([
      { path: "/", Component: () => <ResolveQcFlagDialog open onClose={() => {}} flagId="flag-1" userRole="lead" /> },
    ]);
    const html = renderToStaticMarkup(<I18nextProvider i18n={i18n}><Stub initialEntries={["/"]} /></I18nextProvider>);
    expect([...html.matchAll(/<h3[^>]*>([^<]*)<\/h3>/g)].map((m) => m[1])).toEqual(headings);
  });
});

// @version v0.12.0
