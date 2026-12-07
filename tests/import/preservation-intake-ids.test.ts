/**
 * Tests — intake and the registration command give a row the same id
 *
 * Intake (`app/lib/preservation/intake.server.ts`) derives each registry
 * row's id as the registration command does (`registryId` in
 * `scripts/lib/preservation-cli/register.ts`), with Web Crypto instead of
 * Node's, so an object either of them creates is the object the other
 * finds, and a copy or an event either writes has the id the other would
 * give it. This suite checks the two derivations agree.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import { registryId as commandId } from "../../scripts/lib/preservation-cli/register";
import { registryId as intakeId } from "../../app/lib/preservation/intake.server";

describe("registry ids", () => {
  it("are the same from intake and from the registration command", async () => {
    const cases: Array<Array<string | number>> = [
      ["object", "test-federation", "co-ahr/co-ahr-not-t009"],
      ["object", "test-federation", "us-sbmal/us-sbmal-ms-49"],
      ["copy", "object-1", "b2", "test-preservation/co-ahr/co-ahr-not-t009/"],
      ["event", "object-1", "version-added", 2],
      ["check", "object-1", "copy-1", 1_764_331_200_000, "ocfl-validate", "pass", "run:run-1"],
    ];
    for (const parts of cases) expect(await intakeId(...parts)).toBe(commandId(...parts));
  });
});

// @version v0.11.0
