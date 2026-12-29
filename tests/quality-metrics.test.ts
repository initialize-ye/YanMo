import test from "node:test";
import assert from "node:assert/strict";
import { dispersion, measureOcr } from "../scripts/quality-metrics";

test("OCR 统一引号和空白，保留拼写、数字和未知标记", () => {
  assert.equal(measureOcr("It’s a test.", "It's\n a test.").cer, 0);
  const m = measureOcr("406 parks in 2020.", "406 [?] in 2022.");
  assert.equal(m.unknown, 1);
  assert.equal(m.wordEdits, 2);
  assert.equal(m.wer, 0.5);
  assert.equal(measureOcr("hello", "héllo").wordEdits, 1);
  assert.equal(measureOcr("helth", "health").charEdits, 1);
  assert.equal(measureOcr("a b", "a").wordEdits, 1);
  assert.equal(measureOcr("A.", "a").cer, 1);
  assert.throws(() => measureOcr("", "a"));
});

test("评分稳定性使用样本标准差，单次不能得出稳定结论", () => {
  assert.equal(dispersion([10, 10, 10]).sampleSD, 0);
  assert.deepEqual(dispersion([12, 13, 14]), { scores: [12, 13, 14], mean: 13, range: 2, sampleSD: 1 });
  assert.throws(() => dispersion([13]));
});
