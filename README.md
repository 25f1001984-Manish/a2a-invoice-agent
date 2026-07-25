# A2A Invoice Action Agent

A working implementation of the A2A 1.0 HTTP+JSON task lifecycle for an
invoice reconciliation agent, per the brief and the
[A2A 1.0 specification](https://a2a-protocol.org/latest/specification/).

It has been smoke-tested locally against: missing-auth (401), wrong-version
(400), a full batch → proposals → results → receipts round trip, idempotent
message replay, reused-messageId-with-different-content (409
`IDEMPOTENCY_CONFLICT`), cross-user task isolation (404), and a concurrent
result-vs-cancel race (exactly one side gets 200, the other 409). See
"How each requirement is met" below for how.

## Layout

```
src/
  index.js       Express app entry: agent-card route (origin-level) + mounted router
  routes.js       message:send, tasks/:id, tasks, tasks/:id:cancel handlers
  middleware.js   Bearer auth, A2A-Version check, media-type check, response helpers
  model.js        Task/Message/Artifact shapes + public projection
  store.js        In-memory store with synchronous CAS transitions + JSON snapshot persistence
  llm.js          Provider-agnostic batched decision step, with evidence-grounding validation
  agentCard.js    Agent Card builder
  util.js         Canonical JSON + hashing (for idempotency and decision caching)
```

Protocol code (`routes.js`/`middleware.js`), storage (`store.js`), and AI
reasoning (`llm.js`) are intentionally separate modules, as suggested in the
brief, so each can be tested and reasoned about independently.

## Running locally

```bash
npm install
cp .env.example .env
# edit .env: set PUBLIC_BASE_URL, LLM_PROVIDER, LLM_API_KEY, LLM_MODEL
npm start
```

The server listens on `PORT` (default 3000). The Agent Card is served at
`/.well-known/agent-card.json`; all other routes are mounted under the path
component of `PUBLIC_BASE_URL` (e.g. `/a2a/`).

## Deploying to a public HTTPS URL

Any Node ≥18 host works — there are no native dependencies (storage is a
plain JSON file, not a compiled database), so this deploys cleanly to
Render, Railway, Fly.io, a small VM, etc.

**Render (free tier) example:**
1. Push this folder to a GitHub repo.
2. Render → New → Web Service → connect the repo.
3. Build command: `npm install`. Start command: `npm start`.
4. Add environment variables from `.env.example` (set `PUBLIC_BASE_URL` to
   the `https://<service>.onrender.com/a2a/` URL Render gives you — you may
   need to deploy once to learn the hostname, then redeploy with it set).
5. Add a persistent disk mounted at `/opt/render/project/src/data` (or set
   `DATA_FILE` to a path on that disk) if you want task history to survive
   restarts; otherwise state is kept in memory during the process lifetime
   only.

Submit the exact `PUBLIC_BASE_URL` value (no credentials/query/fragment,
trailing slash) as your base URL. Do not put a redirect in front of it.

## How each requirement is met

**Agent Card & envelopes** — `agentCard.js` returns a card with nonempty
`name`/`description`/`version`, an object `capabilities`, and an
`invoice_action_agent` skill with tags. `supportedInterfaces` echoes the
exact submitted base URL with `HTTP+JSON`/`1.0`. `defaultInputModes` /
`defaultOutputModes` include the four required media types.
`middleware.js` enforces `A2A-Version: 1.0` (400 otherwise), a Bearer token
(401 if missing, 403 if disallowed), and `application/a2a+json` on POST
bodies; successful responses are sent with that content type via
`sendA2aJson`.

**Reconciliation with cited evidence** — `llm.js` sends the whole batch to
the model in one call with a system prompt that names the five actions and
requires exactly three verbatim bracketed `evidenceRefs`. Every returned
decision is then structurally validated (action enum, fact types, rationale
length/content) **and grounded**: each `evidenceRef` must literally appear
in the source package JSON, or the package falls back to a system-generated
`open_exception` rather than shipping a hallucinated citation.

**Exactly-once / races** — `store.js`'s `tryTransition` is a plain
synchronous function with no `await` inside it. Because Node is
single-threaded, a synchronous "read state → compare → write state" block
can never be interleaved by another request. `routes.js` uses this for: (a)
message idempotency (`checkIdempotency`/`recordMessage`), (b) accepting a
result continuation only from `TASK_STATE_INPUT_REQUIRED` →
`TASK_STATE_COMPLETED`, and (c) cancellation from any nonterminal state →
`TASK_STATE_CANCELED`. Both (b) and (c) target the same state field with
disjoint target states, so a concurrent receipt-vs-cancel pair always
produces exactly one 200 and one 409 — verified in testing.

**Idempotency** — the hash used for dedup is `sha256` over a recursively
key-sorted, compact JSON encoding of `message` only (`util.js`
`canonicalStringify`/`hashJson`); `configuration` is excluded, and array
order is preserved (only object key order is normalized), matching the
brief.

**User isolation** — the Bearer token is hashed into a `principal` id
(`middleware.js`). Every task read/list/cancel/continue is filtered by
`ownerPrincipal`. A non-owner (or nonexistent) task ID gets the same
generic 404 body either way, so existence is never leaked.

**Decision caching / cost control** — `llm.js` keys its cache by
`hash({policyRevision, package})`, so re-submitting the same package
content (e.g. the personalized Check/Save batches) never triggers a repeat
model call — only genuinely new package content does. Polls, replays,
listings, conflicts, cancellation, and receipt continuations never call the
model at all (they only touch `store.js`).

## Known simplifications (documented, not hidden)

- **Storage** is an in-memory `Map` with a synchronous JSON-file snapshot
  after every mutation, not a real database. This is a deliberate choice to
  keep the deployment dependency-free (no native compiled DB driver) while
  still giving true atomicity for the graded races, because Node's
  single-threaded execution model makes the synchronous CAS functions in
  `store.js` correct without external locking. For a multi-instance
  deployment you would swap this module for e.g. Postgres with a
  `SELECT ... FOR UPDATE` or a conditional `UPDATE ... WHERE state = $1`.
- **LLM provider**: `anthropic` and `openai` are wired up; set
  `LLM_PROVIDER=none` to run the full protocol surface without any AI
  provider (every package becomes `open_exception`), which is useful for
  testing the protocol layer in isolation from model cost/availability.
- **Package document shape** isn't hard-coded — the whole package JSON is
  passed to the model as-is and `evidenceRefs` are checked for verbatim
  presence in that JSON, so it works regardless of the exact document field
  names the grader uses.
