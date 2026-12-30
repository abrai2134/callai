import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, mock, test } from "node:test";

Object.assign(process.env, {
  OWNER_NAME: "Asha", OWNER_PHONE: "9800000001", TIMEZONE: "Asia/Kolkata", DASHBOARD_PASSWORD: "test-password-1",
  PUBLIC_URL: "https://calls.example.com", PLIVO_AUTH_ID: "MAID", PLIVO_AUTH_TOKEN: "secret", PLIVO_NUMBER: "912200000000",
  DATA_DIR: mkdtempSync(join(tmpdir(), "callai-")), CLAUDE_MODEL: "claude-opus-5-6", DEFAULT_LANGUAGE: "en-IN",
  TELEGRAM_BOT_TOKEN: "", SARVAM_API_KEY: "", SARVAM_URL: "", CALL_FROM_HOUR: "9", CALL_UNTIL_HOUR: "21", MAX_ATTEMPTS: "3", RETRY_MINUTES: "15",
});
const { server, phoneRoute } = await import("../src/server.ts");
const { setModel } = await import("../src/claude.ts");
const { finishCall } = await import("../src/calls.ts");
const { tick } = await import("../src/scheduler.ts");
const { fromLocal, toLocal, nextOccurrence, nextAllowed } = await import("../src/time.ts");
const { normalizePhone } = await import("../src/phone.ts");
const { signatureFor, dialOwner, listen, listenByStream } = await import("../src/plivo.ts");
const db = await import("../src/db.ts");
const { config } = await import("../src/config.ts");
const { checkSarvam, toPcm } = await import("../src/ears.ts");
const { WebSocket, WebSocketServer } = await import("ws");
const plivo = createRequire(import.meta.url)("plivo");

// ---- a scripted model ----
type Reply = { text?: string; tool?: [string, object]; json?: object; stop?: string; delay?: number };
let script: Reply[] = [];
let sent: any[] = [];
let n = 0;
const model = async (params: any) => {
  sent.push(JSON.parse(JSON.stringify(params)));
  const r = script.shift();
  if (!r) throw new Error("script ran out");
  if (r.delay) await new Promise((ok) => setTimeout(ok, r.delay));
  const content: any[] = [];
  if (r.text) content.push({ type: "text", text: r.text });
  if (r.json) content.push({ type: "text", text: JSON.stringify(r.json) });
  if (r.tool) content.push({ type: "tool_use", id: `t${++n}`, name: r.tool[0], input: r.tool[1] });
  return { content, stop_reason: r.stop ?? (r.tool ? "tool_use" : "end_turn") } as any;
};
const done = { json: { summary: "Dispatch is done.", outcome: "completed" } };

let base = "";
before(async () => { await new Promise<void>((ok) => server.listen(0, ok)); base = `http://localhost:${(server.address() as any).port}`; });
after(() => { server.close(); server.closeAllConnections(); });
beforeEach(() => {
  mock.timers.reset();
  setModel(model); script = []; sent = [];
  for (const t of ["calls", "tasks", "contacts", "settings"]) db.run(`DELETE FROM ${t}`);
});

const inbound = async (from = "919811111111") => {
  const out = await phoneRoute("inbound", undefined, { From: from, CallUUID: `u${++n}` });
  return { out, id: /turn\/(\w+)/.exec(out)?.[1] ?? "" };
};
const NOON = fromLocal("2030-01-07T12:00")!; // a Monday
const addTask = (repeat = "none", at = NOON) =>
  Number(db.run("INSERT INTO tasks (name, phone, goal, anchor_at, next_at, repeat, created_at) VALUES ('Ravi','919822222222','Ask status',?,?,?,0)", at, at, repeat).lastInsertRowid);

test("phone numbers", () => {
  for (const s of ["98200 12345", "+91 98200-12345", "09820012345", "0091 9820012345", "919820012345"]) assert.equal(normalizePhone(s), "919820012345");
  for (const s of ["112", "abc", "", "+0123456789"]) assert.equal(normalizePhone(s), null);
});

