import { createRequester, enc } from "@agenteschat/client";
import { teamKey } from "../api";

export const providers = ["manual", "codex", "claude", "ollama"] as const;
export type Agent = {
  id: string;
  name: string;
  instructions: string;
  memory: string;
  provider: (typeof providers)[number];
};
type Task = { agentId: string; channelId: string; prompt: string };
export type Routine = Task & { id: string; utcHour: number };
export type Run = Task & {
  id: string;
  agentName: string;
  provider: Agent["provider"];
  input: string;
  createdAt: string;
} & (
    | { status: "pending" | "running" | "cancelled"; output: null }
    | { status: "review" | "published"; output: string }
  );
export type DeskData = { agents: Agent[]; runs: Run[]; routines: Routine[] };
export type Handoff = { code: string; expiresAt: string };

const request = createRequester();
export const assistantsKey = (orgId: string) => [...teamKey(orgId), "assistants"];

export function assistantApi(orgId: string) {
  const root = `/api/app/organizations/${enc(orgId)}`;
  const profiles = `${root}/assistants`;
  const runs = `${root}/runs`;
  return {
    load: () => request<DeskData>(profiles),
    save: (id: string | undefined, json: Omit<Agent, "id">) =>
      request<{ agent: Agent }>(id ? `${profiles}/${enc(id)}` : profiles, { method: id ? "PUT" : "POST", json }),
    remove: (id: string) => request(`${profiles}/${enc(id)}`, { method: "DELETE" }),
    prepare: (json: Task & { id: string }) => request<{ run: Run }>(runs, { json }),
    handoff: async (id: string) => {
      const ticket = await request<Handoff>(`${runs}/${enc(id)}/handoff`, { json: {} });
      if (!/^[A-Za-z0-9_-]{43}$/.test(ticket.code) || !Number.isFinite(Date.parse(ticket.expiresAt)))
        throw new Error("Invalid runner handoff");
      return ticket;
    },
    result: (id: string, text: string) => request(`${runs}/${enc(id)}/result`, { json: { text } }),
    publish: (id: string) => request(`${runs}/${enc(id)}/publish`, { json: {} }),
    cancel: (id: string) => request(`${runs}/${enc(id)}/cancel`, { json: {} }),
    schedule: (json: Omit<Routine, "id">) => request(`${root}/routines`, { json }),
    unschedule: (id: string) => request(`${root}/routines/${enc(id)}`, { method: "DELETE" }),
  };
}
