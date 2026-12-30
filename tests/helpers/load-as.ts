/**
 * Test helper — load a page as a signed-in person
 *
 * `loadAs` loads a path on a workspace's host as the person would: with
 * a real session cookie, through the signed-in layout's middlewares
 * (`app/routes/_auth.tsx`: the auth middleware, which admits them by
 * home, grant or platform admin and reads their standing, then
 * `confineMemberAccess` and `confineVolunteer`), then the page's loader.
 * It answers 200 when the loader returns, else the status of the
 * `Response` thrown. The workspace home (`/`) is followed through its
 * redirects (to `/dashboard`, and from there to the page a Reader, a
 * member with no access or a volunteer is sent to); any other path's
 * redirect is its answer.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { createSessionStorage } from "../../app/sessions.server";

const SECRET = "test-session-secret";

type Loader = (args: any) => Promise<unknown>;

async function loaderFor(path: string): Promise<{ loader: Loader; params: Record<string, string> } | null> {
  const editor = /^\/projects\/([^/]+)\/describe\/([^/]+)$/.exec(path);
  if (editor) return { loader: (await import("../../app/routes/_auth.description.$projectId.$entryId")).loader, params: { projectId: editor[1], entryId: editor[2] } };
  const description = /^\/admin\/descriptions\/([^/]+)$/.exec(path);
  if (description) return { loader: (await import("../../app/routes/_auth.admin.descriptions.$id")).loader, params: { id: description[1] } };
  const entity = /^\/admin\/entities\/([^/]+)$/.exec(path);
  if (entity) return { loader: (await import("../../app/routes/_auth.admin.entities.$id")).loader, params: { id: entity[1] } };
  const place = /^\/admin\/places\/([^/]+)$/.exec(path);
  if (place) return { loader: (await import("../../app/routes/_auth.admin.places.$id")).loader, params: { id: place[1] } };
  if (path === "/mi-trabajo") return { loader: (await import("../../app/routes/_auth.mi-trabajo")).loader, params: {} };
  if (path === "/dashboard") return { loader: (await import("../../app/routes/_auth.dashboard")).loader, params: {} };
  if (path === "/records") return { loader: (await import("../../app/routes/_auth.records._index")).loader, params: {} };
  if (path === "/no-access") return { loader: (await import("../../app/routes/_auth.no-access")).loader, params: {} };
  return null;
}

/** Loads `path` on workspace `slug`'s host as `userId` (module header). */
export async function loadAs(userId: string, slug: string, path: string): Promise<number> {
  const { getSession, commitSession } = createSessionStorage(SECRET);
  const session = await getSession();
  session.set("userId", userId);
  const cookie = await commitSession(session);
  const layout = (await import("../../app/routes/_auth")).middleware as Array<(args: any, next: () => Promise<Response>) => Promise<unknown>>;
  const follow = path === "/";
  let current = path;
  for (let hop = 0; hop < 5; hop += 1) {
    const request = new Request(`https://${slug}.fisqua.test${current}`, { headers: { Cookie: cookie, Accept: "text/html" } });
    const context = new RouterContextProvider();
    (context as any).cloudflare = { env };
    try {
      if (current === "/") {
        await (await import("../../app/routes/_index")).loader({ request, context, params: {} } as any);
        return 200;
      }
      const page = await loaderFor(current);
      if (!page) throw new Error(`no loader for ${current}`);
      // As React Router runs them: a middleware that returns without
      // calling `next` has the rest of the chain run after it.
      const run = async (i: number): Promise<Response> => {
        if (i >= layout.length) {
          await page.loader({ request, context, params: page.params });
          return new Response(null);
        }
        let called = false;
        await layout[i]({ request, context, params: page.params }, () => {
          called = true;
          return run(i + 1);
        });
        if (!called) await run(i + 1);
        return new Response(null);
      };
      await run(0);
      return 200;
    } catch (e) {
      if (!(e instanceof Response)) throw e;
      const to = e.headers.get("Location");
      if (follow && e.status >= 300 && e.status < 400 && to) {
        current = new URL(to, request.url).pathname;
        continue;
      }
      return e.status;
    }
  }
  throw new Error(`too many redirects from ${path}`);
}

// @version v0.12.0
