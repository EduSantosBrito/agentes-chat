import { expect, test } from "bun:test";
import { z } from "zod";
import { get, makeTeam, post, runtime, setup } from "./runtime";

setup();

test("a failed file sweep reports failure after processing all due reminders", async () => {
  const { base, cookie, generalChannelId: channelId } = await makeTeam();
  const profile = { name: "Notes", instructions: "Summarize", memory: "", provider: "manual" };
  const created = await post(`${base}/assistants`, profile, { cookie });
  const { agent } = z.object({ agent: z.object({ id: z.uuid() }) }).parse(await created.json());
  const prompts = ["Brief", "Agenda", "Budget"];
  for (const prompt of prompts) {
    const task = { agentId: agent.id, channelId, prompt, utcHour: 2 };
    expect((await post(`${base}/routines`, task, { cookie })).status).toBe(201);
  }
  const db = await runtime.getD1Database("DB");
  await db
    .prepare("UPDATE routines SET due=?")
    .bind(Date.now() - 1000)
    .run();
  await db.prepare("ALTER TABLE files RENAME TO inaccessible").run();
  const worker = await runtime.getWorker();
  expect((await worker.scheduled()).outcome).toBe("exception");
  const desk = await get(`${base}/assistants`, cookie);
  const { runs } = z.object({ runs: z.array(z.object({ prompt: z.string() })) }).parse(await desk.json());
  expect(runs.map((r) => r.prompt).sort()).toEqual(prompts.sort());
});
