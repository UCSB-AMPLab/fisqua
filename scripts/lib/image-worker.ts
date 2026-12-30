/**
 * Scripts — the Worker that serves a federation's image address
 *
 * This module deals with the part of the federation step that gives
 * `iiif.{domain}` (`iiif-staging.{domain}` on staging) its Worker. B2
 * answers 400 to the plain commas IIIF viewers write in tile addresses,
 * so the host is served by a small Worker (`workers/iiif/worker.js`)
 * that encodes them, one for each federation and target, named
 * `fisqua-iiif-{slug}` or `fisqua-iiif-{slug}-staging`.
 *
 * `setUpImageHost` reads the Worker, the host's custom domain, its DNS
 * record, the zone's Worker routes and its Transform Rules, and stops
 * before it writes anything if one of them is not what it expects:
 *
 *   - a Worker of the expected name is the command's own when its
 *     bindings are the two variables the command writes: `MANAGED_BY`,
 *     its mark, and `SITE_ORIGIN`, naming this federation's tiles bucket
 *     at the B2 account's download host. Its code and compatibility date
 *     are then compared with the ones wanted, and it is uploaded again if
 *     either differs. Any other Worker of that name, such as one set up
 *     by hand, is replaced only with `--replace-image-worker`; the names
 *     of the bindings it loses are printed;
 *   - a custom domain or a route on the host must lead to that Worker;
 *   - a CNAME on the host must be proxied and point at the B2 download
 *     host, as every version of the command has made it;
 *   - a Transform Rule that names the host must be the only one, and
 *     exactly as an earlier version made it, description and enabled
 *     state included. That rule put `/file/{tiles bucket}` before the
 *     path.
 *
 * It then writes, in this order: the Worker; the route `{host}/*`; the
 * CNAME, if there is none; and last it deletes the former Transform
 * Rule, once the Worker answers an address with commas on the host, and
 * only if the rule, read again, has not changed. The CNAME stays: a route
 * needs a proxied record, and Cloudflare runs the Worker before it would
 * ask the CNAME's target. A new host has its route before its CNAME, so
 * its name never leads to B2 alone. A host an earlier version set up
 * works after each step: until the route exists B2 answers as it did
 * before, and the Worker gives the same file with or without the prefix
 * the rule adds. So a run that stops part way has nothing to restore,
 * and the next run finishes it. A host the Worker already has as a custom
 * domain gets no CNAME, and gets the route only when a wildcard route of
 * the zone also matches it, since Cloudflare puts any route before a
 * custom domain.
 *
 * `checkImageHost` asks the host for a tile that does not exist, at an
 * address with commas. A 404 is a pass if it carries the header the
 * Worker puts on every answer. On apply, any other answer is asked for again for
 * half a minute, as Cloudflare takes a moment to put a new route in
 * place, and then stops the command.
 *
 * @version v0.12.0
 */

import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  nameBase,
  ProvisionStop,
  type CloudflareApi,
  type HostAnswer,
  type HostProbe,
  type Log,
  type Target,
  type TransformRule,
} from "./tenant-storage";

/** The Worker's code, uploaded as it is. */
export const IMAGE_WORKER_CODE = readFileSync(new URL("../../workers/iiif/worker.js", import.meta.url), "utf8");
export const IMAGE_WORKER_COMPATIBILITY_DATE = "2025-04-04";
const ORIGIN_VARIABLE = "SITE_ORIGIN";
/** The variable that marks a Worker as this command's. The Worker does not read it. */
const MARK_VARIABLE = "MANAGED_BY";
const MARK = "fisqua provision-federation-storage";
/** What the Worker's `x-fisqua-worker` header says. */
const WORKER_HEADER = "iiif";

/** No file has this address; its commas are what is checked. */
export const CHECK_PATH = "/fisqua-check/0,0,16,16/16,/0/default.jpg";
const CHECK_ATTEMPTS = 7;
const CHECK_WAIT_MS = 5000;

export function imageWorkerName(slug: string, target: Target): string {
  return `fisqua-iiif-${nameBase(slug, target)}`;
}

export interface ImageHost {
  /** The image address's host. */
  host: string;
  worker: string;
  tilesBucket: string;
  /** The B2 account's download host. */
  downloadHost: string;
  zoneId: string;
  /** Replace a Worker of the expected name that lacks the command's mark. */
  replaceWorker: boolean;
}

