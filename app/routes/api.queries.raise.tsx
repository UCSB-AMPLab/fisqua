/**
 * Raise a query API
 *
 * This endpoint backs the "Raise a query" dialog. GET reads what the
 * dialog opens with, for a record (`type`, `id`) and a field (`field`):
 * the record's code, the field's label key and value, the area, the
 * projects the query can be filed into and, with `canvases=1`, the
 * canvases of the record's manifest for marking a box on an image. POST
 * files the query (JSON: the record, field, passage, the value read,
 * the kind, the boxes, the filer's reading, an optional recommendation
 * and the project) and answers `{ ok: true, taskId }`, or
 * `{ ok: false, reason, ... }` with the refusal, a changed value with
 * the field's current text among them.
 *
 * Both live in `app/lib/queries/raise.server.ts`. A volunteer reaches
 * this endpoint through the layout's gate and may raise a query only on
 * a record one of their tasks covers for work.
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/api.queries.raise";

export async function loader({ request, context }: Route.LoaderArgs) {
  const { loadRaise } = await import("../lib/queries/raise.server");
  return Response.json(await loadRaise(request, context as any));
}

export async function action({ request, context }: Route.ActionArgs) {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  const { raiseQuery } = await import("../lib/queries/raise.server");
  return raiseQuery(request, context as any);
}

// @version v0.12.0
