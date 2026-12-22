---
metadata:
  adapted-from: "Private workspace requirements and the local Alchemy development flow"
---

# Open the Worker in the browser or desktop app

Use this Cloudflare target for **one private team of three**, including its owner. The desktop app and
responsive web client use the same site. The PostgreSQL server and its installers are separate targets.
Production runs at `https://chat.georankup.com`. To release it, start with the [release checklist](DEPLOY.md).
For local development, follow these steps with disposable data. Existing local workspaces keep their owner
and open in the general channel.

1. From the repository root, build the shared web client.

   ```sh
   bun install --frozen-lockfile
   bun run --cwd apps/web build
   cd apps/worker
   ```

2. On the first run, create local secrets in a new `.env`. Keep the printed owner link private.
   The block is for bash. From fish, run `bash` first. `owner@example.com` is a made-up address for local use.

   If you already have a `.env`, skip the block. Add an `OWNER_EMAIL` line with the address your local owner signs in with.
   With any other address, that owner cannot open the workspace. This setting does not transfer ownership.

   ```sh
   (
     set -euC
     umask 077
     claim=$(openssl rand -hex 32)
     digest=$(printf %s "$claim" | openssl dgst -sha256 -r | cut -d' ' -f1)
     printf 'AGENTES_SECRET=%s\nOWNER_EMAIL=owner@example.com\nOWNER_CLAIM_SHA256=%s\n' "$(openssl rand -hex 48)" "$digest" > .env
     printf 'http://localhost:1337/owner#claim=%s\n' "$claim"
   )
   ```

3. Run `bun alchemy dev`. Open the owner link in a browser. Create the account with the `OWNER_EMAIL` address
   and choose the team option.
4. In the desktop app, choose your own server. Enter `http://localhost:1337` and sign in with the same account.
   After a restart, open the server root to resume. Alchemy keeps local data and state in `.alchemy/`.

## Try the chat with three sessions

1. In the general channel, choose **Invite people**. Enter a teammate’s email, create a link and copy it.
   Share it privately. There is no email delivery, and nothing checks that the person owns the mailbox.
   A link reserves a seat for 24 hours. Creating a new link for the same email replaces the old link.
2. Open the link in a separate signed-out browser profile on the same machine. Enter the invited address,
   a name and a password. Repeat for the third person with a different browser profile. A localhost link
   cannot connect a teammate on another machine.
3. Create a channel with the **+** button, then open it in all three sessions. Send a message.
   It should appear without reloading. Close one tab, send another message and reopen the channel URL.
   The missed message should appear in the history.

## Work together

- Choose **Add** in the composer and confirm a file. Download it from the channel or **Drive**.
  Everyone on the team can read all channels, files and documents. Each upload is 1 byte to 10 MiB.
  The workspace accepts up to 10,000 files or 5 GiB. Keep an independent copy. There is no file removal UI.
- Open **Team documents** to write shared notes. If another member saves first, copy your draft before
  reloading. The editor keeps the newer revision instead of overwriting it. The team can keep up to
  100 notes of 4,000 characters each.
- Under **My agents**, create a private profile. Provide its instructions, optional memory and a request.
  Check the complete prompt before using it. These manual requests never read the channel or the Drive.
  Use your own AI app manually or run the [one-time local runner](RUNNER.md) with an installed Ollama model.
  Claude and Codex require a manual transfer, not a login on this server. Never paste account credentials.
  Review the private reply, then approve it to post to the named channel. Messages name the approver.
- Schedule a daily UTC routine to prepare a private request, not to send it. The production trigger can
  take up to five minutes. Limits per person: 20 agents, 10 routines, 30 unfinished requests. At capacity,
  that day's request is skipped. The panel shows up to 50 requests with unfinished ones first.
- [Codex chat](CODEX.md) is optional and off without a Boat key. The workspace owner chats with their agents or mentions a
  channel's agent, on their own Boat account. Everyone in the channel sees the reply, which has no review step.
- [Remote tasks](BOAT.md) are optional and off by default. They run short, explicitly approved commands
  in disposable machines. They never run a model on your subscription. The operator must authorize the
  network mode and budget. Do not put credentials in the command.

## Check a change

From the repository root, run `bun run ci:local`. GitHub Actions runs the same command on every pull request
and every push to `main`, as the **Verify workspace** check. [CONTRIBUTING.md](../../CONTRIBUTING.md#checks) lists what it covers.

These checks need no account or secret. They include the offline release check with the production
hostname and Boat turned off, but they never sign in to Cloudflare or Infisical and never deploy.

A separate job, **Deploy production**, releases `main` after the checks pass. It runs only when someone asks for it,
or on pushes to `main` if the repository variable `DEPLOY_ON_PUSH` is `true`. It reads the application secrets from the
GitHub environment `production`, which Infisical fills, and keeps the Alchemy state in Cloudflare.
Do not deploy from your own computer. Follow the [release checklist](DEPLOY.md).

## Scope and recovery

This is not a drop-in replacement for the upstream engine. There is no email delivery or password reset,
account removal UI, provider OAuth, unrestricted agent tool access, or unattended AI execution.
Use private links and a password manager. Someone with access to the deployment account or backups
can read private data. Back up before changes. See [production setup and rollback](DEPLOY.md).
