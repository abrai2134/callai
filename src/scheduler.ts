import { finishCall, placeTask, prepare, settleTask } from "./calls.ts";
import { phoneReady } from "./config.ts";
import { all, contactByPhone, get, getTask, run, type CallRow, type Task } from "./db.ts";
import { placeCall } from "./plivo.ts";
import { nextAllowed, withinHours } from "./time.ts";

// Plivo allows 5 calls at once on Individual KYC. The rest wait their turn, which leaves room for incoming calls and transfers.
const MAX_AT_ONCE = 3;

type Dial = (to: string, callId: string) => Promise<void>;

export async function tick(dial: Dial = placeCall, now = Date.now()): Promise<void> {
  // Calls whose hang-up notice never came, for example because the server was down. Plivo ends calls at 20 minutes.
  for (const c of all<CallRow>("SELECT * FROM calls WHERE status != 'ended' AND started_at < ?", now - 25 * 60_000))
    await finishCall(c.id, "connection lost");
  // A crash between claiming a task and creating its call leaves no call to finish.
  for (const t of all<Task>("SELECT * FROM tasks WHERE status = 'calling' AND claimed_at < ?", now - 30 * 60_000))
    settleTask(t.id, false, "The call was interrupted.");

  const busy = get<{ n: number }>("SELECT count(*) AS n FROM calls WHERE status != 'ended' AND simulated = 0")!.n;
  for (const due of all<Task>("SELECT * FROM tasks WHERE status = 'scheduled' AND next_at <= ? ORDER BY next_at LIMIT ?", now, Math.max(0, MAX_AT_ONCE - busy))) {
    if (!withinHours(now)) {
      run("UPDATE tasks SET next_at = ? WHERE id = ? AND status = 'scheduled'", nextAllowed(now), due.id);
      continue;
    }
    // Claim it first, so that a task can never be dialled twice.
    if (!run("UPDATE tasks SET status = 'calling', attempts = attempts + 1, claimed_at = ? WHERE id = ? AND status = 'scheduled'", now, due.id).changes) continue;
    if (contactByPhone(due.phone)?.kind === "blocked") {
      run("UPDATE tasks SET status = 'cancelled', report = 'This contact is blocked.' WHERE id = ?", due.id);
      continue;
    }
    const call = placeTask(getTask(due.id)!);
    await prepare(call.id);
    try {
      await dial(due.phone, call.id);
    } catch (err) {
      console.error(`[task ${due.id}]`, err instanceof Error ? err.message : err);
      await finishCall(call.id, err instanceof Error ? err.message : "could not place the call");
    }
  }
}

export function startScheduler() {
  let busy = false;
  const beat = async () => {
    if (busy || !phoneReady()) return;
    busy = true;
    try { await tick(); } catch (err) { console.error("scheduler:", err); } finally { busy = false; }
  };
  setInterval(beat, 10_000);
  void beat();
}
