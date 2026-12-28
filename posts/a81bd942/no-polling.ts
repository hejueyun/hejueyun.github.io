// Ends the turn when the model checks the same running background job (pi-background) twice in a row.
// A small model may know that it should wait for the notice and still keep calling bg_status; pi-background wakes it when the job ends.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  let checked: string | undefined; // the running job that the last tool call looked at
  const reset = () => void (checked = undefined);
  pi.on("agent_start", reset);
  // The user or a finished job has said something: looking again is fine.
  pi.on("message_start", (event) => {
    if (event.message.role === "user" || event.message.role === "custom") reset();
  });
  pi.on("tool_call", (event) => {
    const id = event.toolName === "bg_status" ? (event.input as { id?: string }).id : undefined;
    if (!id || id !== checked) return reset();
    return { block: true, terminate: true, reason: `${id} 还在跑，刚刚查过。这一轮先到这里，它跑完会自动通知。` };
  });
  pi.on("tool_result", (event) => {
    if (event.toolName !== "bg_status" || event.isError) return;
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    const id = (event.input as { id?: string }).id;
    if (id && text.startsWith(`${id} [running`)) checked = id;
  });
}
