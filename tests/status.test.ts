import test from "node:test";
import assert from "node:assert/strict";
import { fetchAiStatus } from "../lib/client-api";

test("并发面板共用一次状态请求，失败可恢复且之后不复用旧状态", async t => {
  const mock = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const first = await Promise.all(Array.from({ length: 14 }, () => fetchAiStatus()));
  assert.equal(mock.mock.callCount(), 1);
  assert.ok(first.every(s => !s.serverConfigured));
  mock.mock.mockImplementation(async () => Response.json({ serverConfigured: true, source: "env", model: "test" }));
  assert.equal((await fetchAiStatus()).serverConfigured, true);
  await fetchAiStatus();
  assert.equal(mock.mock.callCount(), 3);
});
