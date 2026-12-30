/**
 * Tests — the Worker of a federation's image address
 *
 * This suite pins how the federation storage command serves
 * `iiif.{domain}` through a Worker (`scripts/lib/image-worker.ts`), run
 * against the in-memory providers of `tests/import/tenant-storage-fakes.ts`:
 *
 *   - a host an earlier version set up (a proxied CNAME to B2 and a
 *     Transform Rule) gets the Worker and its route, keeps its CNAME and
 *     loses the rule, the zone's other rules untouched; the dry run says
 *     so and writes nothing, and a second run changes nothing;
 *   - a run that fails at any of the writes leaves the host answering,
 *     and the next run finishes it; the rule is not deleted until the
 *     host answers an address with commas;
 *   - a new host has its route before its CNAME;
 *   - the rule is deleted only if it is still, just before, what the run
 *     read;
 *   - a Worker of the expected name without the command's mark is
 *     replaced only with `--replace-image-worker`, and the next run knows
 *     it as its own;
 *   - a custom domain gets a route when a wildcard route matches it;
 *   - a Worker, custom domain, route, record or rule that is not the
 *     command's own stops it with nothing written on the host;
 *   - the check of the address: a 404 from the image Worker passes; one
 *     from anything else, a 400 or no answer stops an
 *     applied run after the record is written, and is only reported in a
 *     dry run;
 *   - the requests the Cloudflare client and the probe send.
 *
 * @version v0.12.0
 */
import { describe, expect, it } from "vitest";
import { cloudflareClient, hostProbe, ProvisionStop, type TransformRule } from "../../scripts/lib/tenant-storage";
import { provisionFederationStorage } from "../../scripts/lib/federation-storage";
import { CHECK_PATH, IMAGE_WORKER_CODE, IMAGE_WORKER_COMPATIBILITY_DATE } from "../../scripts/lib/image-worker";
import { fakeWorld, FAKE_B2_DOWNLOAD, type FakeOptions } from "./tenant-storage-fakes";

const OPTS = { slug: "acme", domain: "acme.example.test", target: "production" as const };
const ZONE = "zone-acme";
const HOST = "iiif.acme.example.test";
const WORKER = "fisqua-iiif-acme";
const ORIGIN = `${FAKE_B2_DOWNLOAD}/file/acme-iiif-tiles`;
const HOST_WRITES = /^cf\.(putWorkerScript|createCname|createWorkerRoute|deleteTransformRule)/;

const formerRule = (bucket = "acme-iiif-tiles"): TransformRule => ({
  id: "former",
  description: `IIIF tiles on ${HOST} from the B2 bucket ${bucket}`,
  expression: `(http.host eq "${HOST}")`,
  action: "rewrite",
  action_parameters: { uri: { path: { expression: `concat("/file/${bucket}", http.request.uri.path)` } } },
  enabled: true,
});

/** A federation whose image address an earlier version of the command set up. */
function formerWorld(options: FakeOptions = {}) {
  const w = fakeWorld(options);
  w.world.cf.cnames.set(HOST, { content: new URL(FAKE_B2_DOWNLOAD).hostname, proxied: true });
  w.world.cf.rules.get(ZONE)!.push(formerRule());
  return w;
}

const worker = (text: string, code = "by hand") => ({
  code,
  compatibilityDate: "2025-01-01",
  bindings: [{ type: "plain_text", name: "SITE_ORIGIN", text }],
});

const marked = (text: string) => ({
  ...worker(text, IMAGE_WORKER_CODE),
  bindings: [...worker(text).bindings, { type: "plain_text", name: "MANAGED_BY", text: "fisqua provision-federation-storage" }],
});

async function run(w: ReturnType<typeof fakeWorld>, apply = true, replaceImageWorker = false) {
  const lines: string[] = [];
  let stop: string | null = null;
  const before = w.world.calls.length;
  try {
    await provisionFederationStorage({ ...OPTS, apply, replaceImageWorker }, w.providers, (l) => lines.push(l));
  } catch (err) {
    if (!(err instanceof ProvisionStop) && !/fake failure/.test(String(err))) throw err;
    stop = (err as Error).message;
  }
  return { text: lines.join("\n"), stop, writes: w.world.calls.slice(before).filter((c) => HOST_WRITES.test(c)) };
}

const ruleIds = (w: ReturnType<typeof fakeWorld>) => w.world.cf.rules.get(ZONE)!.map((r) => r.id);

