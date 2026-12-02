/**
 * Cloudflare Worker API + Static Asset handler for Stepwise.
 * Multi-user IAM via Cloudflare Access JWT (Cf-Access-Jwt-Assertion) + Cloudflare D1.
 */

const VALID_OUTCOMES = new Set([
  "saved",
  "active",
  "offer",
  "rejected",
  "ghosted",
  "withdrawn",
]);

const DEFAULT_STEPS = [
  { id: "s1", label: "Applied", date: "", note: "" },
  { id: "s2", label: "Recruiter Screen", date: "", note: "" },
  { id: "s3", label: "Tech Screen", date: "", note: "" },
  { id: "s4", label: "Final Round", date: "", note: "" },
  { id: "s5", label: "Offer", date: "", note: "" },
];

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const jwksCache = {
  teamDomain: "",
  fetchedAt: 0,
  keysByKid: new Map(),
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function errorResponse(message, status = 400, code = undefined) {
  return jsonResponse(code ? { error: message, code } : { error: message }, status);
}

function makeId(prefix = "id") {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function cleanStr(value, maxLen = 500) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function sanitizeUrl(value) {
  const str = cleanStr(value, 2000);
  if (!str) return "";
  try {
    const parsed = new URL(str);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(\/.*)?$/.test(str)) {
      return `https://${str}`;
    }
  }
  return "";
}

function normalizeSteps(rawSteps) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return DEFAULT_STEPS.map((s) => ({ ...s, id: makeId("step") }));
  }
  const normalized = rawSteps
    .map((item, idx) => {
      if (typeof item === "string") {
        const label = cleanStr(item, 120);
        return label ? { id: makeId(`s${idx}`), label, date: "", note: "" } : null;
      }
      if (item && typeof item === "object") {
        const label = cleanStr(item.label, 120);
        if (!label) return null;
        return {
          id: cleanStr(item.id, 64) || makeId(`s${idx}`),
          label,
          date: cleanStr(item.date, 40),
          note: cleanStr(item.note, 2000),
        };
      }
      return null;
    })
    .filter(Boolean);

  if (normalized.length === 0) {
    return DEFAULT_STEPS.map((s) => ({ ...s, id: makeId("step") }));
  }
  return normalized;
}

function clampStepIndex(index, stepsLength) {
  const num = Number.isFinite(Number(index)) ? Math.trunc(Number(index)) : 0;
  if (num < 0) return 0;
  if (num >= stepsLength) return Math.max(0, stepsLength - 1);
  return num;
}

