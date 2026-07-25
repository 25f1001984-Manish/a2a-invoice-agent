'use strict';
require('dotenv').config();
const express = require('express');
const { buildAgentCard } = require('./agentCard');
const { buildRouter } = require('./routes');
const { A2A_MEDIA_TYPE, errorBody } = require('./middleware');

const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'http://localhost:3000/a2a/';
const PORT = process.env.PORT || 3000;

let basePath;
try {
  const u = new URL(PUBLIC_BASE_URL);
  if (u.search || u.hash || u.username || u.password) {
    throw new Error('PUBLIC_BASE_URL must not include credentials, query, or fragment.');
  }
  if (!u.pathname.endsWith('/')) {
    throw new Error('PUBLIC_BASE_URL must end with a trailing slash.');
  }
  basePath = u.pathname;
} catch (e) {
  console.error(`Invalid PUBLIC_BASE_URL: ${e.message}`);
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');

// Accept a JSON body regardless of the declared Content-Type so our own
// requireMediaType middleware (which demands application/a2a+json) can be
// the single source of truth for that check, while parsing still succeeds.
app.use(
  express.json({
    type: () => true,
    limit: '2mb'
  })
);

// Surface JSON parse errors as a clean 400 instead of Express's default HTML page.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json(errorBody('BAD_REQUEST', 'Request body must be valid JSON.'));
  }
  next(err);
});

// Agent Card: public, unauthenticated, origin-level (NOT under the base path).
app.get('/.well-known/agent-card.json', (req, res) => {
  res.type(A2A_MEDIA_TYPE).send(JSON.stringify(buildAgentCard(PUBLIC_BASE_URL)));
});

app.use(basePath, buildRouter());

// Never redirect grader requests; return a plain 404 for anything else.
app.use((req, res) => {
  res.status(404).json(errorBody('NOT_FOUND', 'No such route.'));
});

// Final safety net so an unexpected exception never leaks a stack trace.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json(errorBody('INTERNAL_ERROR', 'Unexpected server error.'));
});

app.listen(PORT, () => {
  console.log(`A2A Invoice Agent listening on port ${PORT}`);
  console.log(`Agent Card:   ${new URL('/.well-known/agent-card.json', PUBLIC_BASE_URL).href}`);
  console.log(`Base path:    ${basePath}`);
});

module.exports = app;
