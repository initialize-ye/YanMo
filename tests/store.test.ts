import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearReports,
  exportArchive,
  saveProfile,
  createSession,
  createUser,
  deleteReport,
  findUserByEmail,
  getReport,
  getSessionUser,
  listReportSummaries,
  listReports,
  listSessions,
  mergeReports,
  upsertReport
} from "../lib/server/store";
import { parseImportFile } from "../lib/storage";
import { fetchArchive } from "../lib/user-data";
import type { GradeResult } from "../lib/types";

function useTempDataDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yanmo-store-"));
  process.env.YANMO_DATA_DIR = dir;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.YANMO_DATA_DIR;
  });
  return dir;
}

function makeReport(overrides: Partial<GradeResult> = {}): GradeResult {
  return {
    version: 1,
    id: "r1",
    createdAt: "2026-01-01T00:00:00.000Z",
    meta: {
      exam: "english1",
      kind: "essay",
      topicTitle: "题目",
      topicPrompt: "要求",
      targetScore: 14,
      level: "steady",
      maxScore: 20
    },
    text: "This is a valid essay text that is long enough for validation.",
    score: { total: 14, band: "良好档", predicted: [13, 15], verdict: "ok", dimensions: [] },
    overview: { strengths: [], weaknesses: [] },
    annotations: [
      {
        id: "a1",
        quote: "This",
        suggestion: "fixed",
        category: "grammar",
        severity: "high",
        explanation: "why"
      }
    ],
    rewrites: [],
    modelEssay: null,
    suggestions: [],
    nextSteps: [],
    stats: { words: 10, sentences: 1, paragraphs: 1 },
    source: "ai",
    ...overrides
  };
}

test("store：读 users.json 失败时抛错，而不是当成空库再覆盖", async (t) => {
  const dir = useTempDataDir(t);
  const usersFile = path.join(dir, "users.json");
  // 用目录占位，让读取必然失败（EISDIR）
  fs.mkdirSync(usersFile);

  await assert.rejects(() => createUser("a@example.com", "password123"));
  assert.equal(fs.statSync(usersFile).isDirectory(), true);
});

test("store：主文件损坏时回退到 .bak", async (t) => {
  const dir = useTempDataDir(t);
  await createUser("first@example.com", "password123");
  await createUser("second@example.com", "password123");

  const usersFile = path.join(dir, "users.json");
  assert.ok(fs.existsSync(`${usersFile}.bak`));
  fs.writeFileSync(usersFile, "{ 这不是合法 JSON", "utf8");

  const user = await findUserByEmail("first@example.com");
  assert.equal(user?.email, "first@example.com");
});

test("store：报告按单篇文件 + 索引存取", async (t) => {
  useTempDataDir(t);
  const r1 = makeReport({ id: "r1", createdAt: "2026-01-01T00:00:00.000Z" });
  const r2 = makeReport({ id: "r2", createdAt: "2026-02-01T00:00:00.000Z" });

  assert.equal(await upsertReport("u1", r1), true);
  await upsertReport("u1", r2);

  const summaries = await listReportSummaries("u1");
  assert.deepEqual(summaries.map((item) => item.id), ["r2", "r1"]);
  assert.equal("text" in summaries[0], false);

  assert.equal((await getReport("u1", "r2"))?.text, r2.text);
  assert.equal((await listReports("u1")).length, 2);

  const updated = { ...r1, text: "An updated essay text that is long enough to keep." };
  await upsertReport("u1", updated);
  assert.equal((await getReport("u1", "r1"))?.text, updated.text);
  assert.equal((await listReportSummaries("u1")).length, 2);

  await deleteReport("u1", "r1");
  assert.equal(await getReport("u1", "r1"), null);
  assert.deepEqual((await listReportSummaries("u1")).map((item) => item.id), ["r2"]);

  await clearReports("u1");
  assert.equal((await listReportSummaries("u1")).length, 0);
  assert.equal(await getReport("u1", "r2"), null);
});

test("store：导入按 id 去重", async (t) => {
  useTempDataDir(t);
  const r1 = makeReport({ id: "r1" });
  const r2 = makeReport({ id: "r2", createdAt: "2026-03-01T00:00:00.000Z" });
  await upsertReport("u1", r1);

  const result = await mergeReports("u1", [r1, r2, r2]);
  assert.equal(result.added, 1);
  assert.deepEqual((await listReportSummaries("u1")).map((item) => item.id), ["r2", "r1"]);
});

