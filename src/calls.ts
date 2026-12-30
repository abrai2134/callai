import { randomBytes } from "node:crypto";
import { greetingFor, openingFor, phrases, respond, summarize, type Step } from "./assistant.ts";
import { config, type Language } from "./config.ts";
import { addLine, contactByPhone, getCall, getTask, patchCall, run, type CallRow, type Line, type Task } from "./db.ts";
import { notify } from "./notify.ts";
import { human, nextAllowed, nextOccurrence } from "./time.ts";

export function createCall(o: { direction: CallRow["direction"]; phone: string; name?: string; goal?: string; taskId?: number; uuid?: string; simulated?: boolean; language?: Language }): CallRow {
  const contact = contactByPhone(o.phone);
  const id = randomBytes(12).toString("hex");
  const language = o.language ?? contact?.language ?? config.language;
  const name = o.name || contact?.name || (o.phone ? `+${o.phone}` : "Unknown caller");
  const greeting = greetingFor({ direction: o.direction, language });
  run(`INSERT INTO calls (id, uuid, direction, name, phone, task_id, goal, language, simulated, status, started_at, greeting)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ringing', ?, ?)`,
    id, o.uuid ?? null, o.direction, name, o.phone, o.taskId ?? null, o.goal ?? "", language, o.simulated ? 1 : 0, Date.now(), greeting);
  return getCall(id)!;
}

/** Writes the opening of an outgoing call. Without one in good time, the call keeps its plain greeting. */
export async function prepare(id: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("timed out")), 12_000); });
    patchCall(id, { greeting: await Promise.race([openingFor(getCall(id)!), late]) });
  } catch (err) {
    console.error(`[call ${id}] opening failed:`, err instanceof Error ? err.message : err);
  } finally { clearTimeout(timer); }
}

/** The other side picked up (or we did). Returns the opening line. Safe to call twice. */
export function connect(id: string): string {
  const changed = run("UPDATE calls SET status = 'active', started_at = ? WHERE id = ? AND status = 'ringing'", Date.now(), id).changes;
  const call = getCall(id)!;
  if (changed) addLine(id, "assistant", call.greeting);
  return call.greeting;
}

// A turn runs once even if Plivo repeats its request, and can outlive the request that began it.
const turns = new Map<string, Promise<Step>>();

export function hear(id: string, text: string): Promise<Step> {
  const running = turns.get(id);
  if (running) return running;
  patchCall(id, { silences: 0 });
  const job = respond(id, text);
  turns.set(id, job);
  return job;
}
export const currentTurn = (id: string) => turns.get(id);

// Plivo sometimes hears words but never sends them as a finished reply. Its running guesses are kept here as a fallback.
const guesses = new Map<string, string>();
export const guess = (id: string, text: string) => { if (text) guesses.set(id, text); };
export const takeGuess = (id: string) => { const g = guesses.get(id) ?? ""; guesses.delete(id); return g; };
export const delivered = (id: string) => { turns.delete(id); };

export function silence(id: string): Step {
  const call = getCall(id)!;
  const silences = call.silences + 1;
  patchCall(id, { silences });
  const p = phrases(call.language);
  // On our own calls, the first time say the last thing again: they may have missed it.
  const last = (JSON.parse(call.transcript) as Line[]).findLast((l) => l.who === "assistant")?.text.replace(p.outbound, "").trim();
  const again = call.direction === "outbound" && silences === 1 && last ? `${p.unheard} ${last}` : p.there;
  const step: Step = silences >= 3 ? { say: p.bye, next: "hangup" } : { say: again, next: "listen" };
  addLine(id, "event", "No speech was recognised");
  addLine(id, "assistant", step.say);
  return step;
}

/** Runs once per call, however often it is triggered. */
export async function finishCall(id: string, reason = ""): Promise<void> {
  const before = getCall(id);
  if (!before || before.status === "ended") return;
  if (!run("UPDATE calls SET status = 'ended', ended_at = ? WHERE id = ? AND status != 'ended'", Date.now(), id).changes) return;
  await turns.get(id)?.catch(() => {});
  turns.delete(id);
  guesses.delete(id);

  const call = getCall(id)!;
  const spoke = (JSON.parse(call.transcript) as Line[]).some((l) => l.who === "caller");
  let outcome = "not_reached";
  let summary = call.direction === "inbound" ? "The caller hung up without speaking." : `No answer from ${call.name}.${reason ? ` (${reason})` : ""}`;
  // Answered and long enough to have heard us: report it, and do not ring them again with the same message.
  const played = call.direction === "outbound" && before.status === "active" && Date.now() - call.started_at > 8000;
  if (!spoke && played) {
    outcome = "partial";
    summary = `${call.name} answered, but no reply was heard. They probably heard the message; please check with them.`;
  }
  if (spoke) {
    try {
      ({ outcome, summary } = await summarize(call));
    } catch (err) {
      console.error(`[call ${id}] summary failed:`, err instanceof Error ? err.message : err);
      outcome = "partial";
      summary = "The call took place, but no summary could be written. Read the transcript.";
    }
  }
  patchCall(id, { outcome, summary });
  if (call.simulated) return;

  const after = call.task_id ? settleTask(call.task_id, outcome !== "not_reached", summary) : "";
  // One alert per result: quiet while a retry is still to come.
  if (outcome !== "spam" && after !== "retry") {
    const notes = JSON.parse(call.notes) as string[];
    const task = call.task_id ? getTask(call.task_id) : undefined;
    await notify([
      `${call.direction === "inbound" ? "Call from" : "Called"} ${call.name}${call.phone ? ` (+${call.phone})` : ""}`, summary,
      ...notes.map((n) => `Message: ${n}`),
      ...(task?.status === "scheduled" ? [`Next call: ${human(task.next_at)}`] : []),
    ].join("\n"));
  }
}

/** Moves a task on after an attempt. Leaves it alone if it was rescheduled or cancelled meanwhile. */
export function settleTask(id: number, reached: boolean, report: string): "done" | "retry" | "failed" | "" {
  const task = getTask(id);
  if (!task) return "";
  run("UPDATE tasks SET report = ? WHERE id = ?", report, id);
  if (task.status !== "calling") return "";
  const now = Date.now();
  if (!reached && task.attempts < config.maxAttempts) {
    run("UPDATE tasks SET status = 'scheduled', next_at = ? WHERE id = ?", nextAllowed(now + config.retryMinutes * 60_000), id);
    return "retry";
  }
  const next = nextOccurrence(task.anchor_at, task.repeat, now);
  if (next) run("UPDATE tasks SET status = 'scheduled', next_at = ?, attempts = 0 WHERE id = ?", next, id);
  else run("UPDATE tasks SET status = ? WHERE id = ?", reached ? "done" : "failed", id);
  return reached ? "done" : "failed";
}

export const placeTask = (task: Task) =>
  createCall({ direction: "outbound", phone: task.phone, name: task.name, goal: task.goal, taskId: task.id });
