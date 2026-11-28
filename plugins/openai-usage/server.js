#!/usr/bin/env node
// OpenAI Usage and Costs MCP server.
//
// A single file with no dependencies: it needs only Node.js 18 or newer
// (for the built-in fetch). It speaks the MCP stdio transport directly,
// one JSON-RPC message per line on stdin/stdout.
"use strict";

const SERVER_NAME = "openai-usage-mcp";
const SERVER_VERSION = "0.3.0";

const BASE_URL = (process.env.OPENAI_ADMIN_API_BASE || "https://api.openai.com/v1/organization").replace(/\/+$/, "");
const MAX_PAGES = 50;
const REQUEST_TIMEOUT_MS = 30000;
const RETRY_DELAY_MS = 1000;

// The API caps how many buckets one request may return, per bucket width.
const BUCKET_LIMITS = { "1d": 31, "1h": 168, "1m": 1440 };
const BUCKET_SECONDS = { "1d": 86400, "1h": 3600, "1m": 60 };

const MISSING_KEY_MESSAGE =
  "No OpenAI Admin API key is configured. In Claude Code, enter it in the " +
  "openai-usage plugin's configuration (the 'OpenAI Admin API key' option). " +
  "In other MCP clients, set the OPENAI_ADMIN_KEY environment variable. " +
  "Create an admin key at platform.openai.com/settings/organization/admin-keys";

const VALID_DETAIL_LEVELS = ["summary", "daily", "raw"];
const VALID_BUCKET_WIDTHS = ["1m", "1h", "1d"];
const VALID_SERVICE_TYPES = [
  "completions", "embeddings", "images", "audio_speeches",
  "audio_transcriptions", "moderations", "vector_stores",
  "code_interpreter_sessions",
];
const USAGE_NUMERIC_FIELDS = [
  "input_tokens", "output_tokens", "input_cached_tokens",
  "input_audio_tokens", "output_audio_tokens",
  "num_model_requests", "num_images", "num_sessions",
  "characters", "seconds",
];
const USAGE_DISPLAY_COLUMNS = {
  input_tokens: "Input Tokens",
  output_tokens: "Output Tokens",
  input_cached_tokens: "Cached",
  num_model_requests: "Requests",
  num_images: "Images",
  characters: "Characters",
  seconds: "Seconds",
};

// ---------------------------------------------------------------------------
// Number and date formatting
// ---------------------------------------------------------------------------

function groupDigits(str) {
  const neg = str.startsWith("-");
  const [int, frac] = (neg ? str.slice(1) : str).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + grouped + (frac !== undefined ? "." + frac : "");
}

/** 1234.5 -> "1,234.50" */
function fixed(value, digits = 2, commas = true) {
  const s = Number(value).toFixed(digits);
  return commas ? groupDigits(s) : s;
}

/** 1234.5 -> "$1,234.50", -15 -> "-$15.00" */
function money(value, commas = true) {
  return (value < 0 ? "-$" : "$") + fixed(Math.abs(value), 2, commas);
}

/** 1234 -> "1,234"; floats keep their decimals. */
function count(value) {
  return groupDigits(String(value));
}

function signedPct(value) {
  return (value >= 0 ? "+" : "") + value.toFixed(1) + "%";
}

function parseDateToUnix(dateStr) {
  if (dateStr === undefined || dateStr === null) return null;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(dateStr).trim());
  const ms = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  const d = new Date(ms);
  if (!m || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
    throw new Error(`Invalid date '${dateStr}'. Expected format: YYYY-MM-DD (e.g., '2026-03-01')`);
  }
  return ms / 1000;
}

