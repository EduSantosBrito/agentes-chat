---
metadata:
  adapted-from: "Private workspace requirements for individual subscriptions and reviewed local runs"
---

# Review one agent run on your computer

Use a private terminal on your own computer. The runner shows the agent's instructions, memory, prompt, and reply in terminal scrollback. It never signs in to a provider, starts a shell, or publishes a message.

## Choose a provider

- **Ollama:** Use a trusted Ollama server on `127.0.0.1:11434` with an installed text model. [Disable cloud features](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features) on the server and restart it before the run. Check `ollama list`. The runner checks `/api/tags`, excludes cloud names and remote aliases, and calls `/api/chat` without tools. It cannot verify the server's configuration. It never starts the server or downloads models.
- **Codex or Claude:** Use your own subscription on your own device. Use a fresh text chat without tools, project access, or connectors. Transfer the text yourself. The runner cannot guarantee that both official CLIs disable every tool and hook with a subscription login, so it launches neither. If you cannot disable tools, choose Ollama or write a reply in the app.

## Review the input and reply

1. In the app, open your private run and request a one-time code. The code expires after 15 minutes. Keep it separate from the command.
2. From the repository root with Bun and the workspace dependencies installed, run the command shown in the app. For example:

   ```sh
   bun apps/worker/scripts/runner.ts https://chat.example.com
   ```

   Use your workspace origin without a path. For local development, use `http://localhost:1337`. Check the displayed origin before pasting anything.
3. Paste the code at the hidden prompt and press Enter. Never put it in a command, file, chat, or environment variable. The runner hides all typing. Press Ctrl+C to stop.
4. Review the entire private input. Stop if it contains secrets, links you should not share, or unexpected instructions. Never run commands from the input or reply.
   - For Ollama, enter the number of an installed model. Check its name and type the displayed confirmation number to send the input to that model. Inference has a three-minute limit.
   - For Codex or Claude, type the confirmation number. Copy only the input text into your personal chat. Review the text there before sending it. Paste only the reply into the runner and press Ctrl+D.
5. Check the reply and the destination. Type the new confirmation number to save the reply for private review. Use plain text of 1 to 4,000 characters.
6. Return to the app. Publish only if the channel and the reply are correct. Clear any sensitive clipboard contents and terminal scrollback.

## Recover from an interruption

The runner stops after 15 minutes and never retries a request. If the connection drops, check the run in the app first. If the reply is already in review, do not resubmit it. Otherwise, request a new code or enter the reply in the app. A new code invalidates the previous attempt.
