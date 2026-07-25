'use strict';

function buildAgentCard(baseUrl) {
  return {
    name: 'Invoice Action Agent',
    description:
      'Reads invoice packages, reconciles them against policy using an LLM with cited ' +
      'source evidence, proposes exactly one typed business action per invoice, and ' +
      'executes only actions accepted by the grader — recording a durable, replay-safe ' +
      'A2A task and receipt for every batch.',
    version: '1.0.0',
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: true
    },
    skills: [
      {
        id: 'invoice_action_agent',
        name: 'invoice_action_agent',
        description:
          'Given a batch of invoice packages and a policy revision, proposes one of ' +
          'settle_invoice, request_approval, hold_invoice, reject_duplicate, or ' +
          'open_exception per invoice with cited evidence, then executes only the ' +
          'proposals the grader accepts and returns signed receipts.',
        tags: ['invoice', 'reconciliation', 'finance', 'a2a', 'action-agent']
      }
    ],
    supportedInterfaces: [
      {
        url: baseUrl,
        protocolBinding: 'HTTP+JSON',
        protocolVersion: '1.0'
      }
    ],
    defaultInputModes: [
      'application/vnd.ga5.invoice-claim-batch+json',
      'application/vnd.ga5.invoice-action-results+json'
    ],
    defaultOutputModes: [
      'application/vnd.ga5.invoice-action-proposals+json',
      'application/vnd.ga5.invoice-action-receipts+json'
    ]
  };
}

module.exports = { buildAgentCard };
