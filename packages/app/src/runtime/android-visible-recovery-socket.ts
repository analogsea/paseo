import type {
  WebSocketFactory,
  WebSocketLike,
} from "@getpaseo/client/internal/daemon-client-transport-types";

export class AndroidVisibleRecoverySocketSlot {
  private socket: WebSocketLike | undefined;

  get occupied(): boolean {
    return this.socket !== undefined;
  }

  wrap(factory: WebSocketFactory, expiresAt: number): WebSocketFactory {
    const open: WebSocketFactory = (url, options) => {
      if (this.occupied || performance.now() >= expiresAt) {
        throw new Error("Android visible recovery socket unavailable");
      }
      const socket = factory(url, options);
      this.socket = socket;
      const close = socket.close.bind(socket);
      if (!socket.addEventListener || !socket.removeEventListener) {
        // Keep the slot occupied if we cannot observe exact completion.
        close();
        throw new Error("Android visible recovery requires WebSocket close events");
      }

      let retiring = false;
      const closeLateUpgrade = () => {
        // Android may complete the upgrade after a close while CONNECTING.
        // Run before the SDK's open handler and check the deadline even if its timer is late.
        if (retiring || performance.now() >= expiresAt) close(1000, "Visible recovery expired");
      };
      const release = () => {
        socket.removeEventListener?.("open", closeLateUpgrade);
        socket.removeEventListener?.("close", release);
        if (this.socket === socket) this.socket = undefined;
      };
      socket.addEventListener("open", closeLateUpgrade);
      socket.addEventListener("close", release);
      socket.close = (code, reason) => {
        retiring = true;
        close(code, reason);
      };
      return socket;
    };
    open.supportsDrain = factory.supportsDrain;
    return open;
  }
}
