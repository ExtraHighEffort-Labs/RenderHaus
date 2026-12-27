import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Readable } from "node:stream";

/** Track the actual tool handler, even if MCP cancels its response. */
export class ToolDrain {
  private readonly active = new Set<Promise<unknown>>();

  readonly track = <T>(operation: () => Promise<T>): Promise<T> => {
    const work = Promise.resolve().then(operation);
    this.active.add(work);
    void work.then(() => this.active.delete(work), () => this.active.delete(work));
    return work;
  };

  async drain(): Promise<void> {
    while (this.active.size) await Promise.allSettled([...this.active]);
  }
}

/** Register SDK request handlers through a tracker that includes validation and cancellation. */
export function trackServerRequests(server: McpServer, tools: ToolDrain): void {
  const protocol = server.server;
  protocol.setRequestHandler = new Proxy(protocol.setRequestHandler.bind(protocol), {
    apply(target, thisArg, args) {
      const handler = args[1] as (...values: any[]) => Promise<any>;
      args[1] = (...values: any[]) => tools.track(() => Promise.resolve(handler(...values)));
      return Reflect.apply(target, thisArg, args);
    },
  });
}

/** Stop admission and job claiming before waiting for admitted work to settle. */
export function installLocalShutdown(server: McpServer, tools: ToolDrain, drainRunner: () => Promise<void>, input: Readable = process.stdin): void {
  let shuttingDown = false;
  const shutdown = (reason: "SIGTERM" | "SIGINT" | "stdio"): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (reason !== "stdio") process.exitCode = reason === "SIGINT" ? 130 : 143;
    // Pausing prevents new requests; closing the transport here would abort handlers and
    // suppress their responses. Leave it connected until admitted work has finished.
    input.pause();
    const jobs = drainRunner();
    void Promise.all([jobs, tools.drain()]).then(async () => {
      // Allow the SDK's promise chain to send tool responses before transport.close().
      await new Promise<void>((resolve) => setImmediate(resolve));
      await server.close();
    }).catch((error: unknown) => {
      process.stderr.write(`MCP shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  input.once("end", () => shutdown("stdio"));
  input.once("close", () => shutdown("stdio"));
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") shutdown("stdio");
    else {
      process.stderr.write(`MCP stdout failed: ${error.message}\n`);
      shutdown("stdio");
      process.exitCode = 1;
    }
  });
}