describe("an image address an earlier version set up", () => {
  it("dry run: says what would change, asks the host once and writes nothing", async () => {
    const w = formerWorld();
    const r = await run(w, false);
    expect(r.stop).toBeNull();
    expect(r.writes).toEqual([]);
    expect(r.text).toContain(`would create Worker ${WORKER}, serving ${ORIGIN}`);
    expect(r.text).toContain(`[exists] ${HOST}, proxied CNAME`);
    expect(r.text).toContain(`would create route ${HOST}/* to ${WORKER}`);
    expect(r.text).toContain("would delete the former Transform Rule");
    expect(r.text).toContain(`[note] https://${HOST}${CHECK_PATH} answers 400: the commas are refused`);
    expect(w.world.probe.asked).toHaveLength(1);
  });

  it("apply: the Worker, then the route, then the rule; a second run changes nothing", async () => {
    const w = formerWorld();
    const r = await run(w);
    expect(r.stop).toBeNull();
    expect(r.writes).toEqual([`cf.putWorkerScript:${WORKER}`, "cf.createWorkerRoute", "cf.deleteTransformRule"]);
    expect(ruleIds(w)).toEqual(["keep-me"]);
    expect(w.world.cf.cnames.has(HOST)).toBe(true);
    const again = await run(w);
    expect(again.stop).toBeNull();
    expect(again.writes).toEqual([]);
  });

  it.each(["cf.putWorkerScript", "cf.createWorkerRoute", "cf.deleteTransformRule"])(
    "a failure at %s leaves the host served, and the next run finishes it",
    async (step) => {
      let fail = true;
      const w = formerWorld({ failOn: (c) => fail && c.startsWith(step) });
      expect((await run(w)).stop).toMatch(/fake failure/);
      // Through B2 while the rule stands and no route exists, else through the Worker, which has its code by then.
      expect(w.world.cf.cnames.has(HOST)).toBe(true);
      expect(ruleIds(w)).toContain("former");
      if (w.world.cf.routes.has(ZONE)) expect(w.world.cf.scripts.get(WORKER)!.code).toBe(IMAGE_WORKER_CODE);
      fail = false;
      expect((await run(w)).stop).toBeNull();
      expect(ruleIds(w)).toEqual(["keep-me"]);
      expect(w.world.cf.routes.get(ZONE)).toEqual([{ pattern: `${HOST}/*`, script: WORKER }]);
    },
  );

  it("keeps the rule until the host answers an address with commas", async () => {
    const w = formerWorld();
    let waits = 0;
    w.world.probe.answer = () => (waits < 2 ? { status: 400, worker: null } : { status: 404, worker: "iiif" });
    w.providers.probe!.wait = async () => {
      waits++;
      expect(ruleIds(w)).toContain("former");
    };
    expect((await run(w)).stop).toBeNull();
    expect(ruleIds(w)).toEqual(["keep-me"]);

    const never = formerWorld();
    never.world.probe.answer = () => ({ status: 400, worker: null });
    expect((await run(never)).stop).toMatch(/answers 400: the commas are refused, so the former Transform Rule is left in place/);
    expect(ruleIds(never)).toContain("former");
  });
});

describe("a new host", () => {
  it("has its route before its CNAME, also when a run stops between the two", async () => {
    let fail = true;
    const w = fakeWorld({ failOn: (c) => fail && c === "cf.createCname" });
    expect((await run(w)).stop).toMatch(/fake failure/);
    expect(w.world.cf.routes.get(ZONE)).toHaveLength(1);
    expect(w.world.cf.cnames.has(HOST)).toBe(false);
    fail = false;
    const r = await run(w);
    expect(r.stop).toBeNull();
    expect(r.writes).toEqual(["cf.createCname"]);
  });
});

describe("the former rule, edited while the command runs", () => {
  it("is not deleted", async () => {
    const w = formerWorld();
    const answer = w.world.probe.answer;
    w.world.probe.answer = (url) => {
      const rules = w.world.cf.rules.get(ZONE)!;
      w.world.cf.rules.set(ZONE, rules.map((r) => (r.id === "former" ? { ...r, expression: "true" } : r)));
      return answer(url);
    };
    expect((await run(w)).stop).toMatch(/changed while the command ran, so it is not deleted/);
    expect(ruleIds(w)).toContain("former");
  });
});

