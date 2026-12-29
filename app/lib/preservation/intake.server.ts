/**
 * Preservation — Intake of Captua Volumes as OCFL Object Versions
 *
 * This module deals with the preservation of a capture volume once
 * capture QC's hold on it lifts: which masters the capture round holds,
 * the `preserve_volume` run that has the runner write them as the next
 * version of the volume's OCFL object, the scheduled step that starts
 * those runs and retries second copies, the runner's report and what the
 * registry (migration 0141) records from it. The job contract is the
 * spec (`preserveVolumeSpecSchema` in `app/lib/pipeline/run-spec.ts`,
 * mirroring the committed JSON Schema) and the callback body
 * (`preserveCallbackBodySchema` here).
 *
 * The masters. `intakeMasters` lists every master the unit delivered for
 * the volume, across its deliveries, from rows already read
 * (`readIntakeRows`). Storage is never divided by document: documents
 * are page ranges in cataloguing, and their manifests select from the
 * volume's images. The current delivery is the one `registered`. Its
 * images are at `captures/<filename>`, `approved` when capture QC
 * approved their opening and `excluded` when capture QC excluded it or
 * the unit gave the record as `excluded`; any other image of it refuses
 * the volume (`undecided_record`). Its calibration shots are at
 * `captures/calibration/<filename>`, `approved`, with no record. An image or shot of an earlier, superseded delivery whose key
 * and SHA-256 the current delivery does not hold is one a retake
 * replaced: it is at `captures/replaced/<delivery>/<filename>` (a shot at
 * `captures/replaced/<delivery>/calibration/<filename>`), `replaced`,
 * once, under the earliest delivery that delivered it. The filename is
 * the key's last segment. A key that two deliveries name with different
 * SHA-256s refuses the volume (`master_key_reused`), and so do a master
 * whose size the masters listing did not give (`bytes_unknown`) and two
 * masters of the round at one path (`path_collision`, with the path and
 * both keys): no folder is made up to keep them apart. The capture key
 * (the RAW on a RAW rig) is the master; previews are not preserved. A
 * Captua record id is written as a string. `mastersSetSha256` is the
 * SHA-256 of the round's master SHA-256s, sorted, one per line;
 * `statesSetSha256` is the SHA-256 of each master's path, state and
 * SHA-256, sorted, one per line, so it changes with a capture state as
 * well as with the bytes. The intake row records the first, the
 * `version-added` event both.
 *
 * A version holds the whole round. The runner lays the round's paths over
 * the head's state and stores only content whose digest no earlier
 * version stored, so a version's content is the new and changed files,
 * and files the round repeats from the head change nothing.
 *
 * The spec. `intakeSpecFor` builds it from rows already read. It refuses
 * a federation without preservation (`preservation_disabled`), without a
 * bucket, endpoint or secret prefix (`destination_unset`), whose second
 * copy is not on Dropbox (`second_copy_unsupported`) or whose Dropbox
 * root is not a relative path (`second_copy_root_invalid`: a leading or
 * trailing slash, an empty, `.` or `..` segment, a backslash or a control
 * character; nothing is stripped from it), whose Dropbox root namespace
 * is not 1 to 20 digits (`second_copy_root_namespace_invalid`), a volume no
 * person released (`released_by_unknown`), and a code that names no
 * object (`object_id_unavailable`, `preserveObjectId`, with the country
 * from the repository's country code, `COL` as `co` and `USA` as `us`,
 * any other refusing, and the archive from the workspace's slug). The
 * unit is the volume's description's reference code exactly as written
 * (or, once the description has an object, the code the object is
 * registered under, which a later change of the description's code leaves
 * as it is, like the OCFL id made from it), of kind `volume`, with the description's title and date expression.
 * The object's version is the one after the registry's head (`v1` for an
 * object the registry does not hold). The version's message is
 * `Captures of <code> from delivery <delivery>`, or, for a round whose
 * bytes are the head's and whose capture states are not (`correction`),
 * `Correction of the capture states of <code> from delivery <delivery>`;
 * its user is the name of
 * the person whose decision released the volume (the latest capture QC
 * decision on the current delivery), with no address. The canonical copy
 * goes to the federation's preservation bucket, whose root is the OCFL
 * storage root; the second copy to `<root>/<object id>/` on Dropbox, the
 * same tree under the federation's second-copy root, with the
 * federation's Dropbox root namespace as `second_copy.root_namespace`
 * when it records one (a root inside a team folder) and without it
 * otherwise; the version is
 * staged under `staging/` in the run's working prefix. Fisqua keeps a
 * delivery's records but not its manifest body, so
 * `capture_manifest_body` is null and the runner writes no capture
 * manifest.
 *
 * The tick. `runPreservationIntakeTick` is a step of the five-minute
 * scheduled job (`workers/app.ts`). It needs the dispatch settings and a
 * runner of at least `PRESERVE_RUNNER_FROM`, and otherwise does nothing.
 * While the preservation hold is set (`./hold.server.ts`) it does nothing
 * either, and returns `held`, so its log line (`intakeTickLine`) says the
 * tick was held instead of giving counts. Each claim of a run is
 * guarded on the hold being off, so a hold set during a tick makes its
 * later claims write nothing; and the hold is read again immediately
 * before each dispatch (`publishAndDispatch`): a run claimed before the
 * hold was set is not sent but taken back, so it counts as no attempt
 * and records no decline, and the tick stops there and returns `held`.
 * Every write after a dispatch is guarded on the hold being off, and so
 * are the tick's closure of expired runs and its review hold of runs
 * that never reported, so a hold set after the tick's check closes and
 * holds nothing.
 * It reads registered deliveries, oldest first, in pages of
 * `INTAKE_CANDIDATE_PAGE`, each page past the last delivery read and
 * leaving out the federations already declined, up to
 * `INTAKE_CANDIDATE_PAGES` pages: deliveries whose volume capture QC does
 * not hold (`captureQcPendingSql`), in a federation with preservation on
 * and a bucket, endpoint and secret prefix, not considered at their
 * capture QC set's current revision, with no full run at that revision
 * that reported a version, no intake run of the volume still open or
 * held for review and not cleared, fewer than `INTAKE_MAX_ATTEMPTS` runs
 * at that revision, and the gap after the last failed one passed
 * (`INTAKE_RETRY_GAPS_MS`). It starts at most `INTAKE_STARTS_PER_TICK`
 * runs between those and the copy retries: first one copy retry, when
 * one can start, so new runs never take every slot; then new runs; then
 * further copy retries in the slots left. Copy retries are read oldest
 * first in pages of `INTAKE_CANDIDATE_PAGE`, each page past the last
 * version read and leaving out the federations declined, up to
 * `INTAKE_CANDIDATE_PAGES` pages. Before the first read, the tick leaves
 * out every federation whose Dropbox second copy is unset or whose root
 * or namespace is of the wrong form (`secondCopySettingsOf`), so their
 * versions never fill a page; the federations left out are bound to each
 * read as one JSON array (`json_each`), so a read binds the same number
 * of parameters however many there are. A copy retry declined for a
 * reason of the federation's (its settings changed since that check, or
 * it records no secret prefix) leaves the federation's other copy
 * retries out of the rest of the tick and records nothing. A decline
 * whose cause is the deployment's records nothing either, so the next
 * tick tries again with the settings it reads then: a copy-only spec
 * that does not validate (`copy_spec_invalid`; it adds the callback
 * origin, the runner, the destination and the Dropbox token's name to a
 * spec that validates) declines that version alone, unless every rule
 * it breaks is one of the secret names, which the federation's secret
 * prefix gives: that refusal is the federation's, and it leaves the
 * federation's other copy retries out of the rest of the tick, so a
 * federation whose prefix the runner reserves cannot use up the tick's
 * reads; a spec store
 * that cannot be read at all (`SpecStoreUnavailable`: no `SPEC_BUCKET`
 * binding, or the store failed to read an object or its body) ends the
 * tick's copy retries, and only those, since
 * every one would read the same store. One declined for a reason of the
 * version's own data (its full run's row in
 * `pipeline_runs` or its stored spec is gone, or that spec does not
 * validate, which the spec schema's contract rules out for a spec once
 * valid) is recorded on the full run's intake row
 * (`error.copy_retry_declined`, the reason and the time), and the read
 * leaves the version out until a request for it in
 * `preservation_copy_retry_requests` is later than that time. A version
 * the current destination does not need next is never read (below). So
 * each tick reads past the versions earlier ticks declined, and every
 * version that can start is reached within a bounded number of ticks.
 * The tick first closes the
 * preservation runs whose token has expired (`expirePreservationRuns`,
 * which the scheduled sweep also runs, while the preservation hold is
 * off). A delivery whose states set
 * the object's head version already records (`unchanged`), or that a
 * refusal of its own declines, is recorded as considered with the reason
 * and its capture QC set's revision
 * (`capture_deliveries.preservation_considered_at`, `_reason`,
 * `_revision`) and left out of later ticks until that revision moves: a
 * QC change after a version was reported (an approved opening excluded)
 * makes the delivery eligible again, and its round is written as a
 * correction. Only a lost claim leaves a delivery to be taken again as
 * it is. A head registered from an inventory records no states set, so a
 * delivery after it always gets the next version. The registry decides
 * the object: the one linked to the volume's description, whatever code
 * it is registered under, and only when none is linked the one registered
 * for the description's code that is linked to no description. Codes can
 * be exchanged between records, so an object of the same code that is
 * linked to another description holds that record's photographs and is
 * never written to. An object under another OCFL id than its code gives
 * (`object_id_differs`), an OCFL id or a code registered for another
 * workspace, code or description (`object_id_taken`) and a withdrawn
 * object (`object_withdrawn`) refuse the delivery, as refusals of its
 * own. A refusal that holds for
 * the federation (no destination, a spec the checks refuse elsewhere
 * than in the volume entry's masters or object) leaves the federation out
 * of the rest of the tick, and records nothing.
 *
 * The start (`startIntakeRun`) mints the token, builds and validates the
 * spec, and writes the run (kind `preserve_volume`, no purpose, no user),
 * its one chunk and its intake row in one claim batch, each conditional
 * on the volume still being released, the delivery still registered and
 * unconsidered at its revision, no intake run of the volume open, no full
 * run of the delivery having reported a version at that revision, its
 * attempts and retry gap allowing another run, and the registry's head
 * being still the one read and still the description's (or still no
 * object of that description, id or code), and
 * the delivery's capture QC set still at the revision its decisions were
 * read at (`readIntakeRows` reads the revision first), and the
 * federation's second copy type, root and namespace still the ones the
 * spec was built from, so a change between the two dispatches nothing to
 * a destination the federation no longer names. The intake row
 * records that revision (`qc_revision`), and a considered mark is written
 * only while the set is still at it, so a QC change between the read and
 * the claim or the mark leaves the delivery for the next tick to read
 * again. It then
 * publishes the spec and dispatches the chunk as the review run does
 * (`postChunkDispatch`); a spec that cannot be stored abandons the run
 * and records the intake row aborted, and a failed dispatch is recorded
 * on the chunk and the run as for a review run. A dispatch GitHub
 * refused (a 4xx, or no installation token) started nothing: the intake
 * row is aborted and counts as a failed attempt. Any other failure (no
 * answer, a 5xx) may have started the runner: the row is
 * `dispatch_unknown` and holds the volume; the run's callback is taken
 * as a dispatched run's is. A row still `dispatched` or
 * `dispatch_unknown` when its token expires or is revoked with nothing
 * reported, or when the run's chunk report arrives without its volume's
 * callback, is held for review (`needs_review`): the runner may have
 * written all or part of the version, so the tick never starts another
 * run by itself.
 *
 * Dropbox destinations. A Dropbox copy is at a destination of three
 * parts: the federation's second copy root, the object's path under it
 * (the copy's locator, `<root>/<object id>/`) and the Dropbox root
 * namespace the root lies in (the copy's `root_namespace`, migration
 * 0146; null for the personal space). The same path in two namespaces is
 * two copies. The federation's current destination is its root and
 * namespace as they stand.
 *
 * Waiting second copies. The runner copies only the new version to
 * Dropbox and refuses when the earlier versions are not there. So when a
 * v2 or later reports `second_copy_failed` and the registry holds no
 * present Dropbox copy at the federation's current destination that
 * verified the version before it, the run is recorded
 * `second_copy_waiting`: its canonical copy is registered as on any
 * `second_copy_failed`, and no copy retry starts or is counted until
 * such a Dropbox copy is registered there.
 *
 * Copy retries. The object's Dropbox copy advances one version at a
 * time, each onto the one before at the same destination: the version it
 * needs next is one after the highest that a present Dropbox copy at the
 * federation's current destination verified (`head_version_seen`), or v1
 * when none is registered there; a copy at another root, or at the same
 * path in another namespace, does not count, so after the destination
 * changes it gets v1 first. A Dropbox copy retired at the current
 * destination was given up on purpose: no copy retry of the object goes
 * there (the registry never revives a retired copy), and `fisqua
 * preservation retry-copy` refuses it too; copying the object there
 * again needs a destination of its own, a new root or namespace. A
 * version whose full run reported it (`done`,
 * its second copy at an earlier destination, `second_copy_failed` or
 * `second_copy_waiting`), that the object's Dropbox copy at the current
 * destination needs next (the head or an earlier version: a head that
 * moved on before an earlier version's retry never strands it), with no
 * intake run of its volume
 * open, gets a `copy_only` run of that version once the gap after its
 * last failure has passed: `COPY_RETRY_GAPS_MS[n]` after
 * the n-th copy attempt, the failed full run being the first failure.
 * Attempts are counted per destination: a copy-only run counts towards
 * the destination its expectation records (`second_copy_path` and
 * `second_copy_root_namespace`, the personal space when the namespace is
 * not recorded), so attempts spent at an earlier destination leave the
 * current one its own. At
 * most `COPY_RETRY_MAX_ATTEMPTS` copy attempts are made after the latest
 * of the full run's report and the version's last request in
 * `preservation_copy_retry_requests`, which `fisqua preservation
 * retry-copy` writes; a request starts the count again, and the claim of
 * a copy retry counts the attempts and the gap again. The copy-only
 * spec is the full run's spec, read from the spec store, with the new
 * run's id, time, callback and working space, `copy_only: true`, the
 * Dropbox token's secret name from the federation's secret prefix as it
 * stands (a full run written with no second copy named none), and its
 * second copy at the federation's Dropbox root and root namespace as they
 * stand when the retry starts (`<root>/<object id>/`, as for a full run;
 * the claim's guard holds those columns, and a federation with no valid
 * second copy declines the retry), which the run's expectation records
 * as its second copy's path, with its root namespace
 * (`second_copy_root_namespace`). The start checks the version needed
 * next at that path again: when the version before is not there, the
 * retry is declined (`earlier_version_not_at_second_copy`), since the
 * runner would refuse it, and a version already there is declined too
 * (`version_at_second_copy`). Its `object.version` is the version it copies, which the runner's report
 * gives as its head. A report of it sets the Dropbox copy's head seen to
 * that version (registering the copy on the first one), never lowering
 * it, so the next tick copies the version after; a waiting version is
 * released when the chain reaches it.
 *
 * Holding the volume. A volume's holder is the run named in its row of
 * `preservation_volume_holders`: the run that claimed it last, in the
 * order the claim batches commit, whatever the runs' creation times.
 * Every claim batch, of a full run or a copy-only one, sets that row to
 * the new run and, in its next statement, closes every other run of the
 * volume still open (`cancelled`, its token revoked, error class
 * `superseded_by_run` or `superseded_by_retry` with the new run's id and
 * the run's earlier error kept inside), so a later report of such a run
 * gets 409 `run_closed`. The callback also refuses, with 409
 * `not_current_holder`, a report from any run the row does not name.
 * Every statement of a report's batch that writes the intake row, the
 * run or the registry holds the same two conditions: the holder row names
 * the run and its token is open. A run that loses the hold between the
 * check and its batch thus writes nothing and is answered 409
 * `not_current_holder`.
 *
 * The report. The runner posts it to the per-volume callback route,
 * where `handleVolumeCallback` checks the host, size, run and token and
 * hands a `preserve_volume` run to `handleIntakeCallback`. That handler
 * answers an exact replay (the stored idempotency key and body hash, at
 * the run's own volume) with the stored response, which is always the answer given to that key
 * and body: an acceptance, a rejection or a hold, with its HTTP status
 * (`http_status` in the stored JSON when it is not 200); closes a run
 * whose token has expired (401); refuses a closed run (409) and a volume
 * that is not the run's (404); validates the body and requires an
 * `Idempotency-Key`; refuses a second report of a row already reported
 * (409); and holds the report to the row's expectation (`checkCallback`):
 * the run; the object's id, exact reference code, root (its id) and
 * digest algorithm; its head, the run's version, and its inventory
 * SHA-256, the version's (for a copy-only run the bucket's head, which
 * may be later than the version copied, with that head's inventory); the version's name, number, message and user as the spec
 * gave them; and the copies: on `done` the canonical copy and, when there
 * is one, the Dropbox copy, on `second_copy_failed` the canonical copy
 * alone, on a copy-only `done` the Dropbox copy alone and on a copy-only
 * `second_copy_failed` none, each at the spec's locator, with its role,
 * method `ocfl-validate`, a pass, the run's version as the head it
 * checked, and the runner's scope fields as given (`hashed_scope`
 * `head_version`, `earlier_versions_checked` `presence_and_size`); a
 * check without them is refused, never taken as a full one. A copy-only
 * run's Dropbox copy may instead report a later version it found already
 * there, up to the bucket's head, with `hashed_scope` `root_files` (only
 * the root files compared): the copy's head seen moves to that version,
 * and the check is recorded with that scope, which the ledger never takes
 * as a fixity pass. An optional `detail.warnings`, a list of strings, is stored
 * with the row on any status and changes nothing registered. A report
 * that disagrees is 400 and writes nothing. A `failed` report of error
 * class `destination` at stage `canonical` means the canonical copy
 * failed part-way and a partial version may sit in the object's root:
 * the row is recorded `needs_review`, its error with that root
 * (`object_root`), nothing is registered, and no run of the volume starts
 * until an operator records the row cleared (`fisqua preservation
 * intake-cleared`). One batch then claims the row, moves the run to
 * running and counts its volume, records a failure on the run, writes the
 * registry (`buildRegistrationStatements`, below), and stores the
 * response, every statement after the claim conditional on it.
 *
 * The run's version may be registered already: after
 * `second_copy_failed` or `second_copy_waiting`, a copy-only run or a rerun of the full run (which
 * reports `done` under a key of its own while the run is open) checks
 * the version again and reports it. With the same inventory SHA-256
 * nothing new is registered but one `fixity-check` per copy listed, each
 * copy the registry lacks with its `copy-added`, and each copy it holds
 * set `present` at that version; an event already written is not written
 * twice; the copy's head seen is never lowered, so a late report of a
 * version a present copy has already passed records its check and moves
 * nothing. With another inventory, for the run's version or for the
 * bucket's head the report names when the registry holds that version,
 * and, for a copy-only report, with a bucket head that is not exactly
 * the registry's head and its inventory (whatever the check's scope), the
 * report is refused (400) and the row held for review; this holds for
 * every report with an object block, a `second_copy_failed` of a
 * copy-only run that registers nothing included, so such a run is not
 * counted as an ordinary failed attempt. The row
 * is recorded `needs_review`, its error naming both SHA-256s; so is an
 * object of the OCFL id that belongs to another workspace or code. A
 * report that lists a Dropbox copy from a run whose Dropbox destination
 * (the path its expectation records, and the namespace it wrote in) is
 * not the federation's current one is held for review the same way, 400
 * with `second_copy_destination_changed`, and registers nothing: checked
 * before the batch, and again in the batch's first statement, which holds
 * the row when the destination changed after the check, so the claim and
 * every write after it do not run. The run's namespace is the one its
 * expectation records (`second_copy_root_namespace`), or, on a row
 * written before the expectation kept it, the one its stored spec names;
 * when neither can be read (no spec, a store that fails to read it or its
 * body, a spec that does not validate), the report is held
 * (`second_copy_namespace_unknown`). A report that lists no Dropbox copy
 * is not held for it. A rerun of a full run whose version is registered
 * (`second_copy_failed` or `second_copy_waiting`) that reports a Dropbox
 * copy at a destination the federation no longer names is answered 400
 * and writes nothing: the row keeps the status that holds the version,
 * which stays a copy-retry candidate at the current destination. The
 * outcome is decided inside the report's batch: after the registry
 * statements, the row takes its status and stored response only where
 * every row the report registers (`expectedWrites`, as `writtenSql`) is
 * there; otherwise the batch's last statement holds it for review
 * (`needs_review`) with which parts were written. A guard fails that way
 * when the object's head moved, or the version was registered, while the
 * runner ran; the answer is then 409, which the runner treats as final,
 * and a replay or later report of the run gets 409 `needs_review`. The
 * read-back (`missingWrites`) only reports a disagreement.
 *
 * Registration. On `done` and `second_copy_failed` of a full run: for
 * v1, the object, with the registration command's id (`registryId` in
 * `scripts/lib/preservation-cli/register.ts`), the volume's description
 * when it is in the object's workspace and no other object is linked to
 * it (its code may have changed while the runner ran), head 1 and the report's inventory SHA-256; for a later
 * version, the object's head and inventory SHA-256 moved, only from the
 * version before it, and a description given to an object that has none
 * as for v1. Then the version (the inventory's `created`, message and
 * user, the state's files and bytes, the delivery); each copy, found by
 * its location type, locator and, for a Dropbox copy, the run's
 * namespace, a new one created (a Dropbox copy with that namespace, and
 * an id that takes the namespace as a part, the personal space as the
 * empty string, `copyIdOf`, so it differs from the id of any row
 * registered before copies recorded their namespace) and an
 * existing one set `present` with the version as the head
 * it saw (never lowered for a present copy; a missing copy, whose
 * contents were lost, is revived at the version copied with a
 * `copy-added` event of its own, and a retired one is never revived); and
 * the events `version-added` (recording the round's master
 * and states sets, whether it is a correction, and the files and bytes
 * the version added), `copy-added` per new
 * copy and one `fixity-check` per copy, of method `ocfl-validate`, with
 * the version and, in its detail, the runner's own check detail: its
 * `hashed_scope` (`head_version`: only this version's files were hashed)
 * and `earlier_versions_checked` (`presence_and_size`) are kept as given,
 * so the event records what was checked and no more. `origin` is run.
 * After each check that is a full one by the ledger's rule (a check of v1,
 * or one that hashed more than the head version and more than the root
 * files), the batch runs `recordLatestCheckSql` (`./copy-status-sql.ts`),
 * which makes it the copy's stored latest check when it is later than the
 * one the copy holds; a check of v2 or later that hashed only that
 * version leaves the stored check as it was. A
 * copy-only `done` is a report of a registered version (above). A
 * `failed` report, and a copy-only `second_copy_failed`, register
 * nothing. Ids follow the registration command's derivation: SHA-256 of
 * the parts, cut to a UUID's shape.
 *
 * While the preservation hold is set, the callback route answers a
 * preservation run's report 503 before it reaches the report's steps.
 * Every statement of the report's batch is guarded on the hold being off
 * as well, and the batch's first statement reads the hold, so a hold set
 * after the route's check makes the batch write nothing and the report
 * is answered 503 from the batch's own result, never a 409: the runner
 * retries it, and it counts as no attempt. An expired token met after
 * the check closes the run in a batch of the same form, so a hold set
 * meanwhile closes nothing and is answered 503.
 *
 * Every guard on the hold here is on the hold off at the generation the
 * operation read when it started (`holdOffAt`): the tick reads it once,
 * and its expiry, review holds, considered marks, copy-retry declines,
 * claims, dispatch checks and dispatch records all use it; a callback
 * request reads it in the route. A hold set and lifted again while the
 * operation was paused has moved the generation on, so the operation
 * writes nothing and ends held or answers 503. A claim, a considered
 * mark or a copy-retry decline that the hold suppressed reads so from
 * its own batch, and the tick stops held without counting a decline.
 *
 * Nothing here logs a token, a key or a secret's value.
 *
 * @version v0.12.0
 */

