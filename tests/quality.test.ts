import test from "node:test";
import assert from "node:assert/strict";
import { comparePercentages, signatureStatus, wordRangeFor } from "../lib/utils";
import { trainingScore } from "../lib/constants";
import { gradeEssay, ocrEssay, type ResolvedAi } from "../lib/server/ai";
import { normalizeGrade } from "../lib/server/normalize";
import { parseGradeBody } from "../lib/server/validate";
import { buildGradePrompt } from "../lib/server/prompt";

const ai: ResolvedAi = {
  baseUrl: "https://example.invalid/v1", apiKey: "mock", source: "browser",
  model: "mock", visionModel: "vision", textModel: "text"
};
const essay = "He go to school. He go there every day to learn English.";
const body = parseGradeBody({ text: essay, meta: { topicPrompt: "Describe daily habits." } });
const ctx = { ...body, model: "mock" };
const dimensions = ["task", "accuracy", "lexis", "structure"].map(key => ({ key, score: 7.2 }));
const score = { total: 14.23, dimensions, predicted: [0, 2] };
const response = (value: unknown) => Response.json({
  choices: [{ message: { content: JSON.stringify(value) } }]
});

test("整体评分按半分取整，档位、区间与四维顺序稳定", () => {
  for (const total of [14.01, 14.23, "14"]) {
    const result = normalizeGrade({ score: { ...score, total, dimensions: [...dimensions].reverse() } }, ctx);
    assert.equal(result.score.total, 14);
    assert.deepEqual(result.score.predicted, [13, 15]);
    assert.deepEqual(result.score.dimensions.map(d => d.key), dimensions.map(d => d.key));
    assert.equal(result.score.dimensions[0].score, 7);
  }
  for (const max of [10, 15, 20]) {
    const meta = { ...body.meta, ...parseGradeBody({ text: essay, meta: {
      kind: max === 10 ? "letter" : "essay", exam: max === 15 ? "english2" : "english1"
    } }).meta };
    assert.deepEqual(normalizeGrade({ score: { ...score, total: max } }, { ...ctx, meta }).score.predicted, [max - 1, max]);
  }
});

test("不从总分补造维度，不把错误分值钳制到满分", () => {
  for (const change of [{ total: 21 }, { total: "" }, { total: -1 },
    { dimensions: dimensions.slice(1) }, { dimensions: dimensions.map(() => dimensions[0]) },
    { dimensions: dimensions.map(d => ({ ...d, score: 11 })) }]) {
    assert.throws(() => normalizeGrade({ score: { ...score, ...change } }, ctx), /评分缺项/);
  }
});

test("批注按原文出现次数保留，排除虚构引文和无变化改写", () => {
  const item = { quote: "He go", suggestion: "He goes" };
  const annotations = [item, item, item, { ...item, quote: "They go" }, { ...item, suggestion: "He go" }];
  const result = normalizeGrade({ score, annotations }, ctx);
  assert.deepEqual(result.annotations.map(a => a.quote), ["He go", "He go"]);
});

test("批改请求不带历史分数，采样温度为零", async t => {
  const prompt = buildGradePrompt({ ...body, history: { total: 1, topIssues: [], recentScores: [{ score: 9.5, max: 20 }] } });
  assert.ok(!prompt.includes("9.5/20"));
  assert.equal(buildGradePrompt(body), buildGradePrompt({
    ...body, meta: { ...body.meta, targetScore: 4 }
  }));
  const mock = t.mock.method(globalThis, "fetch", async () => response({ score }));
  await gradeEssay(ai, body);
  assert.equal(JSON.parse(String(mock.mock.calls[0].arguments[1]?.body)).temperature, 0);
});

test("多页 OCR 保留错误和段落，统一疑字，不编造置信度", async t => {
  t.mock.method(globalThis, "fetch", async () => response({ pages: [" He go to school. ", "A [？] book is here."] }));
  const result = await ocrEssay(ai, ["one", "two"]);
  assert.equal(result.text, "He go to school.\n\nA [?] book is here.");
  assert.equal(result.confidence, null);
  assert.throws(() => parseGradeBody({ text: result.text }), /核对/);
});

