---
metadata:
  adapted-from: "Private workspace requirements and Boat's public guides on AI credentials, environment access, API keys and scopes, network policy, and pricing, read on 2026-12-22"
---

# Connect Codex to the team chat

With this option on, the workspace owner chats with their agents in the web app and can mention a channel's agent.
Codex answers from a temporary [Boat](https://docs.boat.dev/integrated-agents) VM, on the **owner's own Boat and ChatGPT accounts**.
Only the owner can start a reply. Other members read the replies and send ordinary messages.
Never share this subscription or add a teammate's sign-in to it.

`BOAT_API_KEY` turns the option on. Without the key, or with an empty one, chat is off. Local development never offers it.
[Remote tasks](BOAT.md) use the same key but never run at the same time: `BOAT_ENABLED=true` turns chat off.
[ADR 0327](../../docs/adr/0327-worker-codex-chat.md) explains the design.

## Check the Boat account

[codex-config.ts](src/codex-config.ts) pins the owner's existing Boat environment and credential profile by ID. The IDs are not
secrets, so they need no variable. To use another environment or profile, change the IDs there in a pull request.

The Worker refuses to start a VM unless the pinned environment meets every rule in this table:

| Setting | Required value |
| --- | --- |
| Safe for third parties | On. It withholds the account's secrets, repositories, and logins |
| Proxy AI credentials | On. The VM gets placeholder AI keys, never the real sign-in |
| Credential profile | The pinned profile |
| Variables, secret files, and repositories | None |
| Network | Outbound `deny`, inbound `boat-only`, and no allowed address |

The Worker cannot check these points, so the owner does:

- **Plan.** Run `boat limits --all`. The AI credentials proxy and network controls must both be `included` or `kept`. Each needs the
  [$500 per month plan or higher](https://docs.boat.dev/pricing#what-each-plan-unlocks), unless the account kept it from before
  December 2026. If either is missing, chat cannot work.
- **Profile.** It holds only the owner's ChatGPT sign-in, and above all no OpenAI API key. Codex could use that key and bill it.
  No ChatGPT token ever goes to agentes.chat, Infisical, or GitHub.
- **Billing.** The active wallet in Boat is the one that should pay for the VMs. The owner's OpenAI plan must allow this use.

## Know what the key can do

You can reuse the existing service key. If it is unrestricted, it gives access to far more than this chat needs.
The Worker calls only fixed Boat addresses, but **anyone who obtains the key can act on the whole Boat account**.
That includes anyone who can change what the production release runs.

We recommend a [restricted key](https://docs.boat.dev/api-keys/scopes), but chat does not require one. Limit it to the pinned
environment, set an expiry date, and select only `sandbox.create`, `sandbox.read`, `sandbox.delete-own`, `agent.prompt`, and
`environment.read`. A key with these limits cannot run remote tasks. No one has confirmed that these actions are enough.

To turn chat on, [sync the key to production and deploy](DEPLOY.md#turn-on-codex-chat).

## Use it

- **Private chat.** Open one of your agents, confirm the use of your Boat account, and send a message. Codex gets the
  agent's instructions and memory, your message, and up to eight earlier exchanges with that agent.
- **Channel agent.** Link one of your agents to a channel and choose its `@handle`. The link stores a copy of the agent's name
  and instructions, without its memory or private chats. To publish later edits, link it again.
- **Mention.** Start a channel message with the handle, such as `@ana summarize this`, and confirm. Everyone in the channel
  sees the reply, without a review step. The same text from another member is an ordinary message and starts nothing.
- **Follow the conversation.** This is off unless you turn it on for a channel. When it is on, your mention also sends up to
  12 recent text messages, all written after the link was made. **They include your teammates' messages**, so tell the team first.
  Each one is labeled `user`, `teammate 1`, or `agent`, without a display name. Names that people type are still sent.
  When it is off, Codex gets only the mention.

The agent never answers a message that does not mention it, and its replies never start another one.
You can have one request active at a time and 30 per UTC day. A request fails if no answer arrives within 100 seconds,
and the VM's start counts toward that time. The Worker starts neither a VM nor a prompt in the last 15 seconds.

## Run the first test

The Worker waits up to 20 seconds for Boat to enforce the VM's network policy. A VM starting does not prove that
Codex received a prompt, and a missing receipt does not prove that it didn't.

The full test starts three VMs and uses the owner's ChatGPT limits.
If a step fails, stop and [read the log](#find-out-why-a-request-failed) before you send another request.

1. Open **My agents** and create an agent with the instruction `Answer in one short sentence.`
2. Select **Chat**, then **Allow and start chat**. Send `Pick a color.` and wait for the reply.
3. Send `Which color did you pick?` The reply names the same color.
4. In a test channel, open **Channel agent**. Choose the agent, turn on **Follow the conversation**, and save.
5. Post `The test word is maple.` Then send `@HANDLE what is the test word?` with the agent's handle, and select **Allow and send**.
   The reply appears in the channel and says `maple`.
6. As another member, open the channel and read the reply. Send a message with the same handle. It posts, and no reply starts.
7. In Boat, confirm that no VM from this test remains.

## Find out why a request failed

Find `agent_chat.failed` in the Worker's logs in Cloudflare and read its `reason`. For `start`, `stage` names the failed step:

| `stage` | What to check | Prompt sent? |
| --- | --- | --- |
| `environment` | The pinned environment against [the required settings](#check-the-boat-account), and the key's access to it | No |
| `creation` | The key, the plan, and the wallet. A VM may still exist | No |
| `sandbox` | Whether the VM got ready, and the settings named in `fields` | No |
| `network` | Whether Boat enforced the closed policy in time, and the settings named in `fields` | No |
| `revalidation` | Whether the owner still has access, the agent or link still exists, and enough time remains | No |
| `prompt` | Boat's reply to the prompt | **Possibly** |

`cause` tells what went wrong in that step:

- **`status`.** Boat did not return a success status. `httpStatus` has the code.
- **`timeout` or `unreachable`.** Boat did not answer in time, or the connection failed.
- **`unreadable` or `invalid`.** The Worker could not read the reply, or a value in it was missing or not allowed.
- **`unconfirmed`.** The VM or its network policy was still not ready when the wait ended.
- **`withdrawn` or `late`.** The owner, agent or link no longer qualified, or the request had 15 seconds or less left.
- **`internal`.** The Worker or its database failed, not Boat. `stage` can be missing.

`fields` lists the names of the settings or reply fields that failed, and `other` stands for a name that the Worker does not know.
The log never contains their values, the prompt, or Boat's own words.

**At `prompt`, or when `reason` is `interrupted`, the prompt may already be running and can use the owner's limits.** The Worker has
no receipt, so it cannot read the answer. It never sends the prompt again, and it deletes the VM.

Boat's public docs do not settle these points:

- **`sandbox.holdsCreatorLogins` in `fields`.** The Worker requires `false`. Boat does not say what a VM with proxied sign-ins
  reports.
- **Reason `read`.** Boat does not say which key action allows reading a prompt's status and events. A restricted key may lack one.
- **Reason `timeout`.** No answer arrived in time. The Worker turns monitoring off. Boat does not say whether the
  agent's reply still appears in the events.

Do not fix a failure with an open network or real credentials in the VM. If you cannot correct the setting that the log names,
[turn chat off](DEPLOY.md#turn-on-codex-chat) and report the reason, stage, cause, and fields.

## Know what remains at risk

- **Cost.** Boat bills VM time, and Codex uses the owner's ChatGPT limits. Members cannot cause either charge. The Worker does not
  cap tokens, and [Boat has no automatic AI spend cap](https://docs.boat.dev/ai-credentials#cap-ai-spend).
- **VM time.** The 120-second auto-stop is not a hard limit. [Boat moves it later while a prompt
  runs](https://docs.boat.dev/long-running-tasks/auto-stop). The Worker deletes the VM after the answer, or when the 100 seconds
  end. If Boat does not accept the deletion, the VM can run and cost money for longer.
- **Tools.** The app gives Codex no tools, but Codex is a coding agent with its own shell in the VM. A teammate's message that
  *following* includes can persuade it to run commands or repeat text. Read its answers as untrusted text.
- **Network.** The Worker checks the policy on the environment, then on each VM before it sends the prompt. If the policy is open
  or stays unconfirmed, the Worker sends nothing. The policy does not cover tools that run at the model provider.
- **Privacy.** Boat and OpenAI receive the prompt. The workspace database and its backups keep the text. Do not send secrets.

## Recover from a problem

- **A request failed.** [Find the reason](#find-out-why-a-request-failed) before you ask again, because a new request starts another
  VM and can cost again. Confirm in Boat that the failed request's VM is gone. If the log shows no wrong setting, check the
  ChatGPT sign-in in the Boat profile, the plan, the wallet, and the key's expiry date.
- **You stay busy.** The Worker holds the slot until Boat confirms that the VM is gone, and the five-minute trigger
  retries the cleanup. If the slot stays busy, delete the VM in Boat. A later retry then frees it.
- **You replace the key.** Wait until no request is pending and no VM remains, because a restricted key can delete only the VMs that it
  created. Change the value in Infisical, wait for the sync, deploy, and revoke the old key.
- **The key leaked.** Revoke it in Boat at once and delete any remaining VM there by hand. If the key was unrestricted, also check
  the account for other keys and VMs that you did not create. Then replace the key as above.
