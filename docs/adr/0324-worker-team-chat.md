---
metadata:
  adapted-from: "Human requirements for a private team of three, persistent channels and live delivery on Cloudflare"
---

# 0324. Share a private workspace on the Worker

- Status: Accepted for the Worker target
- Date: 2026-12-21
- Extends: [ADR 0323](0323-worker-bootstrap.md)

## Admission

One installation serves one workspace. The owner occupies the first seat. Only the owner can issue
links for the other two seats. A pending invitation reserves a seat for 24 hours. Issuing another
for the same address replaces it. The owner delivers the link privately, without an email provider.
Possession of the link and knowledge of the email address do not verify mailbox ownership.

A database batch checks capacity and reserves a seat. A second batch checks the token digest,
address and expiry again as it creates the account and membership and consumes the invitation.
The server derives the role from the owner ID. A member can post in every channel but cannot
issue invitations or create a second workspace.

## Delivery

The Worker uses [Cloudflare's managed SQLite database](https://developers.cloudflare.com/d1/)
for membership, channels and messages. The database assigns an increasing sequence for history
pagination. Clients keep the same UUID when retrying a send. Reusing the ID with a different
author, channel or body fails instead of changing an existing message.

After a join, channel creation or message commit, the Worker asks a Durable Object named for
that workspace to send a refresh hint to its hibernating WebSockets. The hint contains no
message content, author or channel. Only the Worker can request a broadcast. A browser must
present a session from the same origin and belong to that workspace to subscribe.

A client can request message-only hints with `?topics=1`. Its subscription tag survives
hibernation. A message then refreshes history without fetching the channel and member lists.
Other changes and older clients still use the full refresh. A failed send affects only that socket.

The socket is not a delivery log. A disconnected client can miss a hint. Clients read through
the authenticated HTTP API on connection, reconnect and return to the tab. This trades an extra read per active
client for not maintaining a second copy of history or an always-on server. A failed notification
does not roll back a message. The next refresh can recover it.
