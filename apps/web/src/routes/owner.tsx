import { meQuery } from "@agenteschat/client";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { takeFragmentParam } from "@/lib/fragment";
import { OwnerPage } from "@/pages/OwnerPage";

/** The installer's owner link (ADR 0060 §6) or a private team invitation. */
export const Route = createFileRoute("/owner")({
  beforeLoad: async ({ context }) => {
    if (await context.queryClient.ensureQueryData(meQuery(context.api))) throw redirect({ to: "/" });
  },
  component: function Owner() {
    // Once per visit: the fragment leaves the address as it is read.
    const [link] = useState(() => {
      const invited = new URLSearchParams(window.location.hash.slice(1)).has("invite");
      return { invited, claim: takeFragmentParam(invited ? "invite" : "claim") };
    });
    return <OwnerPage {...link} />;
  },
});
