/**
 * Route Manifest
 *
 * This file deals with the single source of truth for every URL the
 * app answers. React Router reads this file at build time to generate
 * the type-safe route table,
 * the server-side loader manifest, and the client-side code-split
 * bundles. Anything that should be reachable over HTTP has to be listed
 * here; anything not listed is a hard 404.
 *
 * The layout is three concentric bands. Public routes at the top handle
 * sign-in and the OAuth dance without requiring a user. Everything else
 * nests inside the `_auth.tsx` layout, which runs the auth middleware
 * and provides the user context. Inside `_auth`, project workspace
 * routes nest further inside `_auth.projects.$id.tsx` so project
 * membership can be verified once per request rather than in every
 * child loader.
 *
 * The admin surfaces live alongside the project routes but under their
 * own URL prefixes: `/admin/cataloguing/*` groups collaborative
 * cataloguing management (projects, team, promote; its old `users`
 * address redirects to `/admin/users`), while
 * `/admin/descriptions`, `/admin/entities`, `/admin/places`,
 * `/admin/repositories`, and `/admin/vocabularies` host the archival
 * records admin. `/admin/publish` and `/admin/promote` are superadmin
 * only, gated in their own loaders; `/admin/publish/counts` is the
 * publish page's pre-flight counts, a resource route the page fetches
 * after it renders, with the same gates. `/admin/decisions/duplicates`
 * and `/admin/decisions/vocabulary` are the Duplicates and Vocabulary
 * pages of the Authorities section, each gated in its loader; every
 * other address under `/admin/decisions` leads to a task or to the Work
 * board.
 *
 * `/search` is the odd one out: a bare tenant-level path that reads
 * across three admin modules at once. It sits with the other non-admin
 * routes because that is where its nav item lives, and it earns the
 * reach in its own loader — the admin guard plus the `authorities`
 * capability check, so a search never returns a row its viewer could
 * not open directly.
 *
 * `/handlists` is the second tenant-level path of that kind, and it
 * earns its reach differently: a handlist belongs to a person rather
 * than to a module, so there is no guard on the routes at all. What
 * a person may see is decided per handlist inside
 * `handlists.server` — owner, sharee or workspace-visible, plus the
 * admin gate an entities- or places-typed one inherits from the
 * surfaces it points at. `/handlists/add` under the same prefix is an
 * action-only resource route with no UI of its own.
 *
 * `/records` and `/records/:id` are the Reader's pages: the published
 * records and one published record, read-only, gated in their loaders.
 * A Reader with no other role, and a member with no role at all, are
 * kept to their own pages (`/records` or `/no-access`, plus their
 * settings) by `confineMemberAccess`, the second middleware on the
 * `_auth` layout, so no member-level surface below reaches them.
 *
 * `/admin/exports` is the third path that breaks the admin-prefix
 * pattern, and it breaks it deliberately. Getting your own records out
 * is not a privilege the platform grants, so the surface carries no
 * guard at all; what a role changes is which formats the page offers,
 * which is decided inside the page and re-checked server-side when a
 * run starts and when an artifact is downloaded. It keeps the
 * `/admin/` prefix because it sits beside Imports in the sidebar and
 * acts on the workspace as a whole, not because it is admin-gated.
 *
 * API endpoints live under `/api/*` and are mounted inside the auth
 * layout so they inherit the same authentication and context, with one
 * exception: the media pipeline's machine routes under `/api/pipeline/`
 * sit at the top level, beside the public routes, because their caller
 * is the pipeline runner rather than a signed-in person. They run no
 * session middleware, answer only on the configured callback origin,
 * authenticate with a run's bearer token and take their tenant from the
 * run row. The capture link's ten machine routes under
 * `/api/capture/v1/` sit there too: their caller is a Captua unit,
 * which authenticates with its scanner token on its tenant's own host,
 * and the tenant is the host's, except under `/api/capture/v1/pairing/`,
 * where the unit asks for a pairing code and collects its link settings
 * with no token on Fisqua's main address and no tenant is resolved. `/admin/media/runs/start` is an action-only resource route
 * under the auth layout that starts a pipeline run, and
 * `/admin/media/volumes/:volumeId/publish` another that publishes one
 * ready pipeline volume; neither has a page, and both are gated in
 * their action. `/admin/capture/volumes/:volumeId/decisions`,
 * `/drafts`, `/qc-task`, `/reviewer` and `/review-run` are action-only
 * too: they record capture QC decisions on a volume's openings, record
 * a review's drafts, move the volume's capture QC review (send it to the
 * scanner, approve it, send it back), assign its reviewer and start its
 * review run, each gated in its action. `/changes`, under the same
 * address, is action-only: it marks, discards and sends the changes asked
 * of a published volume's pages.
 * `/admin/capture/volumes/:volumeId/review-access` is loader-only: it
 * hands the capture QC viewer download tokens for the volume's review
 * tiles, gated in its loader. `/admin/decisions/evidence` is
 * loader-only too: it hands a pair task's merge form the
 * descriptions of the pair's two records, gated in its loader.
 * `/admin/capture/volumes`, `/admin/capture/collections` (whose action
 * saves settings and passes samples), `/admin/capture/qc` and
 * `/admin/capture/retakes` and `/admin/capture/scanner` are the
 * Digitization section's pages, gated in their loaders (and the
 * scanner's in its action), as is `/admin/capture/queue`, whose action
 * changes the queue; `/admin/capture/queue/add` is action-only, with `/admin/capture/qc/:volumeId`, the
 * capture QC viewer, gated in its loader. `/admin/capture/volumes/:volumeId`
 * is the page of one volume and `/pages/:pageKey` under it the page of one
 * of its pages, gated in their loaders. `/admin/preservation` and
 * `/admin/preservation/objects/:objectId` are the read-only preservation
 * pages, gated in their loaders by the federation's preservation
 * capability and by stewardship. The viewers and the
 * description editor break out of the chrome via a path check in
 * `_auth.tsx`.
 *
 * The `_operator` layout is a SIBLING of `_auth`, not a child: the
 * operator surface runs on the platform host with its own gate
 * (`operatorAuthMiddleware` calling `assertOperator(tenant)`) and its
 * own thin top-bar chrome. Nesting under `_auth` would leak the staff
 * sidebar + the cross-tenant default-deny logic into the operator UI;
 * siblinging keeps the two surfaces structurally distinct. The route
 * prefix `/operator/*` is only reachable on the platform host because
 * `OPERATOR_ROUTE_PREFIXES` includes `/operator`; the same path on a
 * tenant subdomain falls through to React Router's no-match 404
 * because no `/operator/*` route is registered on `_auth`.
 *
 * @version v0.12.0
 */

