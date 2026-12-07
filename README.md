# YurtSpace AI Receptionist

**An AI receptionist that answers a salon's phone and turns calls into confirmed bookings.**
Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com) (Track 1: The Voice AI Agent) on **Twilio Conversation Relay** and **Claude**, and built to run inside [YurtSpace](https://yurtspace.com), our booking software for independent salons, spas and barbers.

> 📞 Try it: call the number on the demo page, or enter your number and press **Call me**.

## The problem

Independent salons lose money on the phone. The stylist is mid-cut, the phone rings out, and the caller books somewhere else. The ones who do book often don't show up. A receptionist costs more than a small salon makes on most days.

## What it does

The receptionist answers every call, 24/7, in English or Spanish, and does the work rather than taking a message:

- **Books, moves and cancels real appointments** in the salon's calendar: it checks live availability, offers two or three good times, confirms the details, and books.
- **Stops no-shows**: services of $100 or more are held with a deposit link it texts during the call (Stripe in YurtSpace; a demo page here).
- **Knows returning callers** by caller ID: "Hi Jane, welcome back!", their upcoming appointments, their usual service.
- **Handles real conversations**: interruptions (barge-in) mid-sentence, callers changing their minds, wandering requests.
- **Switches to Spanish** mid-call when the caller does.
- **Hands off to a person** for complaints, refunds, allergies or anything it shouldn't handle: it rings the owner and texts them a one-line summary first. Press **0** anytime.
- **Texts the owner after every call**: "✅ Jane booked balayage with Sofia, Saturday 2 PM ($220), deposit link sent."

## How it works

```mermaid
sequenceDiagram
    participant C as Caller
    participant T as Twilio Voice<br/>(Conversation Relay)
    participant S as Receptionist service<br/>(this repo)
    participant A as Claude
    participant Y as YurtSpace<br/>(booking engine)
    C->>T: dials the salon
    T->>S: POST /voice/incoming (signed webhook)
    S->>Y: who is calling? business facts
    S-->>T: TwiML <Connect><ConversationRelay> + personal greeting
    T-->>C: "Hi Jane, welcome back to Luna Hair Studio!"
    loop each caller turn
        C->>T: speech
        T->>S: {type: "prompt", voicePrompt}
        S->>A: messages.stream (tools)
        A-->>S: tokens / tool_use
        S->>Y: find_available_times / book / reschedule / cancel
        S-->>T: {type: "text", token} streamed
        T-->>C: speech (barge-in → {type: "interrupt"})
    end
    S-->>T: {type: "end", handoffData}
    T->>S: POST /voice/action → hang up or <Dial> owner
    S->>Y: call log, note on client
    S-->>C: SMS: deposit link / confirmation
```

| Part | What it does |
| --- | --- |
| [src/server.ts](src/server.ts) | Fastify: Twilio webhooks (signature-checked), the Conversation Relay WebSocket, the demo page API |
| [src/twiml.ts](src/twiml.ts) | `<ConversationRelay>` with English and Spanish voices, DTMF, barge-in; `<Dial>` on handoff |
| [src/relay/session.ts](src/relay/session.ts) | One call: turn queue, interruptions, language switch, DTMF 0, call time limit, texts, after-call summary |
| [src/agent/agent.ts](src/agent/agent.ts) | Claude streaming loop with tools; tokens go to speech as they arrive; history keeps only what the caller heard |
| [src/agent/prompt.ts](src/agent/prompt.ts) | Instructions written for the ear; business facts in a cached block |
| [src/backend/](src/backend) | `BookingBackend`: the demo salon, or YurtSpace over `/api/voice/*` |

### Design choices

- **Conversation Relay** does speech-to-text, text-to-speech, turn-taking and barge-in, so the service only exchanges text. Claude's tokens are streamed straight into the `text` messages; the caller hears the first words while the rest is still being written.
- **Interruptions are first-class.** On `interrupt`, the turn in flight is aborted and the history is rewritten to `utteranceUntilInterrupt`, so Claude knows exactly what the caller heard. A booking that already started always completes: barge-in never leaves a half-made booking.
- **Latency.** While the phone is still ringing we look up the caller and the salon (so the greeting is personal and instant) and pre-warm Claude's prompt cache with a `max_tokens: 0` request. With Claude Haiku 5.5, low effort and thinking off, the first word of a reply arrives in about 0.4–1 s (measured with `pnpm smoke`; 8–10 s cold without the pre-warm). A filler ("One sec.") covers lookups.
- **Same rules as the website.** In YurtSpace, the tools call the same booking code as online booking and the chat receptionist (availability, row locks, deposits through Stripe Connect, cancellation window). The voice service can't book a slot the website wouldn't.
- **Safety and cost.** Twilio signatures on every webhook; the WebSocket only accepts calls that came through those webhooks (HMAC token per call SID); a hard call time limit; the "Call me" button is limited to US/Canada, to mobile and landline numbers, and to a few calls per number, per IP and per day ([Twilio anti-fraud guide](https://www.twilio.com/docs/usage/anti-fraud-developer-guide)); answering machines are hung up on.

## Run it

Requires Node 22+, pnpm, a Twilio account upgraded for Conversation Relay, and Claude credentials.

```bash
pnpm install
cp .env.example .env          # fill in Twilio, PUBLIC_URL, OWNER_PHONE
ant auth login                # or set ANTHROPIC_API_KEY in .env
pnpm chat                     # talk to the receptionist by typing first: no voice minutes
ngrok http 8080               # put the https URL in PUBLIC_URL
pnpm dev
```

In the Twilio Console, set your number's **A call comes in** webhook to `POST https://<PUBLIC_URL>/voice/incoming`. Call it, and open `https://<PUBLIC_URL>/` to watch the live transcript.

`pnpm chat +15125550100` calls as Jane, the demo salon's returning client. `pnpm test` runs the test suite (scripted Claude, no network).

### Deploy

`Dockerfile` and `fly.toml` are included: `fly launch --copy-config`, `fly secrets set …`, `fly deploy`. Run one always-on instance (calls hold a WebSocket).

On your own server (how the live demo runs): `deploy/` holds a Docker Compose service bound to `127.0.0.1:8090` and an nginx site with WebSocket upgrade for `/relay` and unbuffered SSE for `/api/events`. One-time setup: point a DNS A record at the server, get a certificate with `certbot certonly --webroot`, and copy `deploy/nginx-ai-yurtspace.conf` to `/etc/nginx/conf.d/` (change the domain). After that, `deploy/deploy.sh user@your-server -i key.pem` builds locally, syncs, and restarts the container.

### Connect to YurtSpace

Set `BACKEND=yurtspace`, `YURTSPACE_URL`, `YURTSPACE_VOICE_SECRET` (the same value as `VOICE_AGENT_SECRET` in YurtSpace) and `BUSINESS_SLUG`. The business needs the AI receptionist turned on in YurtSpace. The contract is in [src/backend/yurtspace.ts](src/backend/yurtspace.ts).

## License

[MIT](LICENSE)
