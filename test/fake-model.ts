import type Anthropic from "@anthropic-ai/sdk";
import type { ModelClient, ModelParams } from "../src/agent/agent.js";

/** A scripted Claude: each call to stream() plays the next step, word by word. */
export type Step = { text?: string; tools?: { name: string; input: unknown }[]; refusal?: boolean; hang?: boolean };

export function fakeModel(script: Step[]) {
  const requests: ModelParams[] = [];
  let n = 0;
  const model: ModelClient = {
    async stream(params, signal, onText) {
      requests.push(structuredClone(params));
      const step = script.shift();
      if (!step) throw new Error("script ran out");
      const i = n++;
      for (const word of (step.text ?? "").split(/(?<= )/)) {
        if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "APIUserAbortError" });
        if (word) onText(word);
        await new Promise((r) => setTimeout(r, 1));
      }
      if (step.hang) {
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      const content: Anthropic.ContentBlock[] = [];
      if (step.text) content.push({ type: "text", text: step.text, citations: null } as Anthropic.TextBlock);
      step.tools?.forEach((t, j) => content.push({ type: "tool_use", id: `tu_${i}_${j}`, name: t.name, input: t.input } as Anthropic.ToolUseBlock));
      return {
        id: `msg_${i}`,
        type: "message",
        role: "assistant",
        model: params.model,
        content,
        stop_reason: step.refusal ? "refusal" : step.tools?.length ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 80, cache_creation_input_tokens: 0 },
      } as unknown as Anthropic.Message;
    },
  };
  return { model, requests, script };
}
