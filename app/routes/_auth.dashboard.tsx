/**
 * Home
 *
 * This route is the app's default landing surface: the apex redirect,
 * both post-login flows, and the top-bar brand link all point here. It
 * is one page for everyone. Under the heading it shows the person's
 * standing (as a pill in their own form) and how many of the
 * workspace's projects they lead; then, where the work system is on,
 * one line leading to the common home: My work, To review and the Work
 * board, each with its count (the person's open tasks, the tasks in
 * review they may review, and the open tasks they can see on the board
 * in this workspace). The work itself is on those pages.
 *
 * Whoever works in the records or the authorities area gets the
 * workspace search box, directly under the heading row: a plain GET form posting to /search, mirroring that
 * page's own box. It holds no state and shows no results — it is a
 * door, and the search page behind it gates its tabs by area.
 *
 * Stewards of a federation with the preservation capability get a card
 * counting the copies that need a fixity check (failing, overdue, never
 * checked, out of date), failing shown apart in the madder tint, linking
 * to the federation's preservation page filtered to those copies. It is
 * one GROUP BY over the federation's copies and renders nothing at
 * zero.
 *
 * The empty state on a tenant without the work system links to
 * Descriptions for the records area and to Imports for the imports
 * area. The area rule (`canWorkInArea`, `user-access.server.ts`)
 * is restated in the component as local booleans read from `user`,
 * since this module also renders in the browser. New project stays
 * with the workspace admin (`isAdmin`).
 *
 * The counts of the work line come from `loadHomeWork`
 * (`app/lib/work-pages.server.ts`); the page shows no relative times,
 * so everything on it is in the interface's language alone.
 *
 * The Admin button in the heading row and the empty state's manage
 * users link both go to /admin/users and show under that page's gate,
 * `canManageTenantUsers` (super admin, user manager or tenant admin).
 * The loader computes it as `canManageUsers`, since the rule lives in
 * server code. The Admin button does not depend on the work system; New
 * project does.
 *
 * @version v0.12.0
 */

import { Form, Link } from "react-router";
import { useTranslation } from "react-i18next";
import {
  Archive,
  ChevronRight,
  TriangleAlert,
  Search as SearchIcon,
} from "lucide-react";
import { tenantContext, userContext } from "../context";
import type { Route } from "./+types/_auth.dashboard";
import { drizzle } from "drizzle-orm/d1";
import { eq, and, isNull } from "drizzle-orm";
import { projectMembers, projects } from "../db/schema";
import type { Pronouns } from "../lib/people";
import type { Standing } from "../lib/validation/enums";
import { getLocale } from "../middleware/i18next";
import { heading, pageMeta, titleLang } from "../lib/page-title";
import type { NeedingCheck } from "../lib/preservation/pages";
import { PeoplePill } from "../components/people/people-pill";

export function meta(args: Route.MetaArgs) {
  const lang = titleLang(args);
  return [
    ...pageMeta(args, heading("sidebar:home")),
    {
      name: "description",
      content:
        lang === "es" ? "Tu trabajo de un vistazo" : "Your work at a glance",
    },
  ];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { canManageTenantUsers } = await import("../lib/permissions.server");
  const user = context.get(userContext);
  // The Admin button and the empty state's manage-users link both lead
  // to /admin/users, so they show under that page's own gate. Computed
  // here because the rule lives in server code.
  const canManageUsers = canManageTenantUsers(user);
  const tenant = context.get(tenantContext);
  const env = context.cloudflare.env;
  const db = drizzle(env.DB);

  // Locale channel for `meta()`: `getLocale` throws if the i18next
  // middleware did not run on this request (direct loader invocation
  // from tests) — fall back to "en".
  let lang: "en" | "es" = "en";
  try {
    lang = getLocale(context) === "es" ? "es" : "en";
  } catch {
    lang = "en";
  }

  // Copies that need a fixity check, for the stewards of a federation
  // with the preservation capability: failing, overdue, never checked
  // and out of date, one GROUP BY over the federation's copies. This is
  // not crowdsourcing-module content.
  const { canOpenPreservation } = await import("../lib/preservation/access.server");
  const preservationFederation = await canOpenPreservation(db, user, tenant);
  let preservationChecks: NeedingCheck | null = null;
  if (preservationFederation?.policy) {
    const { copiesNeedingCheckOf, readCopyCounts } = await import("../lib/preservation/registry-read.server");
    preservationChecks = copiesNeedingCheckOf(
      await readCopyCounts(db, preservationFederation.id, preservationFederation.policy, Date.now()),
    );
  }

  // The dashboard's project/volume/queue content is crowdsourcing-module
  // data. On a tenant with the work system off there is nothing of it to show —
  // and, critically, none of it may leak in from the user's OTHER
  // tenants (a grant-holding steward's user row carries home-tenant
  // memberships; the first grant session, 2026-08-11, rendered the
  // home tenant's projects on a member-tenant host). Capability gate
  // first, tenant-scoped queries after.
  const caps = {
    workSystem: tenant.workSystemEnabled,
    imports: tenant.importsEnabled,
  };

  if (!tenant.workSystemEnabled) {
    const people = { standing: null, pronouns: user.pronouns, leadCount: 0 };
    return { user, caps, work: null, preservationChecks, canManageUsers, lang, people };
  }

  // How many of this workspace's unarchived projects they lead; a lead
  // at home is not a lead here.
  const leads = await db
    .select({ id: projectMembers.projectId })
    .from(projectMembers)
    .innerJoin(projects, eq(projectMembers.projectId, projects.id))
    .where(and(eq(projectMembers.userId, user.id), eq(projectMembers.role, "lead"), eq(projects.tenantId, tenant.id), isNull(projects.archivedAt)))
    .all()
    .then((rows) => rows.length);
  // The standing shown is the one in effect, as the request carries it
  // (a platform admin is a Reviewer).
  const people = { standing: user.standing, pronouns: user.pronouns, leadCount: leads };

  const { loadHomeWork } = await import("../lib/work-pages.server");
  const work = await loadHomeWork(request, context as any);
  return { user, caps, work, preservationChecks, canManageUsers, lang, people };
}