function serializeApplicationRow(row) {
  let steps = [];
  try {
    steps = normalizeSteps(JSON.parse(row.steps_json));
  } catch {
    steps = DEFAULT_STEPS.map((s) => ({ ...s }));
  }
  return {
    id: row.id,
    company_name: row.company_name,
    job_title: row.job_title,
    salary: row.salary || "",
    job_url: row.job_url || "",
    job_source: row.job_source || "",
    location: row.location || "",
    work_mode: row.work_mode || "",
    outcome: VALID_OUTCOMES.has(row.outcome) ? row.outcome : "active",
    current_step_index: clampStepIndex(row.current_step_index, steps.length),
    steps,
    notes: row.notes || "",
    starred: Boolean(row.starred),
    applied_at: row.applied_at,
    next_interview_at: row.next_interview_at || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeTemplateRow(row) {
  let steps = [];
  try {
    const parsed = JSON.parse(row.steps_json);
    if (Array.isArray(parsed)) {
      steps = parsed.map((s) => cleanStr(String(s), 120)).filter(Boolean);
    }
  } catch {
    steps = [];
  }
  return {
    id: row.id,
    name: row.name,
    steps,
    is_default: Boolean(row.is_default),
    created_at: row.created_at,
  };
}

// ---------- Cloudflare Access JWT Verification (Web Crypto RS256) ----------

function base64UrlToBytes(b64url) {
  const padded = b64url
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(b64url.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtPart(b64url) {
  const bytes = base64UrlToBytes(b64url);
  return JSON.parse(new TextDecoder().decode(bytes));
}

function normalizeTeamDomain(raw) {
  const trimmed = cleanStr(raw || "", 300).replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

function extractAccessToken(request) {
  const headerToken = cleanStr(
    request.headers.get("cf-access-jwt-assertion") || "",
    8192
  );
  if (headerToken) return headerToken;

  const cookieHeader = request.headers.get("Cookie") || "";
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === "CF_Authorization") {
      return cleanStr(rest.join("="), 8192);
    }
  }
  return "";
}

async function fetchJwksKeys(teamDomain, forceRefresh = false) {
  const now = Date.now();
  const cacheFresh =
    !forceRefresh &&
    jwksCache.teamDomain === teamDomain &&
    now - jwksCache.fetchedAt < JWKS_CACHE_TTL_MS &&
    jwksCache.keysByKid.size > 0;

  if (cacheFresh) {
    return jwksCache.keysByKid;
  }

  const res = await fetch(`${teamDomain}/cdn-cgi/access/certs`, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Cloudflare Access certs (${res.status})`);
  }
  const jwks = await res.json();
  const keys = Array.isArray(jwks.keys) ? jwks.keys : [];
  const nextMap = new Map();

  for (const jwk of keys) {
    if (!jwk || !jwk.kid || jwk.kty !== "RSA") continue;
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    nextMap.set(jwk.kid, cryptoKey);
  }

  jwksCache.teamDomain = teamDomain;
  jwksCache.fetchedAt = now;
  jwksCache.keysByKid = nextMap;
  return nextMap;
}

async function verifyCloudflareAccessJwt(token, teamDomain, policyAud) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed JWT");
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeJwtPart(headerB64);
  const payload = decodeJwtPart(payloadB64);

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported JWT algorithm or missing kid");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || nowSec >= payload.exp) {
    throw new Error("JWT expired");
  }
  if (typeof payload.nbf === "number" && nowSec < payload.nbf - 30) {
    throw new Error("JWT not yet valid");
  }
  if (payload.iss !== teamDomain) {
    throw new Error("Invalid JWT issuer");
  }

  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audList.includes(policyAud)) {
    throw new Error("Invalid JWT audience");
  }

  let keys = await fetchJwksKeys(teamDomain, false);
  let signingKey = keys.get(header.kid);
  if (!signingKey) {
    // Handle key rotation by forcing one JWKS refresh
    keys = await fetchJwksKeys(teamDomain, true);
    signingKey = keys.get(header.kid);
  }
  if (!signingKey) {
    throw new Error("Matching Access signing key not found");
  }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = base64UrlToBytes(sigB64);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    signingKey,
    signature,
    signingInput
  );
  if (!valid) {
    throw new Error("Invalid JWT signature");
  }

  const userId = cleanStr(payload.sub || payload.email || payload.common_name || "", 200);
  if (!userId) {
    throw new Error("JWT missing subject identity");
  }
  const email = cleanStr(payload.email || payload.common_name || "", 200);
  return { id: userId, email };
}

async function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i += 1) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

function getAuthConfig(env) {
  const teamDomain = normalizeTeamDomain(env.TEAM_DOMAIN || "");
  const policyAud = cleanStr(env.POLICY_AUD || "", 200);
  const pin = cleanStr(env.APP_PIN || "", 128);

  if ((teamDomain && !policyAud) || (!teamDomain && policyAud)) {
    return { mode: "misconfigured" };
  }
  if (teamDomain && policyAud) {
    return { mode: "cf-access", teamDomain, policyAud };
  }
  if (pin) {
    return { mode: "pin", pin };
  }
  return { mode: "open" };
}

async function authenticateRequest(request, env) {
  const config = getAuthConfig(env);
  if (config.mode === "misconfigured") {
    return {
      ok: false,
      status: 500,
      code: "MISCONFIGURED_ACCESS",
      error: "Both TEAM_DOMAIN and POLICY_AUD must be configured together",
    };
  }

  if (config.mode === "cf-access") {
    const token = extractAccessToken(request);
    if (!token) {
      return {
        ok: false,
        status: 403,
        code: "CF_ACCESS_REQUIRED",
        error: "Missing Cloudflare Access JWT",
      };
    }
    try {
      const user = await verifyCloudflareAccessJwt(
        token,
        config.teamDomain,
        config.policyAud
      );
      return { ok: true, mode: "cf-access", user };
    } catch (err) {
      return {
        ok: false,
        status: 403,
        code: "CF_ACCESS_INVALID",
        error: err.message || "Invalid Cloudflare Access JWT",
      };
    }
  }

  if (config.mode === "pin") {
    const headerPin = cleanStr(request.headers.get("X-App-Pin") || "", 128);
    if (!headerPin || !(await constantTimeEqual(headerPin, config.pin))) {
      return {
        ok: false,
        status: 401,
        code: "PIN_REQUIRED",
        error: "Unauthorized: valid PIN required",
      };
    }
    return { ok: true, mode: "pin", user: { id: "pin-owner", email: "" } };
  }

  return { ok: true, mode: "open", user: { id: "local-default", email: "" } };
}

async function upsertUser(env, user) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO users (id, email, created_at, last_seen_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       email = CASE WHEN excluded.email != '' THEN excluded.email ELSE users.email END,
       last_seen_at = excluded.last_seen_at`
  )
    .bind(user.id, user.email || "", now, now)
    .run();
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

// ---------- User-Scoped Route Handlers ----------

async function handleListApplications(env, userId) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM applications
     WHERE user_id = ?
     ORDER BY starred DESC, updated_at DESC`
  )
    .bind(userId)
    .all();
  return jsonResponse({ applications: (results || []).map(serializeApplicationRow) });
}

async function handleCreateApplication(request, env, userId) {
  const body = await readJsonBody(request);
  if (!body || typeof body !== "object") {
    return errorResponse("Invalid JSON body");
  }
  const companyName = cleanStr(body.company_name, 160);
  const jobTitle = cleanStr(body.job_title, 180);
  if (!companyName || !jobTitle) {
    return errorResponse("company_name and job_title are required");
  }

  const now = new Date().toISOString();
  const steps = normalizeSteps(body.steps);
  const currentStepIndex = clampStepIndex(body.current_step_index ?? 0, steps.length);
  const outcome = VALID_OUTCOMES.has(body.outcome) ? body.outcome : "active";
  const appliedAt = cleanStr(body.applied_at, 40) || now.slice(0, 10);

  const record = {
    id: makeId("job"),
    user_id: userId,
    company_name: companyName,
    job_title: jobTitle,
    salary: cleanStr(body.salary, 120),
    job_url: sanitizeUrl(body.job_url),
    job_source: cleanStr(body.job_source, 80),
    location: cleanStr(body.location, 120),
    work_mode: cleanStr(body.work_mode, 40),
    outcome,
    current_step_index: currentStepIndex,
    steps_json: JSON.stringify(steps),
    notes: cleanStr(body.notes, 5000),
    starred: body.starred ? 1 : 0,
    applied_at: appliedAt,
    next_interview_at: cleanStr(body.next_interview_at, 40),
    created_at: now,
    updated_at: now,
  };

  await env.DB.prepare(
    `INSERT INTO applications (
      id, user_id, company_name, job_title, salary, job_url, job_source,
      location, work_mode, outcome, current_step_index, steps_json,
      notes, starred, applied_at, next_interview_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      record.id,
      record.user_id,
      record.company_name,
      record.job_title,
      record.salary,
      record.job_url,
      record.job_source,
      record.location,
      record.work_mode,
      record.outcome,
      record.current_step_index,
      record.steps_json,
      record.notes,
      record.starred,
      record.applied_at,
      record.next_interview_at,
      record.created_at,
      record.updated_at
    )
    .run();

  return jsonResponse({ application: serializeApplicationRow(record) }, 201);
}

async function handleUpdateApplication(id, request, env, userId) {
  const existing = await env.DB.prepare(
    `SELECT * FROM applications WHERE id = ? AND user_id = ?`
  )
    .bind(id, userId)
    .first();
  if (!existing) {
    return errorResponse("Application not found", 404);
  }

  const body = await readJsonBody(request);
  if (!body || typeof body !== "object") {
    return errorResponse("Invalid JSON body");
  }

  const current = serializeApplicationRow(existing);
  const nextSteps =
    body.steps !== undefined ? normalizeSteps(body.steps) : current.steps;
  const nextStepIndex =
    body.current_step_index !== undefined
      ? clampStepIndex(body.current_step_index, nextSteps.length)
      : clampStepIndex(current.current_step_index, nextSteps.length);

  const companyName =
    body.company_name !== undefined
      ? cleanStr(body.company_name, 160)
      : current.company_name;
  const jobTitle =
    body.job_title !== undefined
      ? cleanStr(body.job_title, 180)
      : current.job_title;

  if (!companyName || !jobTitle) {
    return errorResponse("company_name and job_title cannot be empty");
  }

  const updated = {
    id,
    company_name: companyName,
    job_title: jobTitle,
    salary: body.salary !== undefined ? cleanStr(body.salary, 120) : current.salary,
    job_url: body.job_url !== undefined ? sanitizeUrl(body.job_url) : current.job_url,
    job_source:
      body.job_source !== undefined ? cleanStr(body.job_source, 80) : current.job_source,
    location:
      body.location !== undefined ? cleanStr(body.location, 120) : current.location,
    work_mode:
      body.work_mode !== undefined ? cleanStr(body.work_mode, 40) : current.work_mode,
    outcome:
      body.outcome !== undefined && VALID_OUTCOMES.has(body.outcome)
        ? body.outcome
        : current.outcome,
    current_step_index: nextStepIndex,
    steps_json: JSON.stringify(nextSteps),
    notes: body.notes !== undefined ? cleanStr(body.notes, 5000) : current.notes,
    starred:
      body.starred !== undefined ? (body.starred ? 1 : 0) : current.starred ? 1 : 0,
    applied_at:
      body.applied_at !== undefined
        ? cleanStr(body.applied_at, 40) || current.applied_at
        : current.applied_at,
    next_interview_at:
      body.next_interview_at !== undefined
        ? cleanStr(body.next_interview_at, 40)
        : current.next_interview_at,
    created_at: current.created_at,
    updated_at: new Date().toISOString(),
  };

  await env.DB.prepare(
    `UPDATE applications SET
      company_name = ?, job_title = ?, salary = ?, job_url = ?, job_source = ?,
      location = ?, work_mode = ?, outcome = ?, current_step_index = ?, steps_json = ?,
      notes = ?, starred = ?, applied_at = ?, next_interview_at = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`
  )
    .bind(
      updated.company_name,
      updated.job_title,
      updated.salary,
      updated.job_url,
      updated.job_source,
      updated.location,
      updated.work_mode,
      updated.outcome,
      updated.current_step_index,
      updated.steps_json,
      updated.notes,
      updated.starred,
      updated.applied_at,
      updated.next_interview_at,
      updated.updated_at,
      id,
      userId
    )
    .run();

  return jsonResponse({ application: serializeApplicationRow(updated) });
}

async function handleDeleteApplication(id, env, userId) {
  const result = await env.DB.prepare(
    `DELETE FROM applications WHERE id = ? AND user_id = ?`
  )
    .bind(id, userId)
    .run();
  if (!result.meta || result.meta.changes === 0) {
    return errorResponse("Application not found", 404);
  }
  return jsonResponse({ deleted: true, id });
}

async function handleListTemplates(env, userId) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM pipeline_templates
     WHERE user_id IS NULL OR user_id = ?
     ORDER BY is_default DESC, created_at ASC`
  )
    .bind(userId)
    .all();
  return jsonResponse({ templates: (results || []).map(serializeTemplateRow) });
}

async function handleCreateTemplate(request, env, userId) {
  const body = await readJsonBody(request);
  if (!body || typeof body !== "object") {
    return errorResponse("Invalid JSON body");
  }
  const name = cleanStr(body.name, 100);
  const rawSteps = Array.isArray(body.steps) ? body.steps : [];
  const steps = rawSteps.map((s) => cleanStr(String(s), 120)).filter(Boolean);
  if (!name || steps.length === 0) {
    return errorResponse("name and at least one step are required");
  }

  const row = {
    id: makeId("tpl"),
    user_id: userId,
    name,
    steps_json: JSON.stringify(steps),
    is_default: 0,
    created_at: new Date().toISOString(),
  };

  await env.DB.prepare(
    `INSERT INTO pipeline_templates (id, user_id, name, steps_json, is_default, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(row.id, row.user_id, row.name, row.steps_json, row.is_default, row.created_at)
    .run();

  return jsonResponse({ template: serializeTemplateRow(row) }, 201);
}

async function handleDeleteTemplate(id, env, userId) {
  const result = await env.DB.prepare(
    `DELETE FROM pipeline_templates WHERE id = ? AND user_id = ?`
  )
    .bind(id, userId)
    .run();
  if (!result.meta || result.meta.changes === 0) {
    return errorResponse("Template not found", 404);
  }
  return jsonResponse({ deleted: true, id });
}

async function handleExport(env, userId) {
  const [appsRes, tplRes] = await Promise.all([
    env.DB.prepare(
      `SELECT * FROM applications WHERE user_id = ? ORDER BY updated_at DESC`
    )
      .bind(userId)
      .all(),
    env.DB.prepare(
      `SELECT * FROM pipeline_templates WHERE user_id IS NULL OR user_id = ? ORDER BY created_at ASC`
    )
      .bind(userId)
      .all(),
  ]);
  return jsonResponse({
    version: 2,
    exported_at: new Date().toISOString(),
    applications: (appsRes.results || []).map(serializeApplicationRow),
    templates: (tplRes.results || []).map(serializeTemplateRow),
  });
}

async function handleImport(request, env, userId) {
  const body = await readJsonBody(request);
  if (!body || typeof body !== "object" || !Array.isArray(body.applications)) {
    return errorResponse("Invalid backup payload");
  }

  let importedCount = 0;
  const now = new Date().toISOString();

  for (const app of body.applications) {
    const companyName = cleanStr(app.company_name, 160);
    const jobTitle = cleanStr(app.job_title, 180);
    if (!companyName || !jobTitle) continue;

    let id = cleanStr(app.id, 64) || makeId("job");
    // Prevent cross-tenant primary key collision if importing another user's IDs
    const existingOwner = await env.DB.prepare(
      `SELECT user_id FROM applications WHERE id = ?`
    )
      .bind(id)
      .first();
    if (existingOwner && existingOwner.user_id !== userId) {
      id = makeId("job");
    }

    const steps = normalizeSteps(app.steps);
    const currentStepIndex = clampStepIndex(app.current_step_index ?? 0, steps.length);
    const outcome = VALID_OUTCOMES.has(app.outcome) ? app.outcome : "active";

    await env.DB.prepare(
      `INSERT OR REPLACE INTO applications (
        id, user_id, company_name, job_title, salary, job_url, job_source,
        location, work_mode, outcome, current_step_index, steps_json,
        notes, starred, applied_at, next_interview_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        userId,
        companyName,
        jobTitle,
        cleanStr(app.salary, 120),
        sanitizeUrl(app.job_url),
        cleanStr(app.job_source, 80),
        cleanStr(app.location, 120),
        cleanStr(app.work_mode, 40),
        outcome,
        currentStepIndex,
        JSON.stringify(steps),
        cleanStr(app.notes, 5000),
        app.starred ? 1 : 0,
        cleanStr(app.applied_at, 40) || now.slice(0, 10),
        cleanStr(app.next_interview_at, 40),
        cleanStr(app.created_at, 40) || now,
        cleanStr(app.updated_at, 40) || now
      )
      .run();

    importedCount += 1;
  }

  // Import custom pipeline templates. Global defaults (is_default) are already
  // seeded by 0001_init.sql, so skip them to avoid clobbering the seed rows.
  let importedTemplates = 0;
  const templates = Array.isArray(body.templates) ? body.templates : [];
  for (const tpl of templates) {
    const name = cleanStr(tpl.name, 100);
    const steps = Array.isArray(tpl.steps)
      ? tpl.steps.map((s) => cleanStr(String(s), 120)).filter(Boolean)
      : [];
    if (!name || steps.length === 0 || tpl.is_default) continue;

    let id = cleanStr(tpl.id, 64) || makeId("tpl");
    const existingOwner = await env.DB.prepare(
      `SELECT user_id FROM pipeline_templates WHERE id = ?`
    )
      .bind(id)
      .first();
    if (existingOwner && existingOwner.user_id !== userId) {
      id = makeId("tpl");
    }

    await env.DB.prepare(
      `INSERT OR REPLACE INTO pipeline_templates (id, user_id, name, steps_json, is_default, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        userId,
        name,
        JSON.stringify(steps),
        0,
        cleanStr(tpl.created_at, 40) || now
      )
      .run();

    importedTemplates += 1;
  }

  return jsonResponse({ imported: importedCount, imported_templates: importedTemplates });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (!pathname.startsWith("/api/")) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response("Not Found", { status: 404 });
    }

    const authConfig = getAuthConfig(env);

    // Health endpoint reports auth mode; if cf-access is enabled, verifies the JWT too
    if (pathname === "/api/health" && request.method === "GET") {
      if (authConfig.mode === "pin") {
        return jsonResponse({
          ok: true,
          backend: "cloudflare-d1",
          authMode: "pin",
          pinRequired: true,
          user: null,
        });
      }
      const auth = await authenticateRequest(request, env);
      if (!auth.ok) {
        return errorResponse(auth.error, auth.status, auth.code);
      }
      if (auth.mode === "cf-access") {
        await upsertUser(env, auth.user);
      }
      return jsonResponse({
        ok: true,
        backend: "cloudflare-d1",
        authMode: auth.mode,
        pinRequired: false,
        user: auth.user,
      });
    }

    if (pathname === "/api/auth" && request.method === "POST") {
      const auth = await authenticateRequest(request, env);
      if (!auth.ok) {
        return errorResponse(auth.error, auth.status, auth.code);
      }
      return jsonResponse({ ok: true, user: auth.user });
    }

    const auth = await authenticateRequest(request, env);
    if (!auth.ok) {
      return errorResponse(auth.error, auth.status, auth.code);
    }

    const userId = auth.user.id;
    if (auth.mode === "cf-access") {
      await upsertUser(env, auth.user);
    }

    try {
      if (pathname === "/api/applications") {
        if (request.method === "GET") return handleListApplications(env, userId);
        if (request.method === "POST") return handleCreateApplication(request, env, userId);
        return errorResponse("Method not allowed", 405);
      }

      const appMatch = pathname.match(/^\/api\/applications\/([^/]+)$/);
      if (appMatch) {
        const id = decodeURIComponent(appMatch[1]);
        if (request.method === "PATCH") return handleUpdateApplication(id, request, env, userId);
        if (request.method === "DELETE") return handleDeleteApplication(id, env, userId);
        return errorResponse("Method not allowed", 405);
      }

      if (pathname === "/api/templates") {
        if (request.method === "GET") return handleListTemplates(env, userId);
        if (request.method === "POST") return handleCreateTemplate(request, env, userId);
        return errorResponse("Method not allowed", 405);
      }

      const tplMatch = pathname.match(/^\/api\/templates\/([^/]+)$/);
      if (tplMatch) {
        const id = decodeURIComponent(tplMatch[1]);
        if (request.method === "DELETE") return handleDeleteTemplate(id, env, userId);
        return errorResponse("Method not allowed", 405);
      }

      if (pathname === "/api/export" && request.method === "GET") {
        return handleExport(env, userId);
      }

      if (pathname === "/api/import" && request.method === "POST") {
        return handleImport(request, env, userId);
      }

      return errorResponse("API route not found", 404);
    } catch (err) {
      console.error("Worker API error:", err);
      return errorResponse("Internal server error", 500);
    }
  },
};
