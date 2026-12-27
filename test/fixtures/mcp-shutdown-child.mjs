import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { installLocalShutdown, ToolDrain, trackServerRequests } from "../../dist/mcp/shutdown.js";

const server = new McpServer({ name: "drain-fixture", version: "1.0.0" });
const tools = new ToolDrain();
trackServerRequests(server, tools);
let releaseTool;
let releaseJob;
const toolDone = new Promise((resolve) => { releaseTool = resolve; });
const jobDone = new Promise((resolve) => { releaseJob = resolve; });
server.registerTool("slow", { description: "Pending admission", inputSchema: {} }, async () => {
  process.send?.("tool-started");
  await toolDone;
  return { content: [{ type: "text", text: "admission finished" }] };
});
installLocalShutdown(server, tools, () => {
  process.send?.("runner-stopped");
  return jobDone;
});
process.on("message", (message) => {
  if (message === "tool") releaseTool();
  if (message === "job") releaseJob();
  if (message === "disconnect") process.disconnect?.();
  if (message === "SIGINT" || message === "SIGTERM") process.emit(message);
});
await server.connect(new StdioServerTransport());
process.send?.("ready");
