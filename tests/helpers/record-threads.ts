/**
 * Test helper — comment threads on records
 *
 * This module deals with the rows the thread suites share. `seedThread`
 * writes one comment on a record straight to `comments`, a first one
 * unless it is given a parent, with values a suite overrides by column.
 * `shareFederation` puts the second test workspace in the default one's
 * federation until the test ends, so that the two share the entities
 * and places no workspace owns.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { onTestFinished } from "vitest";
import { env } from "cloudflare:test";
import type { HistoryRecordType } from "../../app/lib/record-history";
import { makeTenantContext } from "./context";
import { DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "./db";
import { insertRow } from "./media-pipeline";

export async function seedThread(recordType: HistoryRecordType, recordId: string, authorId: string, over: Record<string, unknown> = {}): Promise<string> {
  const id = (over.id as string) ?? crypto.randomUUID();
  await insertRow("comments", {
    tenant_id: DEFAULT_TEST_TENANT_ID, [`${recordType}_id`]: recordId, author_id: authorId, text: "A test comment", created_at: 1, updated_at: 1, ...over, id,
  });
  return id;
}

export async function shareFederation(): Promise<void> {
  const row = await env.DB.prepare("SELECT federation_id FROM tenants WHERE id = ?").bind(SECOND_TEST_TENANT_ID).first<{ federation_id: string }>();
  await env.DB.prepare("UPDATE tenants SET federation_id = ? WHERE id = ?").bind(makeTenantContext().federationId, SECOND_TEST_TENANT_ID).run();
  onTestFinished(async () => void (await env.DB.prepare("UPDATE tenants SET federation_id = ? WHERE id = ?").bind(row!.federation_id, SECOND_TEST_TENANT_ID).run()));
}

// @version v0.12.0
