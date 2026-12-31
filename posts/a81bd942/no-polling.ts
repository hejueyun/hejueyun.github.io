// Keeps the main chat free while something runs in the background (pi-background jobs, @tintinweb/pi-subagents).
// - Checking the same running job or subagent twice in a row ends the turn: both plugins wake the model when it is done.
// - Subagents always start in the background and are never waited for, so that the user can go on talking.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENT_HINT = "Agent is still running. Use wait: true or check back later.";

export default function (pi: ExtensionAPI) {
  let checked: string | undefined; // what the last tool call looked at, if it was still running
  const reset = () => void (checked = undefined);
  const target = (event: { toolName: string; input: unknown }) => {
    const input = event.input as { id?: string; agent_id?: string };
    return event.toolName === "bg_status" ? input.id : event.toolName === "get_subagent_result" ? input.agent_id : undefined;
  };
  pi.on("agent_start", reset);
  // The user or a finished job has said something: looking again is fine.
  pi.on("message_start", (event) => {
    if (event.message.role === "user" || event.message.role === "custom") reset();
  });
  pi.on("tool_call", (event) => {
    const input = event.input as { wait?: boolean; run_in_background?: boolean };
    if (event.toolName === "Agent") input.run_in_background = true;
    if (event.toolName === "get_subagent_result") input.wait = false;
    const id = target(event);
    if (!id || id !== checked) return reset();
    return { block: true, terminate: true, reason: `${id} 还在跑，刚刚查过。这一轮先到这里，它跑完会自动通知。` };
  });
  pi.on("tool_result", (event) => {
    const id = target(event);
    if (!id || event.isError) return;
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    if (event.toolName === "bg_status") {
      if (text.startsWith(`${id} [running`)) checked = id;
      return;
    }
    if (!/\| Status: (running|queued)\b/.test(text)) return;
    checked = id;
    return { content: [{ type: "text", text: `${text.replace(AGENT_HINT, "").trimEnd()}\n\n还没跑完。不要等，也不要再查，它跑完会自动通知；没有别的事就结束这一轮。` }] };
  });
}