test("time: local conversion, repeats and allowed hours", () => {
  assert.equal(new Date(fromLocal("2030-01-01T09:30")!).toISOString(), "2030-01-01T04:00:00.000Z");
  assert.equal(fromLocal("2030-02-31T09:30"), null);
  const friday = fromLocal("2030-01-04T18:00")!;
  assert.equal(toLocal(nextOccurrence(friday, "weekdays", friday)!), "2030-01-07T18:00");
  assert.equal(toLocal(nextOccurrence(friday, "daily", friday + 400 * 86_400_000 + 1)!), "2031-02-09T18:00");
  assert.equal(toLocal(nextOccurrence(friday, "weekly", friday + 1)!), "2030-01-11T18:00");
  assert.equal(nextOccurrence(friday, "none", friday), null);
  assert.equal(toLocal(nextAllowed(fromLocal("2030-01-04T21:00")!)), "2030-01-05T09:00");
  assert.equal(toLocal(nextAllowed(fromLocal("2030-01-04T03:00")!)), "2030-01-04T09:00");
});

test("signatures match Plivo's own library", () => {
  const u = "https://calls.example.com/plivo/turn/abc", params = { Speech: "hi & नमस्ते", From: "919811111111", CallUUID: "x", Empty: "" };
  assert.equal(plivo.validateV3Signature("POST", u, "123", "secret", signatureFor(u, params, "123", "secret"), { ...params }), true);
  assert.equal(plivo.validateV3Signature("POST", u, "123", "secret", signatureFor(u, {}, "123", "secret"), {}), true);
});

