/**
 * Tests — each deployment's pipeline environment in wrangler.jsonc
 *
 * This suite checks each deployment's pipeline environment in
 * `wrangler.jsonc`. Staging and production dispatch to the same runner
 * repository, and a tenant seeded by a migration has the same id in
 * both, so a spec names the runner's key store for the deployment it
 * came from: `fisqua-pipeline-{tenantId}` in production and
 * `fisqua-pipeline-staging-{tenantId}` on staging. The Worker learns
 * which it is from the plain variable `PIPELINE_ENVIRONMENT`. Variables
 * are not inherited by a wrangler environment, so this suite checks that
 * the top level says `production` and the staging block says `staging`,
 * and that the names come out as the runner expects. It also pins each
 * deployment's runner by digest and script version: both on
 * v1.9.2.
 *
 * The file is JSON with comments, so it is read with TypeScript's
 * config-file parser, which accepts comments and trailing commas.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { pipelineEnvironmentOf, runnerKeyStoreName } from "../../app/lib/pipeline/key-store";

interface EnvConfig { vars?: Record<string, string> }
interface WranglerConfig extends EnvConfig { env?: Record<string, EnvConfig> }

const path = fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url));
const parsed = ts.parseConfigFileTextToJson(path, readFileSync(path, "utf8"));
if (parsed.error) throw new Error(`wrangler.jsonc did not parse: ${String(parsed.error.messageText)}`);
const config = parsed.config as WranglerConfig;

describe("PIPELINE_ENVIRONMENT in wrangler.jsonc", () => {
  it("is production at the top level and staging in the staging block", () => {
    expect(config.vars?.PIPELINE_ENVIRONMENT).toBe("production");
    expect(config.env?.staging?.vars?.PIPELINE_ENVIRONMENT).toBe("staging");
  });

  it("is set in every wrangler environment, as vars are not inherited", () => {
    for (const [name, envConfig] of Object.entries(config.env ?? {})) {
      expect(pipelineEnvironmentOf(envConfig.vars?.PIPELINE_ENVIRONMENT), name).not.toBeNull();
    }
  });
});

describe("the runner pin in wrangler.jsonc", () => {
  const image = (digest: string) => `ghcr.io/ucsb-amplab/fisqua-media-pipeline@sha256:${digest}`;

  it("pins staging to runner v1.9.2 by digest", () => {
    expect(config.env?.staging?.vars?.PIPELINE_RUNNER_IMAGE).toBe(
      image("5e2f0b0ed3c42039484491e6a55ed4310b31b9720ae30e23199663952a8d86d1"),
    );
    expect(config.env?.staging?.vars?.PIPELINE_SCRIPT_VERSION).toBe("v1.9.2");
  });

  it("pins production to runner v1.9.2 by digest", () => {
    expect(config.vars?.PIPELINE_RUNNER_IMAGE).toBe(
      image("5e2f0b0ed3c42039484491e6a55ed4310b31b9720ae30e23199663952a8d86d1"),
    );
    expect(config.vars?.PIPELINE_SCRIPT_VERSION).toBe("v1.9.2");
  });
});

describe("runnerKeyStoreName", () => {
  it("keeps production's name and adds staging- on staging", () => {
    expect(runnerKeyStoreName("c50bfa92", "production")).toBe("fisqua-pipeline-c50bfa92");
    expect(runnerKeyStoreName("c50bfa92", "staging")).toBe("fisqua-pipeline-staging-c50bfa92");
  });

  it("reads only the two environment names", () => {
    expect(pipelineEnvironmentOf("production")).toBe("production");
    expect(pipelineEnvironmentOf("staging")).toBe("staging");
    for (const value of [undefined, null, "", "Production", "local", " staging"]) {
      expect(pipelineEnvironmentOf(value)).toBeNull();
    }
  });
});

// @version v0.12.0
