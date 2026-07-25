'use strict';
const { v4: uuidv4 } = require('uuid');

const STATE = {
  SUBMITTED: 'TASK_STATE_SUBMITTED',
  WORKING: 'TASK_STATE_WORKING',
  INPUT_REQUIRED: 'TASK_STATE_INPUT_REQUIRED',
  COMPLETED: 'TASK_STATE_COMPLETED',
  CANCELED: 'TASK_STATE_CANCELED'
};

function part(mediaType, data) {
  return { mediaType, data };
}

function artifact(mediaType, data) {
  return { artifactId: uuidv4(), parts: [part(mediaType, data)] };
}

function newTask({ ownerPrincipal, initialMessage, batchId, policyRevision }) {
  const id = uuidv4();
  const contextId = uuidv4();
  return {
    id,
    contextId,
    state: STATE.SUBMITTED,
    ownerPrincipal,
    batchId,
    policyRevision,
    history: [{ ...initialMessage, taskId: id, contextId }],
    artifacts: [],
    // internal-only: proposals keyed by `${packageId}::${actionId}::${action}` for exact matching
    proposalIndex: {}
  };
}

/** Strip internal bookkeeping fields before returning a Task over the wire. */
function toPublicTask(task) {
  return {
    id: task.id,
    contextId: task.contextId,
    state: task.state,
    history: task.history,
    artifacts: task.artifacts
  };
}

module.exports = { STATE, part, artifact, newTask, toPublicTask };