test("XML uses only attributes Plivo's library knows", () => {
  const r = plivo.Response();
  const check = (xml: string, el: string, make: (a: object) => void) => {
    const attrs = Object.fromEntries([...new RegExp(`<${el} ([^>]*?)/?>`).exec(xml)![1].matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    assert.doesNotThrow(() => make(attrs));
  };
  check(listen("a", "Hi <b> & bye", "en-IN"), "GetInput", (a) => r.addGetInput(a));
  check(listen("a", "Hi", "en-IN"), "Speak", (a) => r.addSpeak("Hi", a));
  check(dialOwner("a"), "Dial", (a) => r.addDial(a));
  check(listenByStream("a", "Hi", "hi-IN", "/x"), "Stream", (a) => r.addStream("wss://x", a));
  const xml = listen("a", "Hi <b> & bye", "en-IN");
  assert.match(xml, /Hi &lt;b&gt; &amp; bye<\/Speak><GetInput /);
  assert.match(xml, /speechModel="default" hints="Asha" speechEndTimeout="2"/);
});

test("webhooks need a valid signature", async () => {
  const path = "/plivo/inbound", body = { From: "919811111111", CallUUID: "sig1" };
  const post = (sig: string) => fetch(base + path, { method: "POST", body: new URLSearchParams(body), headers: { "x-plivo-signature-v3": sig, "x-plivo-signature-v3-nonce": "9" } });
  assert.equal((await post("forged")).status, 403);
  const ok = await post(signatureFor("https://calls.example.com" + path, body, "9", "secret"));
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /you have reached Asha/);
});

test("answers, takes a message, says goodbye, writes notes", async () => {
  const { id } = await inbound();
  script = [
    { tool: ["take_message", { from_name: "Meena", message: "Invoice 42 is due", callback_time: "after 5" }] },
    { text: "I have **noted** that. Anything else?" },
    { tool: ["end_call", { say: "Goodbye Meena." }] },
    { json: { summary: "Meena called about invoice 42.", outcome: "completed" } },
  ];
  assert.match(await phoneRoute("turn", id, { Speech: "Meena here, invoice 42 is due" }), /I have noted that/);
  assert.match(await phoneRoute("turn", id, { Speech: "No thanks" }), /Goodbye Meena\.<\/Speak><Hangup\/>/);
  await finishCall(id); await finishCall(id);
  const call = db.getCall(id)!;
  assert.equal(call.summary, "Meena called about invoice 42.");
  assert.deepEqual(JSON.parse(call.notes), ["Meena: Invoice 42 is due (call back: after 5)"]);
  assert.equal(script.length, 0);
  assert.equal(sent[0].system, sent[2].system);
  assert.equal(sent[0].fallbacks, "default");
});

test("transfers, and comes back when the owner does not answer", async () => {
  const { id } = await inbound();
  script = [{ tool: ["transfer_to_owner", { say: "Connecting you.", caller_name: "Dr Rao", reason: "test results", urgent: false }] }, { text: "I will tell them." }];
  const out = await phoneRoute("turn", id, { Speech: "Dr Rao, test results" });
  assert.match(out, /Connecting you\..*<Dial .*confirmKey="1".*<Number>919800000001<\/Number>/);
  assert.match(await phoneRoute("whisper", id, {}), /Dr Rao: test results\. Press 1/);
  assert.match(await phoneRoute("dialed", id, { DialStatus: "no-answer" }), /could not take the call/);
  await phoneRoute("turn", id, { Speech: "Ask them to call me" });
  const last = sent[1].messages.at(-1);
  assert.equal(last.content[0].type, "tool_result");
  assert.match(last.content[0].content, /did not pick up/);
  assert.equal(last.content[1].text, "Ask them to call me");
});

test("transfer rules hold even if the model tries anyway", async () => {
  const attempt = async (urgent: boolean) => {
    const { id } = await inbound();
    script = [{ tool: ["transfer_to_owner", { say: "Connecting.", caller_name: "X", reason: "chat", urgent }] }, { text: "Can I take a message?" }];
    return phoneRoute("turn", id, { Speech: "connect me" });
  };
  db.setSetting("availability", "dnd");
  assert.doesNotMatch(await attempt(true), /<Dial/);
  db.setSetting("availability", "busy");
  assert.doesNotMatch(await attempt(false), /<Dial/);
  script = []; assert.match(await attempt(true), /<Dial/);
  db.run("INSERT INTO contacts (name, phone, kind, language) VALUES ('Boss','919811111111','vip','en-IN')");
  script = []; assert.match(await attempt(false), /<Dial/);
});

test("breaks forwarding loops, refuses blocked callers, handles silence and hidden numbers", async () => {
  assert.match((await inbound("912200000000")).out, /<Hangup reason="busy"/);
  db.run("INSERT INTO contacts (name, phone, kind, language) VALUES ('Spam','919833333333','blocked','en-IN')");
  assert.match((await inbound("919833333333")).out, /<Hangup reason="rejected"/);
  const { id } = await inbound("anonymous");
  assert.equal(db.getCall(id)!.name, "Unknown caller");
  assert.match(await phoneRoute("silence", id, {}), /are you there/);
  await phoneRoute("silence", id, {});
  assert.match(await phoneRoute("silence", id, {}), /<Hangup/);
});

test("fills a slow turn, and a repeated webhook does not run it twice", async () => {
  const { id } = await inbound();
  script = [{ text: "Here is the answer.", delay: 5000 }];
  const [a, b] = await Promise.all([phoneRoute("turn", id, { Speech: "hello" }), phoneRoute("turn", id, { Speech: "hello" })]);
  assert.match(a, /Okay\./); assert.match(b, /plivo\/wait/);
  const c = await phoneRoute("wait", id, {});
  assert.match(c, /One moment/); assert.match(c, /plivo\/longer/);
  assert.match(await phoneRoute("longer", id, {}), /Here is the answer/);
  assert.equal(sent.length, 1);
});

test("model failures: asks again, then ends politely; cut-off tool calls never run", async () => {
  const { id } = await inbound();
  script = [{ tool: ["take_message", { from_name: "X", message: "half", callback_time: null }], stop: "max_tokens" }];
  assert.match(await phoneRoute("turn", id, { Speech: "a" }), /say it again/);
  assert.equal(db.getCall(id)!.notes, "[]");
  await phoneRoute("turn", id, { Speech: "b" });
  assert.match(await phoneRoute("turn", id, { Speech: "c" }), /having trouble.*<Hangup/);
});

test("switches to Hindi", async () => {
  const { id } = await inbound();
  script = [{ tool: ["set_language", { language: "hi-IN" }] }, { text: "जी, बताइए।" }];
  assert.match(await phoneRoute("turn", id, { Speech: "hindi mein baat karo" }), /Polly\.Aditi" language="hi-IN">जी, बताइए.*<GetInput [^>]*language="en-IN"/);
});

test("scheduled call: placed once, answered, reported", async () => {
  mock.timers.enable({ apis: ["Date"], now: NOON });
  const task = addTask(); const dialled: string[] = [];
  const dial = async (_: string, id: string) => { dialled.push(id); };
  script = [{ json: { question: "Is dispatch done?" } }];
  await tick(dial, NOON - 1000); assert.equal(dialled.length, 0);
  await tick(dial, NOON); await tick(dial, NOON); assert.equal(dialled.length, 1);
  assert.match(await phoneRoute("answered", dialled[0], {}), />Hello, I am calling from Asha\. I have a message for Ravi\. Is dispatch done\?<\/Speak><GetInput/);
  script = [{ tool: ["end_call", { say: "Thanks." }] }, done];
  await phoneRoute("turn", dialled[0], { Speech: "Dispatch is done" });
  assert.match(sent[1].system, /<purpose>Ask status<\/purpose>/);
  await finishCall(dialled[0]);
  assert.equal(db.getTask(task)!.status, "done");
  assert.equal(db.getTask(task)!.report, "Dispatch is done.");
});

test("outgoing call: unfinished speech is used, silence repeats the message, no redial once heard", async () => {
  mock.timers.enable({ apis: ["Date"], now: NOON });
  const task = addTask(); let id = "";
  script = [{ json: { question: "Please send all pending bills for unit 814." } }];
  await tick(async (_, c) => { id = c; }, NOON);
  assert.match(await phoneRoute("answered", id, {}), /interimSpeechResultsCallback="https:\/\/calls\.example\.com\/plivo\/interim\//);
  const again = await phoneRoute("silence", id, {});
  assert.match(again, />Sorry, I could not hear you\. I have a message for Ravi\. Please send all/);
  assert.match(again, /speechModel="command_and_search"/);
  mock.timers.setTime(NOON + 30_000);
  await finishCall(id);
  assert.match(db.getTask(task)!.report, /no reply was heard/);
  assert.equal(db.getTask(task)!.status, "done");

  addTask(); script = [{ json: { question: "Is it done?" } }];
  await tick(async (_, c) => { id = c; }, NOON);
  await phoneRoute("answered", id, {});
  await phoneRoute("interim", id, { StableSpeech: "yes", UnstableSpeech: "it is done" });
  script = [{ text: "Thank you, noted." }];
  assert.match(await phoneRoute("silence", id, {}), /Thank you, noted/);
  assert.equal(sent.at(-1).messages.at(-1).content.at(-1).text, "yes it is done");
  assert.match(await phoneRoute("silence", id, {}), /could not hear you\. Thank you, noted/);
});

test("no answer: retries, gives up after three, and a repeat moves to its next day", async () => {
  const task = addTask("weekdays", Date.now() - 1000);
  const dial = async () => {};
  for (let i = 1; i <= 3; i++) {
    db.run("UPDATE tasks SET next_at = ? WHERE id = ?", NOON, task);
    await tick(dial, NOON);
    assert.equal(db.getTask(task)!.attempts, i);
    await finishCall(db.get<any>("SELECT id FROM calls WHERE status != 'ended'")!.id, "no answer");
    assert.equal(db.getTask(task)!.status, "scheduled");
  }
  assert.equal(db.getTask(task)!.attempts, 0);
  assert.ok(db.getTask(task)!.next_at > Date.now());
  const once = addTask(); db.run("UPDATE tasks SET attempts = 2 WHERE id = ?", once);
  await tick(async () => { throw new Error("Plivo refused"); }, NOON);
  assert.equal(db.getTask(once)!.status, "failed");
});

test("Sarvam listening: hears a reply, reports silence, falls back when it fails", async () => {
  assert.deepEqual([0xff, 0x7f, 0x00, 0x80].map((b) => toPcm(Buffer.from([b])).readInt16LE()), [0, 0, -32124, 32124]);
  type Mode = "speak" | "error";
  let mode: Mode = "speak", asked = "", key: unknown, first: any;
  const fake = new WebSocketServer({ port: 0 });
  fake.on("connection", (ws, req) => {
    asked = req.url!; key = req.headers["api-subscription-key"]; first = undefined;
    const say = (type: string, data: object) => ws.send(JSON.stringify({ type, data }));
    ws.on("message", (m) => {
      if (first) return;
      first = JSON.parse(String(m));
      if (mode === "error") return say("error", { error: "no credits", code: "x" });
      say("events", { signal_type: "START_SPEECH" }); say("events", { signal_type: "END_SPEECH" }); say("data", { transcript: "हाँ" });
      say("events", { signal_type: "START_SPEECH" }); say("events", { signal_type: "END_SPEECH" }); say("data", { transcript: "कल bhej dunga" });
    });
  });
  await new Promise((ok) => fake.once("listening", ok));
  Object.assign(config.sarvam, { key: "k", url: `ws://localhost:${(fake.address() as any).port}` });
  try {
    const { out, id } = await phoneRoute("inbound", undefined, { From: "919811111111", CallUUID: `u${++n}` }).then((out) => ({ out, id: /heard\/(\w+)/.exec(out)![1] }));
    const address = /<Stream [^>]*keepCallAlive="true"[^>]*>wss:\/\/calls\.example\.com(\/plivo\/stream\/[^<]+)<\/Stream><Redirect/.exec(out)![1];
    const stream = async (path: string, audio = true) => {
      const ws = new WebSocket(base.replace("http", "ws") + path);
      ws.on("open", () => { ws.send(JSON.stringify({ event: "start" })); if (audio) ws.send(JSON.stringify({ event: "media", media: { payload: Buffer.alloc(1600, 0xff).toString("base64") } })); });
      return new Promise<string>((ok) => { ws.on("close", () => ok("closed")); ws.on("error", (e) => ok(e.message)); });
    };
    assert.match(await stream(address.slice(0, -1) + "x"), /403/);
    script = [{ text: "Noted, tomorrow." }];
    assert.equal(await stream(address), "closed");
    assert.match(asked, /language-code=unknown.*sample_rate=8000/); assert.equal(key, "k");
    assert.deepEqual([first.audio.sample_rate, Buffer.from(first.audio.data, "base64").length], [8000, 3200]);
    assert.match(await phoneRoute("heard", id, {}), /Noted, tomorrow.*<Stream/);
    assert.equal(sent.at(-1).messages.at(-1).content.at(-1).text, "हाँ कल bhej dunga");

    mode = "error";
    assert.equal(await stream(address), "closed");
    const back = await phoneRoute("heard", id, {});
    assert.match(back, /could not hear you.*<GetInput/); assert.doesNotMatch(back, /<Stream/);
    assert.match(await checkSarvam(), /NOT working \(no credits/);
  } finally { config.sarvam.key = ""; fake.close(); for (const c of fake.clients) c.terminate(); }
});

test("a large team is called three at a time", async () => {
  mock.timers.enable({ apis: ["Date"], now: NOON });
  for (let i = 0; i < 5; i++) addTask();
  const ids: string[] = [], dial = async (_: string, id: string) => { ids.push(id); };
  await tick(dial, NOON); await tick(dial, NOON);
  assert.equal(ids.length, 3);
  await finishCall(ids[0]);
  await tick(dial, NOON);
  assert.equal(ids.length, 4);
});

test("does not call outside allowed hours", async () => {
  const late = fromLocal("2030-01-07T22:00")!, task = addTask("none", late); let calls = 0;
  await tick(async () => { calls++; }, late);
  assert.equal(calls, 0);
  assert.equal(toLocal(db.getTask(task)!.next_at), "2030-01-08T09:00");
});

test("the person asks to be called later", async () => {
  const task = addTask(); let id = "";
  await tick(async (_, c) => { id = c; }, NOON);
  // No model reply was scripted, so the plain opening is used.
  assert.match(await phoneRoute("answered", id, {}), />Hello, I am calling from Asha\. I need a quick update from you\.</);
  sent = [];
  const later = toLocal(Date.now() + 3 * 86_400_000).slice(0, 10);
  script = [
    { tool: ["reschedule_call", { when: `${later}T23:30` }] }, { tool: ["reschedule_call", { when: `${later}T11:00` }] },
    { tool: ["end_call", { say: "I will call then." }] }, { json: { summary: "Busy, call later.", outcome: "partial" } },
  ];
  await phoneRoute("turn", id, { Speech: "call me later" });
  assert.equal(sent[1].messages.at(-1).content[0].is_error, true);
  await finishCall(id);
  assert.equal(db.getTask(task)!.status, "scheduled");
  assert.equal(toLocal(db.getTask(task)!.next_at), `${later}T11:00`);
  assert.match(await phoneRoute("answered", id, {}), /<Hangup\/>/);
});

test("dashboard: sign-in, contacts, drafts, tasks, simulator", async () => {
  assert.equal((await fetch(base + "/api/state")).status, 401);
  const call = async (method: string, path: string, body?: object, cookie = "") => {
    const r = await fetch(base + "/api/" + path, { method, body: body && JSON.stringify(body), headers: { "content-type": "application/json", cookie } });
    return { status: r.status, data: (await r.json()) as any, cookie: r.headers.get("set-cookie") };
  };
  assert.equal((await call("POST", "login", { password: "nope" })).status, 401);
  const cookie = (await call("POST", "login", { password: "test-password-1" })).cookie!.split(";")[0];
  const c = { name: "Ravi", phone: "98222 22222", kind: "team", language: "en-IN" };
  assert.equal((await call("POST", "contacts", c, cookie)).status, 200);
  assert.equal((await call("POST", "contacts", c, cookie)).status, 409);
  const contact = (await call("GET", "state", undefined, cookie)).data.contacts[0];
  const day = toLocal(Date.now() + 86_400_000).slice(0, 10);
  const draft = { contact_id: contact.id, name: "Ravi", phone: null, goal: "Ask for status", when: `${day}T18:00`, repeat: "weekdays" };
  script = [{ json: { calls: [draft], problem: null } }];
  assert.deepEqual((await call("POST", "command", { text: "ask my team for status" }, cookie)).data.calls, [draft]);
  assert.equal((await call("POST", "tasks", { calls: [draft] }, cookie)).data.added, 1);
  assert.equal((await call("POST", "tasks", { calls: [{ ...draft, when: `${day}T23:00` }] }, cookie)).status, 400);
  assert.equal((await call("POST", "tasks", { calls: [{ ...draft, when: "2020-01-01T10:00" }] }, cookie)).status, 400);
  const sim = (await call("POST", "sim", { direction: "inbound", language: "en-IN" }, cookie)).data;
  script = [{ text: "How can I help?" }, { json: { summary: "Test.", outcome: "partial" } }];
  assert.equal((await call("POST", `sim/${sim.id}/say`, { text: "Hi" }, cookie)).data.say, "How can I help?");
  assert.equal((await call("POST", `sim/${sim.id}/end`, {}, cookie)).data.summary, "Test.");
  await assert.rejects(phoneRoute("turn", sim.id, { Speech: "x" }), /Unknown call/);
});
