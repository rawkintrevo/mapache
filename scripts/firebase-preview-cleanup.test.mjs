import test from "node:test";
import assert from "node:assert/strict";
import {cleanup, formatSummary} from "./firebase-preview-cleanup.mjs";

function mockHosting(pages) {
  const calls = [];
  return {
    calls,
    request: async (url, options = {}) => {
      calls.push({url, options});
      if (options.method === "DELETE") return {};
      const key = url.includes("/sites/") && url.includes("/channels") ? "channels" : "sites";
      const page = pages[key].shift() || {};
      return page;
    },
  };
}

test("deletes preview channels across sites and preserves live", async () => {
  const mock = mockHosting({
    sites: [{sites: [{name: "projects/pi-agents-cloud/sites/main"}, {siteId: "secondary"}], nextPageToken: "next"}, {sites: []}],
    channels: [
      {channels: [{name: "projects/pi-agents-cloud/sites/main/channels/live"}], nextPageToken: "next"},
      {channels: [{name: "projects/pi-agents-cloud/sites/main/channels/pr-12"}]},
      {channels: [{name: "projects/pi-agents-cloud/sites/secondary/channels/live"}, {channelId: "pr-13"}]},

    ],
  });
  const result = await cleanup({requestFn: mock.request, log: () => {}});
  assert.deepEqual(result.deleted, ["main/pr-12", "secondary/pr-13"]);
  assert.deepEqual(result.skipped, ["main/live", "secondary/live"]);
  assert.equal(mock.calls.filter(({options}) => options.method === "DELETE").length, 2);
  assert.ok(mock.calls.every(({url, options}) => options.method !== "DELETE" || !url.endsWith("/live")));
});

test("empty and live-only inventories are successful no-ops", async () => {
  const mock = mockHosting({sites: [{sites: []}], channels: []});
  assert.deepEqual(await cleanup({requestFn: mock.request}), {sites: 0, deleted: [], skipped: []});

  const liveMock = mockHosting({
    sites: [{sites: [{siteId: "main"}]}],
    channels: [{channels: [{channelId: "live"}]}],
  });
  assert.deepEqual(await cleanup({requestFn: liveMock.request}), {sites: 1, deleted: [], skipped: ["main/live"]});
});

test("fails closed for another project and propagates API failures", async () => {
  await assert.rejects(cleanup({project: "other", requestFn: async () => ({})}), /unexpected project/);
  await assert.rejects(cleanup({requestFn: async () => { throw new Error("enumeration failed"); }}), /enumeration failed/);
  await assert.rejects(cleanup({requestFn: async (url, options = {}) => {
    if (options.method === "DELETE") throw new Error(`deletion failed: ${url}`);
    if (url.includes("/channels")) return {channels: [{channelId: "pr-1"}]};
    return {sites: [{siteId: "main"}]};
  }}), /deletion failed/);
  assert.match(formatSummary({sites: 1, deleted: ["main/pr-1"], skipped: ["main/live"]}), /All `live` channels were preserved/);
});
