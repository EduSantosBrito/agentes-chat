import { beforeAll, expect, test } from "bun:test";
import { z } from "zod";
import { get, joinTeam, local, makeTeam, origin, post, runtime, setup } from "./runtime";

setup();
let team: Awaited<ReturnType<typeof makeTeam>>;
let member: string;

beforeAll(async () => {
  team = await makeTeam();
  member = await joinTeam(team, "lia@example.com");
});

function upload(
  options: { id?: string; name?: string; body?: BodyInit; channelId?: string; headers?: Record<string, string> } = {},
) {
  const { id = crypto.randomUUID(), name = "notes.txt", body = "abc", channelId = team.generalChannelId } = options;
  const query = new URLSearchParams({ id, name });
  return fetch(new URL(`${team.base}/channels/${channelId}/files?${query}`, local), {
    method: "POST",
    headers: { origin, cookie: member, "content-type": "application/octet-stream", ...options.headers },
    body,
  });
}

const attachment = z.strictObject({ id: z.uuid(), name: z.string(), size: z.number() });
const result = z.strictObject({
  message: z.strictObject({
    id: z.uuid(),
    seq: z.number(),
    channelId: z.string(),
    userId: z.string(),
    text: z.literal(""),
    createdAt: z.string(),
    attachment,
  }),
});

test("concurrent retries publish one private attachment, shared in history and Drive without trusting its extension", async () => {
  const { cookie, base, generalChannelId } = team;
  const channel = await post(`${base}/channels`, { name: "docs" }, { cookie });
  const {
    channel: { id: channelId },
  } = z.object({ channel: z.object({ id: z.string() }) }).parse(await channel.json());
  const input = { id: crypto.randomUUID(), name: "Café '24.html", body: "<h1>Olá</h1>", channelId };
  const [a, b] = await Promise.all([upload(input), upload(input)]);
  expect([a.status, b.status].sort()).toEqual([200, 201]);
  const { message } = result.parse(await a.json());
  expect(await b.json()).toEqual({ message });
  expect(message).toMatchObject({ id: input.id, channelId, attachment: { name: input.name, size: 13 } });
  expect(await (await get("/api/app/me", member)).json()).toMatchObject({ user: { id: message.userId } });
  const chat = `${base}/channels/${channelId}/messages`;
  expect(await (await get(chat, cookie)).json()).toEqual({ messages: [message], hasMore: false });
  const { seq, createdAt, attachment: file } = message;
  expect(await (await get(`${base}/files?before=${seq + 1}`, cookie)).json()).toMatchObject({
    files: expect.arrayContaining([{ ...file, channelId, seq, createdAt }]),
  });
  for (const change of [
    { body: "<h1>Alá</h1>" },
    { name: "report.txt" },
    { headers: { cookie } },
    { channelId: generalChannelId },
  ]) {
    expect((await upload({ ...input, ...change })).status).toBe(409);
  }
  expect((await post(chat, { id: input.id, text: "changed" }, { cookie: member })).status).toBe(409);
  const path = `${base}/files/${file.id}`;
  expect((await get(path, "")).status).toBe(401);
  expect((await get(`/api/app/organizations/other/files/${file.id}`, member)).status).toBe(404);
  const download = await get(path, cookie);
  expect(download.status).toBe(200);
  expect(download.headers.get("content-type")).toBe("application/octet-stream");
  const disposition = download.headers.get("content-disposition");
  expect(disposition).toMatch(/^attachment;/);
  expect(disposition).toContain("filename*=UTF-8''Caf%C3%A9%20%2724.html");
  expect(download.headers.get("x-content-type-options")).toBe("nosniff");
  expect(download.headers.get("cache-control")).toBe("no-store");
  expect(await download.text()).toBe(input.body);
});

test("a competing upload cannot replace the winning bytes or reuse a text message ID", async () => {
  const id = crypto.randomUUID();
  const [a, b] = await Promise.all([upload({ id, body: "A" }), upload({ id, body: "B" })]);
  expect([a.status, b.status].sort()).toEqual([201, 409]);
  const { message } = result.parse(await (a.ok ? a : b).json());
  const download = await get(`${team.base}/files/${message.attachment.id}`, team.cookie);
  expect(await download.text()).toBe(a.ok ? "A" : "B");
  const text = { id: crypto.randomUUID(), text: "Note" };
  const chat = `${team.base}/channels/${team.generalChannelId}/messages`;
  expect((await post(chat, text, { cookie: member })).status).toBe(201);
  expect((await upload({ id: text.id })).status).toBe(409);
});