function unixToDate(ts) {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

/** "2026-03" -> [start of March, start of April] as Unix seconds. */
function monthToRange(monthStr) {
  const m = /^(\d{4})-(\d{1,2})$/.exec(String(monthStr).trim());
  if (!m || +m[2] < 1 || +m[2] > 12) {
    throw new Error(`Invalid month '${monthStr}'. Expected format: YYYY-MM (e.g., '2026-03')`);
  }
  return [Date.UTC(+m[1], +m[2] - 1, 1) / 1000, Date.UTC(+m[1], +m[2], 1) / 1000];
}

function daysInMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/**
 * Accept a list as a JSON array, a comma-separated string, a bare string,
 * or an actual array (models send all of these).
 */
function parseListParam(raw, fallback = []) {
  if (raw === undefined || raw === null || raw === "") return [...fallback];
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter(Boolean);
  const s = String(raw).trim();
  if (s.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(s);
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
      throw new Error(`Expected JSON array of strings, got: ${s}`);
    }
    return parsed;
  }
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------
// OpenAI Admin API client
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class OpenAIUsageClient {
  constructor(apiKey) {
    this.apiKey = String(apiKey ?? process.env.OPENAI_ADMIN_KEY ?? "").trim();
    if (!this.apiKey) throw new Error(MISSING_KEY_MESSAGE);
  }

  async request(path, params = {}) {
    const url = new URL(BASE_URL + path);
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      for (const v of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(v));
    }

    const send = () =>
      fetch(url, {
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

    let response = await send();
    if (response.status === 429) {
      await sleep(RETRY_DELAY_MS);
      response = await send();
    }

    const text = await response.text();
    if (response.status >= 400) {
      let detail = text;
      try {
        detail = JSON.parse(text)?.error?.message || text;
      } catch {}
      throw new Error(`OpenAI API error ${response.status}: ${detail}`);
    }
    return JSON.parse(text);
  }

  /** GET a paginated endpoint and return every page's `data` items. */
  async get(path, params = {}) {
    const query = { ...params };
    const all = [];
    for (let i = 0; i < MAX_PAGES; i++) {
      const body = await this.request(path, query);
      all.push(...(body.data || []));
      if (!body.next_page) break;
      query.page = body.next_page;
    }
    return all;
  }

  /** Map of project ID -> name, cached for the life of the process. */
  async listProjects() {
    if (OpenAIUsageClient.projectCache) return OpenAIUsageClient.projectCache;
    const projects = new Map();
    const query = { limit: 100, include_archived: true };
    for (let i = 0; i < MAX_PAGES; i++) {
      const body = await this.request("/projects", query);
      for (const p of body.data || []) projects.set(p.id, p.name);
      if (!body.has_more || !body.last_id) break;
      query.after = body.last_id;
    }
    OpenAIUsageClient.projectCache = projects;
    return projects;
  }

  /**
   * Query [start_time, end_time), split into windows small enough for the
   * API's per-request bucket cap, and merge the results.
   */
  async getChunked(path, params) {
    const width = params.bucket_width || "1d";
    const maxBuckets = BUCKET_LIMITS[width] || 31;
    const chunkSeconds = maxBuckets * (BUCKET_SECONDS[width] || 86400);
    const start = params.start_time;
    const end = params.end_time || Math.floor(Date.now() / 1000);

    if (end - start <= chunkSeconds) {
      return this.get(path, { ...params, limit: maxBuckets });
    }
    const all = [];
    for (let cursor = start; cursor < end; cursor += chunkSeconds) {
      const chunkEnd = Math.min(cursor + chunkSeconds, end);
      all.push(...(await this.get(path, { ...params, start_time: cursor, end_time: chunkEnd, limit: maxBuckets })));
    }
    return all;
  }
}
OpenAIUsageClient.projectCache = null;

async function resolveProjectNames(client, ...bucketLists) {
  let projects;
  try {
    projects = await client.listProjects();
  } catch {
    return; // Names are a nicety; show IDs if the lookup fails.
  }
  for (const buckets of bucketLists) {
    for (const bucket of buckets) {
      for (const r of bucket.results || []) {
        if (r.project_id && projects.has(r.project_id)) r.project_id = projects.get(r.project_id);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Cost formatting
// ---------------------------------------------------------------------------

const costLabel = (r) => r.line_item || r.project_id || "unknown";
const costValue = (r) => Number(r.amount?.value) || 0;
const bucketTotal = (b) => (b.results || []).reduce((sum, r) => sum + costValue(r), 0);

function aggregateCosts(buckets) {
  const totals = new Map();
  let grand = 0;
  for (const bucket of buckets) {
    for (const r of bucket.results || []) {
      const v = costValue(r);
      totals.set(costLabel(r), (totals.get(costLabel(r)) || 0) + v);
      grand += v;
    }
  }
  return { totals, grand };
}

/** Projected month-end spend when the data starts on the 1st and the month isn't over. */
function computeForecast(buckets, grandTotal) {
  if (!buckets.length || grandTotal <= 0) return null;
  const first = new Date(buckets[0].start_time * 1000);
  if (first.getUTCDate() !== 1) return null;
  const elapsed = buckets.length;
  const total = daysInMonth(first.getUTCFullYear(), first.getUTCMonth());
  if (elapsed >= total) return null;
  const avg = grandTotal / elapsed;
  return `\n**Projected month-end: ${money(avg * total)}** (based on ${money(avg)}/day avg, ${total - elapsed} days remaining)`;
}

/** Days more than `sigma` sample standard deviations above the mean. */
function detectAnomalies(buckets, sigma = 2.0) {
  if (buckets.length < 7) return null;
  const daily = buckets.map((b) => [unixToDate(b.start_time), bucketTotal(b)]);
  const amounts = daily.map(([, a]) => a);
  const mean = amounts.reduce((s, a) => s + a, 0) / amounts.length;
  if (mean < 1.0) return null;
  const variance = amounts.reduce((s, a) => s + (a - mean) ** 2, 0) / (amounts.length - 1);
  const stdev = Math.sqrt(variance);
  if (stdev === 0) return null;
  const threshold = mean + sigma * stdev;
  const spikes = daily.filter(([, a]) => a > threshold).sort((x, y) => y[1] - x[1]).slice(0, 5);
  if (!spikes.length) return null;
  const lines = [`\n### Anomalies (>${sigma}σ from mean)`, "| Date | Amount | vs Avg |", "|------|--------|--------|"];
  for (const [date, amt] of spikes) {
    lines.push(`| ${date} | ${money(amt)} | +${(((amt - mean) / mean) * 100).toFixed(0)}% |`);
  }
  return lines.join("\n");
}

function formatCostsSummary(buckets, topN = 10) {
  const empty = "No cost data found for the specified period.";
  if (!buckets.length) return empty;
  const { totals, grand } = aggregateCosts(buckets);
  if (grand === 0) return empty;

  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, topN);
  const other = sorted.slice(topN);
  const days = buckets.length;

  const lines = [
    `# OpenAI Costs Summary: ${unixToDate(buckets[0].start_time)} to ${unixToDate(buckets[buckets.length - 1].start_time)}`,
    `**Total: ${money(grand)}** (${days} days, ${money(grand / Math.max(days, 1))}/day avg)`,
    "",
    "| Line Item | Amount | % |",
    "|-----------|--------|---|",
  ];
  for (const [label, amt] of top) lines.push(`| ${label} | ${money(amt)} | ${((amt / grand) * 100).toFixed(1)}% |`);
  if (other.length) {
    const o = other.reduce((s, [, a]) => s + a, 0);
    lines.push(`| Other (${other.length} items) | ${money(o)} | ${((o / grand) * 100).toFixed(1)}% |`);
  }
  const forecast = computeForecast(buckets, grand);
  if (forecast) lines.push(forecast);
  const anomalies = detectAnomalies(buckets);
  if (anomalies) lines.push(anomalies);
  return lines.join("\n");
}

function formatCostsDaily(buckets, topN = 10) {
  if (!buckets.length) return "No cost data found for the specified period.";
  const lines = [];
  let grand = 0;
  for (const bucket of buckets) {
    const results = bucket.results || [];
    const dayTotal = bucketTotal(bucket);
    if (!results.length || dayTotal < 0.01) continue;
    grand += dayTotal;
    const sorted = [...results].sort((a, b) => costValue(b) - costValue(a));
    lines.push(`\n## ${unixToDate(bucket.start_time)} (${money(dayTotal)})`);
    for (const r of sorted.slice(0, topN)) {
      if (costValue(r) > 0.005) lines.push(`  ${costLabel(r)}: ${money(costValue(r), false)}`);
    }
    const other = sorted.slice(topN);
    const otherTotal = other.reduce((s, r) => s + costValue(r), 0);
    if (other.length && otherTotal > 0.005) lines.push(`  Other (${other.length} items): ${money(otherTotal, false)}`);
  }
  return `# OpenAI Costs — Total: ${money(grand)}\n` + lines.join("\n");
}

function formatCostsRaw(buckets) {
  if (!buckets.length) return "No cost data found for the specified period.";
  const lines = [];
  let grand = 0;
  for (const bucket of buckets) {
    const results = bucket.results || [];
    if (!results.length) continue;
    const dayTotal = bucketTotal(bucket);
    grand += dayTotal;
    lines.push(`\n## ${unixToDate(bucket.start_time)} (${money(dayTotal, false)})`);
    for (const r of [...results].sort((a, b) => costValue(b) - costValue(a))) {
      if (costValue(r) > 0.005) lines.push(`  ${costLabel(r)}: ${money(costValue(r), false)}`);
    }
  }
  return `# OpenAI Costs — Total: ${money(grand, false)}\n` + lines.join("\n");
}

function formatCostComparison(baseBuckets, compBuckets, baseLabel, compLabel, topN = 10) {
  if (!baseBuckets.length && !compBuckets.length) return "No cost data found for either period.";
  const base = aggregateCosts(baseBuckets);
  const comp = aggregateCosts(compBuckets);

  const pctChange = (b, c) => (b > 0 ? signedPct(((c - b) / b) * 100) : c > 0 ? "new" : "—");
  const delta = comp.grand - base.grand;
  const overallPct = base.grand > 0 ? (delta / base.grand) * 100 : 0;
  const sign = delta >= 0 ? "+" : "-";

  const labels = new Set([...base.totals.keys(), ...comp.totals.keys()]);
  const items = [...labels].map((label) => {
    const b = base.totals.get(label) || 0;
    const c = comp.totals.get(label) || 0;
    return { label, b, c, d: c - b, pct: pctChange(b, c) };
  });
  items.sort((x, y) => Math.abs(y.d) - Math.abs(x.d));

  const signedMoney = (v) => (v >= 0 ? "+" : "") + money(v);
  const lines = [
    `# Cost Comparison: ${baseLabel} vs ${compLabel}`,
    `**${baseLabel}: ${money(base.grand)}** | **${compLabel}: ${money(comp.grand)}** | ` +
      `**Delta: ${sign}${money(Math.abs(delta))} (${sign}${Math.abs(overallPct).toFixed(1)}%)**`,
    "",
    `| Line Item | ${baseLabel} | ${compLabel} | Delta | % Change |`,
    "|-----------|----------|------------|-------|----------|",
  ];
  for (const it of items.slice(0, topN)) {
    lines.push(`| ${it.label} | ${money(it.b)} | ${money(it.c)} | ${signedMoney(it.d)} | ${it.pct} |`);
  }
  const other = items.slice(topN);
  if (other.length) {
    const ob = other.reduce((s, x) => s + x.b, 0);
    const oc = other.reduce((s, x) => s + x.c, 0);
    lines.push(`| Other (${other.length} items) | ${money(ob)} | ${money(oc)} | ${signedMoney(oc - ob)} | ${pctChange(ob, oc)} |`);
  }

  // `items` is sorted by size of change, so the first of each is the biggest.
  const increase = items.find((x) => x.d > 0);
  const decrease = items.find((x) => x.d < 0);
  if (increase || decrease) {
    lines.push("\n### Biggest Movers");
    if (increase) lines.push(`**Largest increase:** ${increase.label} (+${money(increase.d)})`);
    if (decrease) lines.push(`**Largest decrease:** ${decrease.label} (${money(decrease.d)})`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Usage formatting
// ---------------------------------------------------------------------------

function addUsage(target, result) {
  for (const key of USAGE_NUMERIC_FIELDS) {
    const v = result[key];
    if (typeof v === "number" && v > 0) target[key] = (target[key] || 0) + v;
  }
}

function usageByModel(results) {
  const byModel = new Map();
  for (const r of results) {
    const model = r.model || "unknown";
    if (!byModel.has(model)) byModel.set(model, {});
    addUsage(byModel.get(model), r);
  }
  for (const [model, fields] of byModel) if (!Object.keys(fields).length) byModel.delete(model);
  return byModel;
}

function formatUsageSummary(buckets, serviceType, topN = 10) {
  const empty = `No usage data found for ${serviceType} in the specified period.`;
  if (!buckets.length) return empty;
  const byModel = usageByModel(buckets.flatMap((b) => b.results || []));
  if (!byModel.size) return empty;

  const present = new Set([...byModel.values()].flatMap(Object.keys));
  const sortKey = present.has("num_model_requests") ? "num_model_requests" : "input_tokens";
  const sorted = [...byModel.entries()].sort((a, b) => (b[1][sortKey] || 0) - (a[1][sortKey] || 0));
  const cols = Object.keys(USAGE_DISPLAY_COLUMNS).filter((c) => present.has(c));
  const row = (fields) => cols.map((c) => count(fields[c] || 0)).join(" | ");

  const lines = [
    `# OpenAI Usage Summary: ${serviceType} (${unixToDate(buckets[0].start_time)} to ${unixToDate(buckets[buckets.length - 1].start_time)})`,
    "",
    `| Model | ${cols.map((c) => USAGE_DISPLAY_COLUMNS[c]).join(" | ")} |`,
    `|-------|${cols.map(() => "---").join(" | ")}|`,
  ];
  for (const [model, fields] of sorted.slice(0, topN)) lines.push(`| ${model} | ${row(fields)} |`);
  const other = sorted.slice(topN);
  if (other.length) {
    const sum = {};
    for (const [, fields] of other) for (const c of cols) sum[c] = (sum[c] || 0) + (fields[c] || 0);
    lines.push(`| Other (${other.length} models) | ${row(sum)} |`);
  }
  const grand = {};
  for (const fields of byModel.values()) for (const c of cols) grand[c] = (grand[c] || 0) + (fields[c] || 0);
  const parts = cols.filter((c) => grand[c] > 0).map((c) => `${count(grand[c])} ${USAGE_DISPLAY_COLUMNS[c].toLowerCase()}`);
  lines.push(`\n**Totals:** ${parts.join(", ")}`);
  return lines.join("\n");
}

function describeUsage(fields) {
  return USAGE_NUMERIC_FIELDS.filter((k) => fields[k] > 0).map((k) => `${k}=${count(fields[k])}`);
}

function formatUsageDaily(buckets, serviceType) {
  if (!buckets.length) return `No usage data found for ${serviceType} in the specified period.`;
  const lines = [];
  for (const bucket of buckets) {
    const byModel = usageByModel(bucket.results || []);
    if (!byModel.size) continue;
    lines.push(`\n## ${unixToDate(bucket.start_time)}`);
    for (const [model, fields] of byModel) lines.push(`  ${model}: ${describeUsage(fields).join(", ")}`);
  }
  return `# OpenAI Usage — ${serviceType} (daily)\n` + lines.join("\n");
}

function formatUsageRaw(buckets, serviceType) {
  if (!buckets.length) return `No usage data found for ${serviceType} in the specified period.`;
  const lines = [];
  for (const bucket of buckets) {
    const results = bucket.results || [];
    if (!results.length) continue;
    lines.push(`\n## ${unixToDate(bucket.start_time)}`);
    for (const r of results) {
      const parts = [];
      if (r.model) parts.push(`model=${r.model}`);
      if (r.project_id) parts.push(`project=${r.project_id}`);
      if (r.api_key_id) parts.push(`api_key=${r.api_key_id}`);
      parts.push(...describeUsage(r));
      if (parts.length) lines.push(`  ${parts.join(", ")}`);
    }
  }
  return `# OpenAI Usage — ${serviceType}\n` + lines.join("\n");
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const COSTS_DESCRIPTION = `Query OpenAI dollar-amount spend data.

USE THIS TOOL FOR:
- Total spend over a date range (summary mode, default)
- Daily cost breakdown by line item or project
- Month-to-date spend with projected month-end forecast
- Identifying cost anomalies (spike days highlighted in summary)

DO NOT USE THIS TOOL FOR:
- Token or request counts (use 'usage' tool instead)
- Comparing two different months side by side (use 'cost-comparison' tool)

DETAIL LEVELS:
- summary (default): Compact total + top-N breakdown table. Includes projected month-end spend and anomaly detection when applicable.
- daily: Per-day breakdown with per-item amounts.
- raw: Full unprocessed data, every line item every day.

DEFAULTS: detail_level='summary', group_by='line_item', top_n=10, end_time=today

EXAMPLES:
- This month's spend: start_time="2026-03-01"
- Last 7 days by project: start_time="2026-03-23", group_by="project_id"
- Daily breakdown for February: start_time="2026-02-01", end_time="2026-03-01", detail_level="daily"

Dates in YYYY-MM-DD format (UTC).`;

const USAGE_DESCRIPTION = `Query OpenAI token and request usage data by service type.

USE THIS TOOL FOR:
- Token consumption (input, output, cached) by model
- Request counts over time
- Usage breakdown by model, project, or API key
- Image generation counts, audio seconds, etc.

DO NOT USE THIS TOOL FOR:
- Dollar-amount costs (use 'costs' tool instead)
- Month-over-month cost comparisons (use 'cost-comparison' tool)

DETAIL LEVELS:
- summary (default): Compact table aggregated by model with totals.
- daily: Per-day totals by model.
- raw: Full unprocessed data.

DEFAULTS: detail_level='summary', bucket_width='1d', top_n=10, end_time=today

EXAMPLES:
- GPT-4o usage this month: service_type="completions", start_time="2026-03-01", models="gpt-4o"
- All completions last week: service_type="completions", start_time="2026-03-23"
- Embeddings by project: service_type="embeddings", start_time="2026-03-01", group_by="project_id"

Dates in YYYY-MM-DD format (UTC).`;

const COST_COMPARISON_DESCRIPTION = `Compare OpenAI costs between two calendar months to identify spending changes.

USE THIS TOOL FOR:
- Month-over-month cost variance analysis (e.g., February vs March)
- Identifying which line items increased or decreased the most

DO NOT USE THIS TOOL FOR:
- Single-month cost analysis (use 'costs' tool instead)
- Token or request usage data (use 'usage' tool instead)
- Arbitrary date range comparisons (full calendar months only)

OUTPUT: total spend for each month with overall delta and % change, a per-line-item comparison table, and the biggest increase and decrease.

EXAMPLES:
- February vs March: baseline_month="2026-02", comparison_month="2026-03"
- By project: baseline_month="2026-02", comparison_month="2026-03", group_by="project_id"`;

const listParamSchema = (description) => ({
  anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
  description,
});

const TOOLS = [
  {
    name: "costs",
    description: COSTS_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        start_time: { type: "string", description: "Start date (YYYY-MM-DD)" },
        end_time: { type: "string", description: "End date (YYYY-MM-DD, exclusive). Defaults to now." },
        detail_level: { type: "string", enum: VALID_DETAIL_LEVELS, default: "summary" },
        group_by: listParamSchema('"line_item" (default), "project_id", or both'),
        top_n: { type: "integer", default: 10, description: "Number of top items to show" },
      },
      required: ["start_time"],
    },
    handler: costsTool,
  },
  {
    name: "usage",
    description: USAGE_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        service_type: { type: "string", enum: VALID_SERVICE_TYPES },
        start_time: { type: "string", description: "Start date (YYYY-MM-DD)" },
        end_time: { type: "string", description: "End date (YYYY-MM-DD, exclusive). Defaults to now." },
        detail_level: { type: "string", enum: VALID_DETAIL_LEVELS, default: "summary" },
        bucket_width: { type: "string", enum: VALID_BUCKET_WIDTHS, default: "1d" },
        group_by: listParamSchema('Grouping fields, e.g. "model", "project_id", "api_key_id"'),
        models: listParamSchema('Model names to filter, e.g. "gpt-4o"'),
        project_ids: listParamSchema("Project IDs to filter"),
        top_n: { type: "integer", default: 10, description: "Number of top models to show" },
      },
      required: ["service_type", "start_time"],
    },
    handler: usageTool,
  },
  {
    name: "cost-comparison",
    description: COST_COMPARISON_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        baseline_month: { type: "string", description: 'Earlier month, YYYY-MM (e.g. "2026-02")' },
        comparison_month: { type: "string", description: 'Later month, YYYY-MM (e.g. "2026-03")' },
        group_by: listParamSchema('"line_item" (default), "project_id", or both'),
        top_n: { type: "integer", default: 10, description: "Number of top items to show" },
      },
      required: ["baseline_month", "comparison_month"],
    },
    handler: costComparisonTool,
  },
];

function toTopN(value) {
  const n = parseInt(value ?? 10, 10);
  return Number.isFinite(n) && n > 0 ? n : 10;
}

function requireArg(args, name) {
  if (args[name] === undefined || args[name] === null || args[name] === "") {
    throw new Error(`Missing required argument '${name}'.`);
  }
  return args[name];
}

function checkChoice(value, valid, name) {
  if (!valid.includes(value)) throw new Error(`Invalid ${name} '${value}'. Must be one of: ${valid.join(", ")}`);
}

async function costsTool(args) {
  const detail = args.detail_level || "summary";
  checkChoice(detail, VALID_DETAIL_LEVELS, "detail_level");
  const params = {
    start_time: parseDateToUnix(requireArg(args, "start_time")),
    end_time: args.end_time ? parseDateToUnix(args.end_time) : undefined,
    bucket_width: "1d",
    "group_by[]": parseListParam(args.group_by, ["line_item"]),
  };
  const client = new OpenAIUsageClient();
  const buckets = await client.getChunked("/costs", params);
  await resolveProjectNames(client, buckets);
  const topN = toTopN(args.top_n);
  if (detail === "daily") return formatCostsDaily(buckets, topN);
  if (detail === "raw") return formatCostsRaw(buckets);
  return formatCostsSummary(buckets, topN);
}

async function usageTool(args) {
  const service = requireArg(args, "service_type");
  checkChoice(service, VALID_SERVICE_TYPES, "service_type");
  const detail = args.detail_level || "summary";
  checkChoice(detail, VALID_DETAIL_LEVELS, "detail_level");
  const width = args.bucket_width || "1d";
  checkChoice(width, VALID_BUCKET_WIDTHS, "bucket_width");
  const params = {
    start_time: parseDateToUnix(requireArg(args, "start_time")),
    end_time: args.end_time ? parseDateToUnix(args.end_time) : undefined,
    bucket_width: width,
    "group_by[]": parseListParam(args.group_by),
    "models[]": parseListParam(args.models),
    "project_ids[]": parseListParam(args.project_ids),
  };
  const client = new OpenAIUsageClient();
  const buckets = await client.getChunked(`/usage/${service}`, params);
  await resolveProjectNames(client, buckets);
  if (detail === "raw") return formatUsageRaw(buckets, service);
  if (detail === "daily") return formatUsageDaily(buckets, service);
  return formatUsageSummary(buckets, service, toTopN(args.top_n));
}

async function costComparisonTool(args) {
  const baseMonth = String(requireArg(args, "baseline_month")).trim();
  const compMonth = String(requireArg(args, "comparison_month")).trim();
  const [bs, be] = monthToRange(baseMonth);
  const [cs, ce] = monthToRange(compMonth);
  const groupBy = parseListParam(args.group_by, ["line_item"]);
  const params = (start, end) => ({ start_time: start, end_time: end, bucket_width: "1d", "group_by[]": groupBy });

  const client = new OpenAIUsageClient();
  const baseBuckets = await client.getChunked("/costs", params(bs, be));
  const compBuckets = await client.getChunked("/costs", params(cs, ce));
  await resolveProjectNames(client, baseBuckets, compBuckets);
  return formatCostComparison(baseBuckets, compBuckets, baseMonth, compMonth, toTopN(args.top_n));
}

// ---------------------------------------------------------------------------
// MCP over stdio (JSON-RPC 2.0, one message per line)
// ---------------------------------------------------------------------------

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS =
  "OpenAI usage and cost data from the OpenAI Admin API. Tools: 'costs' (dollar spend), " +
  "'usage' (tokens and requests by service type) and 'cost-comparison' (two calendar months). " +
  "Dates are YYYY-MM-DD (YYYY-MM for cost-comparison), in UTC. Summary mode is the default; " +
  "use detail_level='daily' or 'raw' for finer breakdowns.";

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function callTool(params) {
  const tool = TOOLS.find((t) => t.name === params?.name);
  if (!tool) throw new RpcError(-32602, `Unknown tool: ${params?.name}`);
  const toolErrorPrefix = {
    costs: "Error querying OpenAI costs",
    usage: "Error querying OpenAI usage",
    "cost-comparison": "Error comparing OpenAI costs",
  }[tool.name];
  try {
    const text = await tool.handler(params.arguments || {});
    return { content: [{ type: "text", text }] };
  } catch (err) {
    const message = err?.name === "TimeoutError" ? "the request to OpenAI timed out" : err?.message || String(err);
    return { content: [{ type: "text", text: `${toolErrorPrefix}: ${message}` }], isError: true };
  }
}

async function handleRequest(method, params) {
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      return {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case "tools/call":
      return callTool(params);
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

/** Handle one parsed JSON-RPC message; resolves to the response, or null for notifications. */
async function handleMessage(msg) {
  if (Array.isArray(msg)) {
    const replies = (await Promise.all(msg.map(handleMessage))).filter(Boolean);
    return replies.length ? replies : null;
  }
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    if (msg && typeof msg === "object" && ("result" in msg || "error" in msg)) return null; // a reply to us; ignore
    return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
  }
  const isNotification = !("id" in msg);
  try {
    const result = await handleRequest(msg.method, msg.params);
    return isNotification ? null : { jsonrpc: "2.0", id: msg.id, result };
  } catch (err) {
    if (isNotification) return null;
    const code = err instanceof RpcError ? err.code : -32603;
    return { jsonrpc: "2.0", id: msg.id, error: { code, message: err?.message || String(err) } };
  }
}

function serve(input = process.stdin, output = process.stdout) {
  const write = (reply) => {
    if (reply) output.write(JSON.stringify(reply) + "\n");
  };
  let buffer = "";
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      handleMessage(msg).then(write, (err) => process.stderr.write(`openai-usage-mcp: ${err?.stack || err}\n`));
    }
  });
  input.on("end", () => process.exit(0));
}

function main() {
  if (typeof fetch !== "function" || typeof AbortSignal?.timeout !== "function") {
    process.stderr.write(`openai-usage-mcp needs Node.js 18 or newer (found ${process.version}).\n`);
    process.exit(1);
  }
  // Start even without a key: each tool call then explains where to set it,
  // which is more useful than an opaque "failed to connect" in the client.
  if (!String(process.env.OPENAI_ADMIN_KEY ?? "").trim()) {
    process.stderr.write(`Warning: ${MISSING_KEY_MESSAGE}\n`);
  }
  serve();
}

if (require.main === module) main();

module.exports = {
  BASE_URL, BUCKET_LIMITS, MAX_PAGES, MISSING_KEY_MESSAGE, TOOLS,
  OpenAIUsageClient, handleMessage,
  parseDateToUnix, unixToDate, monthToRange, parseListParam, money, count,
  computeForecast, detectAnomalies,
  formatCostsSummary, formatCostsDaily, formatCostsRaw, formatCostComparison,
  formatUsageSummary, formatUsageDaily, formatUsageRaw,
};