test("store：旧版单文件档案自动迁移为索引 + 单篇文件", async (t) => {
  const dir = useTempDataDir(t);
  const reportsDir = path.join(dir, "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const legacy = makeReport({ id: "old-1" });
  fs.writeFileSync(path.join(reportsDir, "u1.json"), JSON.stringify([legacy]), "utf8");

  const summaries = await listReportSummaries("u1");
  assert.deepEqual(summaries.map((item) => item.id), ["old-1"]);
  assert.ok(fs.existsSync(path.join(reportsDir, "u1.json.migrated")));
  assert.equal((await getReport("u1", "old-1"))?.id, "old-1");

  await upsertReport("u1", makeReport({ id: "new-1", createdAt: "2026-04-01T00:00:00.000Z" }));
  assert.equal((await listReportSummaries("u1")).length, 2);
});

test("store：报告 id 不能穿越目录", async (t) => {
  const dir = useTempDataDir(t);
  const evil = "../../escaped";
  await upsertReport("u1", makeReport({ id: evil }));

  assert.equal((await listReportSummaries("u1"))[0]?.id, evil);
  assert.equal((await getReport("u1", evil))?.id, evil);
  assert.equal(fs.existsSync(path.join(dir, "escaped.json")), false);
  assert.deepEqual(fs.readdirSync(path.join(dir, "reports")), ["u1"]);
});

test("store：单账号会话数有上限", async (t) => {
  useTempDataDir(t);
  const user = await createUser("session@example.com", "password123");
  const tokens: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    tokens.push(await createSession(user.id));
  }

  const sessions = await listSessions(user.id, tokens[11]);
  assert.equal(sessions.length, 10);
  assert.equal(sessions[0]?.current, true);
  assert.ok(await getSessionUser(tokens[11]));
});

test("store：数据目录落在 .next 内时拒绝访问", async (t) => {
  const dir = useTempDataDir(t);
  process.env.YANMO_DATA_DIR = path.join(dir, ".next", "standalone", "data");

  await assert.rejects(() => listReportSummaries("u1"), /YANMO_DATA_DIR/);
});

test("备份：零篇报告也能恢复个人设置，旧格式可读", async (t) => {
  useTempDataDir(t);
  const empty = await exportArchive("new");
  assert.equal(empty.reportCount, 0);
  await saveProfile("u1", { ...empty.profile, targetScore: 12 });
  const archive = await exportArchive("u1");
  const parsed = parseImportFile(JSON.stringify(archive));
  assert.equal(parsed.profile?.targetScore, 12);
  assert.equal(parsed.reports.length, 0);
  assert.equal(parseImportFile(JSON.stringify([makeReport()])).reports.length, 1);
  assert.equal(parseImportFile(JSON.stringify({ reports: [makeReport()] })).reports.length, 1);
});

test("备份：跨账号恢复保留正文，拒绝缺项、损坏设置和重复编号", async (t) => {
  useTempDataDir(t);
  await upsertReport("u1", makeReport());
  const archive = await exportArchive("u1");
  const parsed = parseImportFile(JSON.stringify(archive));
  await mergeReports("u2", parsed.reports);
  assert.deepEqual((await exportArchive("u2")).reports, archive.reports);
  for (const change of [
    { reports: [] }, { profile: { exam: "english1" } },
    { reportCount: 2, reports: [...archive.reports, ...archive.reports] }
  ]) assert.throws(() => parseImportFile(JSON.stringify({ ...archive, ...change })), /备份不完整/);
});

test("备份：正文编号不符、缺失或索引异常时不生成残缺备份", async (t) => {
  const dir = useTempDataDir(t);
  await upsertReport("u1", makeReport());
  const folder = path.join(dir, "reports", "u1");
  const file = path.join(folder, fs.readdirSync(folder).find(name => name !== "index.json")!);
  fs.writeFileSync(file, JSON.stringify(makeReport({ id: "other" })));
  await assert.rejects(exportArchive("u1"), /编号不匹配/);
  fs.unlinkSync(file);
  await assert.rejects(exportArchive("u1"), /缺失/);
  fs.writeFileSync(path.join(folder, "index.json"), "{}");
  await assert.rejects(exportArchive("u1"), /索引异常/);
});

test("备份：个人设置损坏时不使用过期副本", async (t) => {
  const dir = useTempDataDir(t);
  const { profile } = await exportArchive("u1");
  await saveProfile("u1", profile);
  await saveProfile("u1", { ...profile, targetScore: 12 });
  fs.writeFileSync(path.join(dir, "profiles", "u1.json"), "{");
  await assert.rejects(exportArchive("u1"), /无法读取/);
});

test("备份：服务器 503 或响应残缺时客户端拒绝下载", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 503 }));
  await assert.rejects(fetchArchive(), /503/);
  mock.mock.mockImplementation(async () => Response.json({ reports: [] }));
  await assert.rejects(fetchArchive(), /版本无效/);
});
