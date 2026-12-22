import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { teamKey } from "../api";
import { assistantApi, assistantsKey } from "./api";

export type View =
  | { kind: "inbox" | "profiles" | "routines" | "schedule" }
  | { kind: "profile"; id?: string }
  | { kind: "request"; agentId?: string }
  | { kind: "chat"; agentId: string }
  | { kind: "run"; id: string };

type Action = "save" | "delete" | "handoff" | "publish" | "cancel";
type Job = { action: Action; perform: () => Promise<View> | Promise<void> };

export function useDesk(orgId: string) {
  const cache = useQueryClient();
  const [view, setView] = useState<View>({ kind: "inbox" });
  const busy = useRef(false);
  const change = useMutation({
    meta: { silent: true },
    gcTime: 0,
    networkMode: "always",
    retry: false,
    mutationFn: async ({ perform }: Job) => perform(),
    onSettled: async (target, _error, { action }) => {
      const queryKey = action === "publish" ? teamKey(orgId) : assistantsKey(orgId);
      await cache.invalidateQueries({ queryKey });
      if (target) setView(target);
      busy.current = false;
    },
  });
  return {
    view,
    api: assistantApi(orgId),
    pending: change.isPending ? change.variables.action : null,
    error: change.error,
    go(next: View) {
      if (busy.current) return;
      change.reset();
      setView(next);
    },
    submit(action: Action, perform: Job["perform"]) {
      if (busy.current) return;
      busy.current = true;
      change.mutate({ action, perform });
    },
  };
}

export type Desk = ReturnType<typeof useDesk>;
