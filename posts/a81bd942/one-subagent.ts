// One subagent at a time: the local model has a single slot, and two of them push each other's conversation out of its cache.
// pi checks the calls of one message one after the other before it runs them together, so the second one already sees the first.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  let running: string | undefined;
  pi.on("agent_start", () => void (running = undefined));
  pi.on("tool_call", (event) => {
    if (event.toolName !== "subagent") return;
    if (running) return { block: true, reason: "这台电脑一次只能跑一个 subagent，这一个没有启动。等前一个返回结果之后，再单独派它。" };
    running = event.toolCallId;
  });
  pi.on("tool_execution_end", (event) => {
    if (event.toolCallId === running) running = undefined;
  });
}
