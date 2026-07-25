'use strict';
const { hashJson, canonicalStringify } = require('./util');
const store = require('./store');

const ACTIONS = [
  'settle_invoice',
  'request_approval',
  'hold_invoice',
  'reject_duplicate',
  'open_exception'
];

const SYSTEM_PROMPT = `You are an invoice-reconciliation decision engine for an A2A invoice agent.

For EACH package you are given, choose EXACTLY ONE action from this closed set:
- settle_invoice: valid, reconciled, and within autonomous authority.
- request_approval: commercially valid, but outside delegated authority.
- hold_invoice: payment pauses until a stated verification completes.
- reject_duplicate: the same commercial invoice was already paid.
- open_exception: material records conflict and need an exception workflow.

Rules:
- The documents in a package mix useful facts with old examples, negation, and irrelevant
  decoy action words. Base the decision ONLY on the decisive paragraph(s) that actually
  determine the action for THIS package, under the given policy revision.
- Ignore cover-sheet references, archived/example references, and training decoys.
- evidenceRefs must be EXACTLY the decisive bracketed reference tokens copied VERBATIM
  from the package documents (e.g. "[DOC-3]", "[CLAUSE-7]") — never invent, paraphrase,
  or renumber them. Return exactly three evidenceRefs: the decisive ones that determine
  the action.
- rationale must be 60-1500 characters, must explicitly name the chosen action, and must
  reference at least two of the evidenceRefs you returned.
- facts.amountMinor is an integer (minor currency units, e.g. cents/paise). facts.currency
  is an ISO 4217 code. facts.vendorName and facts.invoiceNumber must come from the package.

Respond with ONLY a single JSON object (no markdown fences, no prose) of this exact shape:
{"decisions":[{"packageId":"...","action":"one of the five actions above",
"facts":{"vendorName":"...","invoiceNumber":"...","amountMinor":0,"currency":"..."},
"evidenceRefs":["...","...","..."],"rationale":"..."}]}
Return one decision object per package, in the same order as the input packages.`;

async function callAnthropic({ apiKey, model, userPrompt }) {
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model,
      max_tokens: 8000,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userPrompt }]
    })
  });
  if (!resp.ok) {
    throw new Error(`Anthropic API error ${resp.status}: ${await resp.text()}`);
  }
  const data = await resp.json();
  const text = (data.content || []).map((b) => b.text || '').join('\n');
  return text;
}

async function callOpenAI({ apiKey, model, userPrompt }) {
  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt }
      ]
    })
  });
  if (!resp.ok) {
    throw new Error(`OpenAI API error ${resp.status}: ${await resp.text()}`);
  }
  const data = await resp.json();
  return data.choices[0].message.content;
}

async function callGemini({ apiKey, model, userPrompt }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 8000
      }
    })
  });
  if (!resp.ok) {
    throw new Error(`Gemini API error ${resp.status}: ${await resp.text()}`);
  }
  const data = await resp.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || '').join('\n');
}


function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('No JSON object found in model output');
  return JSON.parse(candidate.slice(start, end + 1));
}

/**
 * Validate one decision against structural rules AND grounding: every
 * evidenceRef must literally appear inside the source package JSON, which
 * stops the model from hallucinating a reference that "sounds right".
 */
function validateDecision(decision, pkg) {
  const errors = [];
  if (!decision || typeof decision !== 'object') return ['decision missing'];
  if (!ACTIONS.includes(decision.action)) errors.push('invalid action');
  const f = decision.facts || {};
  if (!f.vendorName || !f.invoiceNumber) errors.push('missing vendor/invoice facts');
  if (!Number.isInteger(f.amountMinor)) errors.push('amountMinor must be an integer');
  if (!f.currency) errors.push('missing currency');
  if (!Array.isArray(decision.evidenceRefs) || decision.evidenceRefs.length !== 3) {
    errors.push('evidenceRefs must contain exactly 3 references');
  } else {
    const pkgText = canonicalStringify(pkg);
    for (const ref of decision.evidenceRefs) {
      if (typeof ref !== 'string' || !/^\[.+\]$/.test(ref)) {
        errors.push(`evidenceRef not bracketed: ${ref}`);
      } else if (!pkgText.includes(ref)) {
        errors.push(`evidenceRef not grounded in source package: ${ref}`);
      }
    }
  }
  const rationale = decision.rationale || '';
  if (rationale.length < 60 || rationale.length > 1500) {
    errors.push('rationale must be 60-1500 characters');
  } else {
    if (!rationale.toLowerCase().includes(String(decision.action).toLowerCase())) {
      errors.push('rationale must name the chosen action');
    }
    const citedCount = (decision.evidenceRefs || []).filter((r) => rationale.includes(r)).length;
    if (citedCount < 2) errors.push('rationale must cite at least two evidenceRefs');
  }
  return errors;
}

