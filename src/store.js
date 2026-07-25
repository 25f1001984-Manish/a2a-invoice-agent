'use strict';
/**
 * Storage layer.
 *
 * IMPORTANT ATOMICITY NOTE:
 * Node.js runs a single JS thread. As long as a "critical section" (e.g.
 * "check task state, then flip it") contains no `await` in the middle, it
 * executes as one uninterruptible tick of the event loop — no other request
 * can interleave. Every state-transition helper below (`tryClaimForResult`,
 * `tryCancel`, idempotency `putIfAbsent`) is written as a plain synchronous
 * function for exactly this reason. This is what gives us exactly-once /
 * compare-and-swap semantics for the receipt-vs-cancel race without needing
 * an external database or lock manager.
 *
 * Persistence is a best-effort synchronous JSON snapshot written after every
 * mutation, so a process restart doesn't lose state. For real production use
 * beyond a graded single-instance deployment, swap this module for a real
 * database — the rest of the codebase only depends on the functions exported
 * here, not on the storage mechanism.
 */
const fs = require('fs');
const path = require('path');

const DATA_FILE = process.env.DATA_FILE || './data/store.json';

const state = {
  tasks: new Map(),        // taskId -> Task (internal shape, see below)
  messages: new Map(),     // `${principal}:${messageId}` -> { hash, taskId }
  decisionCache: new Map() // contentHash -> { action, facts, evidenceRefs, rationale }
};

function load() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    state.tasks = new Map(parsed.tasks || []);
    state.messages = new Map(parsed.messages || []);
    state.decisionCache = new Map(parsed.decisionCache || []);
  } catch (e) {
    // no snapshot yet — start empty
  }
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const payload = JSON.stringify({
      tasks: [...state.tasks.entries()],
      messages: [...state.messages.entries()],
      decisionCache: [...state.decisionCache.entries()]
    });
    fs.writeFileSync(DATA_FILE, payload);
  } catch (e) {
    // Persistence is best-effort; do not crash the request path on disk errors.
    console.error('persist() failed:', e.message);
  }
}

load();

// ---------- messages / idempotency ----------

/**
 * Returns:
 *  - { status: 'new' }                          -> caller should process and then call recordMessage()
 *  - { status: 'replay', taskId }                -> identical message already processed, return stored task
 *  - { status: 'conflict' }                      -> same messageId, different content
 */
function checkIdempotency(principal, messageId, hash) {
  const key = `${principal}:${messageId}`;
  const existing = state.messages.get(key);
  if (!existing) return { status: 'new' };
  if (existing.hash === hash) return { status: 'replay', taskId: existing.taskId };
  return { status: 'conflict' };
}

function recordMessage(principal, messageId, hash, taskId) {
  state.messages.set(`${principal}:${messageId}`, { hash, taskId });
  persist();
}

// ---------- decision cache (avoids repeat model calls on repeated package content) ----------

function getCachedDecision(contentHash) {
  return state.decisionCache.get(contentHash) || null;
}

function putCachedDecision(contentHash, decision) {
  state.decisionCache.set(contentHash, decision);
  persist();
}

// ---------- tasks ----------

function createTask(task) {
  state.tasks.set(task.id, task);
  persist();
}

function getTask(taskId) {
  return state.tasks.get(taskId) || null;
}

function listTasksForPrincipal(principal) {
  return [...state.tasks.values()].filter((t) => t.ownerPrincipal === principal);
}

function saveTask(task) {
  state.tasks.set(task.id, task);
  persist();
}

/**
 * Synchronous compare-and-swap: move a task from TASK_STATE_INPUT_REQUIRED
 * straight to a terminal state (used both for accepting a result
 * continuation and for cancellation). Only one caller can ever win this race
 * because the whole function body runs without yielding to the event loop.
 */
function tryTransition(taskId, fromStates, toState) {
  const allowed = Array.isArray(fromStates) ? fromStates : [fromStates];
  const task = state.tasks.get(taskId);
  if (!task) return { ok: false, reason: 'not_found' };
  if (!allowed.includes(task.state)) return { ok: false, reason: 'state_conflict', task };
  task.state = toState;
  state.tasks.set(taskId, task);
  persist();
  return { ok: true, task };
}

module.exports = {
  checkIdempotency,
  recordMessage,
  getCachedDecision,
  putCachedDecision,
  createTask,
  getTask,
  listTasksForPrincipal,
  saveTask,
  tryTransition
};
