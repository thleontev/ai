// Contract tests for the MCP tool surface (no network, no paid requests).
// The server is spawned as a child process exactly as an MCP client would start it,
// so the real Zod schemas and tool descriptions are exercised.
import test from "node:test";
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "server.mjs");

const ENV = {
  ...process.env,
  WORDSTAT_API_KEY: "test-wordstat-key",
  WORDSTAT_FOLDER_ID: "b1gtestfolder",
  SEARCH_API_KEY: "test-search-key",
  SEARCH_FOLDER_ID: "b1gsearchfolder",
  WORDSTAT_ALLOW_PAID: "false",
  WORDSTAT_MAX_PAID_REQUESTS: "0",
  SEARCH_API_ALLOW_PAID: "false",
  SEARCH_API_MAX_PAID_REQUESTS: "0",
  WEBMASTER_OAUTH_TOKEN: "",
  WEBMASTER_HOST_ID: "",
};

async function withServer(fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: ENV,
    stderr: "pipe",
  });
  const client = new Client({name: "seo-research-contract-test", version: "1.0.0"}, {capabilities: {}});
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

test("Wordstat local period rejection is structured and consumes no attempt over stdio", async () => {
  await withServer(async client => {
    const result = await client.callTool({name: "dynamics", arguments: {
      phrase: "synthetic phrase", period: "PERIOD_DAILY", from_date: "2026-02-31", to_date: "2026-03-01",
    }});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /calendar date/);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[1].text));
    assert.equal(result.structuredContent.scope, "group");
    assert.equal(result.structuredContent.reason, "INVALID_DYNAMICS_PERIOD");
    assert.equal(result.structuredContent.http_attempts, 0);
    const status = await client.callTool({name: "budget_status", arguments: {}});
    const budget = JSON.parse(status.content[0].text);
    assert.equal(budget.sources.wordstat.http_attempts_used, 0);
    assert.equal(budget.paid_requests.wordstat.used, 0);
    assert.deepEqual(budget.wordstat_blocked_periods, []);
  });
});

test("Search tools publish the optional sort_by enum and reject unsafe values before network", async () => {
  await withServer(async client => {
    const {tools} = await client.listTools();
    const sync = tools.find(tool => tool.name === "yandex_search_sync");
    assert.ok(sync, "yandex_search_sync must be registered");
    assert.deepEqual(sync.inputSchema.properties.sort_by.enum, ["relevance", "time"]);
    assert.equal(sync.inputSchema.required.includes("sort_by"), false);
    assert.match(sync.description, /sort_by is "relevance"/);
    assert.match(sync.description, /SORT_MODE_BY_RELEVANCE/);
    assert.match(sync.description, /Example:/);

    const deferred = tools.find(tool => tool.name === "yandex_search_deferred_submit");
    assert.ok(deferred, "yandex_search_deferred_submit must be registered");
    const querySchema = deferred.inputSchema.properties.queries.items;
    assert.deepEqual(querySchema.properties.sort_by.enum, ["relevance", "time"]);
    assert.equal(querySchema.required.includes("sort_by"), false);

    const secretPrefix = "AQVN_TEST_SORT_SECRET_";
    const secretPart = "credential-fragment";
    const secret = secretPrefix + secretPart.repeat(5);
    for (const sortBy of ["SORT_BY_RELEVANCE", secret]) {
      const query = {query: "test phrase", sort_by: sortBy};
      for (const request of [
        {name: sync.name, arguments: query},
        {name: deferred.name, arguments: {queries: [{query: "valid item"}, query]}},
      ]) {
        const rejected = await client.callTool(request);
        assert.equal(rejected.isError, true);
        const message = rejected.content.map(part => part.text ?? "").join(" ");
        assert.match(message, /sort_by/);
        assert.match(message, /"relevance".*"time"/);
        const serialized = JSON.stringify(rejected);
        for (const privateText of [sortBy, secretPrefix, secretPart]) {
          assert.equal(serialized.includes(privateText), false);
        }
      }
    }

    // No HTTP attempt and no paid request may be consumed by a locally rejected call.
    const status = await client.callTool({name: "budget_status", arguments: {}});
    const body = JSON.parse(status.content[0].text);
    for (const source of ["wordstat", "search"]) {
      assert.equal(body.sources[source].http_attempts_used, 0);
      assert.equal(body.paid_requests[source].used, 0);
      assert.equal(body.paid_requests[source].allowed, false);
    }
  });
});

test("top_requests description states that absence of both fields is an unconfirmed source error", async () => {
  await withServer(async client => {
    const {tools} = await client.listTools();
    const top = tools.find(tool => tool.name === "top_requests");
    assert.ok(top);
    assert.match(top.description, /INVALID_RESPONSE source error/);
    assert.match(top.description, /not as zero demand/);
  });
});
