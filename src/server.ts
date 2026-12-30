import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { afterTransfer, draftCalls, phrases, type Step } from "./assistant.ts";
import { connect, createCall, currentTurn, delivered, finishCall, guess, hear, prepare, silence, takeGuess } from "./calls.ts";
import { config, phoneReady } from "./config.ts";
import { all, contactByPhone, get, getCall, getSettings, run, setSetting, type CallRow, type Contact, type Line } from "./db.ts";
import { checkSarvam, earsWork, forget, streamPath, takeResult, upgrade } from "./ears.ts";
import { normalizePhone } from "./phone.ts";
import { dialOwner, hangup, listen, listenByStream, redirect, speak, url, validSignature, xml } from "./plivo.ts";
import { startScheduler } from "./scheduler.ts";
import { fromLocal, REPEATS, withinHours } from "./time.ts";

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const fail = (status: number, message: string): never => { throw new HttpError(status, message); };

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 100_000) fail(413, "Too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const within = <T>(job: Promise<T>, ms: number): Promise<T | null> => {
  let timer: NodeJS.Timeout;
  return Promise.race([job, new Promise<null>((r) => { timer = setTimeout(r, ms, null); })]).finally(() => clearTimeout(timer));
};

// ---------- Phone line ----------

const ask = (id: string, text: string, retry = false) => {
  const { language } = getCall(id)!;
  return xml(earsWork(id) ? listenByStream(id, text, language, streamPath(id)) : listen(id, text, language, retry));
};

function render(id: string, step: Step): string {
  const { language, silences } = getCall(id)!;
  if (step.next === "listen") {
    takeGuess(id); // belongs to what was said before
    return ask(id, step.say, silences % 2 === 1);
  }
  if (step.next === "transfer") return xml(speak(step.say, language), dialOwner(id));
  return xml(speak(step.say, language), hangup());
}

/** Replies when the turn is ready. Otherwise a quick "okay" so the line never seems dead, then "one moment", then silence. */
async function waitForTurn(id: string, stage: "turn" | "wait" | "longer"): Promise<string> {
  const job = currentTurn(id);
  if (!job) return ask(id, "");
  const step = await within(job, { turn: 600, wait: 4000, longer: 8000 }[stage]);
  if (!step) {
    const { language } = getCall(id)!;
    const filler = { turn: phrases(language).ack, wait: phrases(language).wait, longer: "" }[stage];
    return xml(speak(filler, language), redirect(`/plivo/${stage === "turn" ? "wait" : "longer"}/${id}`));
  }
  delivered(id);
  return render(id, step);
}

export async function phoneRoute(action: string, id: string | undefined, body: Record<string, string>): Promise<string> {
  if (action === "inbound") {
    const from = normalizePhone("+" + (body.From ?? "").replace(/^\+/, "")) ?? "";
    // An unanswered transfer can be forwarded straight back to us. Break that loop.
    if (from && from === config.plivo.number) return xml(hangup("busy"));
    if (contactByPhone(from)?.kind === "blocked") return xml(hangup("rejected"));
    const call = get<CallRow>("SELECT * FROM calls WHERE uuid = ?", body.CallUUID ?? "")
      ?? createCall({ direction: "inbound", phone: from, uuid: body.CallUUID || undefined });
    return ask(call.id, connect(call.id));
  }
  if (action === "hangup") {
    // Incoming calls share one hang-up address, so they are found by Plivo's id.
    const call = id ? getCall(id) : get<CallRow>("SELECT * FROM calls WHERE uuid = ?", body.CallUUID ?? "");
    if (call) forget(call.id);
    if (call) finishCall(call.id, body.HangupCauseName || body.HangupCause || body.CallStatus || "").catch((e) => console.error("finish:", e));
    return xml();
  }
  const call = id ? getCall(id) : undefined;
  if (!call || call.simulated) return fail(404, "Unknown call");
  if (action === "whisper") {
    return xml(speak(`Call from ${call.transfer_reason || call.name}. Press 1 to accept, or hang up to let me take a message.`, "en-IN"));
  }
  if (action === "interim") {
    guess(call.id, `${body.StableSpeech ?? ""} ${body.UnstableSpeech ?? ""}`.trim().slice(0, 4000));
    return xml();
  }
  if (call.status === "ended") return xml(hangup());
  switch (action) {
    case "answered": return ask(call.id, connect(call.id));
    case "turn": {
      const heard = (body.Speech ?? "").trim().slice(0, 4000) || (currentTurn(call.id) ? "" : takeGuess(call.id));
      if (!heard && !currentTurn(call.id)) return render(call.id, silence(call.id));
      void hear(call.id, heard);
      return waitForTurn(call.id, "turn");
    }
    case "heard": {
      const result = takeResult(call.id);
      if (currentTurn(call.id)) return waitForTurn(call.id, "turn");
      return result === "failed" ? ask(call.id, phrases(call.language).unheard) : render(call.id, silence(call.id));
    }
    case "wait": case "longer": return waitForTurn(call.id, action);
    case "silence": {
      const heard = takeGuess(call.id);
      if (!heard) return render(call.id, silence(call.id));
      void hear(call.id, heard);
      return waitForTurn(call.id, "turn");
    }
    case "dialed": return render(call.id, afterTransfer(call.id, body.DialStatus === "completed"));
    default: return fail(404, "Not found");
  }
}

