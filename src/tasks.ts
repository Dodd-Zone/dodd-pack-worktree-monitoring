// A task is linked by its id (T-0001), which never changes, and people see and type its project's key (ATLAS-12),
// which it gets anew when it moves to another project. So the records keep the id, and the key is looked up for each
// text and each answer. What is a key, and which task has it, is the core's own rule: the task store's `get`.

import path from "node:path";
import { openTaskStore, stateDirOf } from "./core.ts";

const TASK_ID = /^T-\d{4,}$/;

const storeOf = (home: string) => openTaskStore({ contentDir: path.join(home, "content"), stateDir: stateDirOf(home) });

/** The id of the task that somebody named by its id or its key; null when no task has that key. An id counts without a
 *  look, as it always did: its task may be deleted, or not be on this machine yet. */
export function taskIdOf(home: string, named: string): string | null {
  const id = named.trim().toUpperCase();
  return TASK_ID.test(id) ? id : storeOf(home).get(id)?.id ?? null;
}

/** The key of each of these tasks that has one, by id. Reads no task when none is asked for, and is empty when they can't be read. */
export function taskKeys(home: string, ids: Iterable<string | null>): Map<string, string> {
  const wanted = new Set([...ids].filter((id) => id !== null));
  const keys = new Map<string, string>();
  if (!wanted.size) return keys;
  try {
    for (const t of storeOf(home).list()) if (t.key && wanted.has(t.id)) keys.set(t.id, t.key);
  } catch {
    // The id is shown then.
  }
  return keys;
}
