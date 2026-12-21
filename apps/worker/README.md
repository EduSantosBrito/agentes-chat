---
metadata:
  adapted-from: "Private workspace requirements and the local Alchemy development flow"
---

# Open the Worker in the browser or desktop app

This preview supports one owner and two invited members. Everyone can create channels and send text.
Agents and attachments are not available. Use a local database, not production data.
Existing preview workspaces keep their owner and open in the general channel.

1. From the repository root, build the shared web client.

   ```sh
   bun install --frozen-lockfile
   bun run --cwd apps/web build
   cd apps/worker
   ```

2. On the first run, create local secrets in a new `.env`. Keep the printed owner link private.
   Skip this step if you already have a configuration.

   ```sh
   (
     set -euC
     umask 077
     claim=$(openssl rand -hex 32)
     digest=$(printf %s "$claim" | openssl dgst -sha256 -r | cut -d' ' -f1)
     printf 'AGENTES_SECRET=%s\nOWNER_CLAIM_SHA256=%s\n' "$(openssl rand -hex 48)" "$digest" > .env
     printf 'http://localhost:1337/owner#claim=%s\n' "$claim"
   )
   ```

3. Run `bun alchemy dev`. Open the owner link in a browser. Create the account and choose the team option.
4. In the desktop app, choose your own server. Enter `http://localhost:1337` and sign in with the same account.
   After a restart, open the server root to resume. Alchemy keeps local data and state in `.alchemy/`.

## Try the chat with three sessions

1. In the general channel, choose **Invite people**. Enter a teammate’s email, create a link and copy it.
   Share it privately. There is no email delivery. A link reserves a seat for 24 hours. Creating a new link
   for the same email replaces the old link.
2. Open the link in a separate signed-out browser profile on the same machine. Enter the invited address,
   a name and a password. Repeat for the third person with a different browser profile. A localhost link
   cannot connect a teammate on another machine.
3. Create a channel with the **+** button, then open it in all three sessions. Send a message.
   It should appear without reloading. Close one tab, send another message and reopen the channel URL.
   The missed message should appear in the history.

## Production configuration

Do not deploy this preview for team use. Budget for Workers Paid. Local password hashing tests do not
establish that sign-in fits the Free plan CPU limit. The `prod` stage requires an explicit HTTPS `PUBLIC_URL`
and an authenticated Alchemy profile. It reads `AGENTES_SECRET` and `OWNER_CLAIM_SHA256` from the
Infisical project `agentes-chat`, environment `prod`, folder `/app`. Use separate production values.
Store only the digest of the random owner token in Infisical. The token belongs in the link fragment.
Keep the Alchemy state private and backed up. This stack uses local state, not a shared CI backend.