// ---------- Dashboard ----------

const session = () => createHmac("sha256", config.password).update("callai-session-v1").digest("hex");
const same = (a: string, b: string) => {
  const key = randomBytes(16);
  const h = (s: string) => createHmac("sha256", key).update(s).digest();
  return timingSafeEqual(h(a), h(b));
};
const signedIn = (req: IncomingMessage) => {
  const cookie = /(?:^|;\s*)callai=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
  return !!cookie && same(cookie, session());
};
let badLogins: number[] = [];

const Phone = z.string().transform((v, ctx) => normalizePhone(v) ?? (ctx.addIssue({ code: "custom", message: "not a valid phone number" }), z.NEVER));
const Lang = z.enum(["en-IN", "hi-IN"]);
const ContactBody = z.object({
  id: z.number().int().optional(), name: z.string().trim().min(1).max(80), phone: Phone,
  kind: z.enum(["team", "vip", "other", "blocked"]), language: Lang, notes: z.string().trim().max(1000).default(""),
});
const TasksBody = z.object({
  calls: z.array(z.object({
    contact_id: z.number().int().nullish(), name: z.string().trim().max(80).default(""), phone: z.string().nullish(),
    goal: z.string().trim().min(3).max(2000), when: z.string().nullish(), repeat: z.enum(REPEATS).default("none"),
  })).min(1).max(50),
});
const SettingsBody = z.object({ availability: z.enum(["available", "busy", "dnd"]), statusNote: z.string().trim().max(300) });
const CommandBody = z.object({ text: z.string().trim().min(3).max(2000) });
const SimBody = z.object({ direction: z.enum(["inbound", "outbound"]), name: z.string().trim().max(80).default(""), goal: z.string().trim().max(2000).default(""), language: Lang });
const SayBody = z.object({ text: z.string().trim().min(1).max(2000) });

function addTasks(body: z.infer<typeof TasksBody>) {
  if (!phoneReady()) fail(400, "The phone line is not set up yet. Add the Plivo settings, or use the simulator.");
  const now = Date.now();
  const rows = body.calls.map((c) => {
    const contact = c.contact_id ? get<Contact>("SELECT * FROM contacts WHERE id = ?", c.contact_id) : undefined;
    if (c.contact_id && !contact) fail(400, `${c.name || "That contact"} is no longer in the contact list`);
    const phone = contact?.phone ?? normalizePhone(c.phone ?? "") ?? fail(400, `${c.name || "One call"} has no valid phone number`);
    if ((contact ?? contactByPhone(phone))?.kind === "blocked") fail(400, `${contact?.name ?? phone} is blocked`);
    if (phone === config.plivo.number) fail(400, "That is the assistant's own number");
    const at = c.when ? fromLocal(c.when) ?? fail(400, "Give the time as YYYY-MM-DDTHH:mm") : now;
    if (at < now - 60_000) fail(400, `The time for ${contact?.name ?? c.name} is in the past`);
    if (!withinHours(at)) fail(400, `Calls are only placed from ${config.callFrom}:00 to ${config.callUntil}:00. Pick a time in those hours.`);
    return { name: contact?.name ?? (c.name || `+${phone}`), phone, goal: c.goal, at, repeat: c.repeat };
  });
  for (const r of rows)
    run("INSERT INTO tasks (name, phone, goal, anchor_at, next_at, repeat, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", r.name, r.phone, r.goal, r.at, r.at, r.repeat, now);
  return { added: rows.length };
}