describe("a Worker set up by hand", () => {
  it("is replaced only with the flag, and is then the command's own", async () => {
    const w = formerWorld();
    w.world.cf.scripts.set(WORKER, worker(FAKE_B2_DOWNLOAD));
    w.world.cf.routes.set(ZONE, [{ pattern: `${HOST}/*`, script: WORKER }]);
    const dry = await run(w, false, true);
    expect(dry.text).toContain(`would replace the Worker ${WORKER}, not made by this command (bindings: SITE_ORIGIN), serving ${ORIGIN}`);
    expect(dry.writes).toEqual([]);
    const r = await run(w, true, true);
    expect(r.stop).toBeNull();
    expect(r.writes).toEqual([`cf.putWorkerScript:${WORKER}`, "cf.deleteTransformRule"]);
    expect(w.world.cf.scripts.get(WORKER)).toEqual({ ...marked(ORIGIN), compatibilityDate: IMAGE_WORKER_COMPATIBILITY_DATE });
    const again = await run(w);
    expect([again.stop, again.writes]).toEqual([null, []]);
  });

  it("the command's own Worker with older code is uploaded again without the flag", async () => {
    const w = fakeWorld();
    w.world.cf.scripts.set(WORKER, { ...marked(ORIGIN), code: "older" });
    const r = await run(w);
    expect(r.stop).toBeNull();
    expect(r.text).toContain(`uploaded the Worker ${WORKER} again`);
    expect(w.world.cf.scripts.get(WORKER)!.code).toBe(IMAGE_WORKER_CODE);
  });
});

describe("a host that is a custom domain of the Worker", () => {
  const custom = (routes: Array<{ pattern: string; script: string | null }>) => {
    const w = fakeWorld();
    w.world.cf.scripts.set(WORKER, { ...marked(ORIGIN), compatibilityDate: IMAGE_WORKER_COMPATIBILITY_DATE });
    w.world.cf.workerDomains.set(HOST, WORKER);
    w.world.cf.routes.set(ZONE, routes);
    return w;
  };

  it.each(["other.acme.example.test/*", "*.other.example.test/*", "*xacme.example.test/*"])(
    "gets no CNAME and no route beside the route %s",
    async (pattern) => {
      const r = await run(custom([{ pattern, script: "app" }]));
      expect([r.stop, r.writes]).toEqual([null, []]);
    },
  );

  it.each(["*acme.example.test/*", "https://*.acme.example.test/*", "*/*"])("gets a route of its own under %s", async (pattern) => {
    const w = custom([{ pattern, script: "app" }]);
    const r = await run(w);
    expect([r.stop, r.writes]).toEqual([null, ["cf.createWorkerRoute"]]);
    expect((await run(w)).writes).toEqual([]);
  });
});

