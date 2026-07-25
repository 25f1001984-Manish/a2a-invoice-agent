'use strict';
const crypto = require('crypto');

const A2A_MEDIA_TYPE = 'application/a2a+json';

function errorBody(code, message) {
  // Deliberately generic — never echoes IDs, principals, or existence hints
  // beyond what the caller already sent.
  return { error: { code, message } };
}

function sendA2aJson(res, status, obj) {
  res.status(status).type(A2A_MEDIA_TYPE).send(JSON.stringify(obj));
}

function requireAuth(req, res, next) {
  const header = req.headers['authorization'];
  if (!header || !header.startsWith('Bearer ') || header.slice(7).trim() === '') {
    return res.status(401).json(errorBody('UNAUTHENTICATED', 'A valid Bearer token is required.'));
  }
  const token = header.slice(7).trim();
  const allowList = (process.env.ALLOWED_TOKENS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowList.length > 0 && !allowList.includes(token)) {
    return res.status(403).json(errorBody('FORBIDDEN', 'This token is not authorized.'));
  }
  // Principal identity is derived from the token itself (hashed so raw
  // tokens never sit around in memory/disk); every distinct token is a
  // distinct, isolated user per the brief.
  req.principal = crypto.createHash('sha256').update(token).digest('hex');
  next();
}

function requireVersion(req, res, next) {
  const v = req.headers['a2a-version'];
  if (v !== '1.0') {
    return res.status(400).json(errorBody('UNSUPPORTED_VERSION', 'A2A-Version header must be exactly "1.0".'));
  }
  next();
}

function requireMediaType(req, res, next) {
  if (req.method === 'POST') {
    const ct = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (ct !== A2A_MEDIA_TYPE) {
      return res
        .status(400)
        .json(errorBody('UNSUPPORTED_MEDIA_TYPE', `Content-Type must be ${A2A_MEDIA_TYPE}.`));
    }
  }
  next();
}

module.exports = { A2A_MEDIA_TYPE, errorBody, sendA2aJson, requireAuth, requireVersion, requireMediaType };