/**
 * The stewards' count of preservation copies that need a fixity check,. Renders nothing when the count is
 * zero, and each part only when its own count is above zero; the failing
 * part is shown apart, in the madder tint. The link opens the federation
 * page filtered to the copies that need a check.
 */
export function PreservationChecksCard({ counts }: { counts: NeedingCheck }) {
  const { t } = useTranslation("dashboard");
  if (counts.total === 0) return null;
  const rest = [
    counts.overdue > 0 ? t("preservation.part_overdue", { count: counts.overdue }) : null,
    counts.neverChecked > 0 ? t("preservation.part_never_checked", { count: counts.neverChecked }) : null,
    counts.stale > 0 ? t("preservation.part_stale", { count: counts.stale }) : null,
  ].filter(Boolean);
  return (
    <Link
      to="/admin/preservation?fixity=needs-check"
      className="group mt-6 flex items-center gap-4 rounded-lg border border-stone-200 bg-white p-4 transition-shadow hover:border-indigo hover:shadow-sm"
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-saffron-tint">
        <Archive className="h-5 w-5 text-saffron-deep" strokeWidth={1.5} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-stone-900">
          {t("preservation.need_check", { count: counts.total })}
        </span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-stone-500">
          {counts.failing > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-madder-tint px-2 py-px text-13 font-semibold text-madder-deep">
              <TriangleAlert className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
              {t("preservation.part_failing", { count: counts.failing })}
            </span>
          )}
          {rest.length > 0 && <span>{rest.join(" · ")}</span>}
        </span>
      </span>
      <ChevronRight className="h-5 w-5 shrink-0 text-stone-400 transition-transform group-hover:translate-x-0.5 group-hover:text-indigo" />
    </Link>
  );
}

/**
 * The lines under Home's heading: the viewer's standing as a pill in
 * their own form, omitted with no standing, and how many projects they
 * lead, omitted at none.
 */
export function HomePeopleLines({
  standing,
  pronouns,
  leadCount,
}: {
  standing: Standing | null;
  pronouns: Pronouns | null;
  leadCount: number;
}) {
  const { t } = useTranslation(["dashboard", "people"]);
  if (!standing && leadCount === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 font-sans text-sm text-stone-600">
      {standing && (
        <span className="flex items-center gap-1.5">
          {/* The sentence ends with its {{standing}} placeholder in both
              languages; the pill stands in for it. */}
          {t("dashboard:your_standing", { standing: "" }).trim()}
          {" "}
          <PeoplePill kind={standing} pronouns={pronouns} size="table" />
        </span>
      )}
      {leadCount > 0 && <span>{t("dashboard:coordinates", { count: leadCount })}</span>}
    </div>
  );
}

/**
 * The line that leads to the common home: My work, To review and the
 * Work board, each with its count. To review and the board are left out
 * for a volunteer, who never sees them.
 */
