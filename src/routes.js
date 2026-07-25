'use strict';
const express = require('express');
const { v4: uuidv4 } = require('uuid');

const store = require('./store');
const llm = require('./llm');
const { hashJson } = require('./util');
const { STATE, part, artifact, newTask, toPublicTask } = require('./model');
const { errorBody, sendA2aJson, requireAuth, requireVersion, requireMediaType } = require('./middleware');

const MT_CLAIM_BATCH = 'application/vnd.ga5.invoice-claim-batch+json';
const MT_RESULTS = 'application/vnd.ga5.invoice-action-results+json';
const MT_PROPOSALS = 'application/vnd.ga5.invoice-action-proposals+json';
const MT_RECEIPTS = 'application/vnd.ga5.invoice-action-receipts+json';

function findPart(message, mediaType) {
  return (message.parts || []).find((p) => p.mediaType === mediaType) || null;
}

function proposalKey(packageId, actionId, action) {
  return `${packageId}::${actionId}::${action}`;
}

// ---------------------------------------------------------------------------
// message:send — initial batch (creates a task, returns proposals)
// ---------------------------------------------------------------------------
async function handleInitialBatch(res, principal, message, hash) {
  const batchPart = findPart(message, MT_CLAIM_BATCH);
  if (!batchPart) {
    return res
      .status(400)
      .json(errorBody('BAD_REQUEST', `Initial message must include a ${MT_CLAIM_BATCH} part.`));
  }
  const { batchId, policyRevision, packages } = batchPart.data || {};
  if (!batchId || !policyRevision || !Array.isArray(packages) || packages.length === 0) {
    return res
      .status(400)
      .json(errorBody('BAD_REQUEST', 'batchId, policyRevision, and a nonempty packages array are required.'));
  }
  const packageIds = packages.map((p) => p.packageId);
  if (packageIds.some((id) => !id) || new Set(packageIds).size !== packageIds.length) {
    return res.status(400).json(errorBody('BAD_REQUEST', 'Each package must have a unique, nonempty packageId.'));
  }

  const task = newTask({ ownerPrincipal: principal, initialMessage: message, batchId, policyRevision });
  task.state = STATE.WORKING;
  store.createTask(task);
  // Record idempotency immediately so a retry that races the (possibly slow)
  // LLM call is recognized as a replay rather than starting a second task.
  store.recordMessage(principal, message.messageId, hash, task.id);

  const decisions = await llm.decidePackages(packages, policyRevision);

  const cas = store.tryTransition(task.id, [STATE.WORKING], STATE.INPUT_REQUIRED);
  if (!cas.ok) {
    // Task was canceled while the (async) decision step was in flight.
    // Respect the terminal state instead of clobbering it with proposals.
    return sendA2aJson(res, 200, { task: toPublicTask(cas.task) });
  }

  const liveTask = cas.task;
  const proposals = decisions.map((d, i) => {
    const proposal = {
      packageId: packages[i].packageId,
      actionId: uuidv4(),
      action: d.action,
      facts: d.facts,
      evidenceRefs: d.evidenceRefs,
      rationale: d.rationale
    };
    liveTask.proposalIndex[proposalKey(proposal.packageId, proposal.actionId, proposal.action)] = proposal;
    return proposal;
  });

  liveTask.artifacts = [artifact(MT_PROPOSALS, { batchId, proposals })];
  store.saveTask(liveTask);

  return sendA2aJson(res, 200, { task: toPublicTask(liveTask) });
}

