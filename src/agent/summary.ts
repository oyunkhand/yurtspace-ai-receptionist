import type Anthropic from "@anthropic-ai/sdk";

/*
 * After the call: one line for the owner's text message and the call log, e.g.
 * "Jane booked Balayage with Sofia on Saturday at 2 PM; deposit link sent."
 * A small Claude call writes it; if that fails the outcome is described from what the tools did.
 */

export type SummaryInput = { business: string; transcript: { role: "caller" | "agent"; text: string }[]; events: string[] };

export async function summarizeCall(client: Pick<Anthropic, "messages">, model: string, input: SummaryInput): Promise<string> {
  const lines = input.transcript.map((t) => `${t.role === "caller" ? "Caller" : "Receptionist"}: ${t.text}`).join("\n");
  const res = await client.messages.create({
    model,
    max_tokens: 1024,
    output_config: { effort: "low" },
    system: `You write one-sentence call notes for the owner of ${input.business}. Plain text, at most 30 words, no greeting. Say who called (first name if known), what they wanted, and the outcome (booked / moved / cancelled / needs a call back, with service, day and time).`,
    messages: [{ role: "user", content: `<transcript>\n${lines}\n</transcript>\n<actions>\n${input.events.join("\n") || "(none)"}\n</actions>` }],
  });
  if (res.stop_reason === "refusal") throw new Error("summary refused");
  return res.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join(" ")
    .trim();
}
