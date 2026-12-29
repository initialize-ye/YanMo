/** 两行滚动编辑距离。替换、插入和删除各计一次。 */
function distance(a: string[], b: string[]) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const row = [i + 1];
    for (let j = 0; j < b.length; j++) {
      row.push(Math.min(prev[j + 1] + 1, row[j] + 1, prev[j] + Number(a[i] !== b[j])));
    }
    prev = row;
  }
  return prev[b.length];
}

function normalize(s: string) {
  return s.normalize("NFC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').trim().replace(/\s+/g, " ");
}

export function measureOcr(reference: string, prediction: string) {
  const ref = normalize(reference);
  const actual = normalize(prediction);
  const words = (s: string) => s.toLowerCase().match(/\p{Script=Latin}+(?:['-]\p{Script=Latin}+)*|\d+|\[\?\]/gu) ?? [];
  const expected = words(ref);
  if (!expected.length) throw new Error("需要非空英文参考稿");
  const chars = Array.from(ref);
  const charEdits = distance(chars, Array.from(actual));
  const wordEdits = distance(expected, words(actual));
  return {
    chars: chars.length, charEdits, cer: charEdits / chars.length,
    words: expected.length, wordEdits, wer: wordEdits / expected.length,
    unknown: actual.split("[?]").length - 1
  };
}

export function dispersion(scores: number[]) {
  if (scores.length < 2 || !scores.every(Number.isFinite)) throw new Error("至少需要两个有效分数");
  const mean = scores.reduce((sum, value) => sum + value, 0) / scores.length;
  const variance = scores.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (scores.length - 1);
  return { scores, mean, range: Math.max(...scores) - Math.min(...scores), sampleSD: Math.sqrt(variance) };
}