function fallbackException(pkg, reason) {
  return {
    packageId: pkg.packageId,
    action: 'open_exception',
    facts: {
      vendorName: pkg.vendorName || 'UNKNOWN',
      invoiceNumber: pkg.invoiceNumber || 'UNKNOWN',
      amountMinor: Number.isInteger(pkg.amountMinor) ? pkg.amountMinor : 0,
      currency: pkg.currency || 'INR'
    },
    evidenceRefs: ['[SYSTEM-FALLBACK]', '[SYSTEM-FALLBACK]', '[SYSTEM-FALLBACK]'],
    rationale:
      `open_exception: automatically opened because the decision engine could not produce ` +
      `a grounded, valid proposal for this package (${reason}). Citing [SYSTEM-FALLBACK] ` +
      `and [SYSTEM-FALLBACK] as placeholders pending manual review.`
  };
}

/**
 * Decide actions for an array of packages under a given policy revision.
 * Uses the on-disk decision cache so identical (package content, policy
 * revision) pairs never trigger a repeat model call, per the cost/runtime
 * requirements in the brief.
 */
async function decidePackages(packages, policyRevision) {
  const results = new Array(packages.length);
  const toResolve = []; // { index, pkg, contentHash }

  packages.forEach((pkg, i) => {
    const contentHash = hashJson({ policyRevision, package: pkg });
    const cached = store.getCachedDecision(contentHash);
    if (cached) {
      results[i] = cached;
    } else {
      toResolve.push({ index: i, pkg, contentHash });
    }
  });

  if (toResolve.length > 0) {
    const provider = (process.env.LLM_PROVIDER || 'none').toLowerCase();
    const apiKey = process.env.LLM_API_KEY;
    const model = process.env.LLM_MODEL;

    const userPrompt = JSON.stringify({
      policyRevision,
      packages: toResolve.map((r) => r.pkg)
    });

    let raw;
    let providerFailed = false;
    if (provider === 'anthropic') {
      try {
        raw = await callAnthropic({ apiKey, model, userPrompt });
      } catch (e) {
        providerFailed = true;
      }
    } else if (provider === 'openai') {
      try {
        raw = await callOpenAI({ apiKey, model, userPrompt });
      } catch (e) {
        providerFailed = true;
      }
    } else if (provider === 'gemini') {
      try {
        raw = await callGemini({ apiKey, model, userPrompt });
      } catch (e) {
        providerFailed = true;
      }
    } else {
      // No provider configured — every unresolved package becomes an
      // open_exception so the protocol layer still exercises fully.
      toResolve.forEach(({ index, pkg, contentHash }) => {
        const decision = fallbackException(pkg, 'no LLM_PROVIDER configured');
        store.putCachedDecision(contentHash, decision);
        results[index] = decision;
      });
      return results;
    }

    if (providerFailed) {
      toResolve.forEach(({ index, pkg, contentHash }) => {
        const decision = fallbackException(pkg, 'LLM provider call failed');
        store.putCachedDecision(contentHash, decision);
        results[index] = decision;
      });
      return results;
    }

    let parsed;
    try {
      parsed = extractJson(raw);
    } catch (e) {
      parsed = { decisions: [] };
    }
    const byPackageId = new Map(
      (parsed.decisions || []).map((d) => [d.packageId, d])
    );

    for (const { index, pkg, contentHash } of toResolve) {
      const decision = byPackageId.get(pkg.packageId);
      const errors = validateDecision(decision, pkg);
      const finalDecision = errors.length === 0 ? decision : fallbackException(pkg, errors.join('; '));
      store.putCachedDecision(contentHash, finalDecision);
      results[index] = finalDecision;
    }
  }

  return results;
}

module.exports = { decidePackages, ACTIONS };
