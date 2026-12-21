import { expect, test } from "bun:test";
import { z } from "zod";
import { get, joinTeam, local, makeTeam, post, runtime, setup } from "./runtime";

setup();

const send = (path: string, value: object) =>
  fetch(new URL(`/api/runner/${path}`, local), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
  });

test("only the requester can use a private agent and approve its draft for the selected channel", async () => {
  const team = await makeTeam();
  const { base, cookie, generalChannelId: channelId } = team;
  const guest = await joinTeam(team, "lia@example.com");
  const save = (path: string, value: object = {}) => post(base + path, value, { cookie });
  const read = async (path: string, as = cookie) => (await get(base + path, as)).json();
  const agents = "/assistants";
  const history = `/channels/${channelId}/messages`;
  const profile = { name: "Editor", instructions: "Edit notes", memory: "Use short sentences", provider: "ollama" };
  expect((await save(agents, { ...profile, provider: "unsupported" })).status).toBe(400);
  const created = await save(agents, profile);
  expect(created.status).toBe(201);
  const {
    agent: { id: agentId },
  } = z.object({ agent: z.object({ id: z.uuid() }) }).parse(await created.json());
  const task = { id: crypto.randomUUID(), channelId, agentId, prompt: "Check my spelling." };
  expect((await post(`${base}/runs`, task, { cookie: guest })).status).toBe(409);
  expect((await save("/runs", task)).status).toBe(201);
  expect((await save("/runs", task)).status).toBe(200);
  expect((await save("/runs", { ...task, prompt: "Another" })).status).toBe(409);
  const path = `/runs/${task.id}/`;
  expect((await post(`${base + path}handoff`, {}, { cookie: guest })).status).toBe(409);
  const code = async () => z.object({ code: z.string() }).parse(await (await save(`${path}handoff`)).json());
  const invalidated = await code();
  const active = await code();
  expect((await send("claim", invalidated)).status).toBe(401);
  expect((await post("/api/runner/claim", active, { cookie })).status).toBe(403);
  const claims = await Promise.all([send("claim", active), send("claim", active)]);
  expect(claims.map((r) => r.status).sort()).toEqual([200, 401]);
  const result = await claims.find((r) => r.ok)?.json();
  expect(result).toMatchObject({
    provider: "ollama",
    input: "Edit notes\n\nUse short sentences\n\nCheck my spelling.",
  });
  const { receipt } = z.object({ receipt: z.string() }).parse(result);
  const output = { text: "Looks good.", receipt };
  expect((await send("complete", output)).status).toBe(200);
  expect((await send("complete", output)).status).toBe(401);
  expect(await read(agents, guest)).toEqual({ agents: [], runs: [], routines: [] });
  expect(await read(agents)).toMatchObject({ runs: [{ status: "review", output: output.text }] });
  expect((await post(`${base + path}publish`, {}, { cookie: guest })).status).toBe(409);
  expect(await read(history, guest)).toEqual({ messages: [], hasMore: false });
  const posts = await Promise.all([save(`${path}publish`), save(`${path}publish`)]);
  expect(posts.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await read(history, guest)).toMatchObject({ messages: [{ text: output.text, agentName: "Editor" }] });

  const routine = await save("/routines", { agentId, channelId, utcHour: 4, prompt: "Daily summary" });
  expect(routine.status).toBe(201);
  const db = await runtime.getD1Database("DB");
  await db
    .prepare("UPDATE routines SET due=?")
    .bind(Date.now() - 1000)
    .run();
  const worker = await runtime.getWorker();
  await Promise.all([worker.scheduled(), worker.scheduled()]);
  const desk = await read(agents);
  expect(desk).toMatchObject({ runs: [{ prompt: "Daily summary", status: "pending" }, { status: "published" }] });
  const first = z.object({ runs: z.array(z.object({ id: z.string() })) }).parse(desk).runs[0];
  const pending = `/runs/${first?.id}/`;
  const stale = await (await save(`${pending}handoff`)).json();
  expect((await save(`${pending}cancel`)).status).toBe(200);
  expect((await send("claim", z.object({ code: z.string() }).parse(stale))).status).toBe(401);
  expect((await save(`${pending}publish`)).status).toBe(409);
  expect(await read(history)).toMatchObject({ messages: [{ text: output.text }] });
});
