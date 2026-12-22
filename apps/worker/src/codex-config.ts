import type { WorkerEnv } from "../alchemy.run";
import type { Connection } from "./codex-boat";

/**
 * The deployment's own Boat environment and its Codex profile. Neither is a secret. Only ids are pinned: Boat also
 * accepts names, such as "base" and "default", which can later point to another account.
 */
export const codexPins = {
  environment: "e0f87725-0148-436a-97b6-0a14e58d168c",
  profile: "cd76a69f-d95c-4a7d-a5f3-59c976b8e864",
} as const satisfies Omit<Connection, "key">;

type Setting = Pick<WorkerEnv, "BOAT_ENABLED"> & { BOAT_API_KEY?: string };

/** The deployment's connection, or undefined while chat is off. One Boat key serves either chat or command jobs. */
export function chatConnection({ BOAT_ENABLED, BOAT_API_KEY }: Setting): Connection | undefined {
  const key = BOAT_API_KEY?.trim();
  return BOAT_ENABLED === "false" && key ? { key, ...codexPins } : undefined;
}

/** The connection this person may start Codex with. It is the owner's subscription, so nobody else gets one. */
export function connectionFor(env: Setting, role: "owner" | "member"): Connection | undefined {
  return role === "owner" ? chatConnection(env) : undefined;
}