import { and, eq, sql, type SQL } from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { z } from "zod";
import { DROPBOX_ROOT_NAMESPACE_PATTERN, pipelineRunChunks, pipelineRuns, preservationIntakeRuns } from "../../db/schema";
import { conflict, invalidBody, rawBatchItem, tokenExpired, type CallbackDeps } from "../pipeline/callback.server";
import { recordLatestCheckSql } from "./copy-status-sql";
import { isFullCheck } from "./ledger";
import {
  buildPreserveVolumeSpec,
  isRelativePath,
  preservationSecretNames,
  preserveObjectId,
  RunSpecError,
  SHA256_PATTERN,
  validatePreserveVolumeSpec,
  type PreserveVolumeFile,
  type PreserveVolumeSpec,
} from "../pipeline/run-spec";
import {
  buildAbandonStatements,
  buildDispatchedStatements,
  postChunkDispatch,
  readDispatchSettings,
  StartRunRefusal,
  type DispatchSettings,
  type PipelineDispatchEnv,
} from "../pipeline/dispatch.server";
import {
  getPipelineSpecStore,
  pipelineKey,
  publishRunSpec,
  type PipelineSpecStore,
  type PipelineStoreEnv,
} from "../pipeline/store.server";
import { resolveTenantDestination, TenantDestinationError } from "../pipeline/tenant-destination.server";
import { closeRunIfChunksDone, expirePreservationRuns } from "../pipeline/run-state.server";
import { mintRunToken } from "../pipeline/token.server";
import { captureQcPendingSql } from "../capture/hold.server";
import { heldInBatch, holdMovedFrom, holdOffAt, holdReadAt, preservationHeldResponse, readHold } from "./hold.server";
import { scriptVersionAtLeast } from "../capture/review-run.server";
import { hasControlCharacter } from "../capture/manifest";
import type { PipelineEnvironment } from "../pipeline/key-store";

/**
 * The first runner release that takes a preservation spec as Fisqua
 * writes it: v1.5.0 writes OCFL object versions, and v1.6.0 also takes
 * `second_copy.root_namespace`, which v1.5.0 refuses.
 */
export const PRESERVE_RUNNER_FROM = [1, 6, 0] as const;
/** Runs one tick may start, full runs and copy retries together. */
export const INTAKE_STARTS_PER_TICK = 5;
/** Deliveries, and versions to retry, one read of the tick takes. */
export const INTAKE_CANDIDATE_PAGE = 20;
/** Pages of deliveries one tick reads, each past the last. */
export const INTAKE_CANDIDATE_PAGES = 10;
/** Full runs one delivery may have. */
export const INTAKE_MAX_ATTEMPTS = 3;
/** The gap after a delivery's n-th failed full run, in ms. */
export const INTAKE_RETRY_GAPS_MS = [30 * 60_000, 4 * 3_600_000, 24 * 3_600_000] as const;
/** Copy-only runs a version may have after its full run's report or its last retry request. */
export const COPY_RETRY_MAX_ATTEMPTS = 3;
/** The gap before copy attempt n + 1, after n copy attempts, in ms. */
export const COPY_RETRY_GAPS_MS = [15 * 60_000, 2 * 3_600_000, 12 * 3_600_000] as const;
/** How long the spec URL and the callback token of a preservation run live, in ms. */
export const INTAKE_SPEC_URL_MS = 2 * 86_400_000;
export const INTAKE_TOKEN_MS = 5 * 86_400_000;
/** The check method of both copies in a report. */
export const INTAKE_CHECK_METHOD = "ocfl-validate";

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

