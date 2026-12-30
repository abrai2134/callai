import { createHmac, timingSafeEqual } from "node:crypto";
import { config, type Language } from "./config.ts";
import { all } from "./db.ts";

const esc = (s: string) =>
  s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const url = (path: string) => config.publicUrl + path;
export const xml = (...elements: string[]) => `<?xml version="1.0" encoding="UTF-8"?><Response>${elements.join("")}</Response>`;
export const speak = (text: string, lang: Language) =>
  text ? `<Speak voice="${esc(config.voices[lang])}" language="${lang}">${esc(text)}</Speak>` : "";
export const redirect = (path: string) => `<Redirect method="POST">${esc(url(path))}</Redirect>`;
export const hangup = (reason?: "rejected" | "busy") => (reason ? `<Hangup reason="${reason}"/>` : "<Hangup/>");

/** Names the recogniser would otherwise mishear. */
const hints = () =>
  [config.ownerName, ...all<{ name: string }>("SELECT name FROM contacts ORDER BY id LIMIT 50").map((c) => c.name)]
    .map((n) => n.replace(/[^\p{L}\p{M}\p{N} ]+/gu, " ").trim()).filter(Boolean).join(",");

/**
 * Speak, then listen; silence falls through to the redirect. When interruptible, the prompt goes inside
 * GetInput and speaking over it stops it. Otherwise listening starts only once the prompt has finished.
 * Always listens in en-IN: on real calls it understood Hindi too, while hi-IN is not supported by
 * GetInput and ends the call (confirmed by Plivo support).
 */
export function listen(callId: string, text: string, lang: Language, retry = false): string {
  const { model, endSeconds, interruptible } = config.speech;
  // Nothing was recognised last time: let the other model try. command_and_search is meant for short replies.
  const useModel = !retry ? model : model === "command_and_search" ? "default" : "command_and_search";
  const prompt = speak(text, lang);
  return (interruptible ? "" : prompt) +
    `<GetInput action="${esc(url(`/plivo/turn/${callId}`))}" method="POST" inputType="speech" language="en-IN" speechModel="${esc(useModel)}" hints="${esc(hints())}" speechEndTimeout="${endSeconds}" executionTimeout="10" interimSpeechResultsCallback="${esc(url(`/plivo/interim/${callId}`))}" interimSpeechResultsCallbackMethod="POST" redirect="true">${interruptible ? prompt : ""}</GetInput>` +
    redirect(`/plivo/silence/${callId}`);
}

/** Speak, then stream the reply to us. The redirect runs once we close the stream. */
export const listenByStream = (callId: string, text: string, lang: Language, path: string) =>
  speak(text, lang) +
  `<Stream bidirectional="false" audioTrack="inbound" keepCallAlive="true" streamTimeout="90" contentType="audio/x-mulaw;rate=8000">${esc(url(path).replace(/^http/, "ws"))}</Stream>` +
  redirect(`/plivo/heard/${callId}`);

/**
 * The owner must press 1 to accept. That stops their voicemail from swallowing the caller,
 * and lets them hear who is calling first. confirmSound returns the whisper.
 */
export const dialOwner = (callId: string) =>
  `<Dial action="${esc(url(`/plivo/dialed/${callId}`))}" method="POST" redirect="true" timeout="25" callerId="${config.plivo.number}" confirmSound="${esc(url(`/plivo/whisper/${callId}`))}" confirmKey="1"><Number>${config.ownerPhone}</Number></Dial>`;

/** Plivo's V3 scheme: HMAC-SHA256 over URL + "?" + sorted key/value pairs + "." + nonce, for URLs without a query string, as all of ours are. */
export function signatureFor(fullUrl: string, params: Record<string, string>, nonce: string, token: string): string {
  const body = Object.keys(params).sort().map((k) => k + params[k]).join("");
  return createHmac("sha256", token).update(`${fullUrl}${body ? "?" + body : ""}.${nonce}`).digest("base64");
}

export function validSignature(fullUrl: string, params: Record<string, string>, nonce: string, header: string): boolean {
  if (!config.plivo.token || !nonce || !header) return false;
  const want = Buffer.from(signatureFor(fullUrl, params, nonce, config.plivo.token));
  return header.split(",").some((s) => {
    const got = Buffer.from(s.trim());
    return got.length === want.length && timingSafeEqual(got, want);
  });
}

export async function placeCall(to: string, callId: string): Promise<void> {
  const res = await fetch(`https://api.plivo.com/v1/Account/${config.plivo.id}/Call/`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Basic " + Buffer.from(`${config.plivo.id}:${config.plivo.token}`).toString("base64"),
    },
    body: JSON.stringify({
      from: config.plivo.number, to,
      answer_url: url(`/plivo/answered/${callId}`), answer_method: "POST",
      hangup_url: url(`/plivo/hangup/${callId}`), hangup_method: "POST",
      ring_timeout: 40, time_limit: 1200,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Plivo refused the call (${res.status}): ${(await res.text()).slice(0, 300)}`);
}
