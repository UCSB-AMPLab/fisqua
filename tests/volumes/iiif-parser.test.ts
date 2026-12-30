/**
 * Tests — IIIF manifest parser
 *
 * This suite pins the three exports that gate IIIF manifest ingestion:
 * `getAllowedManifestHosts` (parses the host allow-list from env),
 * `validateManifestUrl` (rejects URLs that aren't HTTPS, aren't on
 * the allow-list, or don't end in `/manifest.json`), and `parseManifest`
 * (fetches a manifest and extracts the volume metadata Fisqua needs).
 *
 * The host allow-list is a security boundary — operators paste manifest
 * URLs into the volume-creation flow, and without the host check a
 * malicious URL could be used to probe internal networks. The HTTPS
 * pin is the same posture in another form. The path-suffix check
 * (`/manifest.json`) protects against pasting a viewer URL by mistake.
 *
 * The `parseManifest` block exercises label-fallback order: Fisqua is
 * a Spanish-language platform, so it tries `label.es` first, then
 * `label.none`, then `label.en` — pinning this order keeps the
 * Spanish UI honest when manifests come from English-language sources.
 * Canvas labels follow the same fallback chain, with a final fallback
 * to a sequential page number if no label is present.
 *
 * The parse also runs on manifests read from storage rather than
 * fetched, through `parseManifestDocument` and its canvas reader
 * `parseManifestPages`. The last block pins that they return what
 * `parseManifest` returns for the same document, and that a malformed
 * document — no reference code in either place, a non-object, `items` that is not an array of
 * objects — throws a `ManifestError` token, never a `TypeError`.
 *
 * @version v0.12.0
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { sampleManifest, sampleManifestUrl } from "../helpers/manifests";
import { manifestMetadata, type ManifestDescription } from "../../app/lib/pipeline/manifest-inputs";

// We'll import from the module under test once it exists
import {
  validateManifestUrl,
  parseManifest,
  parseManifestDocument,
  parseManifestPages,
  getAllowedManifestHosts,
  ManifestError,
} from "../../app/lib/iiif.server";

const defaultEnv = { ALLOWED_MANIFEST_HOSTS: "manifests.zasqua.org" };

describe("IIIF manifest parser", () => {
  describe("getAllowedManifestHosts", () => {
    it("parses comma-separated hosts from env var", () => {
      const hosts = getAllowedManifestHosts({
        ALLOWED_MANIFEST_HOSTS: "a.example.com,b.example.com",
      });
      expect(hosts).toEqual(["a.example.com", "b.example.com"]);
    });

    it("trims whitespace from hosts", () => {
      const hosts = getAllowedManifestHosts({
        ALLOWED_MANIFEST_HOSTS: " a.example.com , b.example.com ",
      });
      expect(hosts).toEqual(["a.example.com", "b.example.com"]);
    });

    it("falls back to default host when env var is not set", () => {
      const hosts = getAllowedManifestHosts({});
      expect(hosts).toEqual(["manifests.zasqua.org"]);
    });

    it("falls back to default host when env var is undefined", () => {
      const hosts = getAllowedManifestHosts({
        ALLOWED_MANIFEST_HOSTS: undefined,
      });
      expect(hosts).toEqual(["manifests.zasqua.org"]);
    });

    it("falls back to default host when env var is empty string", () => {
      const hosts = getAllowedManifestHosts({ ALLOWED_MANIFEST_HOSTS: "" });
      expect(hosts).toEqual(["manifests.zasqua.org"]);
    });
  });

  describe("validateManifestUrl", () => {
    it("accepts a valid manifest URL", () => {
      const result = validateManifestUrl(sampleManifestUrl, defaultEnv);
      expect(result.valid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it("rejects non-HTTPS URLs", () => {
      const result = validateManifestUrl(
        "http://iiif.zasqua.org/co-ahr-gob-caj259-car005/manifest.json",
        defaultEnv
      );
      expect(result.valid).toBe(false);
      expect(result.error).toMatch(/HTTPS/i);
    });

    it("rejects URLs from wrong host", () => {
      const result = validateManifestUrl(
        "https://evil.example.com/co-ahr-gob-caj259-car005/manifest.json",
        defaultEnv
      );
      expect(result.valid).toBe(false);
      expect(result.error).toBe("manifest_host");
    });

    it("rejects URLs not ending in /manifest.json", () => {
      const result = validateManifestUrl(
        "https://manifests.zasqua.org/co-ahr-gob-caj259-car005/info.json",
        defaultEnv
      );
      expect(result.valid).toBe(false);
      expect(result.error).toBe("manifest_path");
    });

    it("rejects invalid URL format", () => {
      const result = validateManifestUrl("not a url", defaultEnv);
      expect(result.valid).toBe(false);
      expect(result.error).toBe("manifest_invalid_url");
    });

    it("uses hosts from env var", () => {
      const customEnv = { ALLOWED_MANIFEST_HOSTS: "custom.example.com" };
      const result = validateManifestUrl(
        "https://custom.example.com/volume-001/manifest.json",
        customEnv
      );
      expect(result.valid).toBe(true);

      // Default host should be rejected when custom env is set
      const defaultHostResult = validateManifestUrl(
        "https://iiif.zasqua.org/co-ahr-gob-caj259-car005/manifest.json",
        customEnv
      );
      expect(defaultHostResult.valid).toBe(false);
    });

    it("falls back to default host when env var is not set", () => {
      const result = validateManifestUrl(sampleManifestUrl, {});
      expect(result.valid).toBe(true);
    });
  });

  describe("parseManifest", () => {
    beforeEach(() => {
      vi.restoreAllMocks();
    });

    it("extracts name from manifest.label.es[0]", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(sampleManifest), { status: 200 })
        )
      );

      const result = await parseManifest(sampleManifestUrl);
      expect(result.name).toBe("Carpeta 005, Caja 259");
    });

    it("extracts referenceCode from homepage URL", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(sampleManifest), { status: 200 })
        )
      );

      const result = await parseManifest(sampleManifestUrl);
      expect(result.referenceCode).toBe("co-ahr-gob-caj259-car005");
    });

    it("extracts page count, dimensions, and image URLs from canvases", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(sampleManifest), { status: 200 })
        )
      );

      const result = await parseManifest(sampleManifestUrl);
      expect(result.pageCount).toBe(3);
      expect(result.pages).toHaveLength(3);

      // First page
      expect(result.pages[0].position).toBe(1);
      expect(result.pages[0].width).toBe(3000);
      expect(result.pages[0].height).toBe(4000);
      expect(result.pages[0].imageUrl).toBe(
        "https://iiif.zasqua.org/tiles/co-ahr-gob-caj259-car005/page-001"
      );

      // Third page has different dimensions
      expect(result.pages[2].width).toBe(2900);
      expect(result.pages[2].height).toBe(4100);
    });

    it("falls back to label.none[0] when label.es is absent", async () => {
      const manifestNoEs = {
        ...sampleManifest,
        label: { none: ["Folder 005"] },
      };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(manifestNoEs), { status: 200 })
        )
      );

      const result = await parseManifest(sampleManifestUrl);
      expect(result.name).toBe("Folder 005");
    });

    it("falls back to label.en[0] when label.es and label.none are absent", async () => {
      const manifestEn = {
        ...sampleManifest,
        label: { en: ["English Title"] },
      };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(manifestEn), { status: 200 })
        )
      );

      const result = await parseManifest(sampleManifestUrl);
      expect(result.name).toBe("English Title");
    });

    it("throws on non-200 response", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("Not Found", { status: 404 }))
      );

      await expect(parseManifest(sampleManifestUrl)).rejects.toThrow(
        "manifest_fetch_failed",
      );
    });

    it("throws when homepage field is missing", async () => {
      const manifestNoHomepage = { ...sampleManifest };
      delete (manifestNoHomepage as any).homepage;

      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(manifestNoHomepage), { status: 200 })
        )
      );

      await expect(parseManifest(sampleManifestUrl)).rejects.toThrow(
        "manifest_ref_code",
      );
    });

    it("extracts canvas labels from none language", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(sampleManifest), { status: 200 })
        )
      );

      const result = await parseManifest(sampleManifestUrl);
      // First canvas has { none: ["1"] }
      expect(result.pages[0].label).toBe("1");
    });

    it("falls back to es language for canvas label when none is missing", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(sampleManifest), { status: 200 })
        )
      );

      const result = await parseManifest(sampleManifestUrl);
      // Second canvas has { es: ["f. 1r"] }
      expect(result.pages[1].label).toBe("f. 1r");
    });

    it("falls back to sequential number when canvas has no label", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(sampleManifest), { status: 200 })
        )
      );

      const result = await parseManifest(sampleManifestUrl);
      // Third canvas has no label at all, should fall back to "3" (index + 1)
      expect(result.pages[2].label).toBe("3");
    });

    it("stores the original manifest URL", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(sampleManifest), { status: 200 })
        )
      );

      const result = await parseManifest(sampleManifestUrl);
      expect(result.manifestUrl).toBe(sampleManifestUrl);
    });
  });

  describe("parsing a document without fetching it", () => {
    beforeEach(() => {
      vi.restoreAllMocks();
    });

    function expectToken(fn: () => unknown, token: string) {
      let caught: unknown;
      try {
        fn();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ManifestError);
      expect((caught as Error).message).toBe(token);
    }

    it("returns what parseManifest returns for the same document", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify(sampleManifest), { status: 200 })
        )
      );
      const fetched = await parseManifest(sampleManifestUrl);
      expect(parseManifestDocument(sampleManifest, sampleManifestUrl)).toEqual(fetched);
      expect(parseManifestPages(sampleManifest)).toEqual(fetched.pages);
    });

    it("reads the reference code from the Reference field Fisqua writes, when no homepage is on zasqua.org", () => {
      const { homepage: _h, ...noHomepage } = sampleManifest as Record<string, unknown>;
      const written = manifestMetadata({ referenceCode: "ab-c-001", dateExpression: "1701" } as ManifestDescription, { name: "Archive", city: null });
      const code = (over: Record<string, unknown>) => parseManifestDocument({ ...noHomepage, metadata: written, ...over }, sampleManifestUrl).referenceCode;
      expect(code({})).toBe("ab-c-001");
      expect(code({ homepage: [{ id: "https://archive.example/records/7" }] })).toBe("ab-c-001");
      expect(code({ homepage: [{ id: "https://zasqua.org/co-x-1/" }] })).toBe("co-x-1");
      for (const asWritten of ["CMD 1", "co-x-0?1#"]) {
        expect(code({ homepage: [{ id: `https://zasqua.org/${asWritten}/` }] })).toBe(asWritten);
      }
      expect(code({ homepage: [{ id: "https://archive.example/zasqua.org/co-x-1/" }] })).toBe("ab-c-001");
      expect(code({ homepage: [{ id: "https://notzasqua.org/co-x-1/" }] })).toBe("ab-c-001");
      const twoCodes = manifestMetadata({ referenceCode: "a|b" } as ManifestDescription, { name: "Archive", city: null });
      const field = (value: string) => ({ label: { en: ["Reference"] }, value: { es: [value] } });
      // A zasqua.org homepage names the record, whatever the metadata holds.
      expect(code({ homepage: [{ id: "https://zasqua.org/c/" }], metadata: [field("a"), field("b")] })).toBe("c");
      for (const metadata of [twoCodes, [field("a"), field("b")], [], "x", [null], [{ label: { en: ["Reference"] }, value: { es: [7] } }]]) {
        expectToken(() => code({ metadata }), "manifest_ref_code");
      }
    });

    it("throws manifest_ref_code for a missing homepage, a non-object or a non-string homepage id", () => {
      const { homepage: _h, ...noHomepage } = sampleManifest as Record<string, unknown>;
      expectToken(() => parseManifestDocument(noHomepage, sampleManifestUrl), "manifest_ref_code");
      expectToken(() => parseManifestDocument(null, sampleManifestUrl), "manifest_ref_code");
      expectToken(() => parseManifestDocument("manifest", sampleManifestUrl), "manifest_ref_code");
      expectToken(
        () => parseManifestDocument({ ...sampleManifest, homepage: [{ id: 42 }] }, sampleManifestUrl),
        "manifest_ref_code",
      );
    });

    it.each([
      ["an object", {}],
      ["a string", "x"],
      ["an array holding null", [null]],
      ["an array holding a number", [3]],
    ])("throws manifest_items when items is %s", (_label, items) => {
      const doc = { ...sampleManifest, items };
      expectToken(() => parseManifestPages(doc), "manifest_items");
      expectToken(() => parseManifestDocument(doc, sampleManifestUrl), "manifest_items");
    });
  });
});
