import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { hear } from "./calls.ts";
import { config, type Language } from "./config.ts";
import { addLine, all, getCall } from "./db.ts";

/**
 * Listening through Sarvam, which understands Hindi, English and a mix of both.
 * Plivo streams one reply's audio to us, we pass it to Sarvam, and close the stream once the person
 * has finished. Plivo then moves on to the redirect that follows the stream.
 */

// How the last stream of each call ended. Nothing here means the audio never reached us.
const results = new Map<string, "heard" | "silent" | "failed">();
/** After a failure, the rest of the call uses Plivo's own recogniser. */
export const earsWork = (id: string) => !!config.sarvam.key && results.get(id) !== "failed";
export function takeResult(id: string) {
  const r = results.get(id) ?? "failed";
  if (r === "failed") results.set(id, r); else results.delete(id);
  return r;
}
export const forget = (id: string) => { results.delete(id); };

const token = (id: string) => createHmac("sha256", config.plivo.token).update(`stream:${id}`).digest("hex");
export const streamPath = (id: string) => `/plivo/stream/${id}/${token(id)}`;

// ---------- Sarvam ----------

/** Phone audio is 8-bit mu-law; Sarvam takes 16-bit PCM. */
export function toPcm(mulaw: Buffer): Buffer {
  const out = Buffer.alloc(mulaw.length * 2);
  mulaw.forEach((byte, i) => {
    const u = ~byte & 0xff;
    const size = ((((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4)) - 0x84;
    out.writeInt16LE(u & 0x80 ? -size : size, i * 2);
  });
  return out;
}

function openSarvam(language: Language): WebSocket {
  const names = [config.ownerName, ...all<{ name: string }>("SELECT name FROM contacts ORDER BY id LIMIT 49").map((c) => c.name)];
  const query = new URLSearchParams({
    // People answer English calls in Hindi too, so only Hindi calls fix the language.
    "language-code": language === "hi-IN" ? "hi-IN" : "unknown",
    model: config.sarvam.model, mode: "codemix", sample_rate: "8000", input_audio_codec: "pcm_s16le",
    vad_signals: "true", high_vad_sensitivity: "true",
    ...(config.sarvam.model === "saaras:v4" ? { keyterms: JSON.stringify(names.map((n) => n.slice(0, 64))) } : {}),
  });
  return new WebSocket(`${config.sarvam.url}/speech-to-text/ws?${query}`, {
    headers: { "Api-Subscription-Key": config.sarvam.key }, handshakeTimeout: 5000,
  });
}
const audioMessage = (pcm: Buffer) => JSON.stringify({ audio: { data: pcm.toString("base64"), sample_rate: 8000, encoding: "audio/wav" } });

/** Tries the key and settings at start-up, so a mistake shows in the log and not on a call. */
export function checkSarvam(): Promise<string> {
  return new Promise((done) => {
    const ws = openSarvam("hi-IN");
    const end = (text: string) => { clearTimeout(timer); done(text); ws.terminate(); };
    // Refusals arrive at once. Quiet audio gets no answer, which is what we want.
    let timer = setTimeout(() => end("NOT working (no answer)"), 8000);
    ws.on("error", (e) => end(`NOT working (${e.message})`));
    ws.on("close", (code, why) => end(`NOT working (closed: ${code} ${why})`));
    ws.on("message", (m) => { const r = JSON.parse(String(m)); if (r.type === "error") end(`NOT working (${r.data?.error ?? "error"})`); });
    ws.on("open", () => {
      ws.send(audioMessage(Buffer.alloc(16_000)));
      clearTimeout(timer);
      timer = setTimeout(() => end("ready"), 2500);
    });
  });
}

// ---------- One reply ----------

const WAIT = { start: 10_000, speaking: 30_000, transcript: 3000, more: 700, whole: 60_000 };

function listenTo(plivo: WebSocket, id: string) {
  const call = getCall(id)!;
  const sarvam = openSarvam(call.language);
  const queue: Buffer[] = []; // audio from before Sarvam is ready
  let batch: Buffer[] = [], heard = "", speaking = false, transcribed = false, over = false;
  let timer: NodeJS.Timeout;
  const arm = (ms: number) => { clearTimeout(timer); timer = setTimeout(finish, ms); };
  const whole = setTimeout(finish, WAIT.whole);

  function stop() {
    over = true;
    clearTimeout(timer); clearTimeout(whole);
    sarvam.close();
    plivo.close();
  }
  function finish() {
    if (over) return;
    results.set(id, heard ? "heard" : "silent");
    if (heard) void hear(id, heard.slice(0, 4000));
    stop();
  }
  function fail(why: string) {
    if (over) return;
    console.error(`[call ${id}] Sarvam: ${why}`);
    if (heard) return finish();
    results.set(id, "failed");
    addLine(id, "event", "Hindi speech service failed; using Plivo's");
    stop();
  }
  arm(WAIT.start);

  plivo.on("message", (raw) => {
    if (over) return;
    let m: any;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.event !== "media" || typeof m.media?.payload !== "string") return;
    batch.push(Buffer.from(m.media.payload, "base64"));
    if (batch.reduce((n, b) => n + b.length, 0) < 800) return; // a tenth of a second
    const pcm = toPcm(Buffer.concat(batch));
    batch = [];
    if (sarvam.readyState === WebSocket.OPEN) sarvam.send(audioMessage(pcm)); else queue.push(pcm);
  });
  plivo.on("error", () => {});
  plivo.on("close", () => {
    if (over) return;
    // They hung up. Keep what they said last.
    if (heard && getCall(id)?.status === "active") addLine(id, "caller", heard);
    results.set(id, "silent");
    stop();
  });

  sarvam.on("open", () => { for (const pcm of queue.splice(0)) sarvam.send(audioMessage(pcm)); });
  sarvam.on("error", (e) => fail(e.message));
  sarvam.on("close", (code, why) => fail(`closed (${code} ${why})`));
  sarvam.on("message", (raw) => {
    if (over) return;
    let m: any;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.type === "error") return fail(String(m.data?.error ?? "error"));
    if (m.type === "events" && m.data?.signal_type === "START_SPEECH") {
      speaking = true; transcribed = false;
      arm(WAIT.speaking);
    } else if (m.type === "events" && m.data?.signal_type === "END_SPEECH") {
      speaking = false;
      arm(transcribed ? WAIT.more : WAIT.transcript);
    } else if (m.type === "data") {
      transcribed = true;
      heard = `${heard} ${String(m.data?.transcript ?? "").trim()}`.trim();
      // A cough gives an empty transcript: keep waiting for words.
      if (!speaking) arm(heard ? WAIT.more : WAIT.start);
    }
  });
}

const streams = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

export function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
  socket.on("error", () => {});
  const [, id = "", given = ""] = /^\/plivo\/stream\/(\w+)\/(\w+)$/.exec(new URL(req.url ?? "/", "http://x").pathname) ?? [];
  const want = Buffer.from(token(id)), got = Buffer.from(given);
  const ok = !!config.sarvam.key && !!config.plivo.token && got.length === want.length && timingSafeEqual(got, want) && getCall(id)?.status === "active";
  if (!ok) { console.error("Refused an audio stream"); return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); }
  streams.handleUpgrade(req, socket, head, (ws) => listenTo(ws, id));
}
