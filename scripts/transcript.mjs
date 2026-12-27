// Render a `claude -p --output-format stream-json --verbose` run as a readable Markdown transcript.
// usage: node scripts/transcript.mjs <run.jsonl> <out.md> [title]
import fs from "node:fs";

const [inp, out, title = "Claude Code → H3 Studio MCP: pipeline transcript"] = process.argv.slice(2);
const lines = fs.readFileSync(inp, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const md = [`# ${title}`, ""];
const clip = (s, n = 2500) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s);
let n = 0;
for (const ev of lines) {
  if (ev.type === "system" && ev.subtype === "init") {
    const tools = (ev.tools ?? []).filter((t) => t.startsWith("mcp__"));
    md.push(`**Session** \`${ev.session_id}\` · model \`${ev.model}\` · cwd \`${ev.cwd}\``, "", `**MCP servers:** ${(ev.mcp_servers ?? []).map((s) => `${s.name} (${s.status})`).join(", ")}`, "", `**MCP tools exposed:** ${tools.map((t) => "`" + t.replace("mcp__h3-studio__", "") + "`").join(", ")}`, "");
  } else if (ev.type === "user" && typeof ev.message?.content === "string") {
    md.push("## Prompt", "", "```text", ev.message.content, "```", "");
  } else if (ev.type === "assistant") {
    for (const c of ev.message.content ?? []) {
      if (c.type === "text" && c.text.trim()) md.push(`**Claude:** ${c.text.trim()}`, "");
      if (c.type === "tool_use") {
        n++;
        md.push(`### ${n}. → \`${c.name.replace("mcp__h3-studio__", "")}\``, "", "```json", JSON.stringify(c.input, null, 2), "```", "");
      }
    }
  } else if (ev.type === "user") {
    for (const c of ev.message?.content ?? []) {
      if (c.type !== "tool_result") continue;
      const text = Array.isArray(c.content) ? c.content.map((x) => x.text ?? "").join("\n") : String(c.content ?? "");
      md.push(`← result${c.is_error ? " (error)" : ""}`, "", "```json", clip(text), "```", "");
    }
  } else if (ev.type === "result") {
    md.push("## Run summary", "", `- turns: ${ev.num_turns}`, `- duration: ${(ev.duration_ms / 1000).toFixed(0)} s`, `- Claude usage cost reported by Claude Code: $${(ev.total_cost_usd ?? 0).toFixed(4)} (not studio spend)`, `- result: ${ev.subtype}`, "");
  }
}
fs.writeFileSync(out, md.join("\n"));
console.log(`wrote ${out} (${n} tool calls)`);
