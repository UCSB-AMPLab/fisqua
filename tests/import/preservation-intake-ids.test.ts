/**
 * Tests — intake and the registration command give a row the same id
 *
 * Intake (`app/lib/preservation/intake.server.ts`) derives each registry
 * row's id as the registration command does (`registryId` in
 * `scripts/lib/preservation-cli/register.ts`), with Web Crypto instead of
 * Node's, so an object either of them creates is the object the other
 * finds, and a copy or an event either writes has the id the other would
 * give it. This suite checks the two derivations agree, a copy's id with
 * its Dropbox namespace among them.
 *
 * @version v0.11.1
 */
import { describe, it, expect } from "vitest";
import { copyIdOf as commandCopyId, registryId as commandId } from "../../scripts/lib/preservation-cli/register";
import { copyIdOf as intakeCopyId, registryId as intakeId } from "../../app/lib/preservation/intake.server";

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

  it("give a copy the same id from both, the same path in two Dropbox namespaces two ids, and none the id a row registered without its namespace has", async () => {
    const locator = "Test Root/co-ahr/co-ahr-not-t009/";
    const ids = new Set<string>();
    for (const ns of [null, "42", "43"]) {
      const id = await intakeCopyId("object-1", "dropbox", locator, ns);
      expect(id).toBe(commandCopyId("object-1", "dropbox", locator, ns));
      ids.add(id);
    }
    expect(ids.size).toBe(3);
    // A row registered before copies recorded their namespace has the id derived without that part.
    expect(ids.has(commandId("copy", "object-1", "dropbox", locator))).toBe(false);
    expect(await intakeCopyId("object-1", "b2", "test-preservation/co-ahr/co-ahr-not-t009/", null))
      .toBe(commandId("copy", "object-1", "b2", "test-preservation/co-ahr/co-ahr-not-t009/"));
  });
});

// @version v0.11.1