const simCall = (id: string) => {
  const call = getCall(id);
  if (!call?.simulated) return fail(404, "Unknown practice call");
  if (call.status === "ended") return fail(409, "This practice call has ended");
  return call;
};
async function simStep(id: string, step: Step) {
  if (step.next === "hangup") void finishCall(id);
  const call = getCall(id)!;
  const last = (JSON.parse(call.transcript) as Line[]).findLast((l) => l.who === "event" && l.text.startsWith("Assistant error"));
  return { id, ...step, problem: call.failures ? last?.text : undefined };
}

async function api(method: string, path: string, body: unknown): Promise<unknown> {
  const [, , resource, id, action] = path.split("/");
  switch (`${method} ${resource}${id ? "/:id" : ""}${action ? "/" + action : ""}`) {
    case "GET state": return {
      owner: config.ownerName, timezone: config.timezone, phoneReady: phoneReady(), number: config.plivo.number,
      transferReady: !!config.ownerPhone, hours: [config.callFrom, config.callUntil], language: config.language,
      settings: getSettings(),
      contacts: all("SELECT * FROM contacts ORDER BY name COLLATE NOCASE"),
      tasks: all("SELECT * FROM tasks WHERE status IN ('scheduled','calling') ORDER BY next_at"),
      past: all("SELECT * FROM tasks WHERE status NOT IN ('scheduled','calling') ORDER BY id DESC LIMIT 20"),
      calls: all("SELECT id, direction, name, phone, status, started_at, ended_at, outcome, summary, notes FROM calls WHERE simulated = 0 ORDER BY started_at DESC LIMIT 100"),
    };
    case "GET calls/:id":
      return get("SELECT id, direction, name, phone, goal, status, started_at, ended_at, outcome, summary, notes, transcript FROM calls WHERE id = ?", id) ?? fail(404, "Unknown call");
    case "PUT settings": {
      const s = SettingsBody.parse(body);
      setSetting("availability", s.availability);
      setSetting("statusNote", s.statusNote);
      return getSettings();
    }
    case "POST contacts": {
      const c = ContactBody.parse(body);
      const clash = contactByPhone(c.phone);
      if (clash && clash.id !== c.id) fail(409, `That number is already saved as ${clash.name}`);
      if (c.id) run("UPDATE contacts SET name = ?, phone = ?, kind = ?, language = ?, notes = ? WHERE id = ?", c.name, c.phone, c.kind, c.language, c.notes, c.id);
      else run("INSERT INTO contacts (name, phone, kind, language, notes) VALUES (?, ?, ?, ?, ?)", c.name, c.phone, c.kind, c.language, c.notes);
      return { ok: true };
    }
    case "DELETE contacts/:id": run("DELETE FROM contacts WHERE id = ?", Number(id)); return { ok: true };
    case "POST command": {
      const { text } = CommandBody.parse(body);
      return draftCalls(text).catch((e) => fail(502, `Claude could not read that: ${e instanceof Error ? e.message : e}`));
    }
    case "POST tasks": return addTasks(TasksBody.parse(body));
    case "POST tasks/:id/cancel":
      run("UPDATE tasks SET status = 'cancelled' WHERE id = ? AND status IN ('scheduled','calling')", Number(id));
      return { ok: true };
    case "POST sim": {
      const s = SimBody.parse(body);
      if (s.direction === "outbound" && s.goal.length < 3) fail(400, "Say what the call is for");
      const call = createCall({ direction: s.direction, phone: "", name: s.name || (s.direction === "outbound" ? "a colleague" : ""), goal: s.goal, language: s.language, simulated: true });
      if (call.direction === "outbound") await prepare(call.id);
      return { id: call.id, say: connect(call.id), next: "listen" };
    }
    case "POST sim/:id/say": {
      simCall(id);
      const step = await hear(id, SayBody.parse(body).text);
      delivered(id);
      return simStep(id, step);
    }
    case "POST sim/:id/transfer":
      simCall(id);
      return simStep(id, afterTransfer(id, z.object({ answered: z.boolean() }).parse(body).answered));
    case "POST sim/:id/end": simCall(id); await finishCall(id); return getCallSummary(id);
    default: return fail(404, "Not found");
  }
}
const getCallSummary = (id: string) => get("SELECT outcome, summary, notes FROM calls WHERE id = ?", id);

