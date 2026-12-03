/**
 * Stepwise — Mobile-First Job Hunt Tracker
 * Works with Cloudflare Workers + D1 (/api/*) or falls back cleanly to localStorage.
 */

const SOURCE_SUGGESTIONS = [
  "LinkedIn",
  "Company Site",
  "Referral",
  "Indeed",
  "Wellfound",
  "Recruiter",
  "GitHub / HN",
];

const WORK_MODES = ["", "Remote", "Hybrid", "On-site"];

const OUTCOME_LABELS = {
  active: "Active",
  saved: "Saved",
  offer: "Offer",
  rejected: "Rejected",
  ghosted: "Ghosted",
  withdrawn: "Withdrawn",
};

const DEFAULT_TEMPLATES = [
  {
    id: "tpl-standard-tech",
    name: "Standard Tech (6 steps)",
    steps: [
      "Applied",
      "Recruiter Screen",
      "Tech Screen",
      "System Design",
      "Final / HM Chat",
      "Offer",
    ],
    is_default: true,
  },
  {
    id: "tpl-startup",
    name: "Fast Startup (4 steps)",
    steps: ["Applied", "Founder / Recruiter Chat", "Work Trial / Tech", "Offer"],
    is_default: false,
  },
  {
    id: "tpl-oa-heavy",
    name: "Online Assessment + Panel (6 steps)",
    steps: [
      "Applied",
      "Online Assessment",
      "Recruiter Call",
      "Technical Round 1",
      "Panel / Loop",
      "Offer",
    ],
    is_default: false,
  },
  {
    id: "tpl-simple",
    name: "Simple (3 steps)",
    steps: ["Applied", "Interview", "Offer"],
    is_default: false,
  },
];

const LOCAL_APPS_KEY = "stepwise.applications.v1";
const LOCAL_TPLS_KEY = "stepwise.templates.v1";
const THEME_KEY = "stepwise.theme";
const PIN_KEY = "stepwise.pin";

const state = {
  applications: [],
  templates: [],
  mode: "connecting", // 'cloud' | 'local'
  authMode: "open", // 'cf-access' | 'pin' | 'open'
  user: null,
  pinRequired: false,
  pin: sessionStorage.getItem(PIN_KEY) || "",
  view: "board", // 'board' | 'insights'
  filter: "all",
  sort: "applied",
  search: "",
  activeJobId: null,
};

