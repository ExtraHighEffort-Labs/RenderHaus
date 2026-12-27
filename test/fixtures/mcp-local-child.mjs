// Windows cannot send POSIX signals to a child; emit them inside the actual local entrypoint.
process.on("message", (message) => {
  if (message === "SIGINT" || message === "SIGTERM") process.emit(message);
  if (message === "disconnect") process.disconnect?.();
});
await import("../../dist/mcp/index.js");
