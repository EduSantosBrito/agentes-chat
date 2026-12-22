# Private drafts, local execution, shared files and optional disposable machines

Status: accepted. Extends [0324](0324-worker-team-chat.md) for the Worker target only.
[0327](0327-worker-codex-chat.md) adds an optional chat path with its own rules.

## Context

A three-person workspace needs shared files and notes without an always-on server. Each person
controls their own model subscription. A team member must not be able to run tools with another
member's credentials or publish an unreviewed answer on their behalf.

## Decision

Use native R2 and D1 bindings. Reserve a file's size and random object key before writing to the
private bucket. A database batch links a successful upload to exactly one message and clears the
reservation's expiry. A scheduled sweep removes abandoned objects. A retry can recover a committed
upload by its message ID, author, channel, name and content digest. Serve downloads only through
the authenticated membership check. Shared plain text documents use revision checks for writes and
deletes. No content travels in socket frames.

Profiles, memory, routines, request snapshots and replies belong to an organization **and** a user.
The daily scheduler prepares a pending request, never starts a computer, sends a prompt or publishes
a reply. A user can work manually with their own AI app. Alternatively a local runner exchanges a
single-use code for just one prompt and a separate, single-use reply receipt. Only digests persist.
The runner accepts no shell commands. It can ask a local Ollama model after confirmation.
The Worker has no personal provider credentials. Only the authenticated requester can publish.
One database transaction inserts the approved message and consumes its review state.

A remote task is separate from a model request. The operator must enable Boat. A person approves
one command for one short-lived machine. A task ID reserves a slot before any provisioning call.
Retries check the reservation instead of running the command again. The provider TTL covers Worker
failure. Scheduled cleanup never replays a task. A deployment that requires network isolation never
falls back to the provider's standard network. Standard networking is owner-only and requires explicit
consent. See [Boat constraints](../../apps/worker/BOAT.md).

## Consequences

The application can operate without a machine provider or hosted model keys. Scheduled requests
require a person to act. A missed daily window produces at most one catch-up request. Profiles
and drafts are private from teammates, not from database operators. Deleting a profile does not
delete published messages. Files and document bodies are not injected into prompts. The small
team limits bound interactive list sizes, not lifetime data growth or the provider bill.
See [release and recovery](../../apps/worker/DEPLOY.md).
