"use strict";
// Run with: node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");

// Point the client at a local fake API before loading the server.
let handler = () => ({ status: 500, body: {} });
const requests = [];
const fake = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  requests.push({ path: url.pathname, query: url.searchParams, auth: req.headers.authorization });
  const { status, body } = handler(url, requests.length);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
});

let s;
test.before(async () => {
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  process.env.OPENAI_ADMIN_API_BASE = `http://127.0.0.1:${fake.address().port}/v1/organization`;
  s = require("../server.js");
});
test.after(() => fake.close());
test.beforeEach(() => {
  requests.length = 0;
  s.OpenAIUsageClient.projectCache = null;
});

const page = (data, next_page = null) => ({ status: 200, body: { object: "page", data, next_page } });
const bucket = (start, results = []) => ({ object: "bucket", start_time: start, end_time: start + 86400, results });
const MAR1 = 1772323200; // 2026-03-01

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

test("parseDateToUnix", () => {
  assert.equal(s.parseDateToUnix("2026-03-01"), MAR1);
  assert.equal(s.parseDateToUnix(undefined), null);
  assert.throws(() => s.parseDateToUnix("March 1st"), /Invalid date/);
  assert.throws(() => s.parseDateToUnix("2026/03/01"), /YYYY-MM-DD/);
  assert.throws(() => s.parseDateToUnix("2026-02-30"), /Invalid date/);
});

test("parseListParam", () => {
  assert.deepEqual(s.parseListParam(undefined, ["line_item"]), ["line_item"]);
  assert.deepEqual(s.parseListParam(undefined), []);
  assert.deepEqual(s.parseListParam("line_item"), ["line_item"]);
  assert.deepEqual(s.parseListParam("line_item, project_id"), ["line_item", "project_id"]);
  assert.deepEqual(s.parseListParam('["line_item", "project_id"]'), ["line_item", "project_id"]);
  assert.deepEqual(s.parseListParam(["a", " b "]), ["a", "b"]);
  assert.deepEqual(s.parseListParam("a, , b"), ["a", "b"]);
  assert.throws(() => s.parseListParam("[123, 456]"), /Expected JSON array/);
});

test("monthToRange", () => {
  assert.deepEqual(s.monthToRange("2026-03"), [MAR1, s.parseDateToUnix("2026-04-01")]);
  assert.deepEqual(s.monthToRange("2026-12"), [s.parseDateToUnix("2026-12-01"), s.parseDateToUnix("2027-01-01")]);
  assert.throws(() => s.monthToRange("March 2026"), /YYYY-MM/);
  assert.throws(() => s.monthToRange("2026-13"), /YYYY-MM/);
});

test("money and count formatting", () => {
  assert.equal(s.money(1234.5), "$1,234.50");
  assert.equal(s.money(-15), "-$15.00");
  assert.equal(s.money(1234567.891, false), "$1234567.89");
  assert.equal(s.count(1234567), "1,234,567");
  assert.equal(s.count(1234.5), "1,234.5");
});

// ---------------------------------------------------------------------------
// Cost formatting
// ---------------------------------------------------------------------------

const COST_BUCKETS = [
  bucket(MAR1, [
    { amount: { value: 12.5 }, line_item: "GPT-4o", project_id: null },
    { amount: { value: 3.25 }, line_item: "GPT-4o mini", project_id: null },
  ]),
  bucket(MAR1 + 86400, [
    { amount: { value: 8.0 }, line_item: "GPT-4o", project_id: null },
    { amount: { value: 1.5 }, line_item: "Embeddings", project_id: null },
  ]),
];
const daily = (amounts, start = MAR1) =>
  amounts.map((a, i) => bucket(start + i * 86400, [{ amount: { value: a }, line_item: "GPT-4o" }]));

test("formatCostsRaw", () => {
  const out = s.formatCostsRaw(COST_BUCKETS.slice(0, 1));
  for (const x of ["2026-03-01", "GPT-4o", "$12.50", "$3.25", "$15.75"]) assert.ok(out.includes(x), x);
  assert.match(s.formatCostsRaw([]), /No cost data/);
});

test("formatCostsSummary", () => {
  const out = s.formatCostsSummary(COST_BUCKETS);
  for (const x of ["Summary", "$25.25", "GPT-4o mini", "Embeddings", "2026-03-01", "2026-03-02", "81.2%"]) {
    assert.ok(out.includes(x), x);
  }
  assert.ok(s.formatCostsSummary(COST_BUCKETS, 1).includes("Other (2 items)"));
  assert.match(s.formatCostsSummary([]), /No cost data/);
});

test("formatCostsDaily", () => {
  const out = s.formatCostsDaily(COST_BUCKETS);
  for (const x of ["2026-03-01", "2026-03-02", "$25.25"]) assert.ok(out.includes(x), x);
  assert.ok(s.formatCostsDaily(COST_BUCKETS, 1).includes("Other"));
  assert.ok(!s.formatCostsDaily(daily([0])).includes("2026-03-01"));
});

