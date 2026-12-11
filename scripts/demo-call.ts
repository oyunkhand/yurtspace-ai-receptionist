import { mkdir, writeFile } from "node:fs/promises";
import twilio from "twilio";
import { loadConfig } from "../src/config.js";

/*
 * Records the demo-video call: rings the receptionist from DEMO_CALLER_NUMBER with the scripted
 * caller (src/demo/caller.ts), records it, and saves the audio plus the live-dashboard events
 * (transcript and tool calls, with times) to docs/video/. `pnpm demo:call`
 */

const config = loadConfig();
const { DEMO_CALLER_KEY: key, DEMO_CALLER_NUMBER: from, TWILIO_PHONE_NUMBER: to, PUBLIC_URL } = config;
if (!key || !from || !to || !config.TWILIO_ACCOUNT_SID || !config.TWILIO_AUTH_TOKEN) {
  throw new Error("Needs DEMO_CALLER_KEY, DEMO_CALLER_NUMBER, TWILIO_PHONE_NUMBER and Twilio credentials");
}
const client = twilio(config.TWILIO_ACCOUNT_SID, config.TWILIO_AUTH_TOKEN);
const out = "docs/video";
await mkdir(out, { recursive: true });

// Listen to the dashboard feed before dialing so no event is missed.
const events: unknown[] = [];
const feed = new AbortController();
const res = await fetch(`${PUBLIC_URL}/api/events`, { signal: feed.signal });
void (async () => {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (chunk.startsWith("data: ")) events.push({ ...JSON.parse(chunk.slice(6)), receivedAt: new Date().toISOString() });
      }
    }
  } catch {
    // aborted at the end
  }
})();
await new Promise((r) => setTimeout(r, 1500));
const before = events.length;

const call = await client.calls.create({ from, to, url: `${PUBLIC_URL}/demo-caller/twiml?k=${encodeURIComponent(key)}`, record: true, recordingChannels: "dual", timeLimit: 240 });
console.log(`calling ${to} from ${from}: ${call.sid}`);

let status = call.status;
while (!["completed", "failed", "busy", "no-answer", "canceled"].includes(status)) {
  await new Promise((r) => setTimeout(r, 3000));
  status = (await client.calls(call.sid).fetch()).status;
  process.stdout.write(`\r${status}      `);
}
console.log();
await new Promise((r) => setTimeout(r, 4000)); // let the summary event arrive
feed.abort();

const done = await client.calls(call.sid).fetch();
let recordings = await client.recordings.list({ callSid: call.sid });
for (let i = 0; i < 20 && (!recordings.length || recordings[0]!.status !== "completed"); i++) {
  await new Promise((r) => setTimeout(r, 3000));
  recordings = await client.recordings.list({ callSid: call.sid });
}
const rec = recordings[0];
if (rec) {
  const auth = `Basic ${Buffer.from(`${config.TWILIO_ACCOUNT_SID}:${config.TWILIO_AUTH_TOKEN}`).toString("base64")}`;
  for (const ext of ["wav", "mp3"]) {
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${config.TWILIO_ACCOUNT_SID}/Recordings/${rec.sid}.${ext}`, { headers: { Authorization: auth } });
    await writeFile(`${out}/call.${ext}`, Buffer.from(await r.arrayBuffer()));
  }
}
const meta = { callSid: call.sid, status: done.status, callStart: done.startTime, duration: done.duration, recording: rec && { sid: rec.sid, start: rec.startTime, duration: rec.duration, channels: rec.channels }, price: done.price };
await writeFile(`${out}/call-events.json`, JSON.stringify({ meta, events: events.slice(before) }, null, 2));
console.log(meta);
console.log(`saved ${out}/call.wav, call.mp3, call-events.json (${events.length - before} events)`);