// ---------- Helpers ----------

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function makeId(prefix = "id") {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID().slice(0, 10)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatShortDate(dateStr) {
  if (!dateStr) return "";
  const parsed = new Date(dateStr.includes("T") ? dateStr : `${dateStr}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return dateStr;
  return parsed.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function companyAvatarStyle(name) {
  const palettes = [
    ["#E0E7FF", "#3730A3"],
    ["#FFEDD5", "#C2410C"],
    ["#FCE7F3", "#BE185D"],
    ["#E0F2FE", "#0369A1"],
    ["#FEF3C7", "#B45309"],
    ["#EDE9FE", "#6D28D9"],
  ];
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  const [bg, fg] = palettes[hash % palettes.length];
  return `background:${bg};color:${fg};`;
}

function companyInitials(name) {
  const words = String(name || "?")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

let toastTimer = null;
function showToast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add("hidden");
  }, 2400);
}

// ---------- Theme ----------

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const prefersDark =
    window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = saved || (prefersDark ? "dark" : "light");
  document.documentElement.setAttribute("data-theme", theme);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute("data-theme");
  const next = current === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem(THEME_KEY, next);
}

// ---------- API & Local Storage Layer ----------

async function apiFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  if (state.pin) {
    headers["X-App-Pin"] = state.pin;
  }
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    const err = new Error(data.error || "PIN_REQUIRED");
    err.status = 401;
    err.code = data.code || "PIN_REQUIRED";
    throw err;
  }
  if (res.status === 403) {
    const err = new Error(data.error || "CF_ACCESS_REQUIRED");
    err.status = 403;
    err.code = data.code || "CF_ACCESS_REQUIRED";
    throw err;
  }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.code;
    throw err;
  }
  return data;
}

function readLocalApps() {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_APPS_KEY) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function writeLocalApps(apps) {
  localStorage.setItem(LOCAL_APPS_KEY, JSON.stringify(apps));
}

function readLocalTemplates() {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_TPLS_KEY) || "null");
    if (Array.isArray(raw) && raw.length > 0) return raw;
  } catch {
    // ignore
  }
  localStorage.setItem(LOCAL_TPLS_KEY, JSON.stringify(DEFAULT_TEMPLATES));
  return [...DEFAULT_TEMPLATES];
}

function writeLocalTemplates(tpls) {
  localStorage.setItem(LOCAL_TPLS_KEY, JSON.stringify(tpls));
}

const store = {
  async init() {
    try {
      const health = await apiFetch("/api/health");
      state.mode = "cloud";
      state.authMode = health.authMode || "open";
      state.user = health.user || null;
      state.pinRequired = Boolean(health.pinRequired);
      updateSyncBadge();
      if (state.pinRequired && !state.pin) {
        openPinSheet();
        return;
      }
      await this.refresh();
    } catch (err) {
      if (err.status === 403) {
        state.mode = "cloud";
        state.authMode = "cf-access";
        updateSyncBadge();
        openAccessAuthSheet(err.message);
        return;
      }
      state.mode = "local";
      updateSyncBadge();
      state.applications = readLocalApps();
      state.templates = readLocalTemplates();
      render();
    }
  },

  async refresh() {
    if (state.mode === "cloud") {
      try {
        const [appsRes, tplsRes] = await Promise.all([
          apiFetch("/api/applications"),
          apiFetch("/api/templates"),
        ]);
        state.applications = appsRes.applications || [];
        state.templates = tplsRes.templates || [...DEFAULT_TEMPLATES];
      } catch (err) {
        if (err.status === 401) {
          openPinSheet();
          return;
        }
        if (err.status === 403) {
          openAccessAuthSheet(err.message);
          return;
        }
        throw err;
      }
    } else {
      state.applications = readLocalApps();
      state.templates = readLocalTemplates();
    }
    render();
  },

  async createApplication(payload) {
    if (state.mode === "cloud") {
      const res = await apiFetch("/api/applications", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      state.applications.unshift(res.application);
      render();
      return res.application;
    }
    const now = new Date().toISOString();
    const steps = (payload.steps || []).map((s, idx) =>
      typeof s === "string"
        ? { id: makeId(`s${idx}`), label: s, date: "", note: "" }
        : { id: s.id || makeId(`s${idx}`), label: s.label, date: s.date || "", note: s.note || "" }
    );
    const app = {
      id: makeId("job"),
      company_name: payload.company_name,
      job_title: payload.job_title,
      salary: payload.salary || "",
      job_url: payload.job_url || "",
      job_source: payload.job_source || "",
      location: payload.location || "",
      work_mode: payload.work_mode || "",
      outcome: payload.outcome || "active",
      current_step_index: Math.max(0, Math.min(payload.current_step_index || 0, steps.length - 1)),
      steps,
      notes: payload.notes || "",
      starred: Boolean(payload.starred),
      applied_at: payload.applied_at || todayStr(),
      next_interview_at: payload.next_interview_at || "",
      created_at: now,
      updated_at: now,
    };
    state.applications.unshift(app);
    writeLocalApps(state.applications);
    render();
    return app;
  },

  async updateApplication(id, patch) {
    if (state.mode === "cloud") {
      const res = await apiFetch(`/api/applications/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      const idx = state.applications.findIndex((a) => a.id === id);
      if (idx !== -1) state.applications[idx] = res.application;
      render();
      return res.application;
    }
    const idx = state.applications.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    const updated = {
      ...state.applications[idx],
      ...patch,
      updated_at: new Date().toISOString(),
    };
    state.applications[idx] = updated;
    writeLocalApps(state.applications);
    render();
    return updated;
  },

  async deleteApplication(id) {
    if (state.mode === "cloud") {
      await apiFetch(`/api/applications/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    }
    state.applications = state.applications.filter((a) => a.id !== id);
    if (state.mode === "local") writeLocalApps(state.applications);
    render();
  },

  async createTemplate(name, steps) {
    if (state.mode === "cloud") {
      const res = await apiFetch("/api/templates", {
        method: "POST",
        body: JSON.stringify({ name, steps }),
      });
      state.templates.push(res.template);
      return res.template;
    }
    const tpl = {
      id: makeId("tpl"),
      name,
      steps: [...steps],
      is_default: false,
      created_at: new Date().toISOString(),
    };
    state.templates.push(tpl);
    writeLocalTemplates(state.templates);
    return tpl;
  },

  async deleteTemplate(id) {
    if (state.mode === "cloud") {
      await apiFetch(`/api/templates/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    }
    state.templates = state.templates.filter((t) => t.id !== id);
    if (state.mode === "local") writeLocalTemplates(state.templates);
  },

  async exportAll() {
    if (state.mode === "cloud") {
      return apiFetch("/api/export");
    }
    return {
      version: 1,
      exported_at: new Date().toISOString(),
      applications: state.applications,
      templates: state.templates,
    };
  },

  async importAll(payload) {
    if (state.mode === "cloud") {
      const res = await apiFetch("/api/import", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      await this.refresh();
      return res.imported || 0;
    }
    const incoming = Array.isArray(payload.applications) ? payload.applications : [];
    const byId = new Map(state.applications.map((a) => [a.id, a]));
    for (const item of incoming) {
      if (item.company_name && item.job_title) {
        byId.set(item.id || makeId("job"), item);
      }
    }
    state.applications = Array.from(byId.values());
    writeLocalApps(state.applications);
    render();
    return incoming.length;
  },
};

function updateSyncBadge() {
  const el = document.getElementById("syncBadge");
  if (state.mode === "cloud") {
    if (state.authMode === "cf-access" && state.user?.email) {
      el.textContent = `${state.user.email} · Cloud D1`;
    } else if (state.authMode === "cf-access") {
      el.textContent = "Cloudflare Access · D1";
    } else {
      el.textContent = "Cloud Sync";
    }
  } else if (state.mode === "local") {
    el.textContent = "Local Browser Storage";
  } else {
    el.textContent = "Connecting...";
  }
}

// ---------- Filtering & Sorting ----------

function getFilteredApplications() {
  const q = state.search.trim().toLowerCase();
  const list = state.applications.filter((job) => {
    if (state.filter === "active" && job.outcome !== "active") return false;
    if (state.filter === "saved" && job.outcome !== "saved") return false;
    if (state.filter === "offer" && job.outcome !== "offer") return false;
    if (
      state.filter === "closed" &&
      !["rejected", "ghosted", "withdrawn"].includes(job.outcome)
    ) {
      return false;
    }
    if (state.filter === "starred" && !job.starred) return false;
    if (
      state.filter === "interviewing" &&
      !(job.outcome === "active" && job.current_step_index >= 1)
    ) {
      return false;
    }

    if (!q) return true;
    const stepText = (job.steps || []).map((s) => s.label).join(" ");
    const haystack = [
      job.company_name,
      job.job_title,
      job.salary,
      job.job_source,
      job.location,
      job.work_mode,
      job.notes,
      stepText,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });

  list.sort((a, b) => {
    if (a.starred !== b.starred && state.sort === "updated") {
      return Number(b.starred) - Number(a.starred);
    }
    if (state.sort === "company") {
      return a.company_name.localeCompare(b.company_name);
    }
    if (state.sort === "applied") {
      return (b.applied_at || "").localeCompare(a.applied_at || "");
    }
    if (state.sort === "interview") {
      const da = a.next_interview_at || "9999-12-31";
      const db = b.next_interview_at || "9999-12-31";
      return da.localeCompare(db);
    }
    return (b.updated_at || "").localeCompare(a.updated_at || "");
  });

  return list;
}

// ---------- Rendering ----------

function renderStats() {
  const apps = state.applications;
  const activeCount = apps.filter((a) => a.outcome === "active").length;
  const interviewCount = apps.filter(
    (a) => a.outcome === "active" && a.current_step_index >= 1
  ).length;
  const offerCount = apps.filter((a) => a.outcome === "offer").length;

  const stats = [
    { label: "Active", value: activeCount, filter: "active" },
    { label: "In Interview", value: interviewCount, filter: "interviewing" },
    { label: "Offers", value: offerCount, filter: "offer" },
    { label: "Total", value: apps.length, filter: "all" },
  ];

  const strip = document.getElementById("statsStrip");
  strip.innerHTML = stats
    .map(
      (s) => `
      <button type="button" class="stat-card" data-stat-filter="${s.filter}">
        <div class="stat-value">${s.value}</div>
        <div class="stat-label">${s.label}</div>
      </button>
    `
    )
    .join("");
}

function renderJobCard(job) {
  const steps = job.steps && job.steps.length > 0 ? job.steps : [{ label: "Applied" }];
  const idx = Math.max(0, Math.min(job.current_step_index || 0, steps.length - 1));
  const currentStep = steps[idx];
  const canAdvance = job.outcome === "active" && idx < steps.length - 1;
  const outcomeLabel = OUTCOME_LABELS[job.outcome] || job.outcome;

  const segmentsHtml = steps
    .map((_, i) => {
      const cls = i < idx ? "done" : i === idx ? "current" : "";
      return `<div class="step-segment ${cls}" title="${escapeHtml(steps[i].label)}"></div>`;
    })
    .join("");

  return `
    <article class="job-card" data-job-id="${escapeHtml(job.id)}">
      <div class="job-card-top">
        <div class="job-identity">
          <div class="company-avatar" style="${companyAvatarStyle(job.company_name)}">
            ${escapeHtml(companyInitials(job.company_name))}
          </div>
          <div class="job-titles">
            <h2 class="job-title">${escapeHtml(job.job_title)}</h2>
            <div class="company-row">
              <span>${escapeHtml(job.company_name)}</span>
              ${job.work_mode ? `<span>· ${escapeHtml(job.work_mode)}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="card-top-right">
          <button
            type="button"
            class="star-btn ${job.starred ? "starred" : ""}"
            data-action="toggle-star"
            data-job-id="${escapeHtml(job.id)}"
            title="Star job"
            aria-label="Star job"
          >
            ${job.starred ? "★" : "☆"}
          </button>
          <span class="outcome-badge outcome-${escapeHtml(job.outcome)}">
            ${escapeHtml(outcomeLabel)}
          </span>
        </div>
      </div>

      <div class="meta-chips">
        ${
          job.salary
            ? `<span class="meta-chip salary">${escapeHtml(job.salary)}</span>`
            : ""
        }
        ${
          job.job_source
            ? `<span class="meta-chip">${escapeHtml(job.job_source)}</span>`
            : ""
        }
        ${
          job.next_interview_at
            ? `<span class="meta-chip interview-date">📅 ${escapeHtml(formatShortDate(job.next_interview_at))}</span>`
            : ""
        }
        ${
          job.job_url
            ? `<a
                class="meta-chip job-link-chip"
                href="${escapeHtml(job.job_url)}"
                target="_blank"
                rel="noopener noreferrer"
                data-stop-card="true"
              >Post ↗</a>`
            : ""
        }
      </div>

      <div class="card-pipeline">
        <div class="card-pipeline-head">
          <div class="step-caption">
            <span class="step-counter">${idx + 1}/${steps.length}</span>
            ${escapeHtml(currentStep.label)}
          </div>
          ${
            canAdvance
              ? `<button
                  type="button"
                  class="quick-next-btn"
                  data-action="quick-next"
                  data-job-id="${escapeHtml(job.id)}"
                >
                  Next →
                </button>`
              : ""
          }
        </div>
        <div class="step-segments">${segmentsHtml}</div>
      </div>
    </article>
  `;
}

function renderJobsGrid() {
  const grid = document.getElementById("jobsGrid");
  const filtered = getFilteredApplications();

  if (state.applications.length === 0) {
    grid.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <div class="empty-icon">🧭</div>
        <h2>Your job hunt, clearly mapped</h2>
        <p>
          Track companies, salary ranges, sources, and build custom interview
          steps for every single role.
        </p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" id="emptyAddBtn">
            + Add Your First Job
          </button>
          <button type="button" class="btn btn-secondary" id="loadSamplesBtn">
            Load 3 Sample Jobs
          </button>
        </div>
      </div>
    `;
    return;
  }

  if (filtered.length === 0) {
    grid.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <div class="empty-icon">🔍</div>
        <h2>No matching applications</h2>
        <p>Try clearing your search or switching status filters.</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-secondary" id="resetFilterBtn">
            Reset Filters
          </button>
        </div>
      </div>
    `;
    return;
  }

  // Closed outcomes (rejected / ghosted / withdrawn) are grouped into their own
  // section at the bottom, separate from the active pipeline.
  const CLOSED_OUTCOMES = ["rejected", "ghosted", "withdrawn"];
  const activeJobs = filtered.filter((j) => !CLOSED_OUTCOMES.includes(j.outcome));
  const closedJobs = filtered.filter((j) => CLOSED_OUTCOMES.includes(j.outcome));

  const parts = [];
  if (activeJobs.length) parts.push(activeJobs.map(renderJobCard).join(""));
  if (closedJobs.length) {
    parts.push(`
      <div class="jobs-section-heading">
        <span>Closed</span>
        <span class="jobs-section-count">${closedJobs.length}</span>
      </div>
    `);
    parts.push(closedJobs.map(renderJobCard).join(""));
  }
  grid.innerHTML = parts.join("");
}

function renderInsights() {
  const el = document.getElementById("insightsView");
  const apps = state.applications;
  const total = apps.length || 1;

  const reachedScreen = apps.filter(
    (a) => a.current_step_index >= 1 || a.outcome === "offer"
  ).length;
  const reachedLate = apps.filter(
    (a) =>
      (a.steps && a.current_step_index >= Math.max(2, a.steps.length - 2)) ||
      a.outcome === "offer"
  ).length;
  const offers = apps.filter((a) => a.outcome === "offer").length;

  const funnelRows = [
    { label: "Total Applications", count: apps.length, pct: apps.length ? 100 : 0 },
    {
      label: "Got Past Application (Screen+)",
      count: reachedScreen,
      pct: Math.round((reachedScreen / total) * 100),
    },
    {
      label: "Late Stage / Final Round",
      count: reachedLate,
      pct: Math.round((reachedLate / total) * 100),
    },
    {
      label: "Offers",
      count: offers,
      pct: Math.round((offers / total) * 100),
    },
  ];

  // Breakdown by job source
  const sourceMap = new Map();
  for (const app of apps) {
    const src = app.job_source || "Unspecified";
    const entry = sourceMap.get(src) || { total: 0, interviews: 0 };
    entry.total += 1;
    if (app.current_step_index >= 1 || app.outcome === "offer") {
      entry.interviews += 1;
    }
    sourceMap.set(src, entry);
  }
  const sources = Array.from(sourceMap.entries()).sort(
    (a, b) => b[1].total - a[1].total
  );

  // Upcoming interviews
  const upcoming = apps
    .filter((a) => a.next_interview_at && a.outcome === "active")
    .sort((a, b) => a.next_interview_at.localeCompare(b.next_interview_at));

  el.innerHTML = `
    <div class="insights-grid">
      <div class="insight-card">
        <h3>Conversion Funnel</h3>
        ${funnelRows
          .map(
            (r) => `
          <div class="funnel-row">
            <div class="funnel-meta">
              <span>${escapeHtml(r.label)}</span>
              <span>${r.count} (${apps.length ? r.pct : 0}%)</span>
            </div>
            <div class="funnel-track">
              <div class="funnel-fill" style="width:${apps.length ? r.pct : 0}%"></div>
            </div>
          </div>
        `
          )
          .join("")}
      </div>

      <div class="insight-card">
        <h3>Job Sources Performance</h3>
        ${
          sources.length === 0
            ? `<p style="color:var(--text-muted);font-size:0.86rem;">Add applications to see which sources get you the most interviews.</p>`
            : sources
                .map(([name, info]) => {
                  const rate = Math.round((info.interviews / info.total) * 100);
                  return `
                    <div class="funnel-row">
                      <div class="funnel-meta">
                        <span>${escapeHtml(name)}</span>
                        <span>${info.interviews}/${info.total} interviews (${rate}%)</span>
                      </div>
                      <div class="funnel-track">
                        <div class="funnel-fill" style="width:${Math.round((info.total / total) * 100)}%"></div>
                      </div>
                    </div>
                  `;
                })
                .join("")
        }
      </div>

      <div class="insight-card" style="grid-column: 1 / -1;">
        <h3>Upcoming Interviews</h3>
        ${
          upcoming.length === 0
            ? `<p style="color:var(--text-muted);font-size:0.86rem;">No interview dates scheduled yet. Open any job card to set a next interview date.</p>`
            : `<div class="menu-list">
                ${upcoming
                  .map((job) => {
                    const curStep =
                      (job.steps && job.steps[job.current_step_index]?.label) ||
                      "Interview";
                    return `
                      <button type="button" class="menu-item" data-open-job="${escapeHtml(job.id)}">
                        <div>
                          <div class="menu-item-title">${escapeHtml(job.company_name)} — ${escapeHtml(job.job_title)}</div>
                          <div class="menu-item-sub">${escapeHtml(curStep)}</div>
                        </div>
                        <span class="meta-chip interview-date">📅 ${escapeHtml(formatShortDate(job.next_interview_at))}</span>
                      </button>
                    `;
                  })
                  .join("")}
              </div>`
        }
      </div>
    </div>
  `;
}

function render() {
  renderStats();

  document.querySelectorAll("#filterPills .pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.filter === state.filter);
  });

  document.getElementById("tabBoard").classList.toggle("active", state.view === "board");
  document
    .getElementById("tabInsights")
    .classList.toggle("active", state.view === "insights");

  document
    .getElementById("boardView")
    .classList.toggle("hidden", state.view !== "board");
  document
    .getElementById("insightsView")
    .classList.toggle("hidden", state.view !== "insights");

  if (state.view === "board") {
    renderJobsGrid();
  } else {
    renderInsights();
  }
}

// ---------- Sheet / Modal Controller ----------

// Guard state for the currently open sheet.
const sheetGuard = {
  confirmOnClose: false, // when true, closing requires an explicit action (no backdrop click)
  dirty: false, // whether the form has unsaved edits
  dirtySelector: null, // optional CSS selector restricting which inputs mark dirty
};

function openSheet(html, opts = {}) {
  const backdrop = document.getElementById("sheetBackdrop");
  const panel = document.getElementById("sheetPanel");
  panel.innerHTML = html;
  backdrop.classList.remove("hidden");
  document.body.style.overflow = "hidden";
  sheetGuard.confirmOnClose = Boolean(opts.confirmOnDirty);
  sheetGuard.dirtySelector = opts.dirtySelector || null;
  sheetGuard.dirty = false;
}

function closeSheet() {
  const backdrop = document.getElementById("sheetBackdrop");
  backdrop.classList.add("hidden");
  document.getElementById("sheetPanel").innerHTML = "";
  document.body.style.overflow = "";
  state.activeJobId = null;
  sheetGuard.confirmOnClose = false;
  sheetGuard.dirtySelector = null;
  sheetGuard.dirty = false;
}

// User-initiated close: honor the "explicit close" + unsaved-changes guard.
function requestCloseSheet() {
  if (sheetGuard.confirmOnClose && sheetGuard.dirty) {
    showConfirmDialog({
      title: "Discard changes?",
      message: "You have unsaved changes. If you close now, they'll be lost.",
      confirmLabel: "Discard",
      cancelLabel: "Keep editing",
      danger: true,
      onConfirm: () => closeSheet(),
    });
    return;
  }
  closeSheet();
}

// Custom confirmation dialog (replaces the ugly native window.confirm).
function showConfirmDialog({
  title = "Are you sure?",
  message = "",
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  danger = false,
  onConfirm = null,
} = {}) {
  const backdrop = document.getElementById("confirmBackdrop");
  const titleEl = document.getElementById("confirmTitle");
  const messageEl = document.getElementById("confirmMessage");
  const okBtn = document.getElementById("confirmOkBtn");
  const cancelBtn = document.getElementById("confirmCancelBtn");

  titleEl.textContent = title;
  messageEl.textContent = message;
  okBtn.textContent = confirmLabel;
  cancelBtn.textContent = cancelLabel;
  okBtn.className = danger ? "btn btn-danger" : "btn btn-primary";
  backdrop.classList.remove("hidden");

  const settle = (fn) => () => {
    backdrop.classList.add("hidden");
    if (fn) fn();
  };

  okBtn.onclick = settle(onConfirm);
  cancelBtn.onclick = settle(null);
  backdrop.onclick = (e) => {
    if (e.target === backdrop) settle(null)();
  };
}

// ---------- Auth Sheets ----------

function openAccessAuthSheet(reason = "") {
  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">Cloudflare Access Required</h2>
    </div>
    <div class="sheet-body">
      <p style="margin:0;font-size:0.9rem;color:var(--text-secondary);">
        Your Cloudflare Access session is missing or expired. Sign in again to access your private job records.
      </p>
      ${
        reason
          ? `<p style="margin:0;font-size:0.78rem;color:var(--text-muted);">${escapeHtml(reason)}</p>`
          : ""
      }
      <button type="button" class="btn btn-primary" id="reauthReloadBtn">
        Sign In / Refresh Session
      </button>
    </div>
  `);
  document.getElementById("reauthReloadBtn").addEventListener("click", () => {
    window.location.reload();
  });
}

function openPinSheet() {
  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">Unlock Stepwise</h2>
    </div>
    <form id="pinForm" class="sheet-body">
      <p style="margin:0;font-size:0.88rem;color:var(--text-secondary);">
        This workspace is protected by an access PIN.
      </p>
      <div class="field">
        <label for="pinInput">Access PIN</label>
        <input id="pinInput" type="password" placeholder="Enter PIN" required autofocus />
      </div>
      <button type="submit" class="btn btn-primary">Unlock</button>
    </form>
  `, { confirmOnDirty: true });

  document.getElementById("pinForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const val = document.getElementById("pinInput").value.trim();
    if (!val) return;
    state.pin = val;
    try {
      await apiFetch("/api/auth", { method: "POST" });
      sessionStorage.setItem(PIN_KEY, val);
      closeSheet();
      await store.refresh();
      showToast("Unlocked");
    } catch {
      state.pin = "";
      showToast("Invalid PIN");
    }
  });
}

// ---------- Add / Edit Job Sheet ----------

function openJobFormSheet(existingJob = null) {
  const isEdit = Boolean(existingJob);
  const initialTemplate =
    state.templates.find((t) => t.is_default) || state.templates[0] || DEFAULT_TEMPLATES[0];

  let draftSteps = existingJob
    ? existingJob.steps.map((s) => ({ ...s }))
    : initialTemplate.steps.map((label, idx) => ({
        id: makeId(`s${idx}`),
        label,
        date: "",
        note: "",
      }));

  const currentSource = existingJob?.job_source || "";

  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">${isEdit ? "Edit Application" : "Track New Job"}</h2>
      <button type="button" class="icon-btn" data-close-sheet="true" aria-label="Close">✕</button>
    </div>
    <form id="jobForm" class="sheet-body">
      <div class="form-row-2">
        <div class="field">
          <label for="fCompany">Company *</label>
          <input id="fCompany" required placeholder="e.g. Stripe" value="${escapeHtml(existingJob?.company_name || "")}" />
        </div>
        <div class="field">
          <label for="fTitle">Job Title *</label>
          <input id="fTitle" required placeholder="e.g. Frontend Engineer" value="${escapeHtml(existingJob?.job_title || "")}" />
        </div>
      </div>

      <div class="form-row-2">
        <div class="field">
          <label for="fSalary">Salary / Comp</label>
          <input id="fSalary" placeholder="e.g. $150k–$180k" value="${escapeHtml(existingJob?.salary || "")}" />
        </div>
        <div class="field">
          <label for="fOutcome">Status</label>
          <select id="fOutcome">
            ${Object.entries(OUTCOME_LABELS)
              .map(
                ([val, label]) =>
                  `<option value="${val}" ${
                    (existingJob?.outcome || "active") === val ? "selected" : ""
                  }>${label}</option>`
              )
              .join("")}
          </select>
        </div>
      </div>

      <div class="field">
        <label for="fSource">Job Source</label>
        <input id="fSource" placeholder="Where did you find it?" value="${escapeHtml(currentSource)}" />
        <div class="chip-picker" id="sourceChips">
          ${SOURCE_SUGGESTIONS.map(
            (src) => `
              <button type="button" class="choice-chip ${
                currentSource === src ? "active" : ""
              }" data-source-chip="${escapeHtml(src)}">${escapeHtml(src)}</button>
            `
          ).join("")}
        </div>
      </div>

      <div class="field">
        <label for="fUrl">Job Post URL (optional)</label>
        <input id="fUrl" type="url" placeholder="https://..." value="${escapeHtml(existingJob?.job_url || "")}" />
      </div>

      <div class="form-row-2">
        <div class="field">
          <label for="fWorkMode">Work Mode</label>
          <select id="fWorkMode">
            <option value="">Not specified</option>
            ${WORK_MODES.filter(Boolean)
              .map(
                (m) =>
                  `<option value="${m}" ${
                    existingJob?.work_mode === m ? "selected" : ""
                  }>${m}</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="field">
          <label for="fAppliedAt">Applied Date</label>
          <input id="fAppliedAt" type="date" value="${escapeHtml(existingJob?.applied_at || todayStr())}" />
        </div>
      </div>

      <div class="form-row-2">
        <div class="field">
          <label for="fLocation">Location (optional)</label>
          <input id="fLocation" placeholder="e.g. Singapore / SF" value="${escapeHtml(existingJob?.location || "")}" />
        </div>
        <div class="field">
          <label for="fNextInterview">Next Interview Date</label>
          <input id="fNextInterview" type="date" value="${escapeHtml(existingJob?.next_interview_at || "")}" />
        </div>
      </div>

      <div class="pipeline-section">
        <div class="pipeline-header">
          <h3>Interview Steps (Custom)</h3>
          <select id="templatePicker" class="sort-select" aria-label="Apply step template">
            <option value="">Load template...</option>
            ${state.templates
              .map(
                (t) =>
                  `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`
              )
              .join("")}
          </select>
        </div>
        <div id="formStepsList" class="form-steps-list"></div>
        <div class="add-step-bar">
          <input id="newFormStepInput" type="text" placeholder="Add a custom step (e.g. Case Study)" />
          <button type="button" class="btn btn-secondary btn-sm" id="addFormStepBtn">+ Step</button>
        </div>
      </div>

      <div class="field">
        <label for="fNotes">Notes</label>
        <textarea id="fNotes" rows="3" placeholder="Referral name, tech stack, prep reminders...">${escapeHtml(existingJob?.notes || "")}</textarea>
      </div>
    </form>
    <div class="sheet-footer">
      <button type="button" class="btn btn-ghost" data-close-sheet="true">Cancel</button>
      <button type="submit" form="jobForm" class="btn btn-primary">
        ${isEdit ? "Save Changes" : "Save Job"}
      </button>
    </div>
  `, { confirmOnDirty: true });

  function renderFormSteps() {
    const container = document.getElementById("formStepsList");
    container.innerHTML = draftSteps
      .map(
        (step, idx) => `
      <div class="form-step-item">
        <span class="form-step-num">${idx + 1}</span>
        <input type="text" value="${escapeHtml(step.label)}" data-step-rename="${idx}" />
        <button type="button" class="mini-icon-btn" data-step-up="${idx}" title="Move up" ${idx === 0 ? "disabled" : ""}>↑</button>
        <button type="button" class="mini-icon-btn" data-step-down="${idx}" title="Move down" ${idx === draftSteps.length - 1 ? "disabled" : ""}>↓</button>
        <button type="button" class="mini-icon-btn danger" data-step-del="${idx}" title="Remove step" ${draftSteps.length <= 1 ? "disabled" : ""}>×</button>
      </div>
    `
      )
      .join("");
  }

  renderFormSteps();

  document.getElementById("sourceChips").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-source-chip]");
    if (!chip) return;
    const src = chip.dataset.sourceChip;
    document.getElementById("fSource").value = src;
    document.querySelectorAll("#sourceChips .choice-chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.sourceChip === src);
    });
  });

  document.getElementById("templatePicker").addEventListener("change", (e) => {
    const tpl = state.templates.find((t) => t.id === e.target.value);
    if (!tpl) return;
    draftSteps = tpl.steps.map((label, idx) => ({
      id: makeId(`s${idx}`),
      label,
      date: "",
      note: "",
    }));
    renderFormSteps();
    e.target.value = "";
  });

  const formStepsEl = document.getElementById("formStepsList");
  formStepsEl.addEventListener("input", (e) => {
    const idx = e.target.dataset.stepRename;
    if (idx !== undefined) {
      draftSteps[Number(idx)].label = e.target.value;
    }
  });

  formStepsEl.addEventListener("click", (e) => {
    const up = e.target.closest("[data-step-up]");
    const down = e.target.closest("[data-step-down]");
    const del = e.target.closest("[data-step-del]");
    if (up) {
      const i = Number(up.dataset.stepUp);
      if (i > 0) {
        [draftSteps[i - 1], draftSteps[i]] = [draftSteps[i], draftSteps[i - 1]];
        renderFormSteps();
      }
    } else if (down) {
      const i = Number(down.dataset.stepDown);
      if (i < draftSteps.length - 1) {
        [draftSteps[i], draftSteps[i + 1]] = [draftSteps[i + 1], draftSteps[i]];
        renderFormSteps();
      }
    } else if (del && draftSteps.length > 1) {
      const i = Number(del.dataset.stepDel);
      draftSteps.splice(i, 1);
      renderFormSteps();
    }
  });

  function addDraftStep() {
    const input = document.getElementById("newFormStepInput");
    const label = input.value.trim();
    if (!label) return;
    draftSteps.push({ id: makeId("step"), label, date: "", note: "" });
    input.value = "";
    renderFormSteps();
  }

  document.getElementById("addFormStepBtn").addEventListener("click", addDraftStep);
  document.getElementById("newFormStepInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addDraftStep();
    }
  });

  document.getElementById("jobForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const cleanedSteps = draftSteps
      .map((s) => ({ ...s, label: s.label.trim() }))
      .filter((s) => s.label.length > 0);
    if (cleanedSteps.length === 0) {
      showToast("Add at least one pipeline step");
      return;
    }

    const payload = {
      company_name: document.getElementById("fCompany").value.trim(),
      job_title: document.getElementById("fTitle").value.trim(),
      salary: document.getElementById("fSalary").value.trim(),
      outcome: document.getElementById("fOutcome").value,
      job_source: document.getElementById("fSource").value.trim(),
      job_url: document.getElementById("fUrl").value.trim(),
      work_mode: document.getElementById("fWorkMode").value,
      applied_at: document.getElementById("fAppliedAt").value || todayStr(),
      location: document.getElementById("fLocation").value.trim(),
      next_interview_at: document.getElementById("fNextInterview").value,
      notes: document.getElementById("fNotes").value.trim(),
      steps: cleanedSteps,
    };

    try {
      if (isEdit) {
        await store.updateApplication(existingJob.id, payload);
        showToast("Application updated");
        openJobDetailSheet(existingJob.id);
      } else {
        await store.createApplication(payload);
        closeSheet();
        showToast("Job added!");
      }
    } catch (err) {
      showToast(err.message || "Could not save");
    }
  });
}

// ---------- Job Detail & Infinite Pipeline Editor Sheet ----------

function openJobDetailSheet(jobId) {
  const job = state.applications.find((a) => a.id === jobId);
  if (!job) return;
  state.activeJobId = jobId;

  const steps = job.steps && job.steps.length ? job.steps : [{ id: makeId("s"), label: "Applied", date: "", note: "" }];
  const currentIdx = Math.max(0, Math.min(job.current_step_index || 0, steps.length - 1));

  openSheet(`
    <div class="sheet-header">
      <div class="job-identity">
        <div class="company-avatar" style="${companyAvatarStyle(job.company_name)}">
          ${escapeHtml(companyInitials(job.company_name))}
        </div>
        <div class="job-titles">
          <h2 class="sheet-title">${escapeHtml(job.job_title)}</h2>
          <div class="company-row">
            <span>${escapeHtml(job.company_name)}</span>
            ${job.location ? `<span>· ${escapeHtml(job.location)}</span>` : ""}
            ${job.work_mode ? `<span>· ${escapeHtml(job.work_mode)}</span>` : ""}
          </div>
        </div>
      </div>
      <button type="button" class="icon-btn" data-close-sheet="true" aria-label="Close">✕</button>
    </div>

    <div class="sheet-body">
      <div class="meta-chips">
        ${job.salary ? `<span class="meta-chip salary">${escapeHtml(job.salary)}</span>` : ""}
        ${job.job_source ? `<span class="meta-chip">Source: ${escapeHtml(job.job_source)}</span>` : ""}
        <span class="meta-chip">Applied ${escapeHtml(formatShortDate(job.applied_at))}</span>
        ${
          job.job_url
            ? `<a class="meta-chip job-link-chip" href="${escapeHtml(job.job_url)}" target="_blank" rel="noopener noreferrer">Open Job Post ↗</a>`
            : ""
        }
      </div>

      <!-- Status / Outcome quick switcher -->
      <div class="field">
        <label>Status</label>
        <div class="chip-picker" id="detailOutcomeChips">
          ${Object.entries(OUTCOME_LABELS)
            .map(
              ([val, label]) => `
            <button type="button" class="choice-chip ${
              job.outcome === val ? "active" : ""
            }" data-outcome="${val}">${label}</button>
          `
            )
            .join("")}
        </div>
      </div>

      <!-- Custom Infinite Pipeline Builder -->
      <div class="pipeline-section">
        <div class="pipeline-header">
          <h3>Interview Pipeline (${steps.length} steps)</h3>
          <div style="display:flex;gap:6px;">
            ${
              currentIdx < steps.length - 1
                ? `<button type="button" class="btn btn-primary btn-sm" id="detailAdvanceBtn">Advance Step →</button>`
                : ""
            }
          </div>
        </div>

        <div class="timeline-list" id="detailTimeline">
          ${steps
            .map((step, i) => {
              const cls = i < currentIdx ? "done" : i === currentIdx ? "current" : "";
              return `
                <div class="timeline-step ${cls}" data-step-idx="${i}">
                  <div class="timeline-step-top">
                    <button
                      type="button"
                      class="step-dot-btn"
                      data-select-step="${i}"
                      title="Set as current step"
                    >
                      ${i < currentIdx ? "✓" : i + 1}
                    </button>
                    <input
                      type="text"
                      class="step-label-input"
                      value="${escapeHtml(step.label)}"
                      data-edit-step-label="${i}"
                      aria-label="Step name"
                    />
                    <div class="step-mini-actions">
                      <button type="button" class="mini-icon-btn" data-insert-after="${i}" title="Insert step below">+</button>
                      <button type="button" class="mini-icon-btn" data-move-step-up="${i}" title="Move up" ${i === 0 ? "disabled" : ""}>↑</button>
                      <button type="button" class="mini-icon-btn" data-move-step-down="${i}" title="Move down" ${i === steps.length - 1 ? "disabled" : ""}>↓</button>
                      <button type="button" class="mini-icon-btn danger" data-remove-step="${i}" title="Delete step" ${steps.length <= 1 ? "disabled" : ""}>×</button>
                    </div>
                  </div>
                  <div class="step-extra-row">
                    <input
                      type="date"
                      value="${escapeHtml(step.date || "")}"
                      data-edit-step-date="${i}"
                      aria-label="Step date"
                    />
                    <textarea
                      rows="2"
                      placeholder="Round notes (interviewer, topics...)"
                      data-edit-step-note="${i}"
                      aria-label="Round notes"
                    >${escapeHtml(step.note || "")}</textarea>
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>

        <div class="add-step-bar">
          <input id="detailNewStepInput" type="text" placeholder="Add another step (e.g. Bar Raiser, Team Match)" />
          <button type="button" class="btn btn-secondary btn-sm" id="detailAddStepBtn">+ Add Step</button>
        </div>

        <div style="display:flex;justify-content:flex-end;">
          <button type="button" class="btn btn-ghost btn-sm" id="saveAsTemplateBtn">
            Save steps as reusable template
          </button>
        </div>
      </div>

      <div class="form-row-2">
        <div class="field">
          <label for="detailNextInterview">Next Interview Reminder</label>
          <input id="detailNextInterview" type="date" value="${escapeHtml(job.next_interview_at || "")}" />
        </div>
        <div class="field" style="justify-content:flex-end;">
          <button type="button" class="btn btn-secondary" id="detailEditAllBtn">Edit Job Details</button>
        </div>
      </div>

      <div class="field">
        <label for="detailNotes">General Notes</label>
        <textarea id="detailNotes" rows="3" placeholder="Compensation details, team culture, questions to ask...">${escapeHtml(job.notes || "")}</textarea>
      </div>
    </div>

    <div class="sheet-footer" style="justify-content:space-between;">
      <button type="button" class="btn btn-danger btn-sm" id="detailDeleteBtn">Delete</button>
      <button type="button" class="btn btn-secondary btn-sm" id="detailDoneBtn">Done</button>
    </div>
  `, { confirmOnDirty: true, dirtySelector: "#detailNotes" });

  async function saveStepsAndRefresh(nextSteps, nextIdx = currentIdx) {
    const clamped = Math.max(0, Math.min(nextIdx, nextSteps.length - 1));
    await store.updateApplication(job.id, {
      steps: nextSteps,
      current_step_index: clamped,
    });
    openJobDetailSheet(job.id);
  }

  document.getElementById("detailOutcomeChips").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-outcome]");
    if (!btn) return;
    const outcome = btn.dataset.outcome;
    const patch = { outcome };
    if (outcome === "offer" && steps.length > 0) {
      patch.current_step_index = steps.length - 1;
    }
    await store.updateApplication(job.id, patch);
    openJobDetailSheet(job.id);
    showToast(`Marked as ${OUTCOME_LABELS[outcome]}`);
  });

  const advanceBtn = document.getElementById("detailAdvanceBtn");
  if (advanceBtn) {
    advanceBtn.addEventListener("click", async () => {
      const nextIdx = Math.min(currentIdx + 1, steps.length - 1);
      await store.updateApplication(job.id, { current_step_index: nextIdx });
      openJobDetailSheet(job.id);
      showToast(`Moved to ${steps[nextIdx].label}`);
    });
  }

  const timeline = document.getElementById("detailTimeline");

  timeline.addEventListener("click", async (e) => {
    const selectBtn = e.target.closest("[data-select-step]");
    const insertBtn = e.target.closest("[data-insert-after]");
    const upBtn = e.target.closest("[data-move-step-up]");
    const downBtn = e.target.closest("[data-move-step-down]");
    const delBtn = e.target.closest("[data-remove-step]");

    if (selectBtn) {
      const idx = Number(selectBtn.dataset.selectStep);
      await store.updateApplication(job.id, { current_step_index: idx });
      openJobDetailSheet(job.id);
    } else if (insertBtn) {
      const idx = Number(insertBtn.dataset.insertAfter);
      const label = window.prompt("New step name:", "Follow-up Round");
      if (!label || !label.trim()) return;
      const copy = steps.map((s) => ({ ...s }));
      copy.splice(idx + 1, 0, { id: makeId("step"), label: label.trim(), date: "", note: "" });
      const adjustedIdx = idx < currentIdx ? currentIdx + 1 : currentIdx;
      await saveStepsAndRefresh(copy, adjustedIdx);
      showToast("Step inserted");
    } else if (upBtn) {
      const i = Number(upBtn.dataset.moveStepUp);
      if (i <= 0) return;
      const copy = steps.map((s) => ({ ...s }));
      [copy[i - 1], copy[i]] = [copy[i], copy[i - 1]];
      let nextIdx = currentIdx;
      if (currentIdx === i) nextIdx = i - 1;
      else if (currentIdx === i - 1) nextIdx = i;
      await saveStepsAndRefresh(copy, nextIdx);
    } else if (downBtn) {
      const i = Number(downBtn.dataset.moveStepDown);
      if (i >= steps.length - 1) return;
      const copy = steps.map((s) => ({ ...s }));
      [copy[i], copy[i + 1]] = [copy[i + 1], copy[i]];
      let nextIdx = currentIdx;
      if (currentIdx === i) nextIdx = i + 1;
      else if (currentIdx === i + 1) nextIdx = i;
      await saveStepsAndRefresh(copy, nextIdx);
    } else if (delBtn && steps.length > 1) {
      const i = Number(delBtn.dataset.removeStep);
      const copy = steps.map((s) => ({ ...s }));
      copy.splice(i, 1);
      const nextIdx = i < currentIdx ? currentIdx - 1 : Math.min(currentIdx, copy.length - 1);
      await saveStepsAndRefresh(copy, nextIdx);
      showToast("Step removed");
    }
  });

  // Save inline label, date, or note edits on blur/change
  timeline.addEventListener("change", async (e) => {
    const labelIdx = e.target.dataset.editStepLabel;
    const dateIdx = e.target.dataset.editStepDate;
    const noteIdx = e.target.dataset.editStepNote;

    // Read the latest steps from state. Earlier inline edits (date/note/label)
    // in this sheet already persisted via store.updateApplication, so the
    // captured `steps` snapshot is stale and would silently drop them.
    const freshJob = state.applications.find((a) => a.id === job.id);
    const latestSteps =
      freshJob && freshJob.steps && freshJob.steps.length ? freshJob.steps : steps;
    const copy = latestSteps.map((s) => ({ ...s }));

    if (labelIdx !== undefined) {
      const val = e.target.value.trim();
      if (!val) {
        e.target.value = copy[Number(labelIdx)].label;
        return;
      }
      copy[Number(labelIdx)].label = val;
    } else if (dateIdx !== undefined) {
      copy[Number(dateIdx)].date = e.target.value;
    } else if (noteIdx !== undefined) {
      copy[Number(noteIdx)].note = e.target.value.trim();
    } else {
      return;
    }

    await store.updateApplication(job.id, { steps: copy });
    showToast("Step updated");
  });

  async function addDetailStep() {
    const input = document.getElementById("detailNewStepInput");
    const label = input.value.trim();
    if (!label) return;
    const copy = [...steps.map((s) => ({ ...s })), { id: makeId("step"), label, date: "", note: "" }];
    input.value = "";
    await saveStepsAndRefresh(copy, currentIdx);
    showToast(`Added "${label}"`);
  }

  document.getElementById("detailAddStepBtn").addEventListener("click", addDetailStep);
  document.getElementById("detailNewStepInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addDetailStep();
    }
  });

  document.getElementById("saveAsTemplateBtn").addEventListener("click", async () => {
    const name = window.prompt(
      "Template name:",
      `${job.company_name} Flow (${steps.length} steps)`
    );
    if (!name || !name.trim()) return;
    await store.createTemplate(
      name.trim(),
      steps.map((s) => s.label)
    );
    showToast("Pipeline saved as template");
  });

  document.getElementById("detailNextInterview").addEventListener("change", async (e) => {
    await store.updateApplication(job.id, { next_interview_at: e.target.value });
    showToast("Interview date updated");
  });

  document.getElementById("detailDoneBtn").addEventListener("click", async () => {
    const notesEl = document.getElementById("detailNotes");
    const newNotes = notesEl.value.trim();
    // Save notes on Done only when changed, so closing without edits doesn't bump updated_at.
    if (newNotes !== (job.notes || "").trim()) {
      await store.updateApplication(job.id, { notes: newNotes });
    }
    closeSheet();
  });

  document.getElementById("detailEditAllBtn").addEventListener("click", () => {
    openJobFormSheet(job);
  });

  document.getElementById("detailDeleteBtn").addEventListener("click", async () => {
    if (!window.confirm(`Delete ${job.company_name} — ${job.job_title}?`)) return;
    await store.deleteApplication(job.id);
    closeSheet();
    showToast("Application deleted");
  });
}

