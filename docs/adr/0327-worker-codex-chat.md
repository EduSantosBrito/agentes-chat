---
metadata:
  adapted-from: "Human requirements for agent chat on the private Worker, and Boat's public guides on AI credentials, environment access, API keys, and network policy, read on 2026-12-22"
---

# 0327. Answer in the team chat with Codex on the owner's Boat account

- Status: Accepted for the Worker target, off without a key
- Date: 2026-12-22
- Amends: [ADR 0325](0325-worker-private-execution.md), and the Boat section of
  [ADR 0326](0326-worker-release-from-github-actions.md)

## Context

ADR 0325 kept every model outside the Worker. A person copied a prompt to their own AI app, or ran a local model, and
reviewed the reply before it reached a channel. The owner wants to talk to agents in the web app instead: private chat with
follow-ups, mentions in channels, replies that appear on their own, and an agent that knows the recent conversation.

The owner already has a Boat service key, an environment, and a profile with their ChatGPT sign-in. That subscription must not
be shared, and the Worker must not hold a ChatGPT token. Boat can run Codex in a temporary VM and keep the real sign-in on its
side of a proxy.

## Decision

**Only the workspace owner starts a run, on their own account.** The server checks the role from the session. Other members
read the replies and send ordinary messages, and a mention from them starts nothing. No member can spend the owner's quota.

**One optional secret is the switch.** Production reads the existing `BOAT_API_KEY`. No key, or an empty one, means that chat is
off. The environment and profile IDs are typed constants in `codex-config.ts`, because they are not secrets and a change to
them deserves a review. Local development never offers chat.

**Chat and remote tasks exclude each other.** Both use the same key. The released workflow sets `BOAT_ENABLED=false`, which
keeps remote tasks off. Setting it to `true` turns chat off.

**The VM gets placeholders, not credentials, and no internet.** The environment is *safe for third parties* with
`proxyAiCredentials` on. It has no repository or secret. Its network policy denies outbound traffic and lets only Boat connect.
Boat's proxy still works under that policy. The Worker checks the environment before it creates a VM, and checks the VM before
it sends the prompt. If any check fails, the request fails. The Worker never retries with real credentials or an open network.

**Every run starts from a confirmed message.** A private message or a mention at the start of a channel message starts one.
Ordinary messages, files, routines, and agent replies never do. *Following* a channel is off by default. It adds recent
messages to the next mention, labeled by role and number instead of display names. It does not make the agent speak on its own.

**A channel's agent is a published copy.** The link stores the agent's name and instructions, without memory or private turns.
Each change makes a new link ID, and a request names the ID it was confirmed for. Context starts at the link, so older messages
stay out.

**Replies in channels skip the review.** This changes ADR 0325 for this path only. The reply carries the agent's name and the
person who asked. Manual requests and the local runner still need approval.

**One database step reserves the work.** It saves the message and the request together under an ID from the client, so
a retry cannot start a second VM. The owner has one active request and 30 per UTC day. The Worker gives up after 100 seconds and
deletes the VM. It frees the slot only after it can confirm the deletion. The 120-second auto-stop is a fallback, not a hard
limit, because Boat extends it while a prompt runs.

## Alternatives

- **Connect each member's own account.** Everyone could ask, but each person would need a Boat plan, a key, and a setup, and the
  Worker would hold keys to several people's money.
- **Let members use the owner's connection.** This shares one person's subscription and hides who spends it.
- **Add a separate on/off flag.** The key already says whether chat can work, and a second switch can disagree with it.
- **Require a new restricted key.** This is safer, but it blocks the owner on work that they did not ask for. The guide
  recommends it instead.
- **Give the VM the real sign-in, or leave its network open.** This works on cheaper Boat plans. A command in the VM could then copy
  the sign-in or send teammates' text anywhere.
- **Keep one VM per conversation.** Follow-ups would start faster. Idle VMs cost money and keep private text longer, so each
  request carries its recent turns instead.

## Consequences

The proxy and network controls each need Boat's $500 plan, or an account that kept that feature. This price can rule the option out.

**The existing key can be unrestricted.** Whoever obtains it, or can change what the production release runs, can then act on the
owner's whole Boat account. The Worker's fixed calls do not reduce that. A restricted key would.

Syncing the key is enough to turn chat on at the next release, so nobody should sync it before they want chat.
Without the key, the Worker cannot delete a VM. Remove or replace it only when no request is pending.

Codex keeps its own tools inside the VM, so text from a teammate can influence what it runs when following is on. The closed
network limits the damage. Boat and the model provider receive the prompts. A slow start leaves less time for the answer, and
some requests will fail at the limit.

Tests use a simulated Boat. Boat's docs leave some responses open, so a real account may fail these strict checks. See the
[setup guide and first test](../../apps/worker/CODEX.md#run-the-first-test).