describe("what is not the command's own", () => {
  it.each<[string, (w: ReturnType<typeof fakeWorld>) => void, RegExp]>([
    ["a Worker without the mark", (w) => w.world.cf.scripts.set(WORKER, worker(ORIGIN)), /A Worker named fisqua-iiif-acme exists.*--replace-image-worker/],
    ["a marked Worker reading another bucket", (w) => w.world.cf.scripts.set(WORKER, marked(`${FAKE_B2_DOWNLOAD}/file/other`)), /A Worker named/],
    [
      "a marked Worker with a third binding",
      (w) => w.world.cf.scripts.set(WORKER, { ...marked(ORIGIN), bindings: [...marked(ORIGIN).bindings, { type: "r2_bucket", name: "SITE" }] }),
      /A Worker named/,
    ],
    ["a custom domain of another Worker", (w) => w.world.cf.workerDomains.set(HOST, "other"), /custom domain of the Worker other/],
    ["a route to another Worker", (w) => w.world.cf.routes.set(ZONE, [{ pattern: `${HOST}/*`, script: "other" }]), /leads to other/],
    ["a route on part of the host", (w) => w.world.cf.routes.set(ZONE, [{ pattern: `https://${HOST}/a/*`, script: "other" }]), /leads to other/],
    ["a route to no Worker", (w) => w.world.cf.routes.set(ZONE, [{ pattern: `${HOST}/*`, script: null }]), /leads to no Worker/],
    ["a CNAME elsewhere", (w) => w.world.cf.cnames.set(HOST, { content: "elsewhere.example.test", proxied: true }), /already points at elsewhere/],
    [
      "a CNAME that is not proxied",
      (w) => w.world.cf.cnames.set(HOST, { content: new URL(FAKE_B2_DOWNLOAD).hostname, proxied: false }),
      /not proxied/,
    ],
    ["a disabled rule", (w) => w.world.cf.rules.set(ZONE, [{ ...formerRule(), enabled: false }]), /A Transform Rule for .* is not the one/],
    ["a rule with another description", (w) => w.world.cf.rules.set(ZONE, [{ ...formerRule(), description: "tiles" }]), /A Transform Rule for .* is not the one/],
    ["two rules alike", (w) => w.world.cf.rules.set(ZONE, [formerRule(), { ...formerRule(), id: "copy" }]), /2 Transform Rules rewrite/],
    ["a rule with another rewrite", (w) => w.world.cf.rules.set(ZONE, [formerRule("other")]), /A Transform Rule for .* is not the one/],
    [
      "a rule on more than the host",
      (w) => w.world.cf.rules.set(ZONE, [{ ...formerRule(), expression: `(http.host eq "${HOST}" and http.request.uri.path eq "/a")` }]),
      /A Transform Rule for .* is not the one/,
    ],
  ])("%s stops the command, dry run included, with nothing written on the host", async (_what, change, reason) => {
    for (const apply of [false, true]) {
      const w = formerWorld();
      change(w);
      const r = await run(w, apply);
      expect(r.stop).toMatch(reason);
      expect(r.writes).toEqual([]);
    }
  });

  it("leaves another host's route and a wildcard route alone", async () => {
    const w = fakeWorld();
    const others = [{ pattern: "*acme.example.test/*", script: "site" }, { pattern: `x${HOST}/*`, script: "other" }];
    w.world.cf.routes.set(ZONE, [...others]);
    expect((await run(w)).stop).toBeNull();
    expect(w.world.cf.routes.get(ZONE)).toEqual([...others, { pattern: `${HOST}/*`, script: WORKER }]);
  });
});

