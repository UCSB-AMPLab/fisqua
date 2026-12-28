/**
 * Tests — Zod validation schemas
 *
 * This suite pins the Zod schemas that gate every write into the database —
 * `descriptionSchema`, `entitySchema`, `placeSchema`, `repositorySchema`,
 * and the two junction schemas (`descriptionEntitySchema`,
 * `descriptionPlaceSchema`). The schemas sit at the boundary between
 * untrusted HTTP payloads and the Drizzle layer, so any drift between
 * the Zod shape and the underlying table is a structural break that
 * lets invalid data through.
 *
 * Specific pins worth flagging: `createDescriptionSchema` strips the
 * `id` field from output (the server mints UUIDs, never the client);
 * `updateDescriptionSchema` allows partial objects but requires `id`
 * (you can't update without saying what to update); `importDescriptionSchema`
 * keeps `id` (the import pipeline carries legacy identifiers across);
 * the `entityCode` and `placeCode` formats follow the `xx-xxxxxx`
 * pattern with a 32-character alphabet (the same alphabet the ID
 * minter uses); and the junction schemas take any non-empty role
 * code, since the federation's list, checked when a link is written,
 * decides which codes a link may hold.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";

import {
  descriptionSchema,
  createDescriptionSchema,
  updateDescriptionSchema,
  importDescriptionSchema,
} from "../../app/lib/validation/description";
import {
  entitySchema,
} from "../../app/lib/validation/entity";
import {
  placeSchema,
} from "../../app/lib/validation/place";
import {
  repositorySchema,
} from "../../app/lib/validation/repository";
import {
  descriptionEntitySchema,
  descriptionPlaceSchema,
} from "../../app/lib/validation/junctions";
import {
  ENTITY_ROLES,
  PLACE_ROLES,
} from "../../app/lib/validation/enums";

describe("Zod validation schemas", () => {
  describe("descriptionSchema", () => {
    it("validates a complete description object", () => {
      const valid = {
        id: crypto.randomUUID(),
        repositoryId: crypto.randomUUID(),
        descriptionLevel: "fonds",
        referenceCode: "CO-TEST-001",
        localIdentifier: "001",
        title: "Test Fonds",
        isPublished: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const result = descriptionSchema.safeParse(valid);
      expect(result.success).toBe(true);
    });

    it("createDescriptionSchema strips id field from output", () => {
      const withId = {
        id: crypto.randomUUID(),
        repositoryId: crypto.randomUUID(),
        descriptionLevel: "fonds",
        referenceCode: "CO-TEST-002",
        localIdentifier: "002",
        title: "Should Strip ID",
      };

      const result = createDescriptionSchema.safeParse(withId);
      expect(result.success).toBe(true);
      if (result.success) {
        expect("id" in result.data).toBe(false);
      }
    });

    it("a description is unpublished unless the input says otherwise", () => {
      const input = {
        repositoryId: crypto.randomUUID(),
        descriptionLevel: "fonds",
        referenceCode: "CO-TEST-004",
        title: "Test Fonds",
      };
      expect(createDescriptionSchema.parse(input).isPublished).toBe(false);
      expect(createDescriptionSchema.parse({ ...input, isPublished: true }).isPublished).toBe(true);
    });

    it("updateDescriptionSchema allows partial objects but requires id", () => {
      const partial = {
        id: crypto.randomUUID(),
        title: "Updated Title",
      };

      const result = updateDescriptionSchema.safeParse(partial);
      expect(result.success).toBe(true);

      // Without id should fail
      const noId = { title: "No ID" };
      const noIdResult = updateDescriptionSchema.safeParse(noId);
      expect(noIdResult.success).toBe(false);
    });

    it("importDescriptionSchema accepts objects with id (same as base)", () => {
      const withId = {
        id: crypto.randomUUID(),
        repositoryId: crypto.randomUUID(),
        descriptionLevel: "item",
        referenceCode: "CO-TEST-003",
        localIdentifier: "003",
        title: "Imported Item",
        isPublished: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const result = importDescriptionSchema.safeParse(withId);
      expect(result.success).toBe(true);
    });
  });

  describe("entitySchema", () => {
    it("validates entityCode format (ne-xxxxxx with 32-char alphabet)", () => {
      const valid = {
        id: crypto.randomUUID(),
        entityCode: "ne-abc234",
        displayName: "Test Entity",
        sortName: "Entity, Test",
        entityType: "person",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const result = entitySchema.safeParse(valid);
      expect(result.success).toBe(true);

      // Invalid code format
      const invalid = { ...valid, entityCode: "ne-ABCDEF" };
      const invalidResult = entitySchema.safeParse(invalid);
      expect(invalidResult.success).toBe(false);
    });
  });

  describe("placeSchema", () => {
    it("validates placeCode format (nl-xxxxxx with 32-char alphabet)", () => {
      const valid = {
        id: crypto.randomUUID(),
        placeCode: "nl-abc234",
        label: "Tunja",
        displayName: "Tunja, Boyaca",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const result = placeSchema.safeParse(valid);
      expect(result.success).toBe(true);

      // Invalid code format
      const invalid = { ...valid, placeCode: "nl-ABCDEF" };
      const invalidResult = placeSchema.safeParse(invalid);
      expect(invalidResult.success).toBe(false);
    });
  });

  describe("repositorySchema", () => {
    it("validates a complete repository object", () => {
      const valid = {
        id: crypto.randomUUID(),
        code: "ahrb",
        name: "Archivo Historico Regional de Boyaca",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const result = repositorySchema.safeParse(valid);
      expect(result.success).toBe(true);
    });
  });

  describe("junction schemas", () => {
    it("descriptionEntitySchema takes any role code, trimmed, and refuses an empty one", () => {
      const valid = {
        id: crypto.randomUUID(),
        descriptionId: crypto.randomUUID(),
        entityId: crypto.randomUUID(),
        role: "author",
        createdAt: Date.now(),
      };

      const result = descriptionEntitySchema.safeParse(valid);
      expect(result.success).toBe(true);

      // The federation's list, checked at write time, decides which codes
      // a link may hold; the schema takes any code the constants lack.
      expect(descriptionEntitySchema.safeParse({ ...valid, role: "deponent" }).success).toBe(true);
      expect(descriptionEntitySchema.safeParse({ ...valid, role: "" }).success).toBe(false);
      // A code is read trimmed: whitespace alone is no code, and padding is stripped.
      expect(descriptionEntitySchema.safeParse({ ...valid, role: "   " }).success).toBe(false);
      const padded = descriptionEntitySchema.safeParse({ ...valid, role: " witness " });
      expect(padded.success && padded.data.role).toBe("witness");

      // Verify ENTITY_ROLES contains expected values
      expect(ENTITY_ROLES).toContain("author");
      expect(ENTITY_ROLES).toContain("recipient");
      expect(ENTITY_ROLES).toContain("notary");
    });

    it("descriptionPlaceSchema takes any role code, trimmed, and refuses an empty one", () => {
      const valid = {
        id: crypto.randomUUID(),
        descriptionId: crypto.randomUUID(),
        placeId: crypto.randomUUID(),
        role: "created",
        createdAt: Date.now(),
      };

      const result = descriptionPlaceSchema.safeParse(valid);
      expect(result.success).toBe(true);

      expect(descriptionPlaceSchema.safeParse({ ...valid, role: "seat" }).success).toBe(true);
      expect(descriptionPlaceSchema.safeParse({ ...valid, role: "" }).success).toBe(false);
      expect(descriptionPlaceSchema.safeParse({ ...valid, role: "   " }).success).toBe(false);
      const padded = descriptionPlaceSchema.safeParse({ ...valid, role: " seat " });
      expect(padded.success && padded.data.role).toBe("seat");

      // Verify PLACE_ROLES contains expected values
      expect(PLACE_ROLES).toContain("created");
      expect(PLACE_ROLES).toContain("sent_from");
    });
  });
});

// @version v0.12.0