// ---------- HTTP ----------

const page = readFileSync(new URL("../public/index.html", import.meta.url));

async function handle(req: IncomingMessage, res: ServerResponse) {
  const method = req.method ?? "GET";
  const path = new URL(req.url ?? "/", "http://x").pathname;
  const json = (status: number, value: unknown, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(value));
  };
  try {
    if (path === "/healthz") return json(200, { ok: true });
    if (path.startsWith("/plivo/") && method === "POST") {
      const body = Object.fromEntries(new URLSearchParams(await readBody(req)));
      const h = (n: string) => String(req.headers[n] ?? "");
      if (!validSignature(url(req.url ?? ""), body, h("x-plivo-signature-v3-nonce"), h("x-plivo-signature-v3"))) {
        console.error(`Refused ${path.split("/").slice(0, 3).join("/")}: bad signature`);
        return json(403, { error: "Bad signature" });
      }
      const [, , action, id] = path.split("/");
      const out = await phoneRoute(action, id, body);
      res.writeHead(200, { "content-type": "application/xml; charset=utf-8" });
      return res.end(out);
    }
    if (path === "/" && method === "GET") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      });
      return res.end(page);
    }
    if (path.startsWith("/api/")) {
      // Requiring JSON keeps other websites' forms from posting here with the owner's cookie.
      if (method !== "GET" && !String(req.headers["content-type"]).startsWith("application/json")) fail(415, "Send JSON");
      let body: unknown = {};
      if (method !== "GET") try { body = JSON.parse((await readBody(req)) || "{}"); } catch (e) { if (e instanceof HttpError) throw e; fail(400, "Bad JSON"); }
      if (path === "/api/login" && method === "POST") {
        badLogins = badLogins.filter((t) => t > Date.now() - 15 * 60_000);
        if (badLogins.length >= 20) fail(429, "Too many wrong passwords. Try again in 15 minutes.");
        if (!same(String((body as any)?.password ?? ""), config.password)) { badLogins.push(Date.now()); fail(401, "Wrong password"); }
        const secure = config.publicUrl.startsWith("https:") ? "; Secure" : "";
        return json(200, { ok: true }, { "set-cookie": `callai=${session()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}` });
      }
      if (!signedIn(req)) fail(401, "Sign in");
      return json(200, await api(method, path, body));
    }
    fail(404, "Not found");
  } catch (err) {
    if (res.headersSent) return res.end();
    if (err instanceof HttpError) return json(err.status, { error: err.message });
    if (err instanceof z.ZodError) return json(400, { error: err.issues.map((i) => `${i.path.join(" ")}: ${i.message}`).join("; ") });
    console.error(`${method} ${path}:`, err);
    json(500, { error: "Something went wrong. See the server log." });
  }
}

export const server = createServer((req, res) => void handle(req, res));
server.on("upgrade", upgrade);

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (config.password.length < 10) {
    console.error("Set DASHBOARD_PASSWORD (at least 10 characters) in .env first.");
    process.exit(1);
  }
  server.listen(config.port, () => {
    console.log(`Dashboard: ${config.publicUrl}`);
    console.log(phoneReady() ? `Phone line: +${config.plivo.number}` : "Phone line: not set up, simulator only");
  });
  if (config.sarvam.key) void checkSarvam().then((r) => console.log(`Hindi speech service: ${r}`));
  startScheduler();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
}