// ---------- Menu / Data & Templates Sheet ----------

function openMenuSheet() {
  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">Workspace & Templates</h2>
      <button type="button" class="icon-btn" data-close-sheet="true" aria-label="Close">✕</button>
    </div>
    <div class="sheet-body">
      <div class="menu-list">
        <button type="button" class="menu-item" id="menuExportBtn">
          <div>
            <div class="menu-item-title">Export JSON Backup</div>
            <div class="menu-item-sub">Download all applications & custom templates</div>
          </div>
          <span>↓</span>
        </button>

        <button type="button" class="menu-item" id="menuImportBtn">
          <div>
            <div class="menu-item-title">Import JSON Backup</div>
            <div class="menu-item-sub">Merge records from a previous export</div>
          </div>
          <span>↑</span>
        </button>
      </div>

      <div class="pipeline-section">
        <div class="pipeline-header">
          <h3>Saved Pipeline Templates</h3>
        </div>
        <div class="menu-list" id="menuTemplatesList">
          ${state.templates
            .map(
              (t) => `
            <div class="menu-item" style="cursor:default;">
              <div>
                <div class="menu-item-title">${escapeHtml(t.name)}</div>
                <div class="menu-item-sub">${escapeHtml((t.steps || []).join(" → "))}</div>
              </div>
              ${
                t.is_default
                  ? `<span class="meta-chip">Default</span>`
                  : `<button type="button" class="mini-icon-btn danger" data-del-tpl="${escapeHtml(t.id)}" title="Delete template">×</button>`
              }
            </div>
          `
            )
            .join("")}
        </div>
      </div>
    </div>
  `);

  document.getElementById("menuExportBtn").addEventListener("click", async () => {
    const data = await store.exportAll();
    const blob = new Blob([JSON.stringify(data, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `stepwise-backup-${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Backup downloaded");
  });

  document.getElementById("menuImportBtn").addEventListener("click", () => {
    document.getElementById("importFileInput").click();
  });

  document.getElementById("menuTemplatesList").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-del-tpl]");
    if (!btn) return;
    await store.deleteTemplate(btn.dataset.delTpl);
    openMenuSheet();
    showToast("Template deleted");
  });
}

