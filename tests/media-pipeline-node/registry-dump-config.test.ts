/**
 * Tests — the registry dump's destination in wrangler.jsonc
 *
 * This suite checks where each environment sends the daily preservation
 * registry dump. Production names `zasqua-backups` and staging names
 * `zasqua-backups-staging`, never the production bucket. Both give an
 * endpoint, and neither writes the dump's key id or secret key as a
 * variable: those are secrets, listed in the comment above `vars`.
 *
 * The file is JSON with comments, so it is read with TypeScript's
 * config-file parser, as the staging destinations suite does.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

interface EnvConfig { vars?: Record<string, string> }
interface WranglerConfig extends EnvConfig { env?: Record<string, EnvConfig> }

const path = fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url));
const text = readFileSync(path, "utf8");
const parsed = ts.parseConfigFileTextToJson(path, text);
if (parsed.error) throw new Error(`wrangler.jsonc did not parse: ${String(parsed.error.messageText)}`);
const config = parsed.config as WranglerConfig;

describe("registry dump destination in wrangler.jsonc", () => {
  it("names zasqua-backups in production", () => {
    expect(config.vars?.PRESERVATION_DUMP_BUCKET).toBe("zasqua-backups");
    expect(config.vars?.PRESERVATION_DUMP_ENDPOINT).toMatch(/^https:\/\//);
  });

  it("names zasqua-backups-staging, never zasqua-backups, in staging", () => {
    expect(config.env?.staging?.vars?.PRESERVATION_DUMP_BUCKET).toBe("zasqua-backups-staging");
    expect(config.env?.staging?.vars?.PRESERVATION_DUMP_ENDPOINT).toMatch(/^https:\/\//);
  });

  it("keeps the key id and secret key out of every vars block", () => {
    for (const vars of [config.vars, config.env?.staging?.vars]) {
      expect(vars).not.toHaveProperty("PRESERVATION_DUMP_KEY_ID");
      expect(vars).not.toHaveProperty("PRESERVATION_DUMP_SECRET_KEY");
    }
  });

  it("lists both secrets in the comment above vars", () => {
    expect(text).toContain("PRESERVATION_DUMP_KEY_ID, PRESERVATION_DUMP_SECRET_KEY");
  });
});

// @version v0.10.0
