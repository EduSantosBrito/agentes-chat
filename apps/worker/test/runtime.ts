import { afterAll, beforeAll } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { Miniflare } from "miniflare";
import { z } from "zod";

export const origin = "https://chat.example.com";
const token = randomBytes(32).toString("base64url");
export const password = randomBytes(18).toString("base64url");
export const login = { email: "nilo@example.com", password };
export const owner = { ...login, name: "Nilo", token };
export let runtime: Miniflare;
export let local: URL;
/** Everything the Worker wrote to its log, as the runtime prints it. */
export const logs: string[] = [];

export async function migrate(from: number, through = Infinity) {
  const db = await runtime.getD1Database("DB");
  const dir = `${import.meta.dir}/../migrations`;
  const files = Array.from(new Bun.Glob("*.sql").scanSync(dir)).sort();
  for (const file of files) {
    const version = Number.parseInt(file, 10);
    if (version < from || version > through) continue;
    const sql = await Bun.file(`${dir}/${file}`).text();
    await db.exec(sql.replaceAll("\n", " ").replaceAll(";", ";\n"));
  }
}

export function setup(
  through?: number,
  boat?: {
    key?: string;
    enabled: boolean;
    network?: "standard" | "deny";
    outbound: (request: import("miniflare").Request) => Promise<import("miniflare").Response>;
  },
  ownerEmail = login.email,
) {
  beforeAll(async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/../src/index.ts`],
      target: "browser",
      conditions: ["workerd"],
      external: ["node:*", "cloudflare:workers"],
    });
    const entry = bundle.outputs[0];
    if (!bundle.success || !entry) throw new AggregateError(bundle.logs);
    runtime = new Miniflare({
      cf: false,
      handleStructuredLogs: ({ message }) => {
        logs.push(message);
        process.stderr.write(`${message}\n`);
      },
      workers: [
        {
          dev: boat ? { outboundService: { type: "fetcher", handler: boat.outbound } } : {},
          config: {
            name: "chat",
            compatibilityDate: "2026-10-01",
            compatibilityFlags: ["nodejs_compat"],
            exports: { TeamLive: { type: "durable-object", storage: "sqlite" } },
            manifest: {
              mainModule: "index.mjs",
              modules: { "index.mjs": { type: "esm", contents: await entry.text() } },
            },
            env: {
              LIVE: { type: "durable-object", worker: "chat", exportName: "TeamLive" },
              DB: { type: "d1", id: "test" },
              FILES: { type: "r2", name: "test" },
              SOURCE_URL: { type: "text", value: "https://example.com/source" },
              BOAT_ENABLED: { type: "text", value: boat?.enabled ? "true" : "false" },
              BOAT_NETWORK: { type: "text", value: boat?.network ?? "deny" },
              ...(boat?.key !== undefined ? { BOAT_API_KEY: { type: "text" as const, value: boat.key } } : {}),
              PUBLIC_URL: { type: "text", value: origin },
              OWNER_EMAIL: { type: "text", value: ownerEmail },
              AGENTES_SECRET: { type: "text", value: randomBytes(48).toString("hex") },
              OWNER_CLAIM_SHA256: { type: "text", value: createHash("sha256").update(token).digest("hex") },
            },
          },
        },
      ],
    });
    local = await runtime.ready;
    await migrate(1, through);
  });

  afterAll(async () => {
    await runtime?.dispose();
  });
}

export function post(path: string, body: object, headers: Record<string, string> = {}) {
  return fetch(new URL(path, local), {
    method: "POST",
    headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

export function session(response: Response) {
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error(`Missing session cookie (${response.status})`);
  return cookie;
}

export function get(path: string, cookie: string) {
  return fetch(new URL(path, local), { headers: { cookie } });
}

export async function makeTeam() {
  const cookie = session(await post("/api/auth/owner-claim", owner));
  const result = await post("/api/app/organizations", { name: "Team" }, { cookie });
  const { organization, generalChannelId } = z
    .object({ organization: z.object({ id: z.string() }), generalChannelId: z.string() })
    .parse(await result.json());
  return { cookie, organization, generalChannelId, base: `/api/app/organizations/${organization.id}` };
}

export async function inviteToken(response: Response) {
  const { url } = z.object({ url: z.url() }).parse(await response.json());
  const key = new URLSearchParams(new URL(url).hash.slice(1)).get("invite");
  if (!key) throw new Error("Missing invite link");
  return key;
}

export async function joinTeam(team: Awaited<ReturnType<typeof makeTeam>>, email: string) {
  const token = await inviteToken(await post(`${team.base}/invitations`, { email }, { cookie: team.cookie }));
  return session(await post("/api/auth/invite-claim", { name: "Lia", email, password, token }));
}

export async function expireInvitations() {
  const db = await runtime.getD1Database("DB");
  await db.prepare("UPDATE invitations SET expires_at = unixepoch() - 1").run();
}