export function HomeWorkLine({ work }: { work: { myWork: number; toReview: number | null; board: number | null } }) {
  const { t } = useTranslation("sidebar");
  const item = (to: string, label: string, count: number) => (
    <Link key={to} to={to} className="inline-flex items-center gap-1.5 font-sans text-sm font-semibold text-indigo hover:underline">
      {label}
      <span className="rounded-full bg-indigo-tint px-2 py-px font-mono text-xs font-medium text-indigo">{count}</span>
    </Link>
  );
  const items = [item("/mi-trabajo", t("my_work"), work.myWork)];
  if (work.toReview !== null) items.push(item("/por-revisar", t("to_review"), work.toReview));
  if (work.board !== null) items.push(item("/tablero", t("work_board"), work.board));
  return (
    <nav aria-label={t("my_work")} className="mt-6 flex flex-wrap items-center gap-x-2 gap-y-1">
      {items.map((node, i) => (
        <span key={i} className="flex items-center gap-2">
          {i > 0 && <span aria-hidden="true" className="text-stone-300">·</span>}
          {node}
        </span>
      ))}
    </nav>
  );
}

export default function Dashboard({ loaderData }: Route.ComponentProps) {
  const { user, caps, work, preservationChecks, canManageUsers } = loaderData;
  const { t } = useTranslation("dashboard");
  // Aliased: the search box borrows the search page's own strings so
  // the two surfaces cannot drift apart.
  const { t: tSearch } = useTranslation("search");
  // Who works in each area (see the file header).
  const anyArea = user.isAdmin || user.isSuperAdmin || !!user.worksInEveryArea;
  const recordsArea = anyArea || user.isRecordsAdmin;
  const authoritiesArea = anyArea || user.isAuthoritiesAdmin;
  const importsArea = anyArea || user.isImportsAdmin;

  return (
    <div className="mx-auto max-w-7xl px-4 py-8">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-display text-5xl font-semibold text-stone-900">{t("heading.dashboard")}</h1>
          <HomePeopleLines {...loaderData.people} />
        </div>
        {(canManageUsers || (user.isAdmin && caps.workSystem)) && (
          <div className="flex items-center gap-3">
            {canManageUsers && (
              <Link
                to="/admin/users"
                className="rounded-md border border-stone-300 px-3 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50"
              >
                {t("nav.admin")}
              </Link>
            )}
            {user.isAdmin && caps.workSystem && (
              <Link
                to="/projects/new"
                className="rounded-md bg-indigo px-3 py-2 text-sm font-medium text-parchment hover:bg-indigo-deep"
              >
                {t("new_project")}
              </Link>
            )}
          </div>
        )}
      </div>

      {work && <HomeWorkLine work={work} />}

      {/* Workspace search: a door onto /search, nothing more — no
          state here, no results here. */}
      {(recordsArea || authoritiesArea) && (
        <Form method="get" action="/search" className="mt-6 flex gap-2">
          <div className="relative flex-1">
            <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
            <input
              type="search"
              name="q"
              placeholder={tSearch("placeholder")}
              aria-label={tSearch("placeholder")}
              className="h-11 w-full rounded-lg border border-stone-300 bg-white pl-10 pr-3 font-sans text-15 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            />
          </div>
          <button
            type="submit"
            className="inline-flex h-11 items-center rounded-lg bg-indigo px-5 text-15 font-semibold text-parchment hover:bg-indigo-deep"
          >
            {tSearch("title")}
          </button>
        </Form>
      )}


      {preservationChecks && <PreservationChecksCard counts={preservationChecks} />}

      {!caps.workSystem && (
        <div className="mt-12 flex justify-center">
          <div className="mx-auto max-w-md rounded-xl bg-white p-8 text-center shadow-sm ring-1 ring-stone-100">
            <h3 className="font-serif text-lg font-semibold text-indigo">{t("empty.records_title")}</h3>
            <p className="mx-auto mt-2 max-w-measure font-serif text-15 text-stone-500">{t("empty.records_body")}</p>
            {(recordsArea || (importsArea && caps.imports)) && (
              <div className="mt-5 flex items-center justify-center gap-3">
                {recordsArea && (
                  <Link
                    to="/admin/descriptions"
                    className="rounded-md bg-indigo px-3 py-2 text-sm font-medium text-parchment hover:bg-indigo-deep"
                  >
                    {t("empty.go_to_descriptions")}
                  </Link>
                )}
                {importsArea && caps.imports && (
                  <Link
                    to="/admin/imports"
                    className="rounded-md border border-stone-300 px-3 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50"
                  >
                    {t("empty.go_to_imports")}
                  </Link>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// @version v0.12.0