// ---------- Sample Data Loader ----------

async function loadSampleJobs() {
  const samples = [
    {
      company_name: "Cloudflare",
      job_title: "Full Stack Engineer, Developer Platform",
      salary: "$160k–$190k",
      job_source: "Company Site",
      job_url: "https://www.cloudflare.com/careers/",
      work_mode: "Remote",
      outcome: "active",
      current_step_index: 2,
      applied_at: todayStr(),
      next_interview_at: new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10),
      steps: [
        "Applied",
        "Recruiter Chat",
        "Technical Screen",
        "System Design",
        "Hiring Manager",
        "Offer",
      ],
      notes: "Focus on Workers, D1, and edge latency tradeoffs.",
      starred: true,
    },
    {
      company_name: "Linear",
      job_title: "Product Engineer",
      salary: "$170k–$200k + equity",
      job_source: "Referral",
      work_mode: "Remote",
      outcome: "active",
      current_step_index: 1,
      applied_at: todayStr(),
      steps: ["Referral Intro", "Work Trial", "Founder Chat", "Offer"],
      notes: "Referred by Alex. Craft + speed matter a lot.",
      starred: false,
    },
    {
      company_name: "Figma",
      job_title: "Software Engineer, Design Systems",
      salary: "$155k–$185k",
      job_source: "LinkedIn",
      work_mode: "Hybrid",
      location: "San Francisco",
      outcome: "saved",
      current_step_index: 0,
      applied_at: todayStr(),
      steps: ["Saved", "Applied", "Recruiter Screen", "Loop", "Offer"],
      notes: "Tailor portfolio case study before submitting.",
      starred: false,
    },
  ];

  for (const job of samples) {
    await store.createApplication(job);
  }
  showToast("Loaded 3 sample jobs");
}