// ---------------------------------------------------------------------------
// message:send — result continuation (accepts grader outcomes, completes task)
// ---------------------------------------------------------------------------
function handleContinuation(res, principal, message, hash) {
  const task = store.getTask(message.taskId);
  if (!task || task.ownerPrincipal !== principal) {
    // Generic on purpose: never reveals whether the task exists at all.
    return res.status(404).json(errorBody('NOT_FOUND', 'Task not found.'));
  }
  if (message.contextId !== task.contextId) {
    return res.status(409).json(errorBody('CONTINUATION_MISMATCH', 'contextId does not match the task.'));
  }

  const resultsPart = findPart(message, MT_RESULTS);
  if (!resultsPart) {
    return res
      .status(400)
      .json(errorBody('BAD_REQUEST', `Continuation message must include a ${MT_RESULTS} part.`));
  }
  const { batchId, results } = resultsPart.data || {};
  if (batchId !== task.batchId) {
    return res.status(409).json(errorBody('CONTINUATION_MISMATCH', 'batchId does not match the task.'));
  }
  if (!Array.isArray(results) || results.length === 0) {
    return res.status(400).json(errorBody('BAD_REQUEST', 'results must be a nonempty array.'));
  }

  // Validate every result against the stored proposal BEFORE touching task
  // state. This whole function is synchronous (no `await`), so once we get
  // past this point and attempt the CAS below, nothing else can interleave.
  const matched = [];
  for (const r of results) {
    if (!r || !r.packageId || !r.actionId || !r.action || !r.outcome) {
      return res.status(400).json(errorBody('BAD_REQUEST', 'Each result requires packageId, actionId, action, outcome.'));
    }
    const proposal = task.proposalIndex[proposalKey(r.packageId, r.actionId, r.action)];
    if (!proposal) {
      return res
        .status(409)
        .json(errorBody('CONTINUATION_MISMATCH', 'A result does not match any stored proposal for this task.'));
    }
    if (r.outcome !== 'ACCEPTED' && r.outcome !== 'REJECTED') {
      return res.status(400).json(errorBody('BAD_REQUEST', 'outcome must be ACCEPTED or REJECTED.'));
    }
    if (r.outcome === 'ACCEPTED' && !r.receiptNonce) {
      return res.status(400).json(errorBody('BAD_REQUEST', 'ACCEPTED results require a receiptNonce.'));
    }
    matched.push({ result: r, proposal });
  }

  // Compare-and-swap: this is the exact point that races a concurrent
  // tasks/{id}:cancel. Only one of the two requests will observe
  // TASK_STATE_INPUT_REQUIRED and win.
  const cas = store.tryTransition(task.id, [STATE.INPUT_REQUIRED], STATE.COMPLETED);
  if (!cas.ok) {
    return res
      .status(409)
      .json(errorBody('STATE_CONFLICT', 'Task is not awaiting results (already canceled or completed).'));
  }
  const liveTask = cas.task;

  const executions = matched
    .filter((m) => m.result.outcome === 'ACCEPTED')
    .map((m) => ({
      packageId: m.proposal.packageId,
      actionId: m.proposal.actionId,
      action: m.proposal.action,
      receiptNonce: m.result.receiptNonce,
      facts: m.proposal.facts,
      evidenceRefs: m.proposal.evidenceRefs
    }));

  liveTask.artifacts.push(artifact(MT_RECEIPTS, { batchId, executions }));
  liveTask.history.push({ ...message, taskId: liveTask.id, contextId: liveTask.contextId });
  store.saveTask(liveTask);
  store.recordMessage(principal, message.messageId, hash, liveTask.id);

  return sendA2aJson(res, 200, { task: toPublicTask(liveTask) });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
function buildRouter() {
  const router = express.Router();
  router.use(requireAuth, requireVersion, requireMediaType);

  router.post('/message:send', async (req, res) => {
    const principal = req.principal;
    const body = req.body || {};
    const message = body.message;
    if (!message || !message.messageId || !Array.isArray(message.parts) || message.parts.length === 0) {
      return res.status(400).json(errorBody('BAD_REQUEST', 'message.messageId and message.parts are required.'));
    }
    if (message.role !== 'ROLE_USER') {
      return res.status(400).json(errorBody('BAD_REQUEST', 'message.role must be ROLE_USER.'));
    }

    const isContinuation = Boolean(message.taskId && message.contextId);
    const hash = hashJson(message); // configuration is intentionally excluded

    const idem = store.checkIdempotency(principal, message.messageId, hash);
    if (idem.status === 'conflict') {
      return res
        .status(409)
        .json(errorBody('IDEMPOTENCY_CONFLICT', 'messageId was reused with different message content.'));
    }
    if (idem.status === 'replay') {
      const task = store.getTask(idem.taskId);
      if (!task || task.ownerPrincipal !== principal) {
        return res.status(404).json(errorBody('NOT_FOUND', 'Task not found.'));
      }
      return sendA2aJson(res, 200, { task: toPublicTask(task) });
    }

    if (isContinuation) {
      return handleContinuation(res, principal, message, hash);
    }
    return handleInitialBatch(res, principal, message, hash);
  });

  router.get('/tasks/:id', (req, res) => {
    const task = store.getTask(req.params.id);
    if (!task || task.ownerPrincipal !== req.principal) {
      return res.status(404).json(errorBody('NOT_FOUND', 'Task not found.'));
    }
    return sendA2aJson(res, 200, toPublicTask(task));
  });

  router.get('/tasks', (req, res) => {
    const tasks = store.listTasksForPrincipal(req.principal).map(toPublicTask);
    return sendA2aJson(res, 200, { tasks });
  });

  // Express (path-to-regexp) needs the literal colon escaped.
  router.post('/tasks/:id\\:cancel', (req, res) => {
    const task = store.getTask(req.params.id);
    if (!task || task.ownerPrincipal !== req.principal) {
      return res.status(404).json(errorBody('NOT_FOUND', 'Task not found.'));
    }
    const cas = store.tryTransition(
      task.id,
      [STATE.SUBMITTED, STATE.WORKING, STATE.INPUT_REQUIRED],
      STATE.CANCELED
    );
    if (!cas.ok) {
      return res.status(409).json(errorBody('STATE_CONFLICT', 'Task is already terminal (completed or canceled).'));
    }
    return sendA2aJson(res, 200, toPublicTask(cas.task));
  });

  return router;
}

module.exports = { buildRouter };