/** The `action_parameters` of the rule earlier versions of the command made. */
function formerRewrite(bucket: string): unknown {
  return { uri: { path: { expression: `concat("/file/${bucket}", http.request.uri.path)` } } };
}

function formerRules(rules: TransformRule[], h: ImageHost): TransformRule[] {
  const naming = rules.filter((r) => r.expression.includes(`"${h.host}"`));
  for (const r of naming) {
    const same =
      r.expression === `(http.host eq "${h.host}")` &&
      r.action === "rewrite" &&
      r.description === `IIIF tiles on ${h.host} from the B2 bucket ${h.tilesBucket}` &&
      r.enabled === true &&
      isDeepStrictEqual(r.action_parameters, formerRewrite(h.tilesBucket));
    if (!same) {
      throw new ProvisionStop(
        `A Transform Rule for ${h.host} is not the one an earlier version of this command made; it is left for a person`,
      );
    }
  }
  if (naming.length > 1) {
    throw new ProvisionStop(`${naming.length} Transform Rules rewrite ${h.host} in the same way; they are left for a person`);
  }
  return naming;
}

/** The host a route pattern is for, without its scheme and path. */
const routeHost = (pattern: string) => pattern.replace(/^https?:\/\//, "").split("/")[0];

/** Whether a route pattern with a wildcard in its host matches the host. */
function wildcardMatches(pattern: string, host: string): boolean {
  const parts = routeHost(pattern).split("*").map((p) => p.replaceAll(".", "\\."));
  return parts.length > 1 && new RegExp(`^${parts.join(".*")}$`).test(host);
}

/** Gives the host its Worker. Returns whether the host answered before the run. */
export async function setUpImageHost(
  h: ImageHost,
  cloudflare: CloudflareApi,
  probe: HostProbe | null,
  apply: boolean,
  log: Log,
): Promise<{ existed: boolean }> {
  const origin = `https://${h.downloadHost}/file/${h.tilesBucket}`;
  const pattern = `${h.host}/*`;

  // Everything is read, and every reason to stop found, before anything is written.
  const script = await cloudflare.workerScript(h.worker);
  const vars: Record<string, string> = { [ORIGIN_VARIABLE]: origin, [MARK_VARIABLE]: MARK };
  const ours =
    script !== null &&
    script.bindings.length === Object.keys(vars).length &&
    script.bindings.every((b) => b.type === "plain_text" && Object.hasOwn(vars, b.name) && b.text === vars[b.name]);
  if (script && !ours && !h.replaceWorker) {
    throw new ProvisionStop(
      `A Worker named ${h.worker} exists that this command did not make for ${origin}. ` +
        "Check what it does; --replace-image-worker replaces it, code and bindings",
    );
  }
  const domainWorker = await cloudflare.workerDomain(h.host);
  if (domainWorker !== null && domainWorker !== h.worker) {
    throw new ProvisionStop(`${h.host} is a custom domain of the Worker ${domainWorker}, not ${h.worker}`);
  }
  const record = domainWorker === null ? await cloudflare.findHostRecord(h.zoneId, h.host) : null;
  if (record && record.content !== h.downloadHost) {
    throw new ProvisionStop(`${h.host} already points at ${record.content}, not ${h.downloadHost}`);
  }
  if (record && !record.proxied) throw new ProvisionStop(`${h.host} exists but is not proxied`);
  const zoneRoutes = await cloudflare.workerRoutes(h.zoneId);
  const routes = zoneRoutes.filter((r) => routeHost(r.pattern) === h.host);
  const foreign = routes.find((r) => r.script !== h.worker);
  if (foreign) {
    throw new ProvisionStop(`The route ${foreign.pattern} leads to ${foreign.script ?? "no Worker"}, not ${h.worker}`);
  }
  const former = formerRules(await cloudflare.transformRules(h.zoneId), h);

  const current =
    ours && script.code === IMAGE_WORKER_CODE && script.compatibilityDate === IMAGE_WORKER_COMPATIBILITY_DATE;
  if (current) {
    log(`  [exists] Worker ${h.worker}, serving ${origin}`);
  } else {
    if (apply) {
      await cloudflare.putWorkerScript(h.worker, {
        code: IMAGE_WORKER_CODE,
        compatibilityDate: IMAGE_WORKER_COMPATIBILITY_DATE,
        vars,
      });
    }
    log(
      script && !ours
        ? `  [replace] ${apply ? "replaced" : "would replace"} the Worker ${h.worker}, not made by this command ` +
            `(bindings: ${script.bindings.map((b) => b.name).join(", ") || "none"}), serving ${origin}`
        : script
        ? `  [update] ${apply ? "uploaded" : "would upload"} the Worker ${h.worker} again, serving ${origin}`
        : `  [create] ${apply ? "" : "would create "}Worker ${h.worker}, serving ${origin}`,
    );
  }

  // Before the CNAME: a new name must not lead to B2 without the Worker.
  if (routes.some((r) => r.pattern === pattern)) {
    log(`  [exists] route ${pattern} to ${h.worker}`);
  } else if (domainWorker === null || zoneRoutes.some((r) => r.script !== h.worker && wildcardMatches(r.pattern, h.host))) {
    if (apply) await cloudflare.createWorkerRoute(h.zoneId, pattern, h.worker);
    log(`  [create] ${apply ? "" : "would create "}route ${pattern} to ${h.worker}`);
  }
  if (domainWorker !== null) {
    log(`  [exists] ${h.host}, a custom domain of ${h.worker}`);
  } else if (record) {
    log(`  [exists] ${h.host}, proxied CNAME to ${record.content}`);
  } else {
    if (apply) await cloudflare.createCname(h.zoneId, h.host, h.downloadHost);
    log(`  [create] ${apply ? "" : "would create "}proxied CNAME ${h.host} -> ${h.downloadHost}`);
  }

  if (former.length > 0) {
    if (apply) {
      const answer = await ask(h.host, probe, CHECK_ATTEMPTS);
      if (!passes(answer)) {
        throw new ProvisionStop(
          `${describe(h.host, answer)}, so the former Transform Rule is left in place. Run the command again`,
        );
      }
      for (const r of former) await cloudflare.deleteTransformRule(h.zoneId, r);
    }
    log(`  [delete] ${apply ? "deleted" : "would delete"} the former Transform Rule adding /file/${h.tilesBucket} on ${h.host}`);
  }
  return { existed: domainWorker !== null || record !== null };
}

/** Asks for a missing tile at an address with commas, and reports the answer. */
export async function checkImageHost(
  host: string,
  existed: boolean,
  probe: HostProbe | null,
  apply: boolean,
  log: Log,
): Promise<void> {
  if (!apply && !existed) {
    log(`  [unchecked] https://${host}${CHECK_PATH} is asked for once the host exists`);
    return;
  }
  const answer = await ask(host, probe, apply ? CHECK_ATTEMPTS : 1);
  if (passes(answer)) {
    log(`  [ok] ${describe(host, answer)}; addresses with commas are served`);
  } else if (!apply) {
    log(`  [note] ${describe(host, answer)}`);
  } else {
    throw new ProvisionStop(
      `${describe(host, answer)}. The storage is set up and recorded, but image viewers cannot load tiles from it yet. ` +
        "Run the command again, which repeats this check",
    );
  }
}

const passes = (a: HostAnswer | null) => a !== null && [200, 404].includes(a.status) && a.worker === WORKER_HEADER;

function describe(host: string, a: HostAnswer | null): string {
  const what =
    a === null
      ? "gives no answer"
      : a.status === 400
        ? "answers 400: the commas are refused"
        : `answers ${a.status}${a.worker === WORKER_HEADER ? "" : ", but not from the image Worker"}`;
  return `https://${host}${CHECK_PATH} ${what}`;
}

async function ask(host: string, probe: HostProbe | null, attempts: number): Promise<HostAnswer | null> {
  if (!probe) throw new ProvisionStop("The image address cannot be checked: this run has no way to request it");
  let answer: HostAnswer | null = null;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await probe.wait(CHECK_WAIT_MS);
    answer = await probe.ask(`https://${host}${CHECK_PATH}`);
    if (passes(answer)) break;
  }
  return answer;
}

// @version v0.12.0
