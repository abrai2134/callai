import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { config, type Language } from "./config.ts";
import type { Repeat } from "./time.ts";

mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(config.dataDir, "callai.db"));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'other', language TEXT NOT NULL, notes TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL, goal TEXT NOT NULL,
  anchor_at INTEGER NOT NULL, next_at INTEGER NOT NULL, repeat TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled', attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER, report TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY, uuid TEXT UNIQUE, direction TEXT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL,
  task_id INTEGER, goal TEXT NOT NULL DEFAULT '', language TEXT NOT NULL, simulated INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
  greeting TEXT NOT NULL DEFAULT '', system TEXT NOT NULL DEFAULT '', silences INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
  messages TEXT NOT NULL DEFAULT '[]', pending TEXT NOT NULL DEFAULT '[]', transcript TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '[]', transfer_reason TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS calls_started ON calls(started_at);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

export type ContactKind = "team" | "vip" | "other" | "blocked";
export interface Contact { id: number; name: string; phone: string; kind: ContactKind; language: Language; notes: string }
export interface Task {
  id: number; name: string; phone: string; goal: string; anchor_at: number; next_at: number; repeat: Repeat;
  status: "scheduled" | "calling" | "done" | "failed" | "cancelled"; attempts: number; claimed_at: number | null;
  report: string; created_at: number;
}
export interface Line { who: "assistant" | "caller" | "event"; text: string; at: number }
export interface CallRow {
  id: string; uuid: string | null; direction: "inbound" | "outbound"; name: string; phone: string;
  task_id: number | null; goal: string; language: Language; simulated: number;
  status: "ringing" | "active" | "ended"; started_at: number; ended_at: number | null;
  greeting: string; system: string; silences: number; failures: number;
  /** JSON columns */
  messages: string; pending: string; transcript: string; notes: string;
  transfer_reason: string; outcome: string; summary: string;
}

export const all = <T>(sql: string, ...args: SQLInputValue[]) => db.prepare(sql).all(...args) as T[];
export const get = <T>(sql: string, ...args: SQLInputValue[]) => db.prepare(sql).get(...args) as T | undefined;
export const run = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).run(...args);

export const getCall = (id: string) => get<CallRow>("SELECT * FROM calls WHERE id = ?", id);
export const getTask = (id: number) => get<Task>("SELECT * FROM tasks WHERE id = ?", id);
export const contactByPhone = (phone: string) => get<Contact>("SELECT * FROM contacts WHERE phone = ?", phone);

/** Columns come from code, never from a request. */
export function patchCall(id: string, values: Partial<CallRow>) {
  const keys = Object.keys(values);
  run(`UPDATE calls SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...(Object.values(values) as SQLInputValue[]), id);
}

export function addLine(id: string, who: Line["who"], text: string) {
  if (!text) return;
  run("UPDATE calls SET transcript = json_insert(transcript, '$[#]', json(?)) WHERE id = ?", JSON.stringify({ who, text, at: Date.now() }), id);
}

export type Availability = "available" | "busy" | "dnd";
export function getSettings(): { availability: Availability; statusNote: string } {
  const m = Object.fromEntries(all<{ key: string; value: string }>("SELECT * FROM settings").map((r) => [r.key, r.value]));
  return { availability: (m.availability as Availability) ?? "available", statusNote: m.statusNote ?? "" };
}
export function setSetting(key: string, value: string) {
  run("INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
}
