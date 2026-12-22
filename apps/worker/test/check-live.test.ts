import { afterEach, beforeEach, expect, test } from "bun:test";
import { checkLive } from "../scripts/check-live";

const sourceUrl = `https://github.com/EduSantosBrito/agentes-chat/tree/${"a".repeat(40)}`;
const fast = { attempts: 3, delay: 1 };
let site: Record<string, () => Response>;
let server: ReturnType<typeof Bun.serve>;
let url: string;
let rounds: number;

beforeEach(() => {
  rounds = 0;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => site[new URL(request.url).pathname]?.() ?? new Response(null, { status: 404 }),
  });
  url = server.url.origin;
  site = {
    "/api/health": () => {
      rounds++;
      return Response.json({ status: "ok" });
    },
    "/api/instance": () => Response.json({ url, sourceUrl, signup: "invite", ownerClaim: true }),
    "/api/app/me": () => Response.json({ error: { code: "unauthorized", message: "Sign in" } }, { status: 401 }),
  };
});
afterEach(() => server.stop(true));

test("a live release passes in one round", async () => {
  await checkLive({ url, sourceUrl }, fast);
  expect(rounds).toBe(1);
});

test("the previous release may answer first, but not for longer than the allowed attempts", async () => {
  const live = site["/api/instance"];
  const previous = () => Response.json({ url, sourceUrl: `${sourceUrl.slice(0, -1)}b`, signup: "invite" });
  site["/api/instance"] = () => (rounds < 2 ? previous() : (live?.() ?? previous()));
  await checkLive({ url, sourceUrl }, { ...fast, attempts: 5 });

  rounds = 0;
  site["/api/instance"] = previous;
  await expect(checkLive({ url, sourceUrl }, fast)).rejects.toThrow("sourceUrl");
  expect(rounds).toBe(3);
});

const broken: [string, string, () => Response][] = [
  ["another origin", "/api/instance", () => Response.json({ url: "https://example.com", sourceUrl, signup: "invite" })],
  ["open sign-up", "/api/instance", () => Response.json({ url, sourceUrl, signup: "open" })],
  ["an unhealthy Worker", "/api/health", () => Response.json({ status: "down" })],
  ["a redirect", "/api/health", () => Response.redirect("/elsewhere", 302)],
  ["the web page in place of the API", "/api/health", () => new Response("<!doctype html>")],
  ["a profile without signing in", "/api/app/me", () => Response.json({ user: {} })],
  ["a 401 that is not the Worker's", "/api/app/me", () => new Response("Access denied", { status: 401 })],
];
test.each(broken)("%s fails the check", async (_name, path, answer) => {
  site[path] = answer;
  site["/elsewhere"] = () => Response.json({ status: "ok" });
  await expect(checkLive({ url, sourceUrl }, fast)).rejects.toThrow(path);
});

test("an unreachable site fails instead of waiting forever", async () => {
  await server.stop(true);
  await expect(checkLive({ url, sourceUrl }, fast)).rejects.toThrow("does not serve this release");
});