describe("the check of the address", () => {
  it.each([
    [{ status: 400, worker: null }, /answers 400: the commas are refused/],
    [{ status: 404, worker: null }, /answers 404, but not from the image Worker/],
    [{ status: 503, worker: "iiif" }, /answers 503\./],
    [null, /gives no answer/],
  ])(
    "an applied run stops when the host answers %j, once everything else is recorded",
    async (answer, reason) => {
      const w = fakeWorld();
      w.world.probe.answer = () => answer;
      const r = await run(w);
      expect(r.stop).toMatch(reason);
      expect(w.world.d1.writes).toBe(1);
      expect(w.world.d1.locks.size).toBe(0);
    },
  );

  it.each(["A", "AAAA", "CNAME"])("finds the %s record that gives a host its address, among its others", async (type) => {
    const asked: string[] = [];
    const cf = cloudflareClient("operator-token", "acct123", (async (url: string) => {
      asked.push(url);
      const result = [{ type: "TXT", content: "note", proxied: false }, { type, content: "elsewhere", proxied: true }];
      return new Response(JSON.stringify({ success: true, result }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch);
    expect(await cf.findHostRecord(ZONE, HOST)).toEqual({ content: "elsewhere", proxied: true });
    expect(asked[0]).not.toContain("type=");
  });

  it("a dry run does not ask a host that does not exist yet", async () => {
    const w = fakeWorld();
    const r = await run(w, false);
    expect(w.world.probe.asked).toEqual([]);
    expect(r.text).toContain("is asked for once the host exists");
  });
});

describe("the requests", () => {
  const API = "https://api.cloudflare.com/client/v4";
  const S = `${API}/accounts/acct123/workers/scripts/${WORKER}`;
  const ok = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  function client(answer: (url: string, method: string) => Response) {
    const seen: Array<{ method: string; url: string; body: unknown; headers: Record<string, string> }> = [];
    const cf = cloudflareClient("operator-token", "acct123", (async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      seen.push({ method, url, body: init.body, headers: init.headers as Record<string, string> });
      return answer(url, method);
    }) as typeof fetch);
    return { cf, seen };
  }

  it("uploads the Worker as one module with its variable", async () => {
    const { cf, seen } = client(() => ok({ result: {} }));
    await cf.putWorkerScript(WORKER, { code: "export default {}", compatibilityDate: "2025-04-04", vars: { SITE_ORIGIN: ORIGIN } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "PUT", url: S });
    expect(Object.keys(seen[0].headers)).toEqual(["Authorization"]);
    const form = seen[0].body as FormData;
    expect(JSON.parse(await (form.get("metadata") as File).text())).toEqual({
      main_module: "worker.js",
      compatibility_date: "2025-04-04",
      bindings: [{ type: "plain_text", name: "SITE_ORIGIN", text: ORIGIN }],
    });
    const module = form.get("worker.js") as File;
    expect([module.name, module.type, await module.text()]).toEqual(["worker.js", "application/javascript+module", "export default {}"]);
  });

  it("reads a Worker's code and settings, and null for one that does not exist", async () => {
    const form = new FormData();
    form.set("worker.js", new Blob([IMAGE_WORKER_CODE], { type: "application/javascript+module" }), "worker.js");
    const settings = { compatibility_date: "2025-04-04", bindings: worker(ORIGIN).bindings };
    const { cf } = client((url) => (url === `${S}/settings` ? ok({ result: settings }) : new Response(form)));
    expect(await cf.workerScript(WORKER)).toEqual({
      code: IMAGE_WORKER_CODE,
      compatibilityDate: "2025-04-04",
      bindings: settings.bindings,
    });

    form.set("other.js", new Blob(["x"]), "other.js");
    const two = client((url) => (url === `${S}/settings` ? ok({ result: settings }) : new Response(form)));
    expect((await two.cf.workerScript(WORKER))!.code).toBeNull();

    const none = client(() => new Response("{}", { status: 404 }));
    expect(await none.cf.workerScript(WORKER)).toBeNull();
    const refused = client((url) => (url === `${S}/settings` ? ok({ result: settings }) : new Response("{}", { status: 403 })));
    await expect(refused.cf.workerScript(WORKER)).rejects.toThrow(/403/);
  });

  it("deletes one rule by its id, and reads and makes routes and domains", async () => {
    const { cf, seen } = client((url) => {
      if (url.endsWith("/entrypoint")) return ok({ result: { id: "ruleset-1", rules: [formerRule()] } });
      if (url.endsWith("/workers/routes")) return ok({ result: [{ id: "r", pattern: "a/*", script: "s" }, { id: "q", pattern: "b/*" }] });
      if (url.includes("/workers/domains")) return ok({ result: [{ hostname: HOST, service: WORKER }] });
      return ok({ result: {} });
    });
    await cf.deleteTransformRule("z1", formerRule());
    expect(seen.at(-1)).toMatchObject({ method: "DELETE", url: `${API}/zones/z1/rulesets/ruleset-1/rules/former` });
    const sent = seen.length;
    await expect(cf.deleteTransformRule("z1", { ...formerRule(), version: "1" })).rejects.toThrow(/changed while the command ran/);
    await expect(cf.deleteTransformRule("z1", { ...formerRule(), id: "gone" })).rejects.toThrow(/changed while the command ran/);
    expect(seen.slice(sent).map((r) => r.method)).toEqual(["GET", "GET"]);
    expect(await cf.workerRoutes("z1")).toEqual([{ pattern: "a/*", script: "s" }, { pattern: "b/*", script: null }]);
    await cf.createWorkerRoute("z1", `${HOST}/*`, WORKER);
    expect(seen.at(-1)).toMatchObject({
      method: "POST",
      url: `${API}/zones/z1/workers/routes`,
      body: JSON.stringify({ pattern: `${HOST}/*`, script: WORKER }),
    });
    expect(await cf.workerDomain(HOST)).toBe(WORKER);
    expect(await cf.workerDomain("other.example.test")).toBeNull();
  });

  it("asks a public address with its commas as they are, and gives null without an answer", async () => {
    const urls: string[] = [];
    const probe = hostProbe((async (input: string) => {
      urls.push(new Request(input).url);
      return new Response("", { status: 404, headers: { "x-fisqua-worker": "iiif" } });
    }) as typeof fetch);
    expect(await probe.ask(`https://${HOST}${CHECK_PATH}`)).toEqual({ status: 404, worker: "iiif" });
    expect(urls).toEqual([`https://${HOST}/fisqua-check/0,0,16,16/16,/0/default.jpg`]);
    const down = hostProbe((async () => {
      throw new Error("no such host");
    }) as typeof fetch);
    expect(await down.ask(`https://${HOST}/`)).toBeNull();
  });
});

// @version v0.12.0