// ---------- Global Event Listeners ----------

function bindEvents() {
  document.getElementById("themeToggleBtn").addEventListener("click", toggleTheme);
  document.getElementById("menuBtn").addEventListener("click", openMenuSheet);
  document.getElementById("desktopAddBtn").addEventListener("click", () => openJobFormSheet());
  document.getElementById("mobileFabBtn").addEventListener("click", () => openJobFormSheet());

  document.getElementById("tabBoard").addEventListener("click", () => {
    state.view = "board";
    render();
  });
  document.getElementById("tabInsights").addEventListener("click", () => {
    state.view = "insights";
    render();
  });

  document.getElementById("searchInput").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderJobsGrid();
  });

  document.getElementById("sortSelect").addEventListener("change", (e) => {
    state.sort = e.target.value;
    renderJobsGrid();
  });

  document.getElementById("filterPills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-filter]");
    if (!btn) return;
    state.filter = btn.dataset.filter;
    render();
  });

  document.getElementById("statsStrip").addEventListener("click", (e) => {
    const card = e.target.closest("[data-stat-filter]");
    if (!card) return;
    state.filter = card.dataset.statFilter;
    state.view = "board";
    render();
  });

  document.getElementById("jobsGrid").addEventListener("click", async (e) => {
    if (e.target.closest("[data-stop-card]")) return;

    if (e.target.closest("#emptyAddBtn")) {
      openJobFormSheet();
      return;
    }
    if (e.target.closest("#loadSamplesBtn")) {
      await loadSampleJobs();
      return;
    }
    if (e.target.closest("#resetFilterBtn")) {
      state.filter = "all";
      state.search = "";
      document.getElementById("searchInput").value = "";
      render();
      return;
    }

    const starBtn = e.target.closest("[data-action='toggle-star']");
    if (starBtn) {
      const id = starBtn.dataset.jobId;
      const job = state.applications.find((a) => a.id === id);
      if (job) {
        await store.updateApplication(id, { starred: !job.starred });
      }
      return;
    }

    const nextBtn = e.target.closest("[data-action='quick-next']");
    if (nextBtn) {
      const id = nextBtn.dataset.jobId;
      const job = state.applications.find((a) => a.id === id);
      if (job && job.steps && job.current_step_index < job.steps.length - 1) {
        const nextIdx = job.current_step_index + 1;
        await store.updateApplication(id, { current_step_index: nextIdx });
        showToast(`${job.company_name}: ${job.steps[nextIdx].label}`);
      }
      return;
    }

    const card = e.target.closest("[data-job-id]");
    if (card) {
      openJobDetailSheet(card.dataset.jobId);
    }
  });

  document.getElementById("insightsView").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-open-job]");
    if (btn) openJobDetailSheet(btn.dataset.openJob);
  });

  // Mark the open form as dirty on any real edit, so unsaved changes are guarded.
  // When dirtySelector is set (e.g. the detail sheet, whose inline edits are
  // auto-saved), only matching controls count as "unsaved".
  const sheetPanelEl = document.getElementById("sheetPanel");
  const marksDirty = (target) =>
    sheetGuard.dirtySelector ? target.matches(sheetGuard.dirtySelector) : true;
  sheetPanelEl.addEventListener("input", (e) => {
    if (sheetGuard.confirmOnClose && marksDirty(e.target)) sheetGuard.dirty = true;
  });
  sheetPanelEl.addEventListener("change", (e) => {
    if (sheetGuard.confirmOnClose && marksDirty(e.target)) sheetGuard.dirty = true;
  });
  sheetPanelEl.addEventListener("click", (e) => {
    if (!sheetGuard.confirmOnClose) return;
    if (e.target.closest("[data-close-sheet]")) return;
    // With a dirtySelector, button-driven edits (chips, step reorder) are
    // already persisted inline, so they never count as unsaved.
    if (sheetGuard.dirtySelector) return;
    // Buttons mutate the draft (source chips, step reorder/add/remove); form
    // controls' actual edits are already covered by input/change above.
    if (e.target.closest("button, [role='button']")) sheetGuard.dirty = true;
  });
  // Prefill empty date inputs with today so the picker opens on the current
  // month/year instead of forcing users to type "2026-…" every time.
  sheetPanelEl.addEventListener("focusin", (e) => {
    const el = e.target;
    if (el.tagName === "INPUT" && el.type === "date" && !el.value) {
      el.value = todayStr();
    }
  });

  document.getElementById("sheetBackdrop").addEventListener("click", (e) => {
    const isBackdrop = e.target.id === "sheetBackdrop";
    const isCloseBtn = Boolean(e.target.closest("[data-close-sheet]"));
    // Form sheets must be closed explicitly — clicking the backdrop does nothing.
    if (isBackdrop && sheetGuard.confirmOnClose) return;
    if (isBackdrop || isCloseBtn) requestCloseSheet();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const confirmBackdrop = document.getElementById("confirmBackdrop");
    if (!confirmBackdrop.classList.contains("hidden")) {
      confirmBackdrop.classList.add("hidden");
      return;
    }
    if (!document.getElementById("sheetBackdrop").classList.contains("hidden")) {
      requestCloseSheet();
    }
  });

  document.getElementById("importFileInput").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      const count = await store.importAll(json);
      closeSheet();
      showToast(`Imported ${count} record(s)`);
    } catch {
      showToast("Invalid JSON backup file");
    } finally {
      e.target.value = "";
    }
  });
}

// ---------- Boot ----------

initTheme();
bindEvents();
store.init();
