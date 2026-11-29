/**
 * Tests — the payload layout registration names for a bag
 *
 * This suite pins how registration names a bag's payload layout from
 * the paths under `data/`. A captures bag may hold its masters directly
 * in `captures/` or grouped in folders beneath it (one per document, as
 * the AHJCI boxes are, or the calibration and replaced-shot folders the
 * intake writes); a by-pass bag holds every master under a `captura-K/`
 * or `sesion-K/` folder; a bag that mixes the two, or holds anything
 * outside `captures/`, is in no known layout.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { layoutOf } from "../../scripts/lib/preservation-cli/bag";

describe("layoutOf", () => {
  it("reads masters directly in captures/ as captures", () => {
    expect(layoutOf(["captures/IMG_001.tif", "captures/IMG_002.tif"])).toBe("captures");
  });

  it("reads masters grouped in document folders under captures/ as captures", () => {
    expect(layoutOf([
      "captures/EAP1477_MFC_B08_Doc01_civiles/EAP1477_MFC_B08_Doc01_civiles_IMG_001.tif",
      "captures/EAP1477_MFC_B08_Doc04_AsprillavsQuiñonez/EAP1477_MFC_B08_Doc04_IMG_001.tif",
    ])).toBe("captures");
  });

  it("reads the intake's calibration and replaced folders beside the masters as captures", () => {
    expect(layoutOf([
      "captures/0001.tif",
      "captures/calibration/card.tif",
      "captures/replaced/d-2/0001.tif",
    ])).toBe("captures");
  });

  it("reads every master under captura-K/ or sesion-K/ as captures-by-pass", () => {
    expect(layoutOf(["captures/captura-1/a.tif", "captures/sesion-2/b.tif"])).toBe("captures-by-pass");
  });

  it("refuses a bag that mixes pass folders with other files", () => {
    expect(layoutOf(["captures/captura-1/a.tif", "captures/b.tif"])).toBeNull();
    expect(layoutOf(["captures/captura-1/a.tif", "captures/Doc01/b.tif"])).toBeNull();
  });

  it("refuses files outside captures/ in a captures bag, and an empty payload", () => {
    expect(layoutOf(["captures/a.tif", "images/b.tif"])).toBeNull();
    expect(layoutOf([])).toBeNull();
  });

  it("keeps base-corrections as it was", () => {
    expect(layoutOf(["base/a.tif", "corrections/b.tif"])).toBe("base-corrections");
    expect(layoutOf(["corrections/b.tif"])).toBeNull();
  });
});
