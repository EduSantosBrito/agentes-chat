---
metadata:
  adapted-from: "Private workspace requirements and Boat's public API v1, network policy, access, and retention guides"
---

# Enable one-off shell tasks on Boat

Leave `BOAT_ENABLED=false` unless the workspace owner approves paid compute. Each confirmed task starts a fresh
`small` Linux VM. Boat bills the account behind the service key. These tasks never run agents, routines,
or model subscriptions.

[Codex chat](CODEX.md) uses the same `BOAT_API_KEY`, but the two options never run together. `BOAT_ENABLED=true` turns on these
tasks and turns chat off. The released workflow keeps `BOAT_ENABLED=false`.

## Choose who can run commands

Check the account's [plan and network entitlements](https://docs.boat.dev/pricing) before enabling either mode.

- `BOAT_NETWORK=deny` is the default. Members can run their own tasks. The Worker requires Boat to enforce
  outbound `deny`, inbound `boat-only` with no exceptions, and a [sandbox-bound API](https://docs.boat.dev/network-policy/outbound).
  New accounts need the $500 monthly plan or higher for network controls. A rejection fails the task.
  The Worker never retries with a less restrictive policy.
- `BOAT_NETWORK=standard` is for the workspace owner only. The $20 plan includes `small` machines.
  The Worker omits the network policy and accepts Boat's environment defaults. **Private visibility does not
  close network ports.** The command can send data to the internet, and ports it opens can receive public traffic.
  Boat also supplies a [sandbox-only port token](https://docs.boat.dev/security/end-users) inside the VM.
  Run only commands you wrote and trust. Confirm standard networking for each task.

Neither mode mounts workspace files or sends browser sessions, model logins, or Worker secrets into the VM.
Boat receives the command exactly as entered. Never paste passwords, tokens, private data, or scripts that need them.

## Configure the service key

1. Each task runs without any Boat environment, so it gets no secrets, repositories, or sign-ins from the one that chat
   uses. Check the billing wallet and spending limits. One active task per person and three per deployment limit concurrency,
   not total spend.
2. An existing unrestricted key works, but whoever obtains it can act on the whole Boat account. A
   [scoped key](https://docs.boat.dev/api-keys/create-and-list) is safer. For these tasks, select `sandbox.create`,
   `sandbox.read`, `exec`, and `sandbox.delete-own`. For `deny`, add `network.write`. A key restricted for chat cannot run them.
3. Follow the [release procedure](DEPLOY.md#enable-ephemeral-vms-only-if-approved) to sync the key, set the mode, and enable Boat.
   Local Alchemy development refuses `BOAT_ENABLED=true`.
4. Check the command and cost warning before confirming a task. For an offline check instead, run
   `bun test apps/worker/test/boat.test.ts` from the repository root. Miniflare intercepts Boat requests.

## Check a task and recover from interruptions

The Worker accepts up to 2,000 characters and requests a 10-second [command timeout](https://docs.boat.dev/api/reference/agent/execute-sandbox-command).
It shows only your 10 most recent tasks. The database retains the command, request ID, status, and up to 8 KiB of output per task.
A provider response larger than 256 KiB fails without saving output. Treat the database and backups as sensitive.

The Worker requests [no account credentials](https://docs.boat.dev/environments/access), private visibility,
[no snapshots or monitoring](https://docs.boat.dev/data-retention/snapshots-and-monitoring-off), and a 120-second
[auto-stop](https://docs.boat.dev/long-running-tasks/auto-stop). Boat starts auto-stop within about five seconds of the deadline.
The Worker requests [permanent deletion](https://docs.boat.dev/data-retention/delete) on completion, failure, or cancellation.
Boat stops billing at deletion and erases stored data asynchronously.

If a task stays in `stopping`, check the five-minute Worker trigger. It retries cleanup, never the command.
After a lost create response, it looks up the sandbox by its random `agentes` label. Retrying the same request ID
and command in the same mode does not start another VM. A new request ID can incur another charge.
Before you disable these tasks, return to chat, or replace the key, confirm that no VM remains active in the Boat dashboard.
