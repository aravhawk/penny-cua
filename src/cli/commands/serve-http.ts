import { startServer, type RunningServer, type StartServerOptions } from "../../server/http.js";

export interface ServeHttpHandle {
  server: RunningServer;
  /** Resolves once the server and `onShutdown` have finished (after SIGINT/SIGTERM or `stop()`). */
  stopped: Promise<void>;
  stop(): Promise<void>;
}

/**
 * Helper for the `serve` command: start the HTTP server, shut it down gracefully on SIGINT/SIGTERM,
 * then run `onShutdown` (for example `engine.shutdown()`). Does not call process.exit.
 */
export async function serveHttp(opts: StartServerOptions, hooks: { onShutdown?: () => Promise<void> } = {}): Promise<ServeHttpHandle> {
  const server = await startServer(opts);
  opts.logger.info("MCP endpoint ready", { url: `${server.url}/mcp` });
  let stopping: Promise<void> | undefined;
  let markStopped: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    markStopped = resolve;
  });
  const onSignal = (): void => {
    void stop();
  };
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      await server.close();
      try {
        await hooks.onShutdown?.();
      } finally {
        markStopped();
      }
    })();
    return stopping;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return { server, stop, stopped };
}
