/**
 * Tests — staging's hosts in wrangler.jsonc
 *
 * This suite checks that each host staging answers on is declared twice,
 * as a custom domain, which gives it its DNS record and certificate, and
 * as a route. Production's `*fisqua.org/*` route also matches these
 * hosts, so without a route of its own a host is answered by
 * production's Worker. It also checks that the platform workspace has an
 * address there and that production's routes name no staging host.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

interface Route { pattern: string; custom_domain?: boolean; zone_name?: string }
interface WranglerConfig { routes: Route[]; env: { staging: { routes: Route[] } } }

const path = fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url));
const parsed = ts.parseConfigFileTextToJson(path, readFileSync(path, "utf8"));
if (parsed.error) throw new Error(`wrangler.jsonc did not parse: ${String(parsed.error.messageText)}`);
const config = parsed.config as WranglerConfig;
const staging = config.env.staging.routes;

describe("staging's hosts in wrangler.jsonc", () => {
  it("declares each host as a custom domain and as a route", () => {
    const domains = staging.filter((r) => r.custom_domain).map((r) => r.pattern);
    const routes = staging.filter((r) => r.zone_name === "fisqua.org").map((r) => r.pattern);
    expect(domains).toContain("platform.staging.fisqua.org");
    expect(routes).toEqual(domains.map((d) => `${d}/*`));
  });

  it("names no staging host in production's routes", () => {
    expect(config.routes.map((r) => r.pattern)).toEqual(["fisqua.org", "*fisqua.org/*"]);
  });
});

// @version v0.12.0
