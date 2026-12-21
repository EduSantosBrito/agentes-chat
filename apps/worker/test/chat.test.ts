import { expect, test } from "bun:test";
import { z } from "zod";
import { get, joinTeam, makeTeam, post, setup } from "./runtime";

setup();

test("members share channels and ordered history without duplicating a retried send", async () => {
  const team = await makeTeam();
  const { base, cookie, generalChannelId } = team;
  const guest = await joinTeam(team, "lia@example.com");
  const path = `${base}/channels`;
  const create = (name: string) => post(path, { name }, { cookie: guest });
  expect((await create("bad name")).status).toBe(400);
  const created = await create(" Café ");
  expect(created.status).toBe(201);
  const { channel } = z.object({ channel: z.object({ id: z.string() }) }).parse(await created.json());
  expect((await create("café")).status).toBe(409);
  expect(await (await get(path, cookie)).json()).toEqual({
    channels: [
      { id: generalChannelId, name: "general" },
      { id: channel.id, name: "café" },
    ],
  });

  const chat = `${path}/${channel.id}/messages`;
  const first = { id: crypto.randomUUID(), text: "Oi" };
  const submit = () => post(chat, first, { cookie: guest });
  expect((await get(chat, "")).status).toBe(401);
  expect((await post(`${path}/missing/messages`, first, { cookie })).status).toBe(404);
  expect((await get(`/api/app/organizations/other/channels/${channel.id}/messages`, guest)).status).toBe(404);
  expect((await post(chat, { ...first, text: "   " }, { cookie })).status).toBe(400);
  const sent = await Promise.all([submit(), submit()]);
  expect(sent.map((r) => r.status).sort()).toEqual([200, 201]);
  const saved = await sent[0].json();
  expect(await sent[1].json()).toEqual(saved);
  expect((await post(chat, first, { cookie })).status).toBe(409);
  expect((await post(chat, { ...first, text: "changed" }, { cookie: guest })).status).toBe(409);
  const { message } = z
    .object({ message: z.object({ userId: z.string(), id: z.string(), text: z.string() }) })
    .parse(saved);
  expect(await (await get("/api/app/me", guest)).json()).toMatchObject({ user: { id: message.userId } });

  for (let n = 1; n <= 50; n++) {
    const response = await post(chat, { id: crypto.randomUUID(), text: String(n) }, { cookie });
    if (!response.ok) throw new Error(`Send failed (${response.status})`);
    await response.body?.cancel();
  }
  const page = z
    .object({ messages: z.array(z.object({ seq: z.number(), text: z.string() })), hasMore: z.boolean() })
    .parse(await (await get(chat, guest)).json());
  expect(page.hasMore).toBe(true);
  expect(page.messages.map((m) => m.text)).toEqual(Array.from({ length: 50 }, (_, i) => String(i + 1)));
  expect(await (await get(`${chat}?before=${page.messages[0]?.seq}`, cookie)).json()).toMatchObject({
    messages: [first],
    hasMore: false,
  });
  expect((await get(`${chat}?before=abc`, cookie)).status).toBe(400);
  expect(await (await get(`${path}/${generalChannelId}/messages`, cookie)).json()).toEqual({
    messages: [],
    hasMore: false,
  });
}, 15000);
