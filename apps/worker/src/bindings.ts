import type { User } from "@agenteschat/client";
import type { WorkerEnv } from "../alchemy.run";
import type { Workspace } from "./workspace";

export type Bindings = { Bindings: WorkerEnv; Variables: { user: User; workspace: Workspace } };