import {
  type RouteConfig,
  index,
  layout,
  route,
} from "@react-router/dev/routes";

export default [
  // Marketing landing + workspace picker (apex)
  index("routes/_index.tsx"),

  // Public routes
  route("login", "routes/login.tsx"),
  route("auth/verify", "routes/auth.verify.tsx"),
  route("auth/github", "routes/auth.github.tsx"),
  route("auth/github/callback", "routes/auth.github.callback.tsx"),
  route("auth/github/handoff", "routes/auth.github.handoff.tsx"),
  route("auth/logout", "routes/auth.logout.tsx"),
  // Interstitial shown when a user lands on a tenant subdomain that
  // doesn't match their account's tenant. Public route, no auth
  // middleware: the callers (auth.verify, auth.github.handoff,
  // authMiddleware) 302 here with ?home=<home-slug> after clearing or
  // refusing to mint the wrong-tenant session.
  route("wrong-workspace", "routes/wrong-workspace.tsx"),
  // Tenant-subdomain handoff for operator login-as.
  route("handoff/impersonation", "routes/handoff.impersonation.tsx"),
  // Clears the impersonating envelope. Top-level
  // (NOT under `_auth`) so the cleanup is reachable both with AND
  // without an active envelope; nesting under `_auth` would route the
  // request through `requireTenantUser`'s default-deny and 403 a stale
  // banner-driven POST.
  route("end-impersonation", "routes/end-impersonation.tsx"),
  route("invite/accept", "routes/invite.accept.tsx"),

  // Machine-to-machine callback from the media pipeline runner. Top-level
  // so it runs no session middleware: it answers only on the configured
  // callback origin, authenticates with the run's bearer token, and takes
  // its tenant from the run row, never from the host.
  route(
    "api/pipeline/runs/:runId/volumes/:volumeId/callback",
    "routes/api.pipeline.runs.$runId.volumes.$volumeId.callback.tsx"
  ),
  // The chunk-complete report from the same runner, under the same
  // rules: a chunk's completion job posts it once its jobs have ended.
  route("api/pipeline/runs/:runId/complete", "routes/api.pipeline.runs.$runId.complete.tsx"),
  route("api/capture/v1/manifests", "routes/api.capture.v1.manifests.tsx"),
  route("api/capture/v1/volumes/status", "routes/api.capture.v1.volumes.status.tsx"),
  route("api/capture/v1/volumes/:ref/decisions", "routes/api.capture.v1.volumes.$ref.decisions.tsx"),
  route("api/capture/v1/operators", "routes/api.capture.v1.operators.tsx"),
  route("api/capture/v1/queue", "routes/api.capture.v1.queue.tsx"),
  route("api/capture/v1/queue/ack", "routes/api.capture.v1.queue.ack.tsx"),
  route("api/capture/v1/descriptions", "routes/api.capture.v1.descriptions.tsx"),
  route("api/capture/v1/descriptions/:referenceCode", "routes/api.capture.v1.descriptions.$referenceCode.tsx"),
  // Pairing: answers on the main address only (a bare 404 on any other
  // host), with no token and no tenant. The unit is not linked yet.
  route("api/capture/v1/pairing/codes", "routes/api.capture.v1.pairing.codes.tsx"),
  route("api/capture/v1/pairing/collect", "routes/api.capture.v1.pairing.collect.tsx"),

  // Authenticated routes
  layout("routes/_auth.tsx", [
    route("dashboard", "routes/_auth.dashboard.tsx"),
    // Global search — one query over records, entities, and places.
    // A tenant route rather than an admin one by URL, but its loader
    // carries the admin guard its three destination surfaces carry.
    route("search", "routes/_auth.search.tsx"),
    // Handlists — the working sets a person keeps. Tenant-level paths
    // rather than admin ones, for the same reason `/search` is: the
    // nav item sits at the top level beside Home, because a handlist
    // belongs to a person rather than to a module and can hold
    // records, entities OR places. Unlike search there is no admin
    // guard on the loaders: the gate an authority-typed handlist takes
    // is the one `handlists.server` applies to the handlist itself, so
    // the index lists everything this person may reach and the detail
    // page renders the refusal in place rather than 403ing the URL.
    //
    // `/handlists/add` is an action-only resource route — the add-to-
    // handlist picker posts to it from search and from record detail
    // pages. The literal segment outranks `:id`, so a handlist can
    // never be shadowed by it.
    route("handlists", "routes/_auth.handlists.tsx"),
    route("handlists/add", "routes/_auth.handlists.add.tsx"),
    route("handlists/:id", "routes/_auth.handlists.$id.tsx"),
    route("proyectos", "routes/_auth.proyectos.tsx"),
    // The common home: the work board, the volume board, the open
    // comment threads, what waits for review, and each person's own tasks.
    route("tablero", "routes/_auth.tablero.tsx"),
    route("volumenes", "routes/_auth.volumenes.tsx"),
    route("comentarios", "routes/_auth.comentarios.tsx"),
    route("por-revisar", "routes/_auth.por-revisar.tsx"),
    route("mi-trabajo", "routes/_auth.mi-trabajo.tsx"),
    // A query task's page: a reading or name-form query, its evidence
    // and its ruling.
    route("tareas/:taskId", "routes/_auth.tareas.$taskId.tsx"),
    // The Reader's pages: the published records list and one published
    // record, read-only. Gated in their loaders (Readers, workspace
    // admins, super admins), and published records only for everyone.
    route("records", "routes/_auth.records._index.tsx"),
    route("records/:id", "routes/_auth.records.$id.tsx"),
    // Where a member with no role, project membership or grant is sent
    // by the `_auth` layout's second middleware.
    route("no-access", "routes/_auth.no-access.tsx"),
    route("configuracion", "routes/_auth.configuracion.tsx"),
    route("projects/new", "routes/_auth.projects.new.tsx"),
    layout("routes/_auth.projects.$id.tsx", [
      { path: "projects/:id", file: "routes/_auth.projects.$id._index.tsx" },
      route("projects/:id/overview", "routes/_auth.projects.$id.overview.tsx"),
      route("projects/:id/settings", "routes/_auth.projects.$id.settings.tsx"),
      route("projects/:id/members", "routes/_auth.projects.$id.members.tsx"),
      // --- EXTENSION POINT --- add your domain-specific routes below
      route("projects/:id/volumes", "routes/_auth.projects.$id.volumes.tsx"),
      route("projects/:id/volumes/:volumeId/manage", "routes/_auth.projects.$id.volumes.$volumeId.manage.tsx"),
      // A project's backlog. The former Assignments addresses redirect here.
      route("projects/:id/pendientes", "routes/_auth.projects.$id.pendientes.tsx"),
      route("projects/:id/assignments", "routes/_auth.projects.$id.assignments.tsx"),
      route("projects/:id/assignments/description/:volumeId", "routes/_auth.projects.$id.assignments.description.$volumeId.tsx"),
    ]),

    // User activity page — under _auth, outside project layout
    route(
      "users/:userId/activity",
      "routes/_auth.users.$userId.activity.tsx"
    ),

    // Viewer route — full-page, chrome is hidden by `_auth.tsx`
    route(
      "projects/:projectId/volumes/:volumeId",
      "routes/_auth.viewer.$projectId.$volumeId.tsx"
    ),

    // Description editor — full-page, chrome is hidden by `_auth.tsx`
    route(
      "projects/:projectId/describe/:entryId",
      "routes/_auth.description.$projectId.$entryId.tsx"
    ),

    // API routes
    route("api/entries/save", "routes/api.entries.save.tsx"),
    route("api/workflow", "routes/api.workflow.tsx"),
    // Raising a reading or name-form query from a passage of a field.
    route("api/queries/raise", "routes/api.queries.raise.tsx"),
    // Who can review a task that waits for review, and naming one of them.
    route("api/tasks/:taskId/reviewer", "routes/api.tasks.$taskId.reviewer.tsx"),
    route("api/description/save", "routes/api.description.save.tsx"),
    route("api/comments", "routes/api.comments.tsx"),
    route("api/comments/:id", "routes/api.comments.$id.tsx"),
    route("api/comments/:id/resolve", "routes/api.comments.$id.resolve.tsx"),
    route("api/resegmentation", "routes/api.resegmentation.tsx"),
    route("api/qc-flags", "routes/api.qc-flags.tsx"),
    route("api/publish", "routes/api.publish.tsx"),
    route("api/manifest-refresh", "routes/api.manifest-refresh.tsx"),

    // Admin routes — unified cataloguing admin panel
    layout("routes/_auth.admin.cataloguing.tsx", [
      { path: "admin/cataloguing", file: "routes/_auth.admin.cataloguing._index.tsx" },
      route("admin/cataloguing/projects", "routes/_auth.admin.cataloguing.projects.tsx"),
      route("admin/cataloguing/team", "routes/_auth.admin.cataloguing.team.tsx"),
    ]),
    // Create descriptions: outside the layout, whose gate admits
    // cataloguing admins only; the page opens to a description creation
    // task's doer and reviewer and to records and workspace admins.
    route("admin/cataloguing/promote", "routes/_auth.admin.cataloguing.promote.tsx"),
    // The old cataloguing users address, kept as a redirect to
    // /admin/users. Outside the layout so the layout's gates do not
    // refuse a user manager before the redirect runs.
    route("admin/cataloguing/users", "routes/_auth.admin.cataloguing.users.tsx"),

    // Users (gated on `canManageTenantUsers`, outside cataloguing layout)
    route("admin/users", "routes/_auth.admin.users.tsx"),
    route("admin/users/:id", "routes/_auth.admin.users.$id.tsx"),
    route("admin/descriptions", "routes/_auth.admin.descriptions.tsx"),
    route("admin/descriptions/new", "routes/_auth.admin.descriptions.new.tsx"),
    route("admin/descriptions/:id", "routes/_auth.admin.descriptions.$id.tsx"),
    route("admin/descriptions/:id/comments", "routes/_auth.admin.descriptions.$id.comments.tsx"),
    route("admin/descriptions/:id/history", "routes/_auth.admin.descriptions.$id.history.tsx"),
    route("admin/descriptions/:id/transcript", "routes/_auth.admin.descriptions.$id.transcript.tsx"),
    route("admin/descriptions/api/children/:parentId", "routes/_auth.admin.descriptions.api.children.$parentId.tsx"),
    route("admin/entities", "routes/_auth.admin.entities.tsx"),
    route("admin/entities/new", "routes/_auth.admin.entities.new.tsx"),
    route("admin/entities/duplicates", "routes/_auth.admin.entities.duplicates.tsx"),
    route("admin/entities/:id", "routes/_auth.admin.entities.$id.tsx"),
    route("admin/entities/:id/merge", "routes/_auth.admin.entities.$id.merge.tsx"),
    route("admin/entities/:id/split", "routes/_auth.admin.entities.$id.split.tsx"),
    route("admin/entities/:id/comments", "routes/_auth.admin.entities.$id.comments.tsx"),
    route("admin/entities/:id/history", "routes/_auth.admin.entities.$id.history.tsx"),
    route("admin/places", "routes/_auth.admin.places.tsx"),
    route("admin/places/new", "routes/_auth.admin.places.new.tsx"),
    route("admin/places/duplicates", "routes/_auth.admin.places.duplicates.tsx"),
    route("admin/places/:id", "routes/_auth.admin.places.$id.tsx"),
    route("admin/places/:id/merge", "routes/_auth.admin.places.$id.merge.tsx"),
    route("admin/places/:id/split", "routes/_auth.admin.places.$id.split.tsx"),
    route("admin/places/:id/comments", "routes/_auth.admin.places.$id.comments.tsx"),
    route("admin/places/:id/history", "routes/_auth.admin.places.$id.history.tsx"),
    route("admin/repositories", "routes/_auth.admin.repositories.tsx"),
    route("admin/repositories/new", "routes/_auth.admin.repositories.new.tsx"),
    route("admin/repositories/:id", "routes/_auth.admin.repositories.$id.tsx"),
    route("admin/repositories/:id/comments", "routes/_auth.admin.repositories.$id.comments.tsx"),
    route("admin/repositories/:id/history", "routes/_auth.admin.repositories.$id.history.tsx"),
    route("admin/publish", "routes/_auth.admin.publish.tsx"),
    route("admin/publish/counts", "routes/_auth.admin.publish.counts.tsx"),
    route("admin/publish/runs/:exportId", "routes/_auth.admin.publish.runs.$exportId.tsx"),
    route("admin/promote", "routes/_auth.admin.promote.tsx"),
    route("admin/imports", "routes/_auth.admin.imports.tsx"),
    route("admin/imports/template", "routes/_auth.admin.imports.template.tsx"),
    route(
      "admin/imports/profiles/:profileId",
      "routes/_auth.admin.imports.profiles.$profileId.tsx",
    ),
    route(
      "admin/imports/uploads/:uploadId",
      "routes/_auth.admin.imports.uploads.$uploadId.tsx",
    ),
    route(
      "admin/imports/uploads/:uploadId/download/:kind",
      "routes/_auth.admin.imports.uploads.$uploadId.download.$kind.tsx",
    ),
    route("admin/imports/runs", "routes/_auth.admin.imports.runs.tsx"),
    route(
      "admin/imports/runs/:runId",
      "routes/_auth.admin.imports.runs.$runId.tsx",
    ),
    route(
      "admin/imports/runs/:runId/report",
      "routes/_auth.admin.imports.runs.$runId.report.tsx",
    ),

    // Exports — the self-service surface, and the three ways an
    // artifact or a run is reached from it. Unlike every other
    // `/admin/*` path here, the surface carries NO admin guard: the
    // permission tier decides what the page offers (the PDF finding
    // aid for any member, the machine-readable formats for admins),
    // not whether the page may be opened. Its loader and action are
    // member-level for the same reason, and the tier is applied
    // server-side inside `startExportRun` and again on the download.
    //
    // The literal segments outrank one another in the order they are
    // written, and none of the three collides: `download`, `runs` and
    // `aid` are all fixed words followed by a run id.
    route("admin/exports", "routes/_auth.admin.exports.tsx"),
    route(
      "admin/exports/download/:runId",
      "routes/_auth.admin.exports.download.$runId.tsx",
    ),
    // Polled by the dialog and by an in-progress history row. A
    // resource route rather than a reload of the surface, whose loader
    // resolves a scope and sweeps the retention window.
    route(
      "admin/exports/runs/:runId",
      "routes/_auth.admin.exports.runs.$runId.tsx",
    ),
    // The stored, rendered finding aid — served as HTML in a new tab
    // rather than downloaded, which is why "Open again" and not
    // "Download" is what history offers for a PDF run.
    route(
      "admin/exports/aid/:runId",
      "routes/_auth.admin.exports.aid.$runId.tsx",
    ),
    // The browse surfaces' half of "Send to export": a list stashes
    // the ids it holds and lands on the same carried tile the search
    // page's own carry lands on. Action-only.
    route("admin/exports/carry", "routes/_auth.admin.exports.carry.tsx"),
    // Starts a media pipeline run: action-only, gated in the action by
    // the media pipeline capability and the federation-lead check.
    route("admin/media/runs/start", "routes/_auth.admin.media.runs.start.tsx"),
    // Publishes one ready pipeline volume: action-only, behind the same
    // gate as the start route.
    route(
      "admin/media/volumes/:volumeId/publish",
      "routes/_auth.admin.media.volumes.$volumeId.publish.tsx",
    ),
    // Digitization: the volumes a Captua scanner handed over, the
    // capture QC queue and the retakes. Each gated in the loader by the
    // digitization capability and by role.
    route("admin/capture/volumes", "routes/_auth.admin.capture.volumes.tsx"),
    // One volume, with its pages and its history, and one of its pages.
    // Gated in their loaders as the list is.
    route("admin/capture/volumes/:volumeId", "routes/_auth.admin.capture.volumes.$volumeId.tsx"),
    route(
      "admin/capture/volumes/:volumeId/pages/:pageKey",
      "routes/_auth.admin.capture.volumes.$volumeId.pages.$pageKey.tsx",
    ),
    route("admin/capture/collections", "routes/_auth.admin.capture.collections.tsx"),
    route("admin/capture/qc", "routes/_auth.admin.capture.qc.tsx"),
    // The capture QC viewer for one volume. Gated in the loader by the
    // digitization capability, and by role and assignment.
    route("admin/capture/qc/:volumeId", "routes/_auth.admin.capture.qc.$volumeId.tsx"),
    route("admin/capture/retakes", "routes/_auth.admin.capture.retakes.tsx"),
    // The tenant's Captua scanner and its link token; the page's action
    // makes, replaces and revokes the token. Gated in the loader and the
    // action.
    route("admin/capture/scanner", "routes/_auth.admin.capture.scanner.tsx"),
    // The digitization queue, gated in its loader and action by the
    // digitization capability and capture management; `/add` is its
    // action-only resource route, posted to from description pages,
    // search and handlists.
    route("admin/capture/queue", "routes/_auth.admin.capture.queue.tsx"),
    route("admin/capture/queue/add", "routes/_auth.admin.capture.queue.add.tsx"),
    // Preservation: the federation's OCFL objects and one object's page.
    // Read-only; gated in the loader by the federation's preservation
    // capability and by stewardship.
    route("admin/preservation", "routes/_auth.admin.preservation.tsx"),
    route("admin/preservation/objects/:objectId", "routes/_auth.admin.preservation.objects.$objectId.tsx"),
    // Capture QC: records decisions on a volume's openings, assigns its
    // reviewer and starts its review run. All action-only, gated in the
    // action.
    route(
      "admin/capture/volumes/:volumeId/decisions",
      "routes/_auth.admin.capture.volumes.$volumeId.decisions.tsx",
    ),
    route(
      "admin/capture/volumes/:volumeId/drafts",
      "routes/_auth.admin.capture.volumes.$volumeId.drafts.tsx",
    ),
    route(
      "admin/capture/volumes/:volumeId/qc-task",
      "routes/_auth.admin.capture.volumes.$volumeId.qc-task.tsx",
    ),
    route(
      "admin/capture/volumes/:volumeId/reviewer",
      "routes/_auth.admin.capture.volumes.$volumeId.reviewer.tsx",
    ),
    route(
      "admin/capture/volumes/:volumeId/review-run",
      "routes/_auth.admin.capture.volumes.$volumeId.review-run.tsx",
    ),
    // Processing: sends volumes to be processed, and flags one as
    // restricted. Action-only, for the federation's stewards.
    route("admin/capture/volumes/process", "routes/_auth.admin.capture.volumes.process.tsx"),
    route(
      "admin/capture/volumes/:volumeId/restricted",
      "routes/_auth.admin.capture.volumes.$volumeId.restricted.tsx",
    ),
    // The page check of a processed volume: one answer, finishing it, and
    // giving it to a person. Action-only; the first two are for the
    // check's assignee and the stewards.
    route(
      "admin/capture/volumes/:volumeId/page-answers",
      "routes/_auth.admin.capture.volumes.$volumeId.page-answers.tsx",
    ),
    route(
      "admin/capture/volumes/:volumeId/page-check",
      "routes/_auth.admin.capture.volumes.$volumeId.page-check.tsx",
    ),
    route(
      "admin/capture/volumes/:volumeId/page-check-person",
      "routes/_auth.admin.capture.volumes.$volumeId.page-check-person.tsx",
    ),
    // The changes asked for on a published volume's page: marked,
    // discarded and sent. Action-only, for the federation's stewards.
    route(
      "admin/capture/volumes/:volumeId/changes",
      "routes/_auth.admin.capture.volumes.$volumeId.changes.tsx",
    ),
    // Capture QC: download authorisation for a volume's review tiles.
    // Loader-only, gated in the loader.
    route(
      "admin/capture/volumes/:volumeId/review-access",
      "routes/_auth.admin.capture.volumes.$volumeId.review-access.tsx",
    ),

    // Duplicates and Vocabulary, two pages of the Authorities section.
    // Their earlier addresses (`admin/entities/duplicates`,
    // `admin/places/duplicates`, `admin/vocabularies/review`) stay
    // registered as redirects.
    route("admin/decisions/duplicates", "routes/_auth.admin.decisions.duplicates.tsx"),
    route("admin/decisions/vocabulary", "routes/_auth.admin.decisions.vocabulary.tsx"),
    // The descriptions a duplicate pair's merge may cite. Loader-only,
    // gated in the loader.
    route("admin/decisions/evidence", "routes/_auth.admin.decisions.evidence.tsx"),
    // The addresses the pending decisions had: each leads to its task, or
    // to the Work board.
    route("admin/decisions/*", "routes/_auth.admin.decisions.$.tsx"),

    // Vocabulary management
    layout("routes/_auth.admin.vocabularies.tsx", [
      { path: "admin/vocabularies", file: "routes/_auth.admin.vocabularies._index.tsx" },
      route("admin/vocabularies/functions", "routes/_auth.admin.vocabularies.functions.tsx"),
      route("admin/vocabularies/functions/:id", "routes/_auth.admin.vocabularies.functions.$id.tsx"),
      route("admin/vocabularies/enums", "routes/_auth.admin.vocabularies.enums.tsx"),
      route("admin/vocabularies/review", "routes/_auth.admin.vocabularies.review.tsx"),
    ]),
  ]),

  // Operator surface — platform-host-only top-level layout.
  // Sibling of `_auth`; gated by `operatorAuthMiddleware`. The bare
  // `operator` prefix redirects to the tenant list -- without it the
  // prefix has no route of its own and falls through to a no-match.
  layout("routes/_operator.tsx", [
    { path: "operator", file: "routes/_operator._index.tsx" },
    { path: "operator/tenants", file: "routes/_operator.tenants._index.tsx" },
    { path: "operator/tenants/new", file: "routes/_operator.tenants.new.tsx" },
    { path: "operator/tenants/:slug", file: "routes/_operator.tenants.$slug.tsx" },
    { path: "operator/tenants/:slug/login-as", file: "routes/_operator.tenants.$slug.login-as.tsx" },
  ]),
] satisfies RouteConfig;

// @version v0.12.0