test("computeForecast", () => {
  const out = s.computeForecast(daily(Array(15).fill(10)), 150);
  assert.ok(out.includes("$310.00") && out.includes("16 days remaining"));
  assert.equal(s.computeForecast(daily(Array(31).fill(10)), 310), null);
  assert.equal(s.computeForecast(daily(Array(10).fill(10), MAR1 + 4 * 86400), 100), null);
  assert.match(s.computeForecast(daily([50]), 50), /Projected/);
  assert.match(s.formatCostsSummary(daily(Array(10).fill(10))), /Projected/);
});

test("detectAnomalies", () => {
  const spiky = daily([...Array(9).fill(10), 50]);
  assert.ok(s.detectAnomalies(spiky).includes("$50.00"));
  assert.equal(s.detectAnomalies(daily(Array(10).fill(10))), null);
  assert.equal(s.detectAnomalies(daily(Array(5).fill(10))), null);
  assert.equal(s.detectAnomalies(daily(Array(10).fill(0))), null);
  assert.match(s.formatCostsSummary(spiky), /Anomalies/);
});

const FEB = [bucket(1769904000, [
  { amount: { value: 100 }, line_item: "GPT-4o" },
  { amount: { value: 50 }, line_item: "Embeddings" },
])];
const MAR = [bucket(MAR1, [
  { amount: { value: 130 }, line_item: "GPT-4o" },
  { amount: { value: 35 }, line_item: "Embeddings" },
  { amount: { value: 20 }, line_item: "Images" },
])];

test("formatCostComparison", () => {
  const out = s.formatCostComparison(FEB, MAR, "2026-02", "2026-03");
  for (const x of ["Comparison", "$150.00", "$185.00", "+$35.00 (+23.3%)", "new", "-$15.00"]) {
    assert.ok(out.includes(x), x);
  }
  assert.ok(!out.includes("-$-"));
  assert.ok(out.includes("**Largest increase:** GPT-4o (+$30.00)"));
  assert.ok(out.includes("**Largest decrease:** Embeddings (-$15.00)"));
  assert.ok(s.formatCostComparison(FEB, MAR, "2026-02", "2026-03", 1).includes("Other (2 items)"));
  assert.match(s.formatCostComparison([], [], "a", "b"), /No cost data/);
});

test("biggest decrease is the largest drop, not the smallest", () => {
  const before = [bucket(MAR1, [{ amount: { value: 100 }, line_item: "A" }, { amount: { value: 10 }, line_item: "B" }])];
  const after = [bucket(MAR1, [{ amount: { value: 20 }, line_item: "A" }, { amount: { value: 5 }, line_item: "B" }])];
  assert.match(s.formatCostComparison(before, after, "x", "y"), /Largest decrease:\*\* A \(-\$80\.00\)/);
});

// ---------------------------------------------------------------------------
// Usage formatting
// ---------------------------------------------------------------------------

const USAGE = [
  bucket(MAR1, [{ model: "gpt-4o", input_tokens: 50000, output_tokens: 10000, input_cached_tokens: 5000, num_model_requests: 120, project_id: null }]),
  bucket(MAR1 + 86400, [{ model: "gpt-4o", input_tokens: 30000, output_tokens: 8000, input_cached_tokens: 2000, num_model_requests: 80 }]),
];

test("formatUsageRaw", () => {
  const out = s.formatUsageRaw(USAGE.slice(0, 1), "completions");
  for (const x of ["2026-03-01", "50,000", "10,000", "5,000", "120", "gpt-4o"]) assert.ok(out.includes(x), x);
  assert.match(s.formatUsageRaw([], "completions"), /No usage data/);
});

test("formatUsageSummary", () => {
  const out = s.formatUsageSummary(USAGE, "completions");
  for (const x of ["Summary", "gpt-4o", "80,000", "18,000", "200"]) assert.ok(out.includes(x), x);
  assert.match(s.formatUsageSummary([], "completions"), /No usage data/);
  const three = [bucket(MAR1, [
    { model: "gpt-4o", input_tokens: 50000, num_model_requests: 100 },
    { model: "gpt-4o-mini", input_tokens: 30000, num_model_requests: 80 },
    { model: "gpt-3.5", input_tokens: 10000, num_model_requests: 20 },
  ])];
  assert.ok(s.formatUsageSummary(three, "completions", 1).includes("Other (2 models)"));
});

test("formatUsageDaily", () => {
  const out = s.formatUsageDaily(USAGE, "completions");
  assert.ok(out.includes("## 2026-03-02") && out.includes("input_tokens=30,000"));
});

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