/** The registration command's id for a row: SHA-256 of its parts, cut to a UUID's shape. */
export async function registryId(...parts: Array<string | number>): Promise<string> {
  const bytes = new TextEncoder().encode(parts.map(String).join("\u0000"));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function runBatch(db: DrizzleD1Database<any>, statements: BatchItem<"sqlite">[]): Promise<unknown[]> {
  if (statements.length === 0) return [];
  return db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
}

// ---------------------------------------------------------------------------
// The masters
// ---------------------------------------------------------------------------

export interface IntakeDelivery {
  id: string;
  state: string;
  seq: number;
}

export interface IntakeImage {
  deliveryId: string;
  captuaRecordId: number;
  captureKey: string;
  captureSha256: string;
  captureBytes: number | null;
  recordStatus: string | null;
}

export interface IntakeShot {
  deliveryId: string;
  captureKey: string;
  captureSha256: string;
  captureBytes: number | null;
}

export interface IntakeDecision {
  captuaRecordId: number;
  decision: string;
}

export interface IntakeRows {
  deliveries: IntakeDelivery[];
  images: IntakeImage[];
  shots: IntakeShot[];
  /** The decisions of the current delivery. */
  decisions: IntakeDecision[];
  /** The revision of the current delivery's capture QC set, read before its decisions; 0 for none. */
  revision?: number;
}

export type IntakeRefusal = { refused: string; detail?: Record<string, unknown> };

const lastSegment = (key: string) => key.slice(key.lastIndexOf("/") + 1);

/** Every master of the capture round (module header). */
export function intakeMasters(rows: IntakeRows): { files: PreserveVolumeFile[] } | IntakeRefusal {
  const current = rows.deliveries.find((d) => d.state === "registered");
  if (!current) return { refused: "not_registered" };
  const decisions = new Map(rows.decisions.map((d) => [d.captuaRecordId, d.decision]));
  const files: PreserveVolumeFile[] = [];
  const shaByKey = new Map<string, string>();
  const placed = new Map<string, string>();

  const see = (key: string, sha256: string): IntakeRefusal | null => {
    const known = shaByKey.get(key);
    if (known !== undefined && known !== sha256) return { refused: "master_key_reused", detail: { key } };
    shaByKey.set(key, sha256);
    return null;
  };
  const add = (f: PreserveVolumeFile, bytes: number | null): IntakeRefusal | null => {
    if (bytes === null) return { refused: "bytes_unknown", detail: { key: f.key } };
    const other = placed.get(f.path);
    if (other !== undefined) return { refused: "path_collision", detail: { path: f.path, keys: [other, f.key] } };
    placed.set(f.path, f.key);
    files.push({ ...f, bytes });
    return null;
  };

  // The current delivery first, so an earlier delivery's copy of the same object is not listed again.
  const held = new Set<string>();
  for (const i of rows.images.filter((x) => x.deliveryId === current.id)) {
    const reused = see(i.captureKey, i.captureSha256);
    if (reused) return reused;
    const decision = decisions.get(i.captuaRecordId);
    const state =
      i.recordStatus === "excluded" || decision === "excluded" ? "excluded" : decision === "approved" ? "approved" : null;
    if (state === null) return { refused: "undecided_record", detail: { record: i.captuaRecordId } };
    held.add(`${i.captureKey}\u0000${i.captureSha256}`);
    const refusal = add(
      {
        key: i.captureKey, sha256: i.captureSha256, bytes: 0, path: `captures/${lastSegment(i.captureKey)}`,
        state, record: String(i.captuaRecordId), delivery: current.id,
      },
      i.captureBytes,
    );
    if (refusal) return refusal;
  }
  for (const s of rows.shots.filter((x) => x.deliveryId === current.id)) {
    const reused = see(s.captureKey, s.captureSha256);
    if (reused) return reused;
    held.add(`${s.captureKey}\u0000${s.captureSha256}`);
    const refusal = add(
      {
        key: s.captureKey, sha256: s.captureSha256, bytes: 0, path: `captures/calibration/${lastSegment(s.captureKey)}`,
        state: "approved", record: null, delivery: current.id,
      },
      s.captureBytes,
    );
    if (refusal) return refusal;
  }

  // Earlier deliveries, oldest first: what a retake replaced, once each.
  const earlier = rows.deliveries.filter((d) => d.state === "superseded").sort((a, b) => a.seq - b.seq);
  for (const d of earlier) {
    const objects = [
      ...rows.images.filter((x) => x.deliveryId === d.id).map((i) => ({ ...i, shot: false })),
      ...rows.shots.filter((x) => x.deliveryId === d.id).map((s) => ({ ...s, captuaRecordId: null, shot: true })),
    ];
    for (const o of objects) {
      const reused = see(o.captureKey, o.captureSha256);
      if (reused) return reused;
      const id = `${o.captureKey}\u0000${o.captureSha256}`;
      if (held.has(id)) continue;
      held.add(id);
      const refusal = add(
        {
          key: o.captureKey, sha256: o.captureSha256, bytes: 0,
          path: `captures/replaced/${d.id}/${o.shot ? "calibration/" : ""}${lastSegment(o.captureKey)}`,
          state: "replaced", record: o.captuaRecordId === null ? null : String(o.captuaRecordId), delivery: d.id,
        },
        o.captureBytes,
      );
      if (refusal) return refusal;
    }
  }
  return { files };
}

/** The SHA-256 of the round's master SHA-256s, sorted, one per line. */
export function mastersSetSha256(files: Pick<PreserveVolumeFile, "sha256">[]): Promise<string> {
  return sha256Hex([...new Set(files.map((f) => f.sha256))].sort().map((s) => `${s}\n`).join(""));
}

/** The SHA-256 of each master's path, state and SHA-256, tab-separated, sorted, one per line. */
export function statesSetSha256(files: Pick<PreserveVolumeFile, "path" | "state" | "sha256">[]): Promise<string> {
  return sha256Hex(files.map((f) => `${f.path}\t${f.state}\t${f.sha256}\n`).sort().join(""));
}

/** The volume's deliveries, their images and shots, and the current delivery's decisions. */
export async function readIntakeRows(db: DrizzleD1Database<any>, tenantId: string, volumeId: string): Promise<IntakeRows> {
  // The revision first: decisions read after it are of that revision or later, and the claim holds it as read.
  const set = await db.get<{ revision: number }>(
    sql`SELECT s.revision AS revision FROM capture_qc_sets s JOIN capture_deliveries d ON d.tenant_id = s.tenant_id AND d.id = s.delivery_id
      WHERE s.tenant_id = ${tenantId} AND d.pipeline_volume_id = ${volumeId} AND d.state = 'registered'`,
  );
  const revision = Number(set?.revision ?? 0);
  const deliveries = await db.all<IntakeDelivery>(
    sql`SELECT id, state, seq FROM capture_deliveries WHERE tenant_id = ${tenantId} AND pipeline_volume_id = ${volumeId}
      AND state IN ('registered', 'superseded') ORDER BY seq`,
  );
  const images = await db.all<IntakeImage>(
    sql`SELECT ci.delivery_id AS deliveryId, ci.captua_record_id AS captuaRecordId, ci.capture_key AS captureKey,
        ci.capture_sha256 AS captureSha256, ci.capture_bytes AS captureBytes, ci.record_status AS recordStatus
      FROM capture_images ci JOIN capture_deliveries d ON d.tenant_id = ci.tenant_id AND d.id = ci.delivery_id
      WHERE ci.tenant_id = ${tenantId} AND d.pipeline_volume_id = ${volumeId} AND d.state IN ('registered', 'superseded')
      ORDER BY ci.delivery_id, ci.captua_record_id, ci.capture_key`,
  );
  const shots = await db.all<IntakeShot>(
    sql`SELECT s.delivery_id AS deliveryId, s.capture_key AS captureKey, s.capture_sha256 AS captureSha256,
        s.capture_bytes AS captureBytes
      FROM capture_calibration_shots s JOIN capture_deliveries d ON d.tenant_id = s.tenant_id AND d.id = s.delivery_id
      WHERE s.tenant_id = ${tenantId} AND d.pipeline_volume_id = ${volumeId} AND d.state IN ('registered', 'superseded')
      ORDER BY s.delivery_id, s.seq`,
  );
  const decisions = await db.all<IntakeDecision>(
    sql`SELECT q.captua_record_id AS captuaRecordId, q.decision AS decision
      FROM capture_qc_decisions q JOIN capture_deliveries d ON d.tenant_id = q.tenant_id AND d.id = q.delivery_id
      WHERE q.tenant_id = ${tenantId} AND d.pipeline_volume_id = ${volumeId} AND d.state = 'registered'`,
  );
  return { deliveries, images, shots, decisions, revision };
}

// ---------------------------------------------------------------------------
// The spec
// ---------------------------------------------------------------------------

/** The federation's preservation columns. */
export interface IntakeFederation {
  id: string;
  slug: string;
  preservationEnabled: boolean;
  preservationBucket: string | null;
  preservationEndpoint: string | null;
  preservationSecondCopyType: string | null;
  preservationSecondCopyRoot: string | null;
  /** The Dropbox root namespace of a root inside a team folder; null or absent for the personal space. */
  preservationSecondCopyRootNamespace?: string | null;
  preservationSecretPrefix: string | null;
}

export interface IntakeSpecInput {
  runId: string;
  createdAt: number;
  environment: PipelineEnvironment;
  runner: { image: string; scriptVersion: string };
  callback: { origin: string; token: string; tokenExpiresAt: number };
  /** The tenant's destination, for the common block of the spec. */
  destination: { endpoint: string; tilesBucket: string; tilesPrefix: string; imageBaseUrl: string; ocrPrefix: string };
  volumeId: string;
  copyOnly: boolean;
  federation: IntakeFederation;
  tenant: { id: string; slug: string };
  volume: { mastersEndpoint: string; mastersBucket: string };
  description: { referenceCode: string; title: string | null; dateExpression: string | null };
  /** The code the description's object is registered under, when it has one; otherwise the description's own names the object. */
  registeredCode?: string | null;
  repositoryCountryCode: string | null;
  files: PreserveVolumeFile[];
  /** The version the run writes: one after the registry's head. */
  version: number;
  /** The current delivery, which the version's message records. */
  deliveryId: string;
  /** Whether the round changes the head's capture states and not its bytes. */
  correction?: boolean;
  /** The name of the person whose decision released the volume, or null when none is recorded. */
  releasedBy: string | null;
  working: { endpoint: string; bucket: string };
}

/** ISO 3166 alpha-3 country codes as the country segment of an object id outside `co-*` codes writes them. */
const COUNTRY_SEGMENTS: Record<string, string> = { COL: "co", USA: "us" };

/** The version message of a round. */
export const versionMessageOf = (referenceCode: string, deliveryId: string, correction = false) =>
  correction
    ? `Correction of the capture states of ${referenceCode} from delivery ${deliveryId}`
    : `Captures of ${referenceCode} from delivery ${deliveryId}`;

type SecondCopyColumns = Pick<IntakeFederation, "preservationSecondCopyType" | "preservationSecondCopyRoot" | "preservationSecondCopyRootNamespace">;

/** The federation's Dropbox second copy (its root and root namespace), null when it has none, or why it cannot have one (module header). */
function secondCopySettingsOf(f: SecondCopyColumns): { root: string; rootNamespace: string | null } | IntakeRefusal | null {
  if (f.preservationSecondCopyType !== null && f.preservationSecondCopyType !== "dropbox") {
    return { refused: "second_copy_unsupported", detail: { type: f.preservationSecondCopyType } };
  }
  const root = f.preservationSecondCopyType === "dropbox" ? f.preservationSecondCopyRoot ?? "" : "";
  if (root === "") return null;
  if (!isRelativePath(root) || hasControlCharacter(root)) return { refused: "second_copy_root_invalid" };
  const rootNamespace = f.preservationSecondCopyRootNamespace ?? null;
  if (rootNamespace !== null && !DROPBOX_ROOT_NAMESPACE_PATTERN.test(rootNamespace)) {
    return { refused: "second_copy_root_namespace_invalid" };
  }
  return { root, rootNamespace };
}

/** A preservation run's spec, or why the volume cannot have one (module header). */
export async function intakeSpecFor(i: IntakeSpecInput): Promise<PreserveVolumeSpec | IntakeRefusal> {
  const f = i.federation;
  if (!f.preservationEnabled) return { refused: "preservation_disabled" };
  const missing = [
    ["preservation_bucket", f.preservationBucket],
    ["preservation_endpoint", f.preservationEndpoint],
    ["preservation_secret_prefix", f.preservationSecretPrefix],
  ].filter(([, v]) => v === null || v.trim() === "").map(([n]) => n);
  if (missing.length > 0) return { refused: "destination_unset", detail: { missing } };
  const second = secondCopySettingsOf(f);
  if (second !== null && "refused" in second) return second;
  if (i.releasedBy === null || i.releasedBy.trim() === "") return { refused: "released_by_unknown" };
  const code = i.registeredCode ?? i.description.referenceCode;
  const country = i.repositoryCountryCode === null ? null : COUNTRY_SEGMENTS[i.repositoryCountryCode.toUpperCase()] ?? null;
  const named = await preserveObjectId(code, { country, archive: i.tenant.slug });
  if (named === null) return { refused: "object_id_unavailable", detail: { reference_code: code } };
  const secondCopy = second !== null ? { ...second, path: `${second.root}/${named.id}/` } : null;
  try {
    return buildPreserveVolumeSpec({
      runId: i.runId,
      tenantId: i.tenant.id,
      environment: i.environment,
      createdAt: i.createdAt,
      runner: i.runner,
      callback: i.callback,
      destination: i.destination,
      working: i.working,
      volumeId: i.volumeId,
      copyOnly: i.copyOnly,
      unit: {
        federation_slug: f.slug,
        tenant_slug: i.tenant.slug,
        reference_code: code,
        unit_kind: "volume",
        title: i.description.title,
        dates: i.description.dateExpression,
      },
      object: { id: named.id, collection_prefix: named.collectionPrefix, reference_code: code, version: `v${i.version}` },
      version: { message: versionMessageOf(code, i.deliveryId, i.correction === true), user: { name: i.releasedBy } },
      masters: { endpoint: i.volume.mastersEndpoint, bucket: i.volume.mastersBucket, files: i.files },
      captureManifestBody: null,
      canonical: { endpoint: f.preservationEndpoint as string, bucket: f.preservationBucket as string },
      secondCopy,
      secretPrefix: f.preservationSecretPrefix as string,
    });
  } catch (err) {
    if (!(err instanceof RunSpecError)) throw err;
    return { refused: "spec_invalid", detail: { problems: err.problems.map((p) => ({ path: p.path, rule: p.rule })) } };
  }
}

// ---------------------------------------------------------------------------
// What a report must match
// ---------------------------------------------------------------------------

/** What the runner's report of a run must match, kept on its intake row (`expect`). */
export interface IntakeExpectation {
  ocfl_id: string;
  collection_prefix: string;
  reference_code: string;
  /** The version the run writes, or for a copy-only run the head it copies. */
  version: number;
  unit: { reference_code: string; unit_kind: string; title: string | null; dates: string | null };
  description_id: string | null;
  delivery_id: string | null;
  message: string;
  user: { name: string; address?: string };
  canonical_locator: string;
  second_copy_path: string | null;
  /**
   * The Dropbox root namespace the run writes its second copy in, null for
   * the personal space; absent on a row written before it was kept.
   */
  second_copy_root_namespace?: string | null;
  copy_only: boolean;
  masters_set_sha256: string;
  /** The round's states set; absent on a row written before it was kept. */
  states_set_sha256?: string;
}

/** The canonical copy's locator the spec names: the bucket and the object's root. */
export const canonicalLocator = (spec: PreserveVolumeSpec) => {
  const v = spec.volumes[0];
  return `${v.canonical.bucket}/${v.canonical.prefix}${v.object.id}/`;
};

/** The expectation of a spec. */
export function expectationOf(
  spec: PreserveVolumeSpec,
  o: { descriptionId: string | null; mastersSet: string; statesSet: string; deliveryId: string | null },
): IntakeExpectation {
  const v = spec.volumes[0];
  return {
    ocfl_id: v.object.id,
    collection_prefix: v.object.collection_prefix,
    reference_code: v.object.reference_code,
    version: Number(v.object.version.slice(1)),
    unit: { reference_code: v.unit.reference_code, unit_kind: v.unit.unit_kind, title: v.unit.title, dates: v.unit.dates },
    description_id: o.descriptionId,
    delivery_id: o.deliveryId,
    message: v.version.message,
    user: v.version.user,
    canonical_locator: canonicalLocator(spec),
    second_copy_path: v.second_copy?.path ?? null,
    second_copy_root_namespace: v.second_copy?.root_namespace ?? null,
    copy_only: v.copy_only === true,
    masters_set_sha256: o.mastersSet,
    states_set_sha256: o.statesSet,
  };
}

// ---------------------------------------------------------------------------
// The callback body
// ---------------------------------------------------------------------------

const occurredAt = z.iso.datetime({ offset: true });
const hex64 = z.string().regex(SHA256_PATTERN);
const count = z.number().int().min(0);

const callbackCopy = z
  .object({
    location_type: z.enum(["b2", "dropbox"]),
    locator: z.string().min(1),
    role: z.enum(["canonical", "offsite"]),
    check: z
      .object({
        method: z.string().min(1),
        result: z.enum(["pass", "fail", "partial"]),
        occurred_at: occurredAt,
        detail: z.record(z.string(), z.unknown()),
      })
      .strict(),
  })
  .strict();

/** The runner's report on a preservation run (the job contract). */
export const preserveCallbackBodySchema = z
  .object({
    run_id: z.string().min(1),
    status: z.enum(["done", "second_copy_failed", "failed"]),
    error: z
      .object({ class: z.string().min(1), stage: z.string().nullable(), message: z.string() })
      .strict()
      .nullable()
      .optional(),
    object: z
      .object({
        id: z.string().min(1),
        reference_code: z.string().min(1),
        root: z.string().min(1),
        digest_algorithm: z.literal("sha256"),
        head: z.string().regex(/^v[1-9][0-9]*$/),
        inventory_sha256: hex64,
      })
      .strict()
      .optional(),
    version: z
      .object({
        name: z.string().regex(/^v[1-9][0-9]*$/),
        number: z.number().int().min(1),
        created: occurredAt,
        message: z.string().min(1),
        user: z.object({ name: z.string().min(1), address: z.string().min(1).optional() }).strict(),
        inventory_sha256: hex64,
        state_files: count,
        state_bytes: count,
        added_files: count,
        added_bytes: count,
      })
      .strict()
      .optional(),
    copies: z.array(callbackCopy).optional(),
    detail: z.object({ warnings: z.array(z.string()) }).strict().optional(),
  })
  .strict();

export type PreserveCallbackBody = z.infer<typeof preserveCallbackBodySchema>;
export type PreserveCallbackCopy = z.infer<typeof callbackCopy>;

/** Whether a report registers anything: a full run's `done` or `second_copy_failed`, a copy-only `done`. */
const registers = (e: IntakeExpectation, body: PreserveCallbackBody) =>
  body.status === "done" || (body.status === "second_copy_failed" && !e.copy_only);

const sameUser = (a: { name: string; address?: string }, b: { name: string; address?: string }) =>
  a.name === b.name && a.address === b.address;

/** The version a copy's check says it verified, from its detail's `head`; null when that is not `v<n>`. */
export const checkedHead = (c: PreserveCallbackCopy): number | null => {
  const head = c.check.detail.head;
  return typeof head === "string" && /^v[1-9][0-9]*$/.test(head) ? Number(head.slice(1)) : null;
};

/**
 * Whether a copy's check gives the runner's scope as the contract has it:
 * earlier versions by presence and size, and either this run's version
 * hashed (`hashed_scope` `head_version`), or, for a copy-only run's
 * Dropbox copy that already held a later version, up to the bucket's
 * head, the root files alone compared (`root_files`) against the
 * bucket's own inventory of that version.
 */
function checkedAsReported(e: IntakeExpectation, role: string, c: PreserveCallbackCopy, bucketHead: number): boolean {
  const d = c.check.detail;
  const seen = checkedHead(c);
  if (d.earlier_versions_checked !== "presence_and_size" || seen === null) return false;
  if (d.hashed_scope === "head_version") return seen === e.version;
  if (d.hashed_scope === "root_files") return e.copy_only && role === "offsite" && seen > e.version && seen <= bucketHead;
  return false;
}

/**
 * Where a report's object and version blocks disagree with its spec,
 * whatever the report's status: the object's id, exact code, root, head
 * (the version written; for a copy-only run the bucket's head, at least
 * the version copied) and, when its head is the run's version, its
 * inventory SHA-256, the version's; the version's name, number, message
 * and user. A block the report does not carry is not checked here.
 */
export function blockProblems(e: IntakeExpectation, body: PreserveCallbackBody): string[] {
  const problems: string[] = [];
  const o = body.object;
  const v = body.version;
  if (o) {
    if (o.id !== e.ocfl_id) problems.push("object.id");
    if (o.reference_code !== e.reference_code) problems.push("object.reference_code");
    if (o.root !== e.ocfl_id) problems.push("object.root");
    // A copy-only run may copy an earlier version than the bucket's head: the object gives the bucket's head and its
    // inventory, the version and the copy's check the version copied. Otherwise the head is the version written.
    const head = Number(o.head.slice(1));
    if (e.copy_only ? head < e.version : head !== e.version) problems.push("object.head");
    if (v && head === e.version && o.inventory_sha256 !== v.inventory_sha256) problems.push("object.inventory_sha256");
  }
  if (v) {
    if (v.name !== `v${e.version}`) problems.push("version.name");
    if (v.number !== e.version) problems.push("version.number");
    if (v.message !== e.message) problems.push("version.message");
    if (!sameUser(v.user, e.user)) problems.push("version.user");
  }
  return problems;
}

/**
 * Whether a report that carries an object or version block agrees with
 * its spec (`blockProblems`) and with the registry, whatever its status:
 * null when it does, otherwise the stored rejection's detail and what
 * disagrees. The registry's object must be of the run's workspace and
 * code; a version it holds that the report names (the run's version, the
 * bucket's head) must have the registry's inventory; a copy-only report's
 * head must be exactly the registry's head, and its version registered.
 * One function for every status, so no status path skips a check;
 * `registryConsistentSql` holds the same rules inside the batch.
 */
export function reportIssueOf(
  e: IntakeExpectation,
  body: PreserveCallbackBody,
  tenantId: string,
  object: RegisteredObject | null,
): { detail: string; fields: string[] } | null {
  if (!body.object && !body.version) return null;
  const fields = blockProblems(e, body);
  if (fields.length > 0) return { detail: "report_disagrees_with_spec", fields };
  if (!object) return e.copy_only ? { detail: "version_not_registered", fields: ["version"] } : null;
  if (!sameUnit(object, tenantId, e)) return { detail: "object_registered_to_another_unit", fields: ["object.id"] };
  if (body.version && object.version && object.version.inventorySha256 !== body.version.inventory_sha256) {
    return { detail: "version_registered_with_other_inventory", fields: ["version.inventory_sha256"] };
  }
  if (body.object && object.bucketHead && object.bucketHead.inventorySha256 !== body.object.inventory_sha256) {
    return { detail: "version_registered_with_other_inventory", fields: ["object.inventory_sha256"] };
  }
  if (e.copy_only && body.object && (bucketHeadOf(body) !== object.head || object.bucketHead === null)) {
    return { detail: "version_registered_with_other_inventory", fields: ["object.head"] };
  }
  if (e.copy_only && body.version && !object.version) return { detail: "version_not_registered", fields: ["version"] };
  return null;
}

/** Whether a report lists a Dropbox copy, which registers a copy at the run's Dropbox destination. */
const listsDropboxCopy = (body: PreserveCallbackBody) => (body.copies ?? []).some((c) => c.location_type === "dropbox");

/**
 * The Dropbox root namespace a run wrote its second copy in: the one its
 * expectation records, or, on a row written before the expectation kept
 * it, the one its stored spec names (null for the personal space); and
 * undefined when neither can be read.
 */
async function runNamespaceOf(
  env: CallbackDeps["env"],
  run: { specKey: string },
  e: IntakeExpectation,
): Promise<string | null | undefined> {
  if (e.second_copy_root_namespace !== undefined) return e.second_copy_root_namespace;
  const bucket = (env as unknown as { SPEC_BUCKET?: R2Bucket }).SPEC_BUCKET;
  if (!bucket) return undefined;
  // A store that fails, in the read or in the body, leaves the namespace unknown, as a spec that is not there does.
  try {
    const object = await bucket.get(run.specKey);
    if (!object) return undefined;
    const second = validatePreserveVolumeSpec(JSON.parse(await object.text())).volumes[0].second_copy;
    return second?.root_namespace ?? null;
  } catch {
    return undefined;
  }
}

/**
 * A report that lists a Dropbox copy, from a run whose Dropbox destination
 * (the path its expectation records and the namespace it wrote in) is not
 * the federation's now, or whose namespace cannot be read: registering it
 * would make the copy stand for a folder the federation no longer names.
 * Null when the report lists no Dropbox copy or the destinations agree.
 * The report's batch holds the same condition (`destinationIsSql`).
 */
async function destinationIssueOf(
  db: DrizzleD1Database<any>,
  federationId: string,
  e: IntakeExpectation,
  rootNamespace: string | null | undefined,
  body: PreserveCallbackBody,
): Promise<{ detail: string; fields: string[] } | null> {
  if (!listsDropboxCopy(body)) return null;
  if (rootNamespace === undefined) return { detail: "second_copy_namespace_unknown", fields: ["copies"] };
  const same = e.second_copy_path === null ? null : await db.get<{ ok: number }>(
    sql`SELECT 1 AS ok WHERE ${destinationIsSql(federationId, e.ocfl_id, e.second_copy_path, rootNamespace)}`,
  );
  return same ? null : { detail: "second_copy_destination_changed", fields: ["copies"] };
}

/** The rules of `reportIssueOf` against the registry, as an SQL condition for the report's batch. */
function registryConsistentSql(e: IntakeExpectation, body: PreserveCallbackBody, federationId: string): SQL {
  const objects = sql`(SELECT id FROM preservation_objects WHERE federation_id = ${federationId} AND ocfl_id = ${e.ocfl_id})`;
  const parts: SQL[] = [];
  if (body.version) {
    parts.push(sql`NOT EXISTS (SELECT 1 FROM preservation_versions WHERE object_id IN ${objects} AND number = ${e.version}
      AND inventory_sha256 <> ${body.version.inventory_sha256})`);
  }
  const head = bucketHeadOf(body);
  if (body.object && head !== null) {
    parts.push(sql`NOT EXISTS (SELECT 1 FROM preservation_versions WHERE object_id IN ${objects} AND number = ${head}
      AND inventory_sha256 <> ${body.object.inventory_sha256})`);
    if (e.copy_only) {
      parts.push(sql`EXISTS (SELECT 1 FROM preservation_objects WHERE federation_id = ${federationId} AND ocfl_id = ${e.ocfl_id}
        AND head_version = ${head} AND inventory_sha256 = ${body.object.inventory_sha256})`);
    }
  }
  return parts.length === 0 ? sql`1` : sql.join(parts, sql` AND `);
}

/** Where a report disagrees with what its run expects (module header); empty when it agrees. */
export function checkCallback(e: IntakeExpectation, runId: string, body: PreserveCallbackBody): string[] {
  const problems: string[] = [];
  if (body.run_id !== runId) problems.push("run_id");
  if (body.status === "failed") return [...problems, ...blockProblems(e, body)];
  const name = `v${e.version}`;
  if (!body.object) problems.push("object");
  if (!body.version) problems.push("version");
  problems.push(...blockProblems(e, body));

  const canonicalCopy = { location_type: "b2" as const, locator: e.canonical_locator, role: "canonical" as const };
  const offsiteCopy = e.second_copy_path === null
    ? null
    : { location_type: "dropbox" as const, locator: e.second_copy_path, role: "offsite" as const };
  const offsite = offsiteCopy !== null && body.status === "done" ? [offsiteCopy] : [];
  const expected = e.copy_only ? offsite : [canonicalCopy, ...offsite];
  const copies = body.copies ?? [];
  const bucketHead = bucketHeadOf(body) ?? e.version;
  if (
    copies.length !== expected.length ||
    expected.some((x, k) => {
      const c = copies[k];
      return !c || c.location_type !== x.location_type || c.locator !== x.locator || c.role !== x.role ||
        c.check.method !== INTAKE_CHECK_METHOD || c.check.result !== "pass" || !checkedAsReported(e, x.role, c, bucketHead);
    })
  ) {
    problems.push("copies");
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** The registry's object of an OCFL id, its row of the run's version, and its copies. */
export interface RegisteredObject {
  id: string;
  tenantId: string;
  referenceCode: string;
  head: number;
  state: string;
  /** The object's row of the run's version, or null when the registry does not hold it. */
  version: { inventorySha256: string } | null;
  /** The object's row of the bucket head the report names, or null when the registry does not hold it. */
  bucketHead: { number: number; inventorySha256: string } | null;
  copies: Array<{ id: string; locationType: string; locator: string; rootNamespace: string | null; state: string }>;
}

/** The federation's object of `ocflId`, with its version `number` and its copies, or null. */
export async function readRegisteredObject(
  db: DrizzleD1Database<any>,
  federationId: string,
  ocflId: string,
  number: number,
  bucketHead: number | null = null,
): Promise<RegisteredObject | null> {
  const object = await db.get<{ id: string; tenantId: string; referenceCode: string; head: number; state: string }>(
    sql`SELECT id, tenant_id AS tenantId, reference_code AS referenceCode, head_version AS head, state
      FROM preservation_objects WHERE federation_id = ${federationId} AND ocfl_id = ${ocflId}`,
  );
  if (!object) return null;
  const version = await db.get<{ inventorySha256: string }>(
    sql`SELECT inventory_sha256 AS inventorySha256 FROM preservation_versions WHERE object_id = ${object.id} AND number = ${number}`,
  );
  const head = bucketHead === null ? null : await db.get<{ inventorySha256: string }>(
    sql`SELECT inventory_sha256 AS inventorySha256 FROM preservation_versions WHERE object_id = ${object.id} AND number = ${bucketHead}`,
  );
  const copies = await db.all<{ id: string; locationType: string; locator: string; rootNamespace: string | null; state: string }>(
    sql`SELECT id, location_type AS locationType, locator, root_namespace AS rootNamespace, state
      FROM preservation_copies WHERE object_id = ${object.id}`,
  );
  return {
    ...object, head: Number(object.head), version: version ?? null, copies,
    bucketHead: head && bucketHead !== null ? { number: bucketHead, inventorySha256: head.inventorySha256 } : null,
  };
}

/** The Dropbox namespace a reported copy lies in: the run's, for a Dropbox copy; none for any other. */
export const copyNamespaceOf = (e: IntakeExpectation, c: { location_type: string }): string | null =>
  c.location_type === "dropbox" ? e.second_copy_root_namespace ?? null : null;

/**
 * A new copy's id, as the registration command derives it: from the
 * object, the location type and the locator, and, for a Dropbox copy, its
 * namespace too, the personal space as the empty string. Every new
 * Dropbox copy's id therefore names its whole destination, and differs
 * from the id of any row registered before copies recorded their
 * namespace (derived without that part), so a new copy at the path of
 * such a row, in any namespace, cannot take its id. A copy already
 * registered is found by its destination, never by a derived id.
 */
export const copyIdOf = (objectId: string, locationType: string, locator: string, rootNamespace: string | null) =>
  locationType === "dropbox"
    ? registryId("copy", objectId, locationType, locator, rootNamespace ?? "")
    : registryId("copy", objectId, locationType, locator);

/** The bucket head a report names, as a number, or null. */
const bucketHeadOf = (body: PreserveCallbackBody) =>
  body.object && /^v[1-9][0-9]*$/.test(body.object.head) ? Number(body.object.head.slice(1)) : null;

/** Whether a registered object is the one of the run's workspace and reference code. */
export const sameUnit = (held: RegisteredObject, tenantId: string, e: IntakeExpectation) =>
  held.tenantId === tenantId && held.referenceCode === e.reference_code;

export interface RegistrationIds {
  objectId: string;
  copyIds: string[];
  /** The copies of the report that the registry does not hold yet. */
  newCopies: boolean[];
  /** The copies of the report that the registry holds as missing, which the report revives. */
  revivals: boolean[];
}

/** The ids a report's rows take (module header); a registered object's own ids where it has them. */
export async function registrationIds(
  e: IntakeExpectation,
  body: PreserveCallbackBody,
  federationId: string,
  object: RegisteredObject | null,
): Promise<RegistrationIds> {
  const objectId = object?.id ?? (await registryId("object", federationId, e.ocfl_id));
  const copies = body.copies ?? [];
  const found = copies.map((c) => object?.copies.find((x) => x.locationType === c.location_type && x.locator === c.locator &&
    (x.rootNamespace ?? null) === copyNamespaceOf(e, c)) ?? null);
  const copyIds = await Promise.all(copies.map(async (c, k) => found[k]?.id ?? (await copyIdOf(objectId, c.location_type, c.locator, copyNamespaceOf(e, c)))));
  return { objectId, copyIds, newCopies: found.map((f) => f === null), revivals: found.map((f) => f?.state === "missing") };
}

export interface RegistrationWrite {
  expect: IntakeExpectation;
  body: PreserveCallbackBody;
  runId: string;
  federationId: string;
  tenantId: string;
  now: number;
  /** A further condition on every statement, such as the intake row's claim. */
  guard?: SQL;
  /** Whether the registry already holds the run's version, with the report's inventory. */
  held: boolean;
}

const at = (c: PreserveCallbackCopy) => Date.parse(c.check.occurred_at);
/** The id of the copy-added event a report that revives a missing copy writes. */
const revivalIdOf = (objectId: string, copyId: string, runId: string) => registryId("event", objectId, "copy-added", copyId, "revived", runId);
const checkIdOf = (objectId: string, copyId: string, c: PreserveCallbackCopy, runId: string) =>
  registryId("check", objectId, copyId, at(c), c.check.method, c.check.result, `run:${runId}`);

/** The registry statements of a report (module header); none for one that registers nothing. */
export async function buildRegistrationStatements(
  db: DrizzleD1Database<any>,
  w: RegistrationWrite,
  ids: RegistrationIds,
): Promise<BatchItem<"sqlite">[]> {
  const { expect: e, body, now } = w;
  if (!registers(e, body)) return [];
  const v = body.version!;
  const n = e.version;
  const fed = w.federationId;
  const tenant = w.tenantId;
  const obj = ids.objectId;
  const inv = v.inventory_sha256;
  const copies = body.copies ?? [];
  const runDetail = { run_id: w.runId };
  const extra = w.guard === undefined ? sql`` : sql` AND ${w.guard}`;
  const statements: BatchItem<"sqlite">[] = [];
  // The volume's description, when it is in the workspace and no other object is linked to it.
  const description = sql`(SELECT d.id FROM descriptions d WHERE d.id = ${e.description_id} AND d.tenant_id = ${tenant}
    AND NOT EXISTS (SELECT 1 FROM preservation_objects x WHERE x.description_id = d.id AND x.tenant_id = ${tenant}))`;
  const linkDescription = (guard: SQL) =>
    rawBatchItem(
      db,
      sql`UPDATE preservation_objects SET description_id = ${description}, updated_at = ${now}
        WHERE id = ${obj} AND description_id IS NULL AND ${description} IS NOT NULL AND ${guard}`,
    );
  const event = (id: string, copyId: string | null, kind: string, result: string | null, method: string | null, detail: unknown, occurred: number, guard: SQL, version = n) =>
    rawBatchItem(
      db,
      sql`INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, version, copy_id, kind, result, method, origin, source,
          detail, actor, occurred_at, recorded_at)
        SELECT ${id}, ${fed}, ${tenant}, ${obj}, ${version}, ${copyId}, ${kind}, ${result}, ${method}, 'run', NULL, ${JSON.stringify(detail)}, NULL,
          ${occurred}, ${now}
        WHERE ${guard} AND NOT EXISTS (SELECT 1 FROM preservation_events WHERE id = ${id})`,
    );
  const copyStatements = async (outer: SQL) => {
    for (const [k, c] of copies.entries()) {
      const copyId = ids.copyIds[k];
      // The version the copy's check verified: this run's, or a later one a copy-only run found there.
      const seen = checkedHead(c) ?? n;
      const guard = seen === n ? outer
        : sql`${outer} AND EXISTS (SELECT 1 FROM preservation_versions WHERE object_id = ${obj} AND number = ${seen})`;
      if (ids.newCopies[k]) {
        statements.push(
          rawBatchItem(
            db,
            sql`INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, object_lock, retain_until, state,
                head_version_seen, created_at, updated_at, root_namespace)
              SELECT ${copyId}, ${tenant}, ${obj}, ${c.location_type}, ${c.locator}, ${c.role}, 'none', NULL, 'present', ${seen}, ${now}, ${now},
                ${copyNamespaceOf(e, c)}
              WHERE ${guard} AND NOT EXISTS (SELECT 1 FROM preservation_copies WHERE object_id = ${obj}
                AND location_type = ${c.location_type} AND locator = ${c.locator} AND root_namespace IS ${copyNamespaceOf(e, c)})`,
          ),
          event(await registryId("event", obj, "copy-added", copyId), copyId, "copy-added", null, null,
            { ...runDetail, location_type: c.location_type }, at(c),
            sql`${guard} AND EXISTS (SELECT 1 FROM preservation_copies WHERE id = ${copyId} AND created_at = ${now})`, seen),
        );
      } else {
        // A missing copy lost its contents: the report revives it at the version it copied, which may be lower than
        // the one it saw before, with a copy-added event of its own. A present copy's head seen is never lowered, and a
        // retired copy is never revived.
        statements.push(
          event(await revivalIdOf(obj, copyId, w.runId), copyId, "copy-added", null, null,
            { ...runDetail, location_type: c.location_type, revived: true }, at(c),
            sql`${guard} AND EXISTS (SELECT 1 FROM preservation_copies WHERE id = ${copyId} AND state = 'missing')`, seen),
          rawBatchItem(
            db,
            sql`UPDATE preservation_copies SET state = 'present', head_version_seen = ${seen}, updated_at = ${now}
              WHERE id = ${copyId} AND object_id = ${obj}
                AND (state = 'missing' OR (state = 'present' AND head_version_seen IS NOT ${seen}
                  AND (head_version_seen IS NULL OR head_version_seen <= ${seen})))
                AND ${guard}`,
          ),
        );
      }
      const checkId = await checkIdOf(obj, copyId, c, w.runId);
      statements.push(
        event(checkId, copyId, "fixity-check", c.check.result, c.check.method,
          { ...runDetail, ...c.check.detail }, at(c),
          sql`${guard} AND EXISTS (SELECT 1 FROM preservation_copies WHERE id = ${copyId} AND object_id = ${obj})`, seen),
      );
      // A full check becomes the copy's latest when it is later than the one the copy holds.
      const hashedScope = (c.check.detail as Record<string, unknown> | undefined)?.hashed_scope;
      if (isFullCheck({ kind: "fixity-check", result: c.check.result, version: seen, hashedScope: typeof hashedScope === "string" ? hashedScope : null })) {
        statements.push(rawBatchItem(db, sql.raw(recordLatestCheckSql(checkId))));
      }
    }
  };

  if (w.held) {
    // The version is registered with this inventory and is the object's head: the copies and their checks only.
    const same = sql`EXISTS (SELECT 1 FROM preservation_objects WHERE id = ${obj} AND federation_id = ${fed} AND tenant_id = ${tenant}
        AND ocfl_id = ${e.ocfl_id} AND head_version >= ${n} AND state = 'active')
      AND EXISTS (SELECT 1 FROM preservation_versions WHERE object_id = ${obj} AND number = ${n} AND inventory_sha256 = ${inv})
      AND NOT EXISTS (SELECT 1 FROM preservation_versions WHERE object_id = ${obj} AND number = ${bucketHeadOf(body) ?? n}
        AND inventory_sha256 <> ${body.object?.inventory_sha256 ?? inv})
      ${e.copy_only
        ? sql`AND EXISTS (SELECT 1 FROM preservation_objects WHERE id = ${obj} AND head_version = ${bucketHeadOf(body) ?? -1}
            AND inventory_sha256 = ${body.object?.inventory_sha256 ?? ""})
          AND EXISTS (SELECT 1 FROM preservation_versions WHERE object_id = ${obj} AND number = ${bucketHeadOf(body) ?? -1}
            AND inventory_sha256 = ${body.object?.inventory_sha256 ?? ""})`
        : sql``}${extra}`;
    if (e.description_id !== null) statements.push(linkDescription(same));
    await copyStatements(same);
    return statements;
  }

  // Written by this batch: the version, recorded now with this inventory.
  const ours = sql`EXISTS (SELECT 1 FROM preservation_versions WHERE object_id = ${obj} AND number = ${n}
    AND recorded_at = ${now} AND inventory_sha256 = ${inv})${extra}`;
  const versionInsert = (guard: SQL) =>
    rawBatchItem(
      db,
      sql`INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, user_name, user_address, file_count,
          byte_count, delivery_id, inventory_sha256, recorded_at)
        SELECT ${tenant}, ${obj}, ${n}, ${v.created}, ${v.message}, ${v.user.name}, ${v.user.address ?? null}, ${v.state_files},
          ${v.state_bytes}, ${e.delivery_id}, ${inv}, ${now}
        WHERE ${guard} AND NOT EXISTS (SELECT 1 FROM preservation_versions WHERE object_id = ${obj} AND number = ${n})`,
    );
  if (n === 1) {
    const fresh = sql`NOT EXISTS (SELECT 1 FROM preservation_objects WHERE federation_id = ${fed} AND ocfl_id = ${e.ocfl_id})
      AND NOT EXISTS (SELECT 1 FROM preservation_objects WHERE federation_id = ${fed} AND tenant_id = ${tenant}
        AND reference_code = ${e.reference_code})${extra}`;
    statements.push(
      rawBatchItem(
        db,
        sql`INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, description_id, unit_kind,
            preservation_scope, publication_scope, head_version, digest_algorithm, inventory_sha256, state, created_at, updated_at)
          SELECT ${obj}, ${fed}, ${tenant}, ${e.ocfl_id}, ${e.reference_code}, ${description}, ${e.unit.unit_kind},
            1, 0, 1, 'sha256', ${inv}, 'active', ${now}, ${now}
          WHERE ${fresh}`,
      ),
      versionInsert(sql`EXISTS (SELECT 1 FROM preservation_objects WHERE id = ${obj} AND federation_id = ${fed}
        AND tenant_id = ${tenant} AND ocfl_id = ${e.ocfl_id} AND head_version = 1 AND inventory_sha256 = ${inv}
        AND created_at = ${now})${extra}`),
    );
  } else {
    const fresh = sql`EXISTS (SELECT 1 FROM preservation_objects WHERE id = ${obj} AND federation_id = ${fed} AND tenant_id = ${tenant}
      AND ocfl_id = ${e.ocfl_id} AND reference_code = ${e.reference_code} AND head_version = ${n - 1} AND state = 'active')${extra}`;
    statements.push(
      versionInsert(fresh),
      rawBatchItem(
        db,
        sql`UPDATE preservation_objects SET head_version = ${n}, inventory_sha256 = ${inv}, updated_at = ${now}
          WHERE id = ${obj} AND head_version = ${n - 1} AND ${ours}`,
      ),
    );
    if (e.description_id !== null) statements.push(linkDescription(ours));
  }
  const canonical = copies.find((c) => c.role === "canonical");
  statements.push(
    event(await registryId("event", obj, "version-added", n), null, "version-added", null, null,
      {
        ...runDetail, delivery_id: e.delivery_id, masters_set_sha256: e.masters_set_sha256,
        states_set_sha256: e.states_set_sha256 ?? null, correction: e.message.startsWith("Correction of "),
        added_files: v.added_files, added_bytes: v.added_bytes,
      },
      canonical ? at(canonical) : now, ours),
  );
  await copyStatements(ours);
  return statements;
}

/** What the registry statements of a report must leave, to be read back after the batch. */
export interface ExpectedWrites {
  objectId: string;
  version: number;
  inventorySha256: string;
  /** Whether the batch writes the version and moves the head. */
  writesVersion: boolean;
  copyIds: string[];
  /** The head each copy must have seen, as its check reported it. */
  copyHeads: number[];
  eventIds: string[];
}

export async function expectedWrites(
  e: IntakeExpectation,
  body: PreserveCallbackBody,
  ids: RegistrationIds,
  held: boolean,
  runId: string,
): Promise<ExpectedWrites> {
  const copies = body.copies ?? [];
  const eventIds: string[] = [];
  if (!held) eventIds.push(await registryId("event", ids.objectId, "version-added", e.version));
  for (const [k, c] of copies.entries()) {
    if (ids.newCopies[k]) eventIds.push(await registryId("event", ids.objectId, "copy-added", ids.copyIds[k]));
    if (ids.revivals[k]) eventIds.push(await revivalIdOf(ids.objectId, ids.copyIds[k], runId));
    eventIds.push(await checkIdOf(ids.objectId, ids.copyIds[k], c, runId));
  }
  return {
    objectId: ids.objectId,
    version: e.version,
    inventorySha256: body.version!.inventory_sha256,
    writesVersion: !held,
    copyIds: ids.copyIds,
    copyHeads: copies.map((c) => checkedHead(c) ?? e.version),
    eventIds,
  };
}

/**
 * `expected` as SQL conditions, for the batch's last statements: each
 * part holds when the registry has it (or it is not expected), and `all`
 * when every part does.
 */
export function writtenSql(expected: ExpectedWrites): { version: SQL; head: SQL; copies: SQL; events: SQL; all: SQL } {
  const x = expected;
  const version = !x.writesVersion
    ? sql`1`
    : sql`EXISTS (SELECT 1 FROM preservation_versions WHERE object_id = ${x.objectId} AND number = ${x.version}
        AND inventory_sha256 = ${x.inventorySha256})`;
  const head = !x.writesVersion
    ? sql`1`
    : sql`EXISTS (SELECT 1 FROM preservation_objects WHERE id = ${x.objectId} AND head_version = ${x.version}
        AND inventory_sha256 = ${x.inventorySha256})`;
  const copies = x.copyIds.length === 0
    ? sql`1`
    : sql`(SELECT COUNT(*) FROM preservation_copies WHERE object_id = ${x.objectId} AND state = 'present'
        AND (${sql.join(x.copyIds.map((id, k) => sql`(id = ${id} AND head_version_seen >= ${x.copyHeads[k]})`), sql` OR `)})) = ${x.copyIds.length}`;
  const events = x.eventIds.length === 0
    ? sql`1`
    : sql`(SELECT COUNT(*) FROM preservation_events WHERE id IN ${x.eventIds}) = ${x.eventIds.length}`;
  return { version, head, copies, events, all: sql`(${version}) AND (${head}) AND (${copies}) AND (${events})` };
}

/** What of `expected` the registry does not hold, after the batch; empty when it holds all of it. */
export async function missingWrites(db: DrizzleD1Database<any>, expected: ExpectedWrites): Promise<string[]> {
  const w = writtenSql(expected);
  const row = await db.get<{ version: number; head: number; copies: number; events: number }>(
    sql`SELECT (${w.version}) AS version, (${w.head}) AS head, (${w.copies}) AS copies, (${w.events}) AS events`,
  );
  return (["version", "head", "copies", "events"] as const).filter((k) => Number(row?.[k] ?? 0) !== 1);
}

export interface RegistrationInput {
  spec: PreserveVolumeSpec;
  body: PreserveCallbackBody;
  federationId: string;
  tenantId: string;
  /** The volume's description, linked from an object this batch creates. */
  descriptionId: string | null;
  mastersSetSha256: string;
  statesSetSha256: string;
  /** The delivery the version came from, or null. */
  deliveryId: string | null;
  now: number;
}

export type RegistrationOutcome =
  | { registered: true; ids: RegistrationIds }
  | { registered: false; reason: "disagrees_with_spec"; problems: string[] }
  | { registered: false; reason: "failed_run" }
  | { registered: false; reason: "registered_with_other_inventory" }
  | { registered: false; reason: "registered_to_another_unit" }
  | { registered: false; reason: "version_not_registered" }
  | { registered: false; reason: "not_written" };

/** The outcome of a report against the registry, before anything is written (module header). */
/**
 * What the bucket head a report names says against the registry, for any
 * report that carries an object block, whatever its status: null when it
 * agrees. A head the registry holds must have the registry's inventory;
 * a copy-only report's head must be exactly the registry's head, with its
 * inventory (a full run's head is the version it wrote, `checkCallback`).
 */
function headStandingOf(
  e: IntakeExpectation,
  body: PreserveCallbackBody,
  tenantId: string,
  object: RegisteredObject | null,
): "registered_to_another_unit" | "registered_with_other_inventory" | null {
  if (!body.object || !object) return null;
  if (!sameUnit(object, tenantId, e)) return "registered_to_another_unit";
  if (object.bucketHead && object.bucketHead.inventorySha256 !== body.object.inventory_sha256) return "registered_with_other_inventory";
  if (e.copy_only && (bucketHeadOf(body) !== object.head || object.bucketHead === null)) return "registered_with_other_inventory";
  return null;
}

function standingOf(
  e: IntakeExpectation,
  body: PreserveCallbackBody,
  tenantId: string,
  object: RegisteredObject | null,
): "new" | "held" | "registered_to_another_unit" | "registered_with_other_inventory" | "version_not_registered" {
  if (object && !sameUnit(object, tenantId, e)) return "registered_to_another_unit";
  const head = headStandingOf(e, body, tenantId, object);
  if (head !== null) return head;
  if (object?.version) return object.version.inventorySha256 === body.version!.inventory_sha256 ? "held" : "registered_with_other_inventory";
  return e.copy_only ? "version_not_registered" : "new";
}

/**
 * Records a report against the spec it answers, outside a run's claim:
 * refuses one that disagrees, records nothing for one that registers
 * nothing, refuses a version already registered with another inventory,
 * and otherwise runs the registry statements and reads back whether they
 * wrote something.
 */
export async function registerIntakeReport(db: DrizzleD1Database<any>, i: RegistrationInput): Promise<RegistrationOutcome> {
  const e = expectationOf(i.spec, {
    descriptionId: i.descriptionId, mastersSet: i.mastersSetSha256, statesSet: i.statesSetSha256, deliveryId: i.deliveryId,
  });
  const problems = checkCallback(e, i.spec.run_id, i.body);
  if (problems.length > 0) return { registered: false, reason: "disagrees_with_spec", problems };
  if (!registers(e, i.body)) return { registered: false, reason: "failed_run" };
  const object = await readRegisteredObject(db, i.federationId, e.ocfl_id, e.version, bucketHeadOf(i.body));
  const standing = standingOf(e, i.body, i.tenantId, object);
  if (standing !== "new" && standing !== "held") return { registered: false, reason: standing };
  const ids = await registrationIds(e, i.body, i.federationId, object);
  const held = standing === "held";
  const write: RegistrationWrite = {
    expect: e, body: i.body, runId: i.spec.run_id, federationId: i.federationId, tenantId: i.tenantId, now: i.now, held,
  };
  await runBatch(db, await buildRegistrationStatements(db, write, ids));
  return (await wrote(db, ids, e.version, held, i.now)) ? { registered: true, ids } : { registered: false, reason: "not_written" };
}

/** Whether the batch wrote: the version, for a new one; a copy or an event, for one registered already. */
async function wrote(db: DrizzleD1Database<any>, ids: RegistrationIds, n: number, held: boolean, now: number): Promise<boolean> {
  if (held) {
    const row = await db.get<{ n: number }>(
      sql`SELECT (SELECT COUNT(*) FROM preservation_events WHERE object_id = ${ids.objectId} AND recorded_at = ${now})
        + (SELECT COUNT(*) FROM preservation_copies WHERE object_id = ${ids.objectId} AND updated_at = ${now}) AS n`,
    );
    return Number(row?.n ?? 0) > 0;
  }
  const row = await db.get<{ n: number }>(
    sql`SELECT COUNT(*) AS n FROM preservation_versions WHERE object_id = ${ids.objectId} AND number = ${n} AND recorded_at = ${now}`,
  );
  return Number(row?.n ?? 0) === 1;
}

/**
 * The registry's object of a description: the one linked to it, or, when
 * none is, the one registered in the workspace for its reference code
 * that is linked to no description. Its id, OCFL id, registered code,
 * head and state, and the master and states sets the head version's
 * `version-added` event records (null when no intake recorded them); null
 * when the registry holds none.
 */
export async function readObjectHead(
  db: DrizzleD1Database<any>,
  federationId: string,
  tenantId: string,
  description: { id: string; referenceCode: string },
): Promise<{ id: string; ocflId: string; referenceCode: string; head: number; state: string; mastersSetSha256: string | null; statesSetSha256: string | null } | null> {
  const row = await db.get<{ id: string; ocflId: string; referenceCode: string; head: number; state: string; detail: string | null }>(
    sql`SELECT o.id AS id, o.ocfl_id AS ocflId, o.reference_code AS referenceCode, o.head_version AS head, o.state AS state,
        (SELECT e.detail FROM preservation_events e WHERE e.object_id = o.id AND e.kind = 'version-added'
          AND e.version = o.head_version ORDER BY e.recorded_at DESC LIMIT 1) AS detail
      FROM preservation_objects o
      WHERE o.id = COALESCE(
        (SELECT x.id FROM preservation_objects x WHERE x.description_id = ${description.id} AND x.tenant_id = ${tenantId}
          AND x.federation_id = ${federationId}),
        (SELECT x.id FROM preservation_objects x WHERE x.federation_id = ${federationId} AND x.tenant_id = ${tenantId}
          AND x.reference_code = ${description.referenceCode} AND x.description_id IS NULL))`,
  );
  if (!row) return null;
  let detail: Record<string, unknown> = {};
  try {
    detail = row.detail === null ? {} : (JSON.parse(row.detail) as Record<string, unknown>);
  } catch {
    detail = {};
  }
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    id: row.id, ocflId: row.ocflId, referenceCode: row.referenceCode, head: Number(row.head), state: row.state,
    mastersSetSha256: text(detail.masters_set_sha256), statesSetSha256: text(detail.states_set_sha256),
  };
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

/** The spec store cannot be read at all (no binding, or the store failed): a fault of the deployment, not of a spec. */
export class SpecStoreUnavailable extends Error {
  constructor(message = "the pipeline spec store cannot be read") {
    super(message);
    this.name = "SpecStoreUnavailable";
  }
}

export interface IntakeDeps {
  db: DrizzleD1Database<any>;
  env: PipelineDispatchEnv & object;
  specStore: PipelineSpecStore;
  /** The text of a stored spec, or null when the store does not hold it; `SpecStoreUnavailable` when the store cannot be read. */
  readSpec: (key: string) => Promise<string | null>;
  fetchImpl: typeof fetch;
  now: () => number;
  newId: () => string;
}

export interface IntakeTickCounts {
  /** The preservation hold was set: the tick read and started nothing. */
  held: boolean;
  started: number;
  copyRetries: number;
  considered: number;
  declined: number;
}

/**
 * The volume has an intake run that may still report (dispatched with
 * its run open, or dispatched with no answer, `dispatch_unknown`, until
 * the tick holds it for review), or one held for review that no operator
 * has cleared: any of them blocks another run. The aliases inside
 * (`hold_r`, `hold_p`) are the helper's own, so the tenant and volume it
 * is given may name an outer row of any alias.
 */
const intakeOpenSql = (tenantId: SQL | string, volumeId: SQL | string, now: number) =>
  sql`EXISTS (SELECT 1 FROM preservation_intake_runs hold_r WHERE hold_r.tenant_id = ${tenantId} AND hold_r.pipeline_volume_id = ${volumeId}
    AND ((hold_r.status = 'dispatched' AND EXISTS (SELECT 1 FROM pipeline_runs hold_p WHERE hold_p.id = hold_r.run_id
          AND hold_p.tenant_id = hold_r.tenant_id AND hold_p.token_revoked_at IS NULL AND hold_p.token_expires_at > ${now}))
      OR hold_r.status = 'dispatch_unknown'
      OR (hold_r.status = 'needs_review' AND hold_r.cleared_at IS NULL)))`;

/** The statuses of a full run that reported its version. */
const REPORTED_VERSION = sql.raw("('done', 'second_copy_failed', 'second_copy_waiting')");

/**
 * The version the object's Dropbox copy at a destination (`locator`, the
 * path `<root>/<object id>/`, and `rootNamespace`, null for the personal
 * space) needs next: one after the highest a present copy there
 * verified, or v1. Second copies advance one version at a time, each onto
 * the one before at the same destination.
 */
const dropboxNextAtSql = (objectId: SQL | string, locator: SQL | string, rootNamespace: SQL | string | null) =>
  sql`(SELECT COALESCE(MAX(nx.head_version_seen), 0) + 1 FROM preservation_copies nx WHERE nx.object_id = ${objectId}
    AND nx.location_type = 'dropbox' AND nx.state = 'present' AND nx.locator = ${locator} AND nx.root_namespace IS ${rootNamespace})`;

/**
 * The object has a retired Dropbox copy at a destination: a copy deliberately no longer kept there, which no copy
 * retry writes again (the registry never revives a retired copy).
 */
const retiredAtSql = (objectId: SQL | string, locator: SQL | string, rootNamespace: SQL | string | null) =>
  sql`EXISTS (SELECT 1 FROM preservation_copies rt WHERE rt.object_id = ${objectId} AND rt.location_type = 'dropbox'
    AND rt.state = 'retired' AND rt.locator = ${locator} AND rt.root_namespace IS ${rootNamespace})`;

/**
 * The federation's current Dropbox destination is the one a run wrote to:
 * a Dropbox second copy at `<root>/<object id>/` equal to `path`, in the
 * namespace `rootNamespace`.
 */
const destinationIsSql = (federationId: string, ocflId: string, path: string, rootNamespace: string | null) =>
  sql`EXISTS (SELECT 1 FROM federations dst WHERE dst.id = ${federationId} AND dst.preservation_second_copy_type = 'dropbox'
    AND dst.preservation_second_copy_root || '/' || ${ocflId} || '/' = ${path}
    AND dst.preservation_second_copy_root_namespace IS ${rootNamespace})`;

/** A present Dropbox copy at the federation's current destination verified `version`. */
const dropboxAtCurrentSql = (federationId: string, objectId: string, ocflId: string, version: number) =>
  sql`EXISTS (SELECT 1 FROM preservation_copies dbx JOIN federations cur ON cur.id = ${federationId}
    WHERE dbx.object_id = ${objectId} AND dbx.location_type = 'dropbox' AND dbx.state = 'present' AND dbx.head_version_seen = ${version}
      AND cur.preservation_second_copy_type = 'dropbox'
      AND dbx.locator = cur.preservation_second_copy_root || '/' || ${ocflId} || '/'
      AND dbx.root_namespace IS cur.preservation_second_copy_root_namespace)`;

/** A `failed` report of a canonical copy that failed part-way: a partial version may sit in the object's root. */
export const needsReview = (body: PreserveCallbackBody) =>
  body.status === "failed" && body.error?.class === "destination" && body.error?.stage === "canonical";

/** The gap after the n-th failure, `n` an SQL count of at least 1. */
const gapCase = (gaps: readonly number[], n: SQL) =>
  sql`(CASE ${n} ${sql.raw(gaps.map((g, k) => `WHEN ${k + 1} THEN ${g}`).join(" "))} ELSE ${sql.raw(String(gaps[gaps.length - 1]))} END)`;

interface DeliveryCandidate {
  tenantId: string;
  deliveryId: string;
  volumeId: string;
  federationId: string;
  receivedAt: number;
}

/** The revision of the delivery's capture QC set, 0 when it has none; `tenant` and `delivery` name the delivery. */
const revisionSql = (tenant: SQL | string, delivery: SQL | string) =>
  sql`COALESCE((SELECT qs.revision FROM capture_qc_sets qs WHERE qs.tenant_id = ${tenant} AND qs.delivery_id = ${delivery}), 0)`;

/**
 * The delivery's full runs at its current capture QC revision, and
 * whether another may start now: fewer than `INTAKE_MAX_ATTEMPTS` of
 * them, and the gap after the last passed. The candidate read and the
 * claim both hold it, so two ticks cannot start more.
 */
function attemptsAllowedSql(tenant: SQL | string, delivery: SQL | string, now: number): SQL {
  const rev = revisionSql(tenant, delivery);
  const runs = sql`(SELECT COUNT(*) FROM preservation_intake_runs ar WHERE ar.tenant_id = ${tenant} AND ar.delivery_id = ${delivery}
    AND ar.copy_only = 0 AND ar.qc_revision >= ${rev})`;
  const last = sql`(SELECT MAX(COALESCE(ar.reported_at, ar.created_at)) FROM preservation_intake_runs ar
    WHERE ar.tenant_id = ${tenant} AND ar.delivery_id = ${delivery} AND ar.copy_only = 0 AND ar.qc_revision >= ${rev})`;
  return sql`(${runs} < ${INTAKE_MAX_ATTEMPTS} AND (${runs} = 0 OR ${last} + ${gapCase(INTAKE_RETRY_GAPS_MS, runs)} <= ${now}))`;
}

/** A full run of the delivery reported a version at its current capture QC revision. */
const reportedAtRevisionSql = (tenant: SQL | string, delivery: SQL | string) =>
  sql`EXISTS (SELECT 1 FROM preservation_intake_runs rr WHERE rr.tenant_id = ${tenant} AND rr.delivery_id = ${delivery}
    AND rr.copy_only = 0 AND rr.status IN ${REPORTED_VERSION} AND rr.qc_revision >= ${revisionSql(tenant, delivery)})`;

/** One page of deliveries the tick may preserve, after `after` and outside `skip` (module header). */
async function readDeliveryCandidates(
  db: DrizzleD1Database<any>,
  now: number,
  after: { receivedAt: number; id: string } | null,
  skip: readonly string[],
): Promise<DeliveryCandidate[]> {
  const past = after === null ? sql`1` : sql`(d.received_at > ${after.receivedAt} OR (d.received_at = ${after.receivedAt} AND d.id > ${after.id}))`;
  const outside = skip.length === 0 ? sql`1` : sql`f.id NOT IN ${idsOf(skip)}`;
  return db.all<DeliveryCandidate>(
    sql`SELECT d.tenant_id AS tenantId, d.id AS deliveryId, pipeline_volumes.id AS volumeId, f.id AS federationId,
        d.received_at AS receivedAt
      FROM pipeline_volumes
      JOIN capture_deliveries d ON d.tenant_id = pipeline_volumes.tenant_id AND d.pipeline_volume_id = pipeline_volumes.id
        AND d.state = 'registered'
      JOIN tenants t ON t.id = pipeline_volumes.tenant_id
      JOIN federations f ON f.id = t.federation_id
      WHERE (d.preservation_considered_at IS NULL OR COALESCE(d.preservation_considered_revision, -1) < ${revisionSql(sql`d.tenant_id`, sql`d.id`)})
        AND pipeline_volumes.kind = 'volume_run'
        AND f.preservation_enabled = 1 AND f.preservation_bucket IS NOT NULL AND f.preservation_endpoint IS NOT NULL
        AND f.preservation_secret_prefix IS NOT NULL
        AND NOT ${captureQcPendingSql()}
        AND NOT ${reportedAtRevisionSql(sql`d.tenant_id`, sql`d.id`)}
        AND NOT ${intakeOpenSql(sql`d.tenant_id`, sql`pipeline_volumes.id`, now)}
        AND ${attemptsAllowedSql(sql`d.tenant_id`, sql`d.id`, now)}
        AND ${past} AND ${outside}
      ORDER BY d.received_at, d.id
      LIMIT ${INTAKE_CANDIDATE_PAGE}`,
  );
}

/**
 * A copy-only intake row `x` wrote to the destination `path` in the
 * namespace `rootNamespace`, as its expectation records them (a row whose
 * expectation does not record a namespace counts as the personal
 * space's): copy attempts are counted per destination.
 */
const attemptAtSql = (path: SQL | string, rootNamespace: SQL | string | null) =>
  sql`json_extract(x.expect, '$.second_copy_path') = ${path}
    AND json_extract(x.expect, '$.second_copy_root_namespace') IS ${rootNamespace}`;

/** The federation ids of a JSON array, bound as one parameter whatever their number. */
const idsOf = (ids: readonly string[]) => sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`;

interface CopyCandidate {
  tenantId: string;
  fullRunId: string;
  federationId: string;
  ocflId: string;
  version: number;
  objectId: string;
  volumeId: string;
  deliveryId: string;
  expect: string;
  mastersSetSha256: string;
  qcRevision: number;
  reportedAt: number | null;
  createdAt: number;
  /** The federation's current Dropbox destination: the object's path under its root, and its namespace. */
  destPath: string;
  destNamespace: string | null;
}

/**
 * One page of versions a full run reported (their second copy done,
 * failed or waiting) that the object's Dropbox copy at the federation's
 * current destination (its root and namespace) needs next, with no open run,
 * fewer than `COPY_RETRY_MAX_ATTEMPTS` copy attempts since the full run's
 * report or the version's last request, the gap after the last of them
 * passed, no retired Dropbox copy at that destination, and no decline of
 * their own recorded since then: every condition is in the query, before
 * its limit, so versions whose attempts are spent, or that the current
 * destination holds or retired, never fill the page. The attempts counted
 * are those at the current destination (`attemptAtSql`).
 */
async function readCopyCandidates(
  db: DrizzleD1Database<any>,
  now: number,
  after: { at: number; fullRunId: string } | null,
  skip: readonly string[],
): Promise<CopyCandidate[]> {
  const past = after === null ? sql`1`
    : sql`(COALESCE(c.reportedAt, c.createdAt) > ${after.at} OR (COALESCE(c.reportedAt, c.createdAt) = ${after.at} AND c.fullRunId > ${after.fullRunId}))`;
  const outside = skip.length === 0 ? sql`1` : sql`c.federationId NOT IN ${idsOf(skip)}`;
  const at = attemptAtSql(sql`c.destPath`, sql`c.destNamespace`);
  const attempts = sql`(SELECT COUNT(*) FROM preservation_intake_runs x WHERE x.federation_id = c.federationId
    AND x.ocfl_id = c.ocflId AND x.version = c.version AND x.copy_only = 1 AND x.created_at >= c.since AND ${at})`;
  const lastAttempt = sql`(SELECT MAX(COALESCE(x.reported_at, x.created_at)) FROM preservation_intake_runs x
    WHERE x.federation_id = c.federationId AND x.ocfl_id = c.ocflId AND x.version = c.version AND x.copy_only = 1 AND x.created_at >= c.since
      AND ${at})`;
  const gap = sql`(CASE ${attempts} ${sql.raw(COPY_RETRY_GAPS_MS.map((g, k) => `WHEN ${k} THEN ${g}`).join(" "))}
    ELSE ${sql.raw(String(COPY_RETRY_GAPS_MS[COPY_RETRY_GAPS_MS.length - 1]))} END)`;
  return db.all<CopyCandidate>(
    sql`SELECT c.tenantId, c.fullRunId, c.federationId, c.ocflId, c.version, c.objectId, c.volumeId, c.deliveryId, c.expect,
        c.mastersSetSha256, c.qcRevision, c.reportedAt, c.createdAt, c.destPath, c.destNamespace
      FROM (SELECT r.tenant_id AS tenantId, r.run_id AS fullRunId, r.federation_id AS federationId, r.ocfl_id AS ocflId,
          r.version AS version, o.id AS objectId, r.pipeline_volume_id AS volumeId, r.delivery_id AS deliveryId, r.expect AS expect,
          r.masters_set_sha256 AS mastersSetSha256, r.qc_revision AS qcRevision, r.reported_at AS reportedAt, r.created_at AS createdAt,
          MAX(COALESCE(r.reported_at, r.created_at),
            COALESCE((SELECT MAX(q.requested_at) FROM preservation_copy_retry_requests q WHERE q.object_id = o.id
              AND q.version = r.version), 0)) AS since,
          COALESCE(json_extract(r.error, '$.copy_retry_declined.at'), -1) AS declinedAt,
          f.preservation_second_copy_root || '/' || r.ocfl_id || '/' AS destPath,
          f.preservation_second_copy_root_namespace AS destNamespace
        FROM preservation_intake_runs r
        JOIN preservation_objects o ON o.federation_id = r.federation_id AND o.ocfl_id = r.ocfl_id AND o.tenant_id = r.tenant_id
          AND o.state = 'active' AND o.head_version >= r.version
        JOIN federations f ON f.id = r.federation_id AND f.preservation_enabled = 1
          AND f.preservation_second_copy_type = 'dropbox' AND COALESCE(f.preservation_second_copy_root, '') <> ''
        WHERE r.copy_only = 0 AND r.status IN ${REPORTED_VERSION}
          AND ${dropboxNextAtSql(sql`o.id`, sql`f.preservation_second_copy_root || '/' || r.ocfl_id || '/'`,
            sql`f.preservation_second_copy_root_namespace`)} = r.version
          AND NOT ${retiredAtSql(sql`o.id`, sql`f.preservation_second_copy_root || '/' || r.ocfl_id || '/'`,
            sql`f.preservation_second_copy_root_namespace`)}
          AND NOT ${intakeOpenSql(sql`r.tenant_id`, sql`r.pipeline_volume_id`, now)}) c
      WHERE ${attempts} < ${COPY_RETRY_MAX_ATTEMPTS}
        AND c.declinedAt < c.since
        AND MAX(c.since, COALESCE(${lastAttempt}, 0)) + ${gap} <= ${now}
        AND ${past} AND ${outside}
      ORDER BY COALESCE(c.reportedAt, c.createdAt), c.fullRunId
      LIMIT ${INTAKE_CANDIDATE_PAGE}`,
  );
}

/**
 * Whether another copy attempt of the full run's version may start now:
 * fewer than `COPY_RETRY_MAX_ATTEMPTS` copy-only runs at `destination`
 * since the full run's report or the version's last request, and the gap
 * after the last passed. The claim of a copy retry holds it, so overlapping ticks
 * cannot start more.
 */
function copyAttemptsAllowedSql(
  c: Pick<CopyCandidate, "tenantId" | "fullRunId" | "federationId" | "ocflId" | "version" | "objectId">,
  destination: { path: string; rootNamespace: string | null },
  now: number,
): SQL {
  const at = attemptAtSql(destination.path, destination.rootNamespace);
  const since = sql`MAX((SELECT COALESCE(fr.reported_at, fr.created_at) FROM preservation_intake_runs fr
      WHERE fr.tenant_id = ${c.tenantId} AND fr.run_id = ${c.fullRunId}),
    COALESCE((SELECT MAX(q.requested_at) FROM preservation_copy_retry_requests q WHERE q.object_id = ${c.objectId} AND q.version = ${c.version}), 0))`;
  const attempts = sql`(SELECT COUNT(*) FROM preservation_intake_runs x WHERE x.federation_id = ${c.federationId} AND x.ocfl_id = ${c.ocflId}
    AND x.version = ${c.version} AND x.copy_only = 1 AND x.created_at >= ${since} AND ${at})`;
  const last = sql`(SELECT MAX(COALESCE(x.reported_at, x.created_at)) FROM preservation_intake_runs x WHERE x.federation_id = ${c.federationId}
    AND x.ocfl_id = ${c.ocflId} AND x.version = ${c.version} AND x.copy_only = 1 AND x.created_at >= ${since} AND ${at})`;
  const gap = sql`(CASE ${attempts} ${sql.raw(COPY_RETRY_GAPS_MS.map((g, k) => `WHEN ${k} THEN ${g}`).join(" "))}
    ELSE ${sql.raw(String(COPY_RETRY_GAPS_MS[COPY_RETRY_GAPS_MS.length - 1]))} END)`;
  return sql`(${attempts} < ${COPY_RETRY_MAX_ATTEMPTS} AND MAX(${since}, COALESCE(${last}, 0)) + ${gap} <= ${now})`;
}

/**
 * The version's copy attempts at its current destination since its full run's report or its last request, and when
 * the count's clock last moved.
 */
export async function copyAttempts(
  db: DrizzleD1Database<any>,
  c: Pick<CopyCandidate, "federationId" | "ocflId" | "version" | "objectId" | "reportedAt" | "createdAt" | "destPath" | "destNamespace">,
): Promise<{ attempts: number; since: number; base: number }> {
  const request = await db.get<{ at: number | null }>(
    sql`SELECT MAX(requested_at) AS at FROM preservation_copy_retry_requests WHERE object_id = ${c.objectId} AND version = ${c.version}`,
  );
  const since = Math.max(c.reportedAt ?? c.createdAt, Number(request?.at ?? 0));
  const row = await db.get<{ n: number; last: number | null }>(
    sql`SELECT COUNT(*) AS n, MAX(COALESCE(x.reported_at, x.created_at)) AS last
      FROM preservation_intake_runs x
      WHERE x.federation_id = ${c.federationId} AND x.ocfl_id = ${c.ocflId} AND x.version = ${c.version} AND x.copy_only = 1
        AND x.created_at >= ${since} AND ${attemptAtSql(c.destPath, c.destNamespace ?? null)}`,
  );
  const attempts = Number(row?.n ?? 0);
  return { attempts, since, base: Math.max(since, Number(row?.last ?? 0)) };
}

/** The federations with preservation on whose Dropbox second copy is unset or of the wrong form (`secondCopySettingsOf`). */
async function federationsWithoutValidSecondCopy(db: DrizzleD1Database<any>): Promise<string[]> {
  const rows = await db.all<{ id: string; type: string | null; root: string | null; ns: string | null }>(
    sql`SELECT id, preservation_second_copy_type AS type, preservation_second_copy_root AS root,
        preservation_second_copy_root_namespace AS ns
      FROM federations WHERE preservation_enabled = 1`,
  );
  return rows
    .filter((f) => {
      const second = secondCopySettingsOf({
        preservationSecondCopyType: f.type ?? null, preservationSecondCopyRoot: f.root ?? null, preservationSecondCopyRootNamespace: f.ns ?? null,
      });
      return second === null || "refused" in second;
    })
    .map((f) => f.id);
}

/** The tick's log line: that it was held, or its counts. */
export function intakeTickLine(counts: IntakeTickCounts): string {
  const tally = `started=${counts.started} copy_retries=${counts.copyRetries} considered=${counts.considered} declined=${counts.declined}`;
  if (!counts.held) return `preservation intake: ${tally}`;
  if (counts.started + counts.copyRetries + counts.considered + counts.declined === 0) return "preservation intake: held, nothing read or started";
  return `preservation intake: held part-way, after ${tally}`;
}

/** The tick's step (module header). */
export async function runPreservationIntakeTick(deps: IntakeDeps): Promise<IntakeTickCounts> {
  const counts: IntakeTickCounts = { held: false, started: 0, copyRetries: 0, considered: 0, declined: 0 };
  // While the preservation hold is set, the tick reads and writes nothing else. Otherwise every write of the tick, its
  // dispatches' included, is fenced to the hold's generation as read here.
  const hold = await readHold(deps.db);
  if (hold.held) return { ...counts, held: true };
  const gen = hold.generation;
  let settings: DispatchSettings;
  try {
    settings = await readDispatchSettings(deps.env);
  } catch (err) {
    if (err instanceof StartRunRefusal) return counts;
    throw err;
  }
  if (!scriptVersionAtLeast(settings.scriptVersion, PRESERVE_RUNNER_FROM)) return counts;
  const now = deps.now();
  await expirePreservationRuns(deps.db, { allTenants: true }, now, holdOffAt(gen));
  await holdUnansweredDispatches(deps.db, now, gen);

  const skip = new Set<string>();
  // Federations whose Dropbox second copy cannot be written (no root, a root or namespace of the wrong form) start no
  // copy retry: they are left out of every read of the tick, so their versions never fill a page.
  const copySkip = new Set<string>(await federationsWithoutValidSecondCopy(deps.db));
  const slotsUsed = () => counts.started + counts.copyRetries;
  // Copy retries, oldest first, paged past every version read and leaving out the federations declined, so
  // versions that stay eligible or are declined never hold back later ones.
  let copyAfter: { at: number; fullRunId: string } | null = null;
  let copiesDone = false;
  // A hold set during the tick stops it at the start it caught.
  let held = false;
  const startCopyRetries = async (limit: number) => {
    for (let page = 0; page < INTAKE_CANDIDATE_PAGES && !copiesDone; page++) {
      const candidates = await readCopyCandidates(deps.db, now, copyAfter, [...skip, ...copySkip]);
      for (const c of candidates) {
        if (counts.copyRetries >= limit || slotsUsed() >= INTAKE_STARTS_PER_TICK) return;
        copyAfter = { at: Number(c.reportedAt ?? c.createdAt), fullRunId: c.fullRunId };
        if (skip.has(c.federationId) || copySkip.has(c.federationId)) continue;
        const { attempts, base } = await copyAttempts(deps.db, c);
        if (attempts >= COPY_RETRY_MAX_ATTEMPTS) continue;
        if (now < base + COPY_RETRY_GAPS_MS[Math.min(attempts, COPY_RETRY_GAPS_MS.length - 1)]) continue;
        const outcome = await startCopyRetry(deps, settings, c, attempts, gen);
        if (outcome.started) counts.copyRetries++;
        else if (outcome.held) {
          held = copiesDone = true;
          return;
        } else {
          counts.declined++;
          if (outcome.deployment) {
            copiesDone = true;
            return;
          }
          if (!outcome.perDelivery) copySkip.add(c.federationId);
        }
      }
      if (candidates.length < INTAKE_CANDIDATE_PAGE) copiesDone = true;
    }
  };
  // One copy retry first, so new runs never take every slot of the tick.
  await startCopyRetries(1);
  if (held) return { ...counts, held: true };

  // Page past every delivery read, so deliveries that stay eligible never hold back newer ones.
  let after: { receivedAt: number; id: string } | null = null;
  for (let page = 0; page < INTAKE_CANDIDATE_PAGES && slotsUsed() < INTAKE_STARTS_PER_TICK; page++) {
    const candidates = await readDeliveryCandidates(deps.db, now, after, [...skip]);
    for (const c of candidates) {
      if (slotsUsed() >= INTAKE_STARTS_PER_TICK) break;
      after = { receivedAt: Number(c.receivedAt), id: c.deliveryId };
      if (skip.has(c.federationId)) continue;
      const outcome = await startIntakeRun(deps, settings, c, gen);
      if (outcome.started) counts.started++;
      else if (outcome.held) return { ...counts, held: true };
      else if (outcome.reason === "unchanged") counts.considered++;
      else {
        counts.declined++;
        if (!outcome.perDelivery) skip.add(c.federationId);
      }
    }
    if (candidates.length < INTAKE_CANDIDATE_PAGE) break;
  }
  await startCopyRetries(INTAKE_STARTS_PER_TICK);
  return held ? { ...counts, held: true } : counts;
}

/**
 * A run that may have started and reported nothing before its callback
 * token expired or was revoked is held for review: one whose dispatch got
 * no answer (`dispatch_unknown`), and one GitHub took (`dispatched`). The
 * runner may have written all or part of the version, so another run of
 * the volume waits for a person (`fisqua preservation intake-cleared`).
 */
async function holdUnansweredDispatches(db: DrizzleD1Database<any>, now: number, gen: number): Promise<void> {
  const unknown = JSON.stringify({
    class: "dispatch", stage: "unknown",
    message: "the dispatch got no answer and no report arrived before the callback token expired; the runner may have run",
  });
  const silent = JSON.stringify({
    class: "dispatch", stage: "no_report",
    message: "the run was dispatched and no report arrived before the callback token expired; the runner may have written the version",
  });
  await db.run(sql`UPDATE preservation_intake_runs SET status = 'needs_review',
      error = CASE status WHEN 'dispatch_unknown' THEN ${unknown} ELSE ${silent} END, reported_at = ${now}
    WHERE status IN ('dispatch_unknown', 'dispatched') AND EXISTS (SELECT 1 FROM pipeline_runs p WHERE p.id = preservation_intake_runs.run_id
      AND p.tenant_id = preservation_intake_runs.tenant_id AND (p.token_revoked_at IS NOT NULL OR p.token_expires_at <= ${now}))
      AND ${holdOffAt(gen)}`);
}

type StartOutcome =
  | { started: true; runId: string }
  | {
      started: false; considered: boolean; perDelivery: boolean; deployment?: boolean; held?: boolean; reason: string;
      detail?: Record<string, unknown>;
    };

/** The preservation hold was set after the claim: nothing was sent, the claim was taken back, and the tick stops. */
const HELD: StartOutcome = { started: false, considered: false, perDelivery: false, held: true, reason: "held" };

/** The declines that say something about the delivery alone. */
const PER_DELIVERY = new Set([
  "not_registered", "undecided_record", "master_key_reused", "bytes_unknown", "path_collision", "object_id_unavailable", "released_by_unknown", "object_id_differs", "object_id_taken",
  "object_withdrawn", "volume_spec_invalid", "unchanged", "lost_claim",
]);

/** Records the delivery considered, with the reason and its capture QC set's revision. */
/**
 * Records the delivery considered, with the reason and the capture QC
 * revision its rows were read at, only while that is still the set's
 * revision: a later revision leaves it unconsidered, for the next tick
 * to read again.
 */
async function markConsidered(
  db: DrizzleD1Database<any>, tenantId: string, deliveryId: string, reason: string, revision: number, now: number, gen: number,
): Promise<boolean> {
  // The mark is fenced to the tick's hold generation; the answer is true when the hold suppressed it.
  const [hold] = await runBatch(db, [
    rawBatchItem(db, holdReadAt(gen)),
    rawBatchItem(db, sql`UPDATE capture_deliveries SET preservation_considered_at = ${now}, preservation_considered_reason = ${reason},
        preservation_considered_revision = ${revision}
      WHERE tenant_id = ${tenantId} AND id = ${deliveryId} AND state = 'registered' AND ${revisionSql(tenantId, deliveryId)} = ${revision}
        AND ${holdOffAt(gen)}`),
  ]);
  return heldInBatch(hold);
}

interface IntakeContext {
  tenant: { id: string; slug: string; name: string; federationId: string | null };
  federation: IntakeFederation;
  volume: { id: string; descriptionId: string; mastersEndpoint: string; mastersBucket: string };
  description: { referenceCode: string; title: string | null; dateExpression: string | null };
  repositoryCountryCode: string | null;
  releasedBy: string | null;
}

async function readContext(db: DrizzleD1Database<any>, tenantId: string, volumeId: string, deliveryId: string): Promise<IntakeContext | null> {
  const row = await db.get<Record<string, any>>(
    sql`SELECT t.id AS tenantId, t.slug AS slug, t.name AS tenantName, t.federation_id AS federationId,
        f.slug AS fedSlug, f.preservation_enabled AS enabled,
        f.preservation_bucket AS bucket, f.preservation_endpoint AS endpoint, f.preservation_second_copy_type AS copyType,
        f.preservation_second_copy_root AS copyRoot, f.preservation_second_copy_root_namespace AS copyRootNamespace,
        f.preservation_secret_prefix AS secretPrefix,
        v.id AS volumeId, v.description_id AS descriptionId, v.masters_endpoint AS mastersEndpoint, v.masters_bucket AS mastersBucket,
        d.reference_code AS referenceCode, d.title AS title, d.date_expression AS dateExpression, r.country_code AS countryCode,
        (SELECT q.decided_by_name FROM capture_qc_decisions q WHERE q.tenant_id = v.tenant_id AND q.delivery_id = ${deliveryId}
          ORDER BY q.decided_at DESC, q.captua_record_id DESC LIMIT 1) AS releasedBy
      FROM pipeline_volumes v
      JOIN tenants t ON t.id = v.tenant_id
      JOIN federations f ON f.id = t.federation_id
      JOIN descriptions d ON d.id = v.description_id AND d.tenant_id = v.tenant_id
      LEFT JOIN repositories r ON r.id = d.repository_id
      WHERE v.tenant_id = ${tenantId} AND v.id = ${volumeId}`,
  );
  if (!row) return null;
  return {
    tenant: { id: row.tenantId, slug: row.slug, name: row.tenantName, federationId: row.federationId },
    federation: {
      id: row.federationId, slug: row.fedSlug,
      preservationEnabled: Number(row.enabled) === 1, preservationBucket: row.bucket, preservationEndpoint: row.endpoint,
      preservationSecondCopyType: row.copyType, preservationSecondCopyRoot: row.copyRoot,
      preservationSecondCopyRootNamespace: row.copyRootNamespace ?? null,
      preservationSecretPrefix: row.secretPrefix,
    },
    volume: { id: row.volumeId, descriptionId: row.descriptionId, mastersEndpoint: row.mastersEndpoint, mastersBucket: row.mastersBucket },
    description: { referenceCode: row.referenceCode, title: row.title, dateExpression: row.dateExpression },
    repositoryCountryCode: row.countryCode ?? null,
    releasedBy: row.releasedBy ?? null,
  };
}

/** An object of the federation that already has an OCFL id, or a workspace's code, or null. */
async function readObjectNamed(
  db: DrizzleD1Database<any>,
  federationId: string,
  tenantId: string,
  ocflId: string,
  referenceCode: string,
): Promise<{ id: string; tenantId: string; referenceCode: string } | null> {
  return (
    (await db.get<{ id: string; tenantId: string; referenceCode: string }>(
      sql`SELECT id, tenant_id AS tenantId, reference_code AS referenceCode FROM preservation_objects
        WHERE federation_id = ${federationId} AND (ocfl_id = ${ocflId} OR (tenant_id = ${tenantId} AND reference_code = ${referenceCode}))
        LIMIT 1`,
    )) ?? null
  );
}

/** Starts the preservation run of one delivery (module header). */
export async function startIntakeRun(deps: IntakeDeps, settings: DispatchSettings, c: DeliveryCandidate, gen: number): Promise<StartOutcome> {
  const { db, env } = deps;
  const now = deps.now();
  // A decline about the delivery alone is recorded with its reason, so later ticks leave it out until its capture QC set changes.
  // The revision the delivery's rows are read at; until they are read, the set's current one.
  let revision: number | null = null;
  const decline = async (reason: string, detail?: Record<string, unknown>): Promise<StartOutcome> => {
    const consider = PER_DELIVERY.has(reason) && reason !== "lost_claim";
    if (consider) {
      const at = revision ?? Number((await db.get<{ r: number }>(sql`SELECT ${revisionSql(c.tenantId, c.deliveryId)} AS r`))?.r ?? 0);
      if (await markConsidered(db, c.tenantId, c.deliveryId, reason, at, now, gen)) return HELD;
    }
    return { started: false, considered: consider, perDelivery: PER_DELIVERY.has(reason), reason, ...(detail ? { detail } : {}) };
  };

  const ctx = await readContext(db, c.tenantId, c.volumeId, c.deliveryId);
  if (!ctx) return decline("not_registered");
  let destination;
  try {
    destination = await resolveTenantDestination(db, ctx.tenant, env);
  } catch (err) {
    if (!(err instanceof TenantDestinationError)) throw err;
    return decline("tenant_destination_unset", { missing: err.missing });
  }
  const rows = await readIntakeRows(db, c.tenantId, c.volumeId);
  revision = rows.revision ?? 0;
  if (!rows.deliveries.some((d) => d.state === "registered" && d.id === c.deliveryId)) return decline("not_registered");
  const masters = intakeMasters(rows);
  if ("refused" in masters) return decline(masters.refused, masters.detail);
  const set = await mastersSetSha256(masters.files);
  const states = await statesSetSha256(masters.files);

  // The registry decides the version: one after the head of the description's object.
  const code = ctx.description.referenceCode;
  const descriptionId = ctx.volume.descriptionId;
  const head = await readObjectHead(db, ctx.federation.id, c.tenantId, { id: descriptionId, referenceCode: code });
  if (head?.state === "withdrawn") return decline("object_withdrawn", { object: head.ocflId });
  if (head && head.statesSetSha256 === states) return decline("unchanged", { object: head.ocflId, version: head.head });
  const correction = head !== null && head.mastersSetSha256 === set;
  const version = (head?.head ?? 0) + 1;

  const runId = deps.newId();
  const minted = await mintRunToken();
  const specUrlExpiresAt = now + INTAKE_SPEC_URL_MS;
  const tokenExpiresAt = now + INTAKE_TOKEN_MS;
  const spec = await intakeSpecFor({
    runId,
    createdAt: now,
    environment: settings.environment,
    runner: { image: settings.runnerImage, scriptVersion: settings.scriptVersion },
    callback: { origin: env.PIPELINE_CALLBACK_ORIGIN as string, token: minted.token, tokenExpiresAt },
    destination: {
      endpoint: destination.deliveryEndpoint, tilesBucket: destination.tilesBucket, tilesPrefix: destination.tilesPrefix,
      imageBaseUrl: destination.imageBaseUrl, ocrPrefix: destination.ocrPrefix,
    },
    volumeId: c.volumeId,
    copyOnly: false,
    federation: ctx.federation,
    tenant: ctx.tenant,
    volume: ctx.volume,
    description: ctx.description,
    registeredCode: head?.referenceCode ?? null,
    repositoryCountryCode: ctx.repositoryCountryCode,
    files: masters.files,
    version,
    deliveryId: c.deliveryId,
    correction,
    releasedBy: ctx.releasedBy,
    working: { endpoint: env.PIPELINE_WORKING_S3_ENDPOINT as string, bucket: env.PIPELINE_WORKING_BUCKET as string },
  });
  if ("refused" in spec) {
    const problems = (spec.detail?.problems as Array<{ path: string }> | undefined) ?? [];
    const own = spec.refused === "object_id_unavailable" || spec.refused === "released_by_unknown" ||
      (spec.refused === "spec_invalid" && problems.length > 0 &&
        problems.every((p) => p.path.startsWith("volumes.0.masters") || p.path.startsWith("volumes.0.object") ||
          p.path.startsWith("volumes.0.version") || p.path.startsWith("volumes.0.states_tsv")));
    if (!own) return decline(spec.refused, spec.detail);
    return decline(spec.refused === "spec_invalid" ? "volume_spec_invalid" : spec.refused, spec.detail);
  }
  const ocflId = spec.volumes[0].object.id;
  if (head && head.ocflId !== ocflId) return decline("object_id_differs", { registered: head.ocflId, computed: ocflId });
  const byId = head ? null : await readObjectNamed(db, ctx.federation.id, c.tenantId, ocflId, code);
  if (byId) return decline("object_id_taken", { object: ocflId });
  const expect = expectationOf(spec, { descriptionId: ctx.volume.descriptionId, mastersSet: set, statesSet: states, deliveryId: c.deliveryId });
  const specJson = JSON.stringify(spec);
  const specSha256 = await sha256Hex(specJson);

  // The claim.
  const linked = sql`EXISTS (SELECT 1 FROM preservation_objects WHERE description_id = ${descriptionId} AND tenant_id = ${c.tenantId})`;
  const codeStands = sql`EXISTS (SELECT 1 FROM descriptions WHERE id = ${descriptionId} AND tenant_id = ${c.tenantId} AND reference_code = ${code})`;
  const headGuard = head
    ? sql`EXISTS (SELECT 1 FROM preservation_objects WHERE id = ${head.id} AND head_version = ${head.head} AND state = 'active'
        AND (description_id = ${descriptionId} OR (description_id IS NULL AND NOT ${linked} AND ${codeStands})))`
    : sql`NOT ${linked} AND ${codeStands} AND NOT EXISTS (SELECT 1 FROM preservation_objects WHERE federation_id = ${ctx.federation.id} AND ocfl_id = ${ocflId})
        AND NOT EXISTS (SELECT 1 FROM preservation_objects WHERE federation_id = ${ctx.federation.id} AND tenant_id = ${c.tenantId}
          AND reference_code = ${code})`;
  const guard = sql`EXISTS (SELECT 1 FROM pipeline_volumes WHERE tenant_id = ${c.tenantId} AND id = ${c.volumeId} AND NOT ${captureQcPendingSql()})
    AND EXISTS (SELECT 1 FROM capture_deliveries d WHERE d.tenant_id = ${c.tenantId} AND d.id = ${c.deliveryId} AND d.state = 'registered'
      AND d.pipeline_volume_id = ${c.volumeId}
      AND (d.preservation_considered_at IS NULL OR COALESCE(d.preservation_considered_revision, -1) < ${revision}))
    AND ${revisionSql(c.tenantId, c.deliveryId)} = ${revision}
    AND NOT ${intakeOpenSql(c.tenantId, c.volumeId, now)}
    AND NOT ${reportedAtRevisionSql(c.tenantId, c.deliveryId)}
    AND ${attemptsAllowedSql(c.tenantId, c.deliveryId, now)}
    AND ${headGuard}
    AND EXISTS (SELECT 1 FROM federations WHERE id = ${ctx.federation.id}
      AND preservation_second_copy_type IS ${ctx.federation.preservationSecondCopyType ?? null}
      AND preservation_second_copy_root IS ${ctx.federation.preservationSecondCopyRoot ?? null}
      AND preservation_second_copy_root_namespace IS ${ctx.federation.preservationSecondCopyRootNamespace ?? null})`;
  const claimed = await claimRun(deps, {
    holdGeneration: gen,
    runId, tenantId: c.tenantId, federationId: ctx.federation.id, volumeId: c.volumeId, deliveryId: c.deliveryId,
    ocflId, version, copyOnly: false, attempt: 1, qcRevision: revision, specSha256, mastersSet: set, expect, settings,
    tokenHash: minted.hash, specUrlExpiresAt, tokenExpiresAt, now, guard,
  });
  if (claimed === "held") return HELD;
  if (claimed === "lost") return decline("lost_claim");
  if (!(await publishAndDispatch(deps, { runId, tenantId: c.tenantId, specJson, specSha256, specUrlExpiresAt }, gen))) return HELD;
  return { started: true, runId };
}

/** Starts a copy-only run of a version whose second copy failed (module header). */
export async function startCopyRetry(
  deps: IntakeDeps,
  settings: DispatchSettings,
  c: CopyCandidate,
  attempts: number,
  gen: number,
): Promise<StartOutcome> {
  const { db, env } = deps;
  const now = deps.now();
  const decline = (reason: string): StartOutcome => ({ started: false, considered: false, perDelivery: true, reason });
  // A reason of the version's own data, which no tick can change (its full run or its stored spec is gone, or that
  // spec does not validate, which the spec schema's contract rules out for any spec once valid): it is recorded on the
  // full run's row, and later ticks leave the version out until a request for it.
  // The record is fenced to the tick's hold generation: a hold that suppressed it ends the tick held.
  const declineVersion = async (reason: string): Promise<StartOutcome> => {
    const [hold] = await runBatch(db, [
      rawBatchItem(db, holdReadAt(gen)),
      rawBatchItem(
        db,
        sql`UPDATE preservation_intake_runs SET error = json_set(COALESCE(error, '{}'), '$.copy_retry_declined',
            json_object('reason', ${reason}, 'at', ${now}))
          WHERE tenant_id = ${c.tenantId} AND run_id = ${c.fullRunId} AND copy_only = 0 AND ${holdOffAt(gen)}`,
      ),
    ]);
    return heldInBatch(hold) ? HELD : decline(reason);
  };
  // A reason of the federation's own: the tick starts no other copy retry of the federation.
  const declineFederation = (reason: string): StartOutcome => ({ started: false, considered: false, perDelivery: false, reason });
  // A fault of the deployment (the spec store cannot be read): nothing is recorded, and the tick starts no other copy
  // retry, since every one would read the same store.
  const declineDeployment = (reason: string): StartOutcome => ({ started: false, considered: false, perDelivery: false, deployment: true, reason });
  // The second copy goes where the federation's settings name now, not where the full run named it, with the
  // Dropbox token its secret prefix names now.
  const federation = await db.get<{ copyType: string | null; copyRoot: string | null; copyRootNamespace: string | null; secretPrefix: string | null }>(
    sql`SELECT preservation_second_copy_type AS copyType, preservation_second_copy_root AS copyRoot,
        preservation_second_copy_root_namespace AS copyRootNamespace, preservation_secret_prefix AS secretPrefix
      FROM federations WHERE id = ${c.federationId}`,
  );
  if (!federation) return declineFederation("federation_missing");
  const columns: SecondCopyColumns = {
    preservationSecondCopyType: federation.copyType ?? null,
    preservationSecondCopyRoot: federation.copyRoot ?? null,
    preservationSecondCopyRootNamespace: federation.copyRootNamespace ?? null,
  };
  const second = secondCopySettingsOf(columns);
  if (second === null) return declineFederation("second_copy_unset");
  if ("refused" in second) return declineFederation(second.refused);
  if (!federation.secretPrefix) return declineFederation("destination_unset");
  const secondCopy = {
    type: "dropbox" as const,
    root: second.root,
    path: `${second.root}/${c.ocflId}/`,
    ...(second.rootNamespace !== null ? { root_namespace: second.rootNamespace } : {}),
  };
  // The runner copies a version only onto the one before it at the same destination: a version before this one
  // held under another root does not count.
  const at = await db.get<{ next: number }>(sql`SELECT ${dropboxNextAtSql(c.objectId, secondCopy.path, second.rootNamespace)} AS next`);
  const next = Number(at?.next ?? 1);
  if (next < c.version) return decline("earlier_version_not_at_second_copy");
  if (next > c.version) return decline("version_at_second_copy");
  const retired = await db.get<{ yes: number }>(sql`SELECT 1 AS yes WHERE ${retiredAtSql(c.objectId, secondCopy.path, second.rootNamespace)}`);
  if (retired) return decline("copy_retired_at_second_copy");
  const full = await db
    .select({ specKey: pipelineRuns.specKey })
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.id, c.fullRunId), eq(pipelineRuns.tenantId, c.tenantId)))
    .get();
  if (!full) return declineVersion("full_run_missing");
  let text: string | null;
  try {
    text = await deps.readSpec(full.specKey);
  } catch (err) {
    if (err instanceof SpecStoreUnavailable) return declineDeployment("spec_store_unavailable");
    throw err;
  }
  if (text === null) return declineVersion("full_spec_missing");
  let original: PreserveVolumeSpec;
  try {
    original = validatePreserveVolumeSpec(JSON.parse(text));
  } catch {
    return declineVersion("full_spec_invalid");
  }
  const runId = deps.newId();
  const minted = await mintRunToken();
  const specUrlExpiresAt = now + INTAKE_SPEC_URL_MS;
  const tokenExpiresAt = now + INTAKE_TOKEN_MS;
  const origin = (env.PIPELINE_CALLBACK_ORIGIN as string).replace(/\/+$/, "");
  const runBase = `${origin}/api/pipeline/runs/${runId}`;
  const workingPrefix = pipelineKey.workingPrefix(c.tenantId, runId);
  const entry = original.volumes[0];
  let spec: PreserveVolumeSpec;
  try {
    spec = validatePreserveVolumeSpec({
      ...original,
      run_id: runId,
      created_at: new Date(now).toISOString(),
      runner: { image: settings.runnerImage, script_version: settings.scriptVersion, arch: "x64" },
      callback: {
        url_template: `${runBase}/volumes/{volume_id}/callback`,
        complete_url: `${runBase}/complete`,
        token_expires_at: new Date(tokenExpiresAt).toISOString(),
        token: minted.token,
      },
      working: { ...original.working, prefix: workingPrefix },
      volumes: [{
        ...entry, copy_only: true, second_copy: secondCopy, staging: { ...entry.staging, prefix: `${workingPrefix}staging/` },
        // A full run written with no second copy named no Dropbox token.
        secrets: { ...entry.secrets, dropbox_token: preservationSecretNames(federation.secretPrefix).dropbox_token },
      }],
    });
  } catch (err) {
    // The copy-only spec adds the deployment's settings (callback origin, runner) and the federation's destination and
    // secret names to a spec that validates: a refusal is of those, not of the version's data. Nothing is recorded, so
    // the next tick tries again with the settings it then reads. A refusal of the secret names alone is the federation's
    // (its secret prefix gives names the runner reserves, or names too long), and would refuse every version of it, so the
    // tick starts no other copy retry of the federation; any other refusal declines this version alone.
    const problems = err instanceof RunSpecError ? err.problems : [];
    if (problems.length > 0 && problems.every((p) => p.path === "volumes.0.secrets" || p.path.startsWith("volumes.0.secrets."))) {
      return declineFederation("copy_spec_invalid");
    }
    return decline("copy_spec_invalid");
  }
  const expect: IntakeExpectation = {
    ...(JSON.parse(c.expect) as IntakeExpectation), copy_only: true, second_copy_path: secondCopy.path,
    second_copy_root_namespace: second.rootNamespace,
  };
  const specJson = JSON.stringify(spec);
  const specSha256 = await sha256Hex(specJson);
  const guard = sql`EXISTS (SELECT 1 FROM preservation_objects WHERE id = ${c.objectId} AND head_version >= ${c.version} AND state = 'active')
    AND EXISTS (SELECT 1 FROM federations WHERE id = ${c.federationId}
      AND preservation_second_copy_type IS ${columns.preservationSecondCopyType}
      AND preservation_second_copy_root IS ${columns.preservationSecondCopyRoot}
      AND preservation_second_copy_root_namespace IS ${columns.preservationSecondCopyRootNamespace})
    AND ${dropboxNextAtSql(c.objectId, secondCopy.path, second.rootNamespace)} = ${c.version}
    AND NOT ${retiredAtSql(c.objectId, secondCopy.path, second.rootNamespace)}
    AND NOT ${intakeOpenSql(c.tenantId, c.volumeId, now)}
    AND ${copyAttemptsAllowedSql(c, { path: secondCopy.path, rootNamespace: second.rootNamespace }, now)}`;
  const claimed = await claimRun(deps, {
    holdGeneration: gen,
    runId, tenantId: c.tenantId, federationId: c.federationId, volumeId: c.volumeId, deliveryId: c.deliveryId,
    ocflId: c.ocflId, version: c.version, copyOnly: true, attempt: attempts + 1, qcRevision: Number(c.qcRevision), specSha256, mastersSet: c.mastersSetSha256, expect,
    settings, tokenHash: minted.hash, specUrlExpiresAt, tokenExpiresAt, now, guard,
  });
  if (claimed === "held") return HELD;
  if (claimed === "lost") return decline("lost_claim");
  if (!(await publishAndDispatch(deps, { runId, tenantId: c.tenantId, specJson, specSha256, specUrlExpiresAt }, gen))) return HELD;
  return { started: true, runId };
}

interface ClaimInput {
  runId: string;
  tenantId: string;
  federationId: string;
  volumeId: string;
  deliveryId: string;
  ocflId: string;
  version: number;
  copyOnly: boolean;
  attempt: number;
  /** The capture QC revision the round was read at. */
  qcRevision: number;
  specSha256: string;
  mastersSet: string;
  expect: IntakeExpectation;
  settings: DispatchSettings;
  tokenHash: string;
  specUrlExpiresAt: number;
  tokenExpiresAt: number;
  now: number;
  guard: SQL;
  /** The hold's generation the tick read, which the claim is fenced to. */
  holdGeneration: number;
}

/**
 * The claim batch: the run, its chunk and its intake row, each on the
 * guard (module header). The batch reads the hold first: `held` when it
 * found the hold set or moved on (the claim wrote nothing), `lost` when
 * the guard failed for any other reason, `claimed` otherwise.
 */
async function claimRun(deps: IntakeDeps, k: ClaimInput): Promise<"claimed" | "lost" | "held"> {
  const { db } = deps;
  const exists = sql`EXISTS (SELECT 1 FROM pipeline_runs WHERE tenant_id = ${k.tenantId} AND id = ${k.runId})`;
  const [hold] = await runBatch(db, [
    rawBatchItem(db, holdReadAt(k.holdGeneration)),
    rawBatchItem(
      db,
      sql`INSERT INTO pipeline_runs (id, tenant_id, federation_id, user_id, kind, purpose, regenerates_run_id, status,
          runner_image, script_version, arch, max_review_frac, spec_key, spec_sha256, spec_url_expires_at, chunk_count,
          volume_count, volumes_reported, callback_token_hash, token_expires_at, created_at)
        SELECT ${k.runId}, ${k.tenantId}, ${k.federationId}, NULL, 'preserve_volume', NULL, NULL, 'pending',
          ${k.settings.runnerImage}, ${k.settings.scriptVersion}, 'x64', 1, ${pipelineKey.spec(k.tenantId, k.runId)}, ${k.specSha256},
          ${k.specUrlExpiresAt}, 1, 1, 0, ${k.tokenHash}, ${k.tokenExpiresAt}, ${k.now}
        WHERE ${k.guard} AND NOT ${exists} AND ${holdOffAt(k.holdGeneration)}`,
    ),
    rawBatchItem(
      db,
      sql`INSERT INTO pipeline_run_chunks (id, run_id, tenant_id, chunk_index, status, created_at)
        SELECT ${deps.newId()}, ${k.runId}, ${k.tenantId}, 0, 'pending', ${k.now} WHERE ${exists}`,
    ),
    rawBatchItem(
      db,
      sql`INSERT INTO preservation_intake_runs (tenant_id, run_id, federation_id, pipeline_volume_id, delivery_id, ocfl_id, version,
          copy_only, attempt, qc_revision, spec_sha256, masters_set_sha256, expect, status, created_at)
        SELECT ${k.tenantId}, ${k.runId}, ${k.federationId}, ${k.volumeId}, ${k.deliveryId}, ${k.ocflId}, ${k.version},
          ${k.copyOnly ? 1 : 0}, ${k.attempt}, ${k.qcRevision}, ${k.specSha256}, ${k.mastersSet},
          ${JSON.stringify(k.expect)}, 'dispatched', ${k.now}
        WHERE ${exists}`,
    ),
    // The new run holds the volume: the volume's holder row names it, and
    // every other run of the volume still open is closed, so its token is
    // refused and its later reports register nothing.
    rawBatchItem(
      db,
      sql`INSERT INTO preservation_volume_holders (tenant_id, pipeline_volume_id, run_id, claimed_at)
        SELECT ${k.tenantId}, ${k.volumeId}, ${k.runId}, ${k.now}
        WHERE ${exists} AND EXISTS (SELECT 1 FROM preservation_intake_runs WHERE tenant_id = ${k.tenantId} AND run_id = ${k.runId})
        ON CONFLICT (tenant_id, pipeline_volume_id) DO UPDATE SET run_id = excluded.run_id, claimed_at = excluded.claimed_at`,
    ),
    rawBatchItem(
      db,
      sql`UPDATE pipeline_runs SET status = 'cancelled', token_revoked_at = ${k.now}, completed_at = ${k.now},
          error = json_object('class', ${k.copyOnly ? "superseded_by_retry" : "superseded_by_run"}, 'run_id', ${k.runId},
            'earlier_error', CASE WHEN error IS NULL THEN NULL ELSE json(error) END)
        WHERE tenant_id = ${k.tenantId} AND kind = 'preserve_volume' AND token_revoked_at IS NULL
          AND id <> (SELECT run_id FROM preservation_volume_holders WHERE tenant_id = ${k.tenantId} AND pipeline_volume_id = ${k.volumeId})
          AND id IN (SELECT run_id FROM preservation_intake_runs WHERE tenant_id = ${k.tenantId} AND pipeline_volume_id = ${k.volumeId})
          AND ${exists}`,
    ),
  ]);
  if (heldInBatch(hold)) return "held";
  const row = await db.get<{ n: number }>(
    sql`SELECT COUNT(*) AS n FROM preservation_intake_runs WHERE tenant_id = ${k.tenantId} AND run_id = ${k.runId}`,
  );
  return Number(row?.n ?? 0) === 1 ? "claimed" : "lost";
}

/** The intake row of a run that ended before its runner could report, recorded and counted. */
function abortIntakeRowStatements(
  db: DrizzleD1Database<any>,
  a: { runId: string; tenantId: string; error: Record<string, unknown>; now: number; gen: number },
): BatchItem<"sqlite">[] {
  return [
    rawBatchItem(
      db,
      sql`UPDATE pipeline_runs SET volumes_reported = volumes_reported + 1 WHERE id = ${a.runId} AND tenant_id = ${a.tenantId}
        AND EXISTS (SELECT 1 FROM preservation_intake_runs WHERE tenant_id = ${a.tenantId} AND run_id = ${a.runId} AND status = 'dispatched')
        AND ${holdOffAt(a.gen)}`,
    ),
    rawBatchItem(
      db,
      sql`UPDATE preservation_intake_runs SET status = 'aborted', error = ${JSON.stringify(a.error)}, reported_at = ${a.now}
        WHERE tenant_id = ${a.tenantId} AND run_id = ${a.runId} AND status = 'dispatched' AND ${holdOffAt(a.gen)}`,
    ),
  ];
}

/** An error's name, for a log line that never carries its message. */
const errorName = (err: unknown) => (err instanceof Error ? err.name : "error");


/**
 * Takes back a run claimed before the preservation hold was set and not
 * yet dispatched: its holder row, its intake row, its chunk and its run
 * go, so it counts as no attempt, records no decline, and the next tick
 * after the hold claims it again. The volume's earlier runs the claim
 * closed stay closed; a full run's row whose second copy failed is still
 * a copy-retry candidate. Nothing was sent, so no runner can report on
 * it.
 */
function takeBackStatements(db: DrizzleD1Database<any>, a: { runId: string; tenantId: string }): BatchItem<"sqlite">[] {
  return [
    rawBatchItem(db, sql`DELETE FROM preservation_volume_holders WHERE tenant_id = ${a.tenantId} AND run_id = ${a.runId}`),
    rawBatchItem(db, sql`DELETE FROM preservation_intake_runs WHERE tenant_id = ${a.tenantId} AND run_id = ${a.runId} AND status = 'dispatched'`),
    rawBatchItem(db, sql`DELETE FROM pipeline_run_chunks WHERE tenant_id = ${a.tenantId} AND run_id = ${a.runId} AND status = 'pending'`),
    rawBatchItem(db, sql`DELETE FROM pipeline_runs WHERE tenant_id = ${a.tenantId} AND id = ${a.runId} AND status = 'pending'
      AND NOT EXISTS (SELECT 1 FROM preservation_intake_runs WHERE tenant_id = ${a.tenantId} AND run_id = ${a.runId})`),
  ];
}

/**
 * Publishes a claimed run's spec and dispatches it (module header).
 * It reads the preservation hold after the spec is published, and again
 * once the installation token is in hand, immediately before the
 * dispatch request (`postChunkDispatch`'s `beforePost`): while the hold
 * is set, nothing is sent, the claim is taken back
 * (`takeBackStatements`), and the answer is false. One rule holds on
 * every path: whenever nothing was sent and the claim cannot carry on,
 * because the hold is set or a read of the hold failed, the claim is
 * taken back (`takeBack`), so it counts as no attempt, and the answer is
 * a held start or the read's error is thrown. That covers a read that
 * fails after publication or before the request; a spec store's failure
 * batch, or a failure batch for a token that could not be minted, that
 * the hold suppressed (each batch reads the hold itself). When the
 * take-back fails as well, the claim stays as claimed and both errors
 * are logged by name. The request itself is the one window left. Every write after the
 * dispatch, or after a spec store that failed, is guarded on the hold
 * being off, so a hold set meanwhile leaves the rows as the claim wrote
 * them: a dispatched run's report is taken once the hold is lifted, and
 * one that never reports is held for review at its token's expiry.
 */
async function publishAndDispatch(
  deps: IntakeDeps,
  p: { runId: string; tenantId: string; specJson: string; specSha256: string; specUrlExpiresAt: number },
  gen: number,
): Promise<boolean> {
  const { db, env } = deps;
  // Every write after the claim requires the hold off at the tick's generation.
  const off = holdOffAt(gen);
  let specUrl: string | null = null;
  let storeError: unknown = null;
  try {
    const published = await publishRunSpec(deps.specStore, p.tenantId, p.runId, p.specJson, p.specUrlExpiresAt, deps.now());
    if (published.sha256 !== p.specSha256) throw new Error("The stored spec's SHA-256 does not match the spec built");
    specUrl = published.url;
  } catch (err) {
    storeError = err;
  }
  let held: boolean;
  try {
    held = await holdMovedFrom(db, gen);
  } catch (err) {
    return takeBack(db, p, err, `the hold could not be read after the claim (${errorName(err)})`);
  }
  if (held) return takeBack(db, p, null, "the hold was set after the claim");
  if (specUrl === null) {
    const at = deps.now();
    // The abandonment reads the hold in its own batch: a hold set since the read above suppresses it, and the claim,
    // which sent nothing, is taken back instead.
    const [hold] = await runBatch(db, [
      rawBatchItem(db, holdReadAt(gen)),
      ...abortIntakeRowStatements(db, { runId: p.runId, tenantId: p.tenantId, error: { class: "dispatch", stage: "spec_store" }, now: at, gen }),
      ...buildAbandonStatements(db, { runId: p.runId, tenantId: p.tenantId, stage: "spec_store", now: at, guard: off }),
    ]);
    console.warn(`preservation run ${p.runId}: the spec could not be stored (${errorName(storeError)})`);
    if (heldInBatch(hold)) return takeBack(db, p, null, "the hold was set before the spec store's failure was recorded");
    return true;
  }
  // The hold is read again once the installation token is in hand, immediately before the request: minting a token can
  // wait on GitHub. The request itself is the one window left.
  // A check that cannot read the hold sends nothing either: the claim is taken back, and the check's error is thrown.
  let checkError: unknown = null;
  const result = await postChunkDispatch(env, deps.fetchImpl, deps.now(), { runId: p.runId, specUrl, chunkIndex: 0, chunkCount: 1 },
    async () => {
      try {
        return !(await holdMovedFrom(db, gen));
      } catch (err) {
        checkError = err;
        return false;
      }
    });
  if ("stopped" in result) {
    return takeBack(db, p, checkError,
      checkError === null ? "the hold was set before the dispatch" : `the hold could not be read before the dispatch (${errorName(checkError)})`);
  }
  if (result.sent && result.httpStatus === 204) {
    await runBatch(db, buildDispatchedStatements(db, { runId: p.runId, tenantId: p.tenantId, chunkIndex: 0, now: deps.now(), guard: off }));
    return true;
  }
  const at = deps.now();
  const appTokenStep = result.sent ? undefined : result.appTokenStep;
  const refused = appTokenStep !== undefined || (result.httpStatus !== null && result.httpStatus >= 400 && result.httpStatus < 500);
  const tokenFailure = appTokenStep === undefined ? {} : { app_token_step: appTokenStep };
  const error = { class: "dispatch", ...tokenFailure, chunk_index: 0, status: result.httpStatus };
  const statements: BatchItem<"sqlite">[] = [
    // The hold, as the failure batch sees it: every write below is guarded on it being off.
    rawBatchItem(db, holdReadAt(gen)),
    db
      .update(pipelineRunChunks)
      .set({ status: refused ? "not_sent" : "failed", dispatchError: JSON.stringify({ ...tokenFailure, status: result.httpStatus }) })
      .where(and(eq(pipelineRunChunks.runId, p.runId), eq(pipelineRunChunks.tenantId, p.tenantId), eq(pipelineRunChunks.status, "pending"),
        off)),
    // A refusal started nothing: the row is aborted. Any other failure may
    // have reached GitHub: the row holds the volume, unknown, until its
    // callback arrives or its token expires.
    ...(refused
      ? abortIntakeRowStatements(db, { runId: p.runId, tenantId: p.tenantId, error, now: at, gen })
      : [rawBatchItem(
          db,
          sql`UPDATE preservation_intake_runs SET status = 'dispatch_unknown', error = ${JSON.stringify(error)}
            WHERE tenant_id = ${p.tenantId} AND run_id = ${p.runId} AND status = 'dispatched' AND ${off}`,
        )]),
    db
      .update(pipelineRuns)
      .set({ error: sql`COALESCE(${pipelineRuns.error}, ${JSON.stringify(error)})` })
      .where(and(eq(pipelineRuns.id, p.runId), eq(pipelineRuns.tenantId, p.tenantId), sql`${pipelineRuns.tokenRevokedAt} IS NULL`, off)),
  ];
  if (refused) {
    statements.push(
      db
        .update(pipelineRuns)
        .set({ status: "error", tokenRevokedAt: at })
        .where(and(eq(pipelineRuns.id, p.runId), eq(pipelineRuns.tenantId, p.tenantId), eq(pipelineRuns.status, "pending"),
          sql`${pipelineRuns.tokenRevokedAt} IS NULL`, off)),
    );
  }
  statements.push(closeRunIfChunksDone(db, { runId: p.runId, tenantId: p.tenantId, now: at, guard: off }));
  const [hold] = await runBatch(db, statements);
  // A failure batch the hold suppressed, for a request that was never sent (the installation token could not be
  // minted): the claim is taken back. One that may have reached GitHub stays as the claim wrote it.
  if (heldInBatch(hold) && !result.sent) return takeBack(db, p, null, "the hold was set while the installation token was fetched");
  return true;
}

/**
 * Takes back a claim that sent nothing and cannot carry on (module
 * header): the hold is set (`cause` null, and the answer is false, a
 * held start) or a read of the hold failed (`cause` is thrown). When the
 * take-back fails too, the claim stays as claimed, one line logs both
 * errors by name, and `cause`, or the take-back's error when there is
 * none, is thrown.
 */
async function takeBack(
  db: DrizzleD1Database<any>,
  p: { runId: string; tenantId: string },
  cause: unknown,
  why: string,
): Promise<false> {
  try {
    await runBatch(db, takeBackStatements(db, p));
  } catch (takeBackError) {
    // The claim stays as it is: its token's expiry holds it for review.
    console.error(`preservation run ${p.runId}: ${why}, nothing was sent, and the claim could not be taken back (${errorName(takeBackError)})`);
    throw cause ?? takeBackError;
  }
  if (cause !== null) throw cause;
  return false;
}

/** The tick's dependencies from the Worker's environment. */
export function intakeDepsFor(env: PipelineDispatchEnv & PipelineStoreEnv & { DB: D1Database }): IntakeDeps {
  const fetchImpl: typeof fetch = (input, init) => fetch(input, init);
  const bucket = (env as unknown as { SPEC_BUCKET?: R2Bucket }).SPEC_BUCKET;
  return {
    db: drizzle(env.DB),
    env,
    specStore: getPipelineSpecStore(env),
    // Null only for a spec the store does not hold; a store that cannot be read at all is the deployment's fault.
    readSpec: async (key) => {
      if (!bucket) throw new SpecStoreUnavailable("the SPEC_BUCKET binding is missing");
      // A failure of the read or of the body's read is the store's, never a spec that is not there.
      try {
        const object = await bucket.get(key);
        return object ? await object.text() : null;
      } catch {
        throw new SpecStoreUnavailable();
      }
    },
    fetchImpl,
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
  };
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

type IntakeRow = typeof preservationIntakeRuns.$inferSelect;
type RunRow = typeof pipelineRuns.$inferSelect;

const JSON_HEADERS = { "Content-Type": "application/json" };

/**
 * The answer stored for a key: the JSON body, with the HTTP status it was
 * given under `http_status` when that was not 200. A rejection or a hold
 * is stored this way, so an exact replay gets the same answer.
 */
function stored(text: string): Response {
  let status = 200;
  let body = text;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed.http_status === "number") {
      status = parsed.http_status;
      const { http_status: _drop, ...rest } = parsed;
      body = JSON.stringify(rest);
    }
  } catch {
    // A stored body that is not JSON is returned as it is.
  }
  return new Response(body, { status, headers: JSON_HEADERS });
}

async function readIntakeRow(db: DrizzleD1Database<any>, run: RunRow): Promise<IntakeRow | null> {
  const row = await db
    .select()
    .from(preservationIntakeRuns)
    .where(and(eq(preservationIntakeRuns.tenantId, run.tenantId), eq(preservationIntakeRuns.runId, run.id)))
    .get();
  return row ?? null;
}

/** Steps 5 to 13 of a volume callback for a preservation run (module header). */
export async function handleIntakeCallback(
  deps: CallbackDeps,
  request: Request,
  c: {
    run: RunRow;
    params: { runId: string; volumeId: string };
    raw: Uint8Array<ArrayBuffer>;
    bodySha256: string;
    check: "ok" | "expired";
    now: number;
    /** The hold's generation the request read: every write of the report is fenced to it. */
    holdGeneration: number;
  },
): Promise<Response> {
  const { db } = deps;
  const { run, params, now } = c;
  const tenantId = run.tenantId;
  const gen = c.holdGeneration;

  // 5. Row and exact replay.
  const row = await readIntakeRow(db, run);
  const key = request.headers.get("Idempotency-Key");
  if (row !== null && row.pipelineVolumeId === params.volumeId && key !== null && row.idempotencyKey === key &&
    row.bodySha256 === c.bodySha256 && row.storedResponse !== null) {
    return stored(row.storedResponse);
  }

  // 6. Expiry closes the run, unless the preservation hold was set after the route's check: the batch reads the hold
  // and closes the run only while it is off.
  if (c.check === "expired") {
    const [hold] = await runBatch(db, [rawBatchItem(db, holdReadAt(gen)), expirePreservationRuns(db, { runId: run.id, tenantId }, now, holdOffAt(gen))]);
    return heldInBatch(hold) ? preservationHeldResponse() : tokenExpired();
  }

  // 7. Closed run, unknown volume.
  if (run.tokenRevokedAt !== null) return conflict("run_closed");
  if (row === null || row.pipelineVolumeId !== params.volumeId) {
    return new Response(JSON.stringify({ error: "unknown_volume" }), { status: 404, headers: JSON_HEADERS });
  }

  // 8. Body and key.
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(c.raw));
  } catch {
    return invalidBody("malformed_json");
  }
  const result = preserveCallbackBodySchema.safeParse(parsed);
  if (!result.success) {
    return invalidBody([...new Set(result.error.issues.map((i) => i.path.map(String).join(".") || "(body)"))].join(", "));
  }
  const body = result.data;
  if (body.run_id !== params.runId) return invalidBody("run_id");
  if (key === null || key.length === 0 || key.length > 256) return invalidBody("idempotency_key");

  // Only the run the volume's holder row names may report.
  const holder = await db.get<{ runId: string }>(
    sql`SELECT run_id AS runId FROM preservation_volume_holders WHERE tenant_id = ${tenantId} AND pipeline_volume_id = ${row.pipelineVolumeId}`,
  );
  if (holder?.runId !== run.id) return conflict("not_current_holder");
  // The same condition inside every statement the report's batch runs
  // that writes the intake row, the run or the registry: the run is the
  // volume's holder and its token is open. A claim by another run that
  // commits between this check and the batch makes the batch write
  // nothing, and the answer is 409 `not_current_holder`.
  // The preservation hold, set after the route's check, makes the batch write nothing too.
  const holds = sql`EXISTS (SELECT 1 FROM preservation_volume_holders WHERE tenant_id = ${tenantId}
      AND pipeline_volume_id = ${row.pipelineVolumeId} AND run_id = ${run.id})
    AND EXISTS (SELECT 1 FROM pipeline_runs WHERE id = ${run.id} AND tenant_id = ${tenantId} AND token_revoked_at IS NULL)
    AND ${holdOffAt(gen)}`;
  /** The answer to a report whose batch wrote nothing: the volume's hold lost, the run closed, or another report first. */
  const lostOrConcurrent = async (): Promise<Response> => {
    const state = await db.get<{ runId: string | null; revoked: number | null }>(
      sql`SELECT (SELECT run_id FROM preservation_volume_holders WHERE tenant_id = ${tenantId} AND pipeline_volume_id = ${row.pipelineVolumeId}) AS runId,
        (SELECT token_revoked_at FROM pipeline_runs WHERE id = ${run.id} AND tenant_id = ${tenantId}) AS revoked`,
    );
    if (state?.runId !== run.id) return conflict("not_current_holder");
    if (state?.revoked !== null && state?.revoked !== undefined) return conflict("run_closed");
    return conflict("concurrent_report");
  };

  // 10. A row reports once, except that a rerun of a full run whose second
  // copy failed may report `done` under a key of its own.
  const expect = JSON.parse(row.expect) as IntakeExpectation;
  const rerun = (row.status === "second_copy_failed" || row.status === "second_copy_waiting") && !expect.copy_only &&
    body.status === "done" && row.idempotencyKey !== key;
  const waiting = row.status === "dispatched" || row.status === "dispatch_unknown";
  if (!waiting && !rerun) {
    if (row.status === "needs_review") return conflict("needs_review");
    return conflict(row.idempotencyKey === key ? "body_mismatch" : "already_reported");
  }

  const newClaim = deps.newId();
  const observed = sql`status = ${row.status} AND claim_id IS ${row.claimId}`;

  // 9. The object and version blocks, whatever the status, against the spec and the registry (`reportIssueOf`):
  // a disagreement holds the run for review. Then the rest of the report against what the run expects.
  const object = registers(expect, body) || body.object || body.version
    ? await readRegisteredObject(db, row.federationId, expect.ocfl_id, expect.version, bucketHeadOf(body))
    : null;
  // The run's Dropbox namespace, from its expectation or its stored spec, which a copy it registers records.
  const rootNamespace = await runNamespaceOf(deps.env, run, expect);
  if (rootNamespace !== undefined) expect.second_copy_root_namespace = rootNamespace;
  const destinationIssue = await destinationIssueOf(db, row.federationId, expect, rootNamespace, body);
  // A rerun of a full run whose version is registered, reporting a Dropbox copy at a destination the federation no
  // longer names: the row keeps the status that holds the version (and keeps it a copy-retry candidate); the report is
  // answered, and nothing is written.
  if (rerun && destinationIssue !== null && reportIssueOf(expect, body, tenantId, object) === null) {
    return invalidBody(destinationIssue.detail);
  }
  const issue = reportIssueOf(expect, body, tenantId, object) ?? destinationIssue;
  if (issue === null) {
    const problems = checkCallback(expect, run.id, body);
    if (problems.length > 0) return invalidBody(`disagrees_with_spec: ${problems.join(", ")}`);
  }

  // The run's version registered already: the same inventory is checked again; another holds the run for review.
  const standing = issue === null && registers(expect, body) ? standingOf(expect, body, tenantId, object) : null;
  if (standing === "version_not_registered") return invalidBody("version_not_registered");
  if (issue !== null) {
    const error = {
      class: "registry", stage: "register",
      message: `the report's ${issue.fields.join(", ")} disagree with the spec or the registry (${issue.detail})`,
      fields: issue.fields,
      registered_object: object ? { tenant_id: object.tenantId, reference_code: object.referenceCode, head: object.head } : null,
      registered: { version: object?.version?.inventorySha256 ?? null, bucket_head: object?.bucketHead ?? null },
      reported: {
        head: body.object?.head ?? null, object_inventory_sha256: body.object?.inventory_sha256 ?? null,
        version: body.version?.name ?? null, version_inventory_sha256: body.version?.inventory_sha256 ?? null,
      },
    };
    const detail = issue.detail;
    // The rejection is the stored answer for this key, beside it in the same statement. The batch's first statement
    // reads the preservation hold, which every write of the batch is guarded on.
    const [hold] = await runBatch(db, [
      rawBatchItem(db, holdReadAt(gen)),
      rawBatchItem(
        db,
        sql`UPDATE preservation_intake_runs SET status = 'needs_review', claim_id = ${newClaim}, idempotency_key = ${key},
            body_sha256 = ${c.bodySha256}, error = ${JSON.stringify(error)}, reported_at = ${now},
            stored_response = ${JSON.stringify({ error: "invalid_body", detail, http_status: 400 })}
          WHERE tenant_id = ${tenantId} AND run_id = ${run.id} AND ${observed} AND ${holds}`,
      ),
    ]);
    if (heldInBatch(hold)) return preservationHeldResponse();
    const after = await readIntakeRow(db, run);
    if (after?.claimId === newClaim) return invalidBody(detail);
    // An identical report that got there first: its stored answer is this one's.
    if (after && after.idempotencyKey === key && after.bodySha256 === c.bodySha256 && after.storedResponse !== null) {
      return stored(after.storedResponse);
    }
    return lostOrConcurrent();
  }

  // 12. The batch. It claims the row, writes the registry, and then
  // decides the outcome in two last statements: the row takes its status
  // and stored response only where every row the registration should have
  // left is there; otherwise it is held for review with what was written.
  // Statements of one batch see the earlier ones' writes and the batch is
  // atomic, so no replay or interruption can find an acceptance the
  // registry does not back.
  const claimed = sql`EXISTS (SELECT 1 FROM preservation_intake_runs WHERE tenant_id = ${tenantId} AND run_id = ${run.id}
    AND claim_id = ${newClaim}) AND ${holds}`;
  // The federation's Dropbox destination is still the run's, read in the batch itself: a change after the check above
  // holds the run for review in the batch's first statement, and the claim, and so every write after it, does not run.
  const destinationOk = listsDropboxCopy(body) && expect.second_copy_path !== null
    ? destinationIsSql(row.federationId, expect.ocfl_id, expect.second_copy_path, expect.second_copy_root_namespace ?? null)
    : sql`1`;
  const heldClaim = `${newClaim}:destination`;
  const destinationDetail = "second_copy_destination_changed";
  const destinationError = {
    class: "registry", stage: "register", fields: ["copies"],
    message: `the report's copies disagree with the spec or the registry (${destinationDetail})`,
  };
  const review = needsReview(body);
  const status = review ? "needs_review" : body.status;
  // A later version's second copy waits while the registry holds no Dropbox copy of the version before it.
  const waits = body.status === "second_copy_failed" && !expect.copy_only && expect.version > 1;
  const rowError = body.error ? JSON.stringify(review ? { ...body.error, object_root: expect.canonical_locator } : body.error) : null;
  const statements: BatchItem<"sqlite">[] = [
    // The preservation hold, as the batch sees it: every write below is guarded on it being off.
    rawBatchItem(db, holdReadAt(gen)),
    // A rerun's row holds a registered version: it is not held, and the claim below simply does not run.
    ...(rerun ? [] : [rawBatchItem(
      db,
      sql`UPDATE preservation_intake_runs SET status = 'needs_review', claim_id = ${heldClaim}, idempotency_key = ${key},
          body_sha256 = ${c.bodySha256}, error = ${JSON.stringify(destinationError)}, reported_at = ${now},
          stored_response = ${JSON.stringify({ error: "invalid_body", detail: destinationDetail, http_status: 400 })}
        WHERE tenant_id = ${tenantId} AND run_id = ${run.id} AND ${observed} AND ${holds} AND NOT (${destinationOk})`,
    )]),
    rawBatchItem(
      db,
      sql`UPDATE preservation_intake_runs SET claim_id = ${newClaim}, idempotency_key = ${key},
          body_sha256 = ${c.bodySha256}, stored_response = NULL,
          error = ${rowError}, warnings = ${body.detail ? JSON.stringify(body.detail.warnings) : null}, reported_at = ${now}
        WHERE tenant_id = ${tenantId} AND run_id = ${run.id} AND ${observed}
          AND ${holds} AND ${registryConsistentSql(expect, body, row.federationId)} AND ${destinationOk}`,
    ),
    rawBatchItem(
      db,
      sql`UPDATE pipeline_runs SET status = 'running' WHERE id = ${run.id} AND tenant_id = ${tenantId}
        AND status IN ('pending', 'dispatched') AND token_revoked_at IS NULL AND ${claimed}`,
    ),
    ...(waiting
      ? [rawBatchItem(
          db,
          sql`UPDATE pipeline_runs SET volumes_reported = volumes_reported + 1 WHERE id = ${run.id} AND tenant_id = ${tenantId} AND ${claimed}`,
        )]
      : []),
  ];
  if (body.status !== "done") {
    const error = { class: body.error?.class ?? body.status, stage: body.error?.stage ?? null, status: body.status, volume_id: params.volumeId };
    statements.push(
      rawBatchItem(
        db,
        sql`UPDATE pipeline_runs SET error = COALESCE(error, ${JSON.stringify(error)}) WHERE id = ${run.id} AND tenant_id = ${tenantId}
          AND token_revoked_at IS NULL AND ${claimed}`,
      ),
    );
  }
  let expected: ExpectedWrites | null = null;
  let statusSql: SQL = sql`${status}`;
  if (standing === "new" || standing === "held") {
    const held = standing === "held";
    const ids = await registrationIds(expect, body, row.federationId, object);
    const write: RegistrationWrite = { expect, body, runId: run.id, federationId: row.federationId, tenantId, now, guard: claimed, held };
    statements.push(...(await buildRegistrationStatements(db, write, ids)));
    expected = await expectedWrites(expect, body, ids, held, run.id);
    if (waits) {
      statusSql = sql`(CASE WHEN ${dropboxAtCurrentSql(row.federationId, ids.objectId, expect.ocfl_id, expect.version - 1)}
        THEN 'second_copy_failed' ELSE 'second_copy_waiting' END)`;
    }
  }
  const written = expected === null ? null : writtenSql(expected);
  const pending = sql`tenant_id = ${tenantId} AND run_id = ${run.id} AND claim_id = ${newClaim} AND stored_response IS NULL AND ${holds}`;
  statements.push(
    rawBatchItem(
      db,
      sql`UPDATE preservation_intake_runs SET status = ${statusSql}, stored_response = json_object('accepted', json('true'), 'status', ${statusSql},
          'run_status', (SELECT status FROM pipeline_runs WHERE id = ${run.id} AND tenant_id = ${tenantId}))
        WHERE ${pending} AND ${written === null ? sql`1` : written.all}`,
    ),
  );
  if (written !== null) {
    statements.push(
      rawBatchItem(
        db,
        sql`UPDATE preservation_intake_runs SET status = 'needs_review',
            error = json_object('class', 'registry', 'stage', 'register',
              'message', 'the registry did not take the report: the object''s head moved, or its version was registered, while the runner ran',
              'written', json_object('version', json(CASE WHEN ${written.version} THEN 'true' ELSE 'false' END),
                'head', json(CASE WHEN ${written.head} THEN 'true' ELSE 'false' END),
                'copies', json(CASE WHEN ${written.copies} THEN 'true' ELSE 'false' END),
                'events', json(CASE WHEN ${written.events} THEN 'true' ELSE 'false' END))),
            stored_response = ${JSON.stringify({ error: "conflict", detail: "registration_incomplete", http_status: 409 })}
          WHERE ${pending}`,
      ),
    );
  }
  const [hold] = await runBatch(db, statements);
  if (heldInBatch(hold)) return preservationHeldResponse();

  // 13. Read back: the outcome the batch stored. The registry is read
  // again only to report a disagreement, never to decide the outcome.
  const after = await readIntakeRow(db, run);
  if (after && after.claimId === heldClaim) return invalidBody(destinationDetail);
  if (rerun && after && after.claimId === row.claimId && after.status === row.status &&
    (await destinationIssueOf(db, row.federationId, expect, rootNamespace, body)) !== null) {
    return invalidBody(destinationDetail);
  }
  if (after && after.claimId === newClaim) {
    if (after.storedResponse !== null) {
      if (expected !== null && after.status !== "needs_review") {
        const missing = await missingWrites(db, expected);
        if (missing.length > 0) console.error(`preservation run ${run.id}: accepted, yet the read-back misses ${missing.join(", ")}`);
      }
      return stored(after.storedResponse);
    }
    if (after.status === "needs_review") return conflict("registration_incomplete");
  }
  if (after && after.idempotencyKey === key && after.bodySha256 === c.bodySha256 && after.storedResponse !== null) {
    return stored(after.storedResponse);
  }
  return lostOrConcurrent();
}

// @version v0.12.0