test("the file routes reject unauthenticated, cross-origin and invalid uploads before publishing", async () => {
  expect((await upload({ headers: { cookie: "" } })).status).toBe(401);
  expect((await upload({ headers: { origin: "https://elsewhere.example.com" } })).status).toBe(403);
  expect((await upload({ channelId: "missing" })).status).toBe(404);
  expect((await upload({ headers: { "content-type": "text/html" } })).status).toBe(415);
  for (const input of [{ id: "bad" }, { name: "../private" }, { name: "a\r\nb" }, { name: ".." }, { body: "" }]) {
    const response = await upload(input);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "file.invalid", message: expect.any(String) } });
  }
  expect((await get(`${team.base}/files`, "")).status).toBe(401);
  expect((await get(`${team.base}/files?before=-1`, member)).status).toBe(400);
});

test("a 10 MiB binary upload survives intact but a streamed extra byte is refused", async () => {
  const bytes = new Uint8Array(10 * 1024 * 1024);
  bytes[bytes.length - 1] = 255;
  const saved = await upload({ body: bytes });
  expect(saved.status).toBe(201);
  const { message } = result.parse(await saved.json());
  const download = await get(`${team.base}/files/${message.attachment.id}`, team.cookie);
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.enqueue(new Uint8Array([0]));
      controller.close();
    },
  });
  expect((await upload({ body: stream })).status).toBe(413);
});

test("Drive pages use the chat sequence across channels, newest first and without text messages", async () => {
  const { base, cookie, generalChannelId } = team;
  const created = await post(`${base}/channels`, { name: "plans" }, { cookie });
  const { channel } = z.object({ channel: z.object({ id: z.string() }) }).parse(await created.json());
  const files = [];
  for (let n = 0; n < 51; n++) {
    const channelId = n % 2 ? channel.id : generalChannelId;
    const response = await upload({ name: `plan-${n}.txt`, channelId });
    const { message } = result.parse(await response.json());
    files.unshift({ ...message.attachment, seq: message.seq, createdAt: message.createdAt, channelId });
  }
  await post(`${base}/channels/${channel.id}/messages`, { id: crypto.randomUUID(), text: "Done" }, { cookie });
  expect(await (await get(`${base}/files`, member)).json()).toEqual({ files: files.slice(0, 50), hasMore: true });
  const next = await get(`${base}/files?before=${files[49]?.seq}`, cookie);
  const page = z.object({ files: z.array(z.unknown()), hasMore: z.boolean() }).parse(await next.json());
  expect(page.files[0]).toEqual(files[50]);
  expect(page.hasMore).toBe(false);
}, 15000);

test("a database rollback after upload leaves no readable file; scheduled cleanup preserves the successful retry", async () => {
  const db = await runtime.getD1Database("DB");
  const bucket = await runtime.getR2Bucket("FILES");
  const input = { id: crypto.randomUUID(), name: "draft.txt" };
  await db
    .prepare("CREATE TRIGGER stop_post BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'offline'); END")
    .run();
  try {
    expect((await upload(input)).status).toBe(503);
  } finally {
    await db.prepare("DROP TRIGGER stop_post").run();
  }
  const pending = await db.prepare("SELECT id FROM files WHERE name = ?").bind(input.name).first<{ id: string }>();
  if (!pending) throw new Error("Missing failed upload");
  const key = `${team.organization.id}/${pending.id}`;
  expect(await bucket.head(key)).not.toBeNull();
  expect((await get(`${team.base}/files/${pending.id}`, member)).status).toBe(404);
  const saved = await upload(input);
  expect(saved.status).toBe(201);
  const { message } = result.parse(await saved.json());
  await db.prepare("UPDATE files SET expires_at = 0 WHERE id = ?").bind(pending.id).run();
  const worker = await runtime.getWorker();
  await worker.scheduled();
  expect(await bucket.head(key)).toBeNull();
  const path = `${team.base}/files/${message.attachment.id}`;
  expect(await (await get(path, member)).text()).toBe("abc");
  await bucket.delete(`${team.organization.id}/${message.attachment.id}`);
  const missing = await get(path, member);
  expect(missing.status).toBe(503);
  expect(await missing.json()).toMatchObject({ error: { code: "file.unavailable" } });
});

test("pending uploads count towards the 5 GiB team limit, but a committed retry costs no space", async () => {
  const input = { id: crypto.randomUUID(), body: new Uint8Array(10 * 1024 * 1024) };
  expect((await upload(input)).status).toBe(201);
  const db = await runtime.getD1Database("DB");
  await db
    .prepare(`WITH RECURSIVE pending(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM pending WHERE n < 512)
    INSERT INTO files (id, org_id, name, size, digest)
    SELECT 'pending-' || n, ?1, 'reserved', 10485760, zeroblob(32) FROM pending
    LIMIT (SELECT (5368709120 - SUM(size)) / 10485760 FROM files WHERE org_id = ?1)`)
    .bind(team.organization.id)
    .run();
  try {
    const full = await upload({ body: input.body });
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({ error: { code: "file.limit" } });
    expect((await upload(input)).status).toBe(200);
  } finally {
    await db.prepare("DELETE FROM files WHERE org_id = ? AND name = 'reserved'").bind(team.organization.id).run();
  }
});
