export type Hint = "refresh" | "messages";

type Peer = {
  readonly readyState: number;
  send(data: Hint): void;
  close(code: number, reason: string): void;
};

export function broadcast<T extends Peer>(sockets: T[], hintFor: (peer: T) => Hint) {
  let failed = 0;
  for (const socket of sockets) {
    if (socket.readyState !== WebSocket.OPEN) continue;
    try {
      socket.send(hintFor(socket));
    } catch {
      failed++;
      try {
        socket.close(1011, "Delivery failed");
      } catch {
        // A disconnected peer may reject the close as well.
      }
    }
  }
  return failed;
}