test("多页漏页和空页不作为完整正文提交", async t => {
  const mock = t.mock.method(globalThis, "fetch", async () => response({ pages: [essay] }));
  await assert.rejects(ocrEssay(ai, ["one", "two"]), /页数/);
  mock.mock.mockImplementation(async () => response({ pages: [essay, ""] }));
  await assert.rejects(ocrEssay(ai, ["one", "two"]), /页数/);
});

test("单图兼容旧返回格式和百分制置信度", async t => {
  t.mock.method(globalThis, "fetch", async () => response({ text: essay, confidence: 92 }));
  assert.equal((await ocrEssay(ai, ["one"])).confidence, 0.92);
});


test("训练分按四维等权折算，不受模型整体分漂移影响", () => {
  const fixed = dimensions.map((d, i) => ({ ...d, score: [6, 5, 5.5, 6.5][i] }));
  assert.equal(trainingScore(fixed, 20), 11.5);
  assert.equal(trainingScore(fixed, 15), 8.5);
  assert.equal(trainingScore(fixed, 10), 6);
  assert.equal(trainingScore(fixed.slice(1), 20), null);
  assert.equal(trainingScore(fixed.map(() => fixed[0]), 20), null);
});

test("华为云 Messages 传图去掉 data URI 头，只对原文中唯一的候选词开放核对", async t => {
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json({
    content: [{ type: "text", text: JSON.stringify({
      text: essay, review: ["school", "school", "He go", "not there"]
    }) }]
  }));
  const result = await ocrEssay({ ...ai, baseUrl: "https://api.modelarts-maas.com/anthropic" },
    ["data:image/jpeg;base64,YQ=="]);
  const [url, init] = mock.mock.calls[0].arguments;
  assert.equal(url, "https://api.modelarts-maas.com/anthropic/v1/messages");
  const body = JSON.parse(String(init?.body));
  assert.equal(body.messages[0].content[0].source.data, "YQ==");
  assert.equal(body.response_format, undefined);
  assert.deepEqual(result.review, ["school"]);
});


test("只从实际落款判断署名，约数不等于硬性下限", () => {
  const topicPrompt = "Write a notice of about 100 words. Sign Li Ming.";
  assert.equal(signatureStatus(topicPrompt, "Dear Li Ming"), "missing");
  assert.equal(signatureStatus(topicPrompt, "Yours, Li Ming"), "found");
  assert.equal(signatureStatus(topicPrompt, "Hello!\nLi Ming"), "found");
  assert.equal(signatureStatus("Write a notice", essay), null);
  const prompt = buildGradePrompt({ ...body, meta: { ...body.meta, kind: "letter", topicPrompt } });
  assert.match(prompt, /未检出独立/);
  assert.match(prompt, /约数不是硬性下限/);
  assert.deepEqual(wordRangeFor("essay", "Write 160–200 words."), [160, 200]);
  assert.deepEqual(wordRangeFor("essay", "写160至200词"), [160, 200]);
  assert.deepEqual(wordRangeFor("letter", "about 100 words"), [90, 130]);
});

test("异常拉丁字母仅加入核对列表，保留原文", async t => {
  const text = "Please comunícate with your partner about the event.";
  t.mock.method(globalThis, "fetch", async () => response({ text }));
  const result = await ocrEssay(ai, ["one"]);
  assert.equal(result.text, text);
  assert.deepEqual(result.review, ["comunícate"]);
});

test("OCR 卷首题号提示清理，但 52.3% 和中途的 51. 保持不变", async t => {
  const text = "There were 51. Another 52.3% preferred the first option.";
  const mock = t.mock.method(globalThis, "fetch", async () => response({ text: "52. " + text }));
  const cleaned = await ocrEssay(ai, ["one"]);
  assert.equal(cleaned.text, text);
  assert.match(cleaned.warnings[0], /52/);
  mock.mock.mockImplementation(async () => response({ text: "52.3% " + text }));
  assert.equal((await ocrEssay(ai, ["one"])).text, "52.3% " + text);
});

test("图表百分数核对区分相近数值，兼容全角、重复项和 percent", () => {
  assert.deepEqual(comparePercentages("39.3%, 24.9%,10.7%, 24.9%", "39.30％ and 24.9 percent, 110.7%"), {
    found: ["39.3%", "24.9%"], absent: ["10.7%"]
  });
});