test("client key handling", () => {
  const saved = process.env.OPENAI_ADMIN_KEY;
  try {
    assert.equal(new s.OpenAIUsageClient("sk-admin-x").apiKey, "sk-admin-x");
    process.env.OPENAI_ADMIN_KEY = "  sk-admin-env\n";
    assert.equal(new s.OpenAIUsageClient().apiKey, "sk-admin-env");
    for (const blank of ["", "   "]) {
      process.env.OPENAI_ADMIN_KEY = blank;
      assert.throws(() => new s.OpenAIUsageClient(), /plugin's configuration/);
    }
    delete process.env.OPENAI_ADMIN_KEY;
    assert.throws(() => new s.OpenAIUsageClient(), /OPENAI_ADMIN_KEY/);
  } finally {
    if (saved === undefined) delete process.env.OPENAI_ADMIN_KEY;
    else process.env.OPENAI_ADMIN_KEY = saved;
  }
});

test("client sends auth and array params, follows pagination", async () => {
  handler = (url, n) => (n === 1 ? page([bucket(1000)], "cursor_abc") : page([bucket(2000)]));
  const out = await new s.OpenAIUsageClient("sk-admin-test").get("/costs", { start_time: 1000, "group_by[]": ["line_item", "project_id"] });
  assert.equal(out.length, 2);
  assert.equal(requests[0].auth, "Bearer sk-admin-test");
  assert.deepEqual(requests[0].query.getAll("group_by[]"), ["line_item", "project_id"]);
  assert.equal(requests[1].query.get("page"), "cursor_abc");
});

test("client stops at MAX_PAGES", async () => {
  handler = () => page([bucket(1000)], "always_more");
  const out = await new s.OpenAIUsageClient("k").get("/costs", { start_time: 1000 });
  assert.equal(out.length, s.MAX_PAGES);
});

test("client reports API errors with detail", async () => {
  handler = () => ({ status: 400, body: { error: { message: "Invalid start_time parameter" } } });
  await assert.rejects(new s.OpenAIUsageClient("k").get("/costs"), /400: Invalid start_time parameter/);
});

test("client retries once on 429", async () => {
  handler = (url, n) => (n === 1 ? { status: 429, body: { error: { message: "slow down" } } } : page([bucket(1000)]));
  const out = await new s.OpenAIUsageClient("k").get("/costs");
  assert.equal(out.length, 1);
  assert.equal(requests.length, 2);
});

test("getChunked: short range is one request, long range is split", async () => {
  handler = () => page([bucket(1000)]);
  const client = new s.OpenAIUsageClient("k");
  await client.getChunked("/costs", { start_time: MAR1, end_time: MAR1 + 5 * 86400, bucket_width: "1d" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].query.get("limit"), "31");

  requests.length = 0;
  const out = await client.getChunked("/usage/completions", { start_time: MAR1, end_time: MAR1 + 45 * 86400, bucket_width: "1d" });
  assert.equal(requests.length, 2);
  assert.equal(out.length, 2);
  assert.equal(requests[1].query.get("start_time"), String(MAR1 + 31 * 86400));
});

// ---------------------------------------------------------------------------
// MCP protocol, end to end over stdio
// ---------------------------------------------------------------------------

function startServer(env) {
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  let nextId = 1;
  return {
    child,
    request(method, params) {
      const id = nextId++;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return new Promise((resolve) => waiting.set(id, resolve));
    },
    notify(method) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
    },
    close() {
      child.stdin.end();
      return new Promise((resolve) => child.on("exit", resolve));
    },
  };
}

test("stdio server: handshake, tools, and a costs call", async () => {
  handler = (url) => (url.pathname.endsWith("/projects")
    ? { status: 200, body: { data: [{ id: "proj_1", name: "Website" }], has_more: false } }
    : page(COST_BUCKETS));
  const srv = startServer({ OPENAI_ADMIN_KEY: "sk-admin-test" });

  const init = await srv.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  srv.notify("notifications/initialized");

  const list = await srv.request("tools/list");
  assert.deepEqual(list.result.tools.map((t) => t.name), ["costs", "usage", "cost-comparison"]);

  const call = await srv.request("tools/call", { name: "costs", arguments: { start_time: "2026-03-01", end_time: "2026-03-03" } });
  assert.equal(call.result.isError, undefined);
  assert.match(call.result.content[0].text, /Total: \$25\.25/);

  const bad = await srv.request("tools/call", { name: "costs", arguments: { start_time: "yesterday" } });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /Invalid date/);

  const unknown = await srv.request("nope");
  assert.equal(unknown.error.code, -32601);

  assert.equal(await srv.close(), 0);
});

test("stdio server: starts without a key and explains how to set it", async () => {
  const srv = startServer({ OPENAI_ADMIN_KEY: "" });
  await srv.request("initialize", { protocolVersion: "1999-01-01" });
  const call = await srv.request("tools/call", { name: "usage", arguments: { service_type: "completions", start_time: "2026-03-01" } });
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /plugin's configuration/);
  await srv.close();
});
