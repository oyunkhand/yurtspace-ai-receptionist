import { createHmac, timingSafeEqual } from "node:crypto";
import twilio from "twilio";
import type { Config } from "./config.js";
import { twilioConfigured } from "./config.js";
import type { Logger } from "./logger.js";

/*
 * Everything that talks to Twilio's REST API (texts, the outbound demo call) and the checks on
 * what Twilio sends us (webhook signatures, the per-call WebSocket token).
 */

export interface Telephony {
  sendSms(to: string, body: string): Promise<void>;
  callOut(to: string, twimlUrl: string, statusUrl: string): Promise<string>;
}

export function createTelephony(config: Config, log: Logger): Telephony {
  if (!twilioConfigured(config)) {
    log.warn("Twilio is not configured: texts and outbound calls are printed instead");
    return {
      async sendSms(to, body) {
        log.info({ to, body }, "[sms:dry-run]");
      },
      async callOut(to) {
        log.info({ to }, "[call:dry-run]");
        return "CA_dry_run";
      },
    };
  }
  const client = twilio(config.TWILIO_ACCOUNT_SID, config.TWILIO_AUTH_TOKEN);
  return {
    async sendSms(to, body) {
      await client.messages.create({ to, from: config.TWILIO_PHONE_NUMBER!, body });
    },
    async callOut(to, twimlUrl, statusUrl) {
      const call = await client.calls.create({
        to,
        from: config.TWILIO_PHONE_NUMBER!,
        url: twimlUrl,
        statusCallback: statusUrl,
        // Demo calls are short; never leave a line open.
        timeLimit: config.MAX_CALL_SECONDS,
        machineDetection: "Enable",
      });
      return call.sid;
    },
  };
}

/** X-Twilio-Signature check for form-encoded webhooks. */
export function validTwilioSignature(config: Config, signature: string | undefined, url: string, params: Record<string, string>) {
  if (!config.VALIDATE_TWILIO_SIGNATURE) return true;
  if (!signature || !config.TWILIO_AUTH_TOKEN) return false;
  return twilio.validateRequest(config.TWILIO_AUTH_TOKEN, signature, url, params);
}

/**
 * The WebSocket URL in our TwiML carries an HMAC of the call SID, so only calls that went through
 * our signed /voice webhooks can open a Conversation Relay session.
 */
export function relayToken(secret: string, callSid: string) {
  return createHmac("sha256", secret).update(callSid).digest("base64url");
}

export function validRelayToken(secret: string, callSid: string, token: string | undefined) {
  if (!token) return false;
  const a = Buffer.from(relayToken(secret, callSid));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
