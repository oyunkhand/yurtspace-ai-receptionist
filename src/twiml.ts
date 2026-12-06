import twilio from "twilio";
import type { Config } from "./config.js";
import { LANG_CODES } from "./relay/protocol.js";

const { VoiceResponse } = twilio.twiml;

/*
 * TwiML for each step of a call. The call is answered by <Connect><ConversationRelay>: Twilio
 * does speech recognition and synthesis and streams text to our WebSocket. When the agent ends
 * the session, <Connect action> decides what happens next (hang up, or ring the salon).
 */

export function connectRelay(config: Config, args: { relayUrl: string; greeting: string; callerPhone: string; direction: "inbound" | "outbound" }) {
  const r = new VoiceResponse();
  const connect = r.connect({ action: `${config.PUBLIC_URL}/voice/action` });
  const relay = connect.conversationRelay({
    url: args.relayUrl,
    welcomeGreeting: args.greeting,
    welcomeGreetingInterruptible: "any",
    language: LANG_CODES.en,
    ttsProvider: config.TTS_PROVIDER,
    voice: config.VOICE_EN,
    transcriptionProvider: config.TRANSCRIPTION_PROVIDER,
    speechModel: config.SPEECH_MODEL,
    interruptible: "any",
    dtmfDetection: true,
    hints: "balayage,blowout,manicure,pedicure,Maya,Sofia,Diego,Ana,Luna",
  });
  relay.language({ code: LANG_CODES.en, ttsProvider: config.TTS_PROVIDER, voice: config.VOICE_EN, transcriptionProvider: config.TRANSCRIPTION_PROVIDER, speechModel: config.SPEECH_MODEL });
  relay.language({ code: LANG_CODES.es, ttsProvider: config.TTS_PROVIDER, voice: config.VOICE_ES, transcriptionProvider: config.TRANSCRIPTION_PROVIDER, speechModel: config.SPEECH_MODEL });
  relay.parameter({ name: "caller", value: args.callerPhone });
  relay.parameter({ name: "direction", value: args.direction });
  return r.toString();
}

/** After the agent hands the call back: ring a person, or say goodbye. */
export function afterRelay(config: Config, handoff: { reason: string; summary?: string } | null) {
  const r = new VoiceResponse();
  if (handoff?.reason === "transfer") {
    if (config.OWNER_PHONE) {
      const dial = r.dial({ callerId: config.TWILIO_PHONE_NUMBER, timeout: 20, action: `${config.PUBLIC_URL}/voice/after-dial` });
      dial.number(config.OWNER_PHONE);
    } else {
      r.say({ voice: "Google.en-US-Chirp3-HD-Aoede" }, "I've passed your message to the team, and someone will call you back soon. Goodbye!");
      r.hangup();
    }
    return r.toString();
  }
  r.hangup();
  return r.toString();
}

export function afterDial(status: string | undefined) {
  const r = new VoiceResponse();
  if (status !== "completed") r.say({ voice: "Google.en-US-Chirp3-HD-Aoede" }, "Sorry, no one could pick up right now. We've passed on your message and will call you back soon. Goodbye!");
  r.hangup();
  return r.toString();
}

export function hangup() {
  const r = new VoiceResponse();
  r.hangup();
  return r.toString();
}
