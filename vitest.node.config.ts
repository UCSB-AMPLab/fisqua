/**
 * Vitest Configuration — Node Pool for Tests Incompatible with the Workers Pool
 *
 * This config routes to Vitest's standard Node pool the tests that
 * cannot run under the Workers pool, because they depend on Node-only
 * APIs that the miniflare sandbox doesn't expose. These suites currently
 * live here:
 *
 *   - `tests/schema/migrations.test.ts` — replays every migration file
 *     against an in-memory `better-sqlite3` database. The Workers pool
 *     only exposes D1 through its own binding, which doesn't accept
 *     raw SQLite files.
 *
 *   - `tests/export/ead/schema-*.test.ts`, `tests/export/ead/dacs-*.test.ts`,
 *     and `tests/export/dc/**` — exercise `xmllint-wasm` for RelaxNG
 *     validation of emitted EAD3 and Dublin Core documents. `xmllint-wasm`
 *     calls `node:fs` to load its own WASM blob, and the test fixtures
 *     themselves (`tests/fixtures/ead3/ead3.rng`) are read via
 *     `fs/promises` — neither of those work inside the Workers pool sandbox.
 *
 *   - `tests/media-pipeline-node/**` — checks that the media pipeline's
 *     run-spec JSON Schema and its runtime validator agree. A JSON
 *     Schema engine compiles validators with `new Function`, which the
 *     Workers runtime forbids.
 *
 *   - `tests/lib/task-policy.test.ts` — the task envelope's pure rules,
 *     which read no database and so need no Workers runtime.
 *
 *   - `tests/mounted/**` — pages mounted with React DOM in a LinkeDOM
 *     document, to pin what happens across re-renders (fresh loader data,
 *     results arriving out of order), which a static render cannot show.
 *     They resolve the app's `~/` imports through the alias below.
 *
 * Tests not matching these globs belong with the main `vitest.config.ts`
 * (Workers pool). The corresponding entries in `vitest.config.ts`'s
 * `exclude` list keep the Workers pool from also picking these up.
 *
 * @version v0.12.0
 */

import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: {
      "~": fileURLToPath(new URL("./app", import.meta.url)),
    },
  },
  test: {
    // The development machine is shared; cap the worker pool.
    maxWorkers: 2,
    // As in vitest.config.ts: a slow runner takes several times as long, and
    // some tests here build a database from every migration.
    testTimeout: 60000,
    hookTimeout: 60000,
    include: [
      "tests/schema/migrations.test.ts",
      "tests/export/ead/schema-*.test.ts",
      "tests/export/ead/dacs-*.test.ts",
      "tests/export/dc/**/*.test.ts",
      // AST-based i18n guards: the `typescript` package needs the Node
      // system layer the Workers pool doesn't expose.
      "tests/i18n-coverage.test.ts",
      "tests/i18n-keys.test.ts",
      // Media pipeline checks that need a JSON Schema engine, which
      // compiles validators with `new Function` and cannot run in the
      // Workers pool.
      "tests/media-pipeline-node/**/*.test.ts",
      // The task envelope's pure rules: no database.
      "tests/lib/task-policy.test.ts",
      // Pages mounted in a LinkeDOM document.
      "tests/mounted/**/*.test.tsx",
    ],
  },
});
