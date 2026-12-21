import { expect, test } from "bun:test";
import { z } from "zod";
import { get, joinTeam, local, makeTeam, origin, post, setup } from "./runtime";

setup();

test("teammates cannot overwrite or remove newer edits through a stale document", async () => {
  const team = await makeTeam();
  const guest = await joinTeam(team, "lia@example.com");
  const collection = `${team.base}/documents`;
  const values = { title: "Agenda", body: "Today" };
  const created = await post(collection, values, { cookie: team.cookie });
  const { document } = z
    .object({ document: z.object({ id: z.uuid(), revision: z.number() }) })
    .parse(await created.json());
  const path = `${collection}/${document.id}`;
  expect((await get(collection, "")).status).toBe(401);
  const edit = (body: string, cookie: string) =>
    fetch(new URL(path, local), {
      method: "PUT",
      headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ ...values, body, revision: document.revision }),
    });
  const remove = (revision: number) =>
    fetch(new URL(`${path}?revision=${revision}`, local), {
      method: "DELETE",
      headers: { origin, cookie: team.cookie },
    });
  const correction = "x\u001f\u001f\u001f".repeat(1000);
  expect((await edit(correction, guest)).status).toBe(200);
  expect((await edit("Old draft", team.cookie)).status).toBe(409);
  expect((await remove(document.revision)).status).toBe(409);
  expect(await (await get(collection, team.cookie)).json()).toMatchObject({
    documents: [{ body: correction, revision: 2 }],
  });
  expect((await remove(2)).status).toBe(200);
  expect(await (await get(collection, guest)).json()).toEqual({ documents: [] });
});
