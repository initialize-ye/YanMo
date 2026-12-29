// 从本地清单读取已按 lib/image.ts 处理的照片及人工转写。默认离线，--live 才向配置的模型发请求。
import fs from "node:fs";
import path from "node:path";
import { trainingScore } from "../lib/constants";
import { gradeEssay, ocrEssay, requireAi } from "../lib/server/ai";
import { parseGradeBody, parseOcrBody } from "../lib/server/validate";
import { measureOcr, dispersion } from "./quality-metrics";

interface Sample { image: string; reference: string; meta?: object }
async function run() {
  const [manifest, mode, output, scope] = process.argv.slice(2);
  if (!manifest) throw new Error("请指定本地测试清单");
  const dir = path.dirname(path.resolve(manifest));
  const read = (file: string) => fs.readFileSync(path.resolve(dir, file), "utf8").trim();
  const samples: Sample[] = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const inputs = samples.map(({ image, reference, meta }) => {
    const text = read(reference);
    const data = fs.readFileSync(path.resolve(dir, image)).toString("base64");
    const { images } = parseOcrBody({ image: "data:image/jpeg;base64," + data });
    const body = meta ? parseGradeBody({ text, meta }) : undefined;
    measureOcr(text, text);
    return { images, text, body };
  });
  const essay = inputs.find(item => item.body)?.body;
  if (!essay || inputs.filter(item => item.body).length !== 1) throw new Error("仅给一篇评分样本提供 meta");
  const ai = requireAi(new Request("http://localhost"));
  console.log({ host: new URL(ai.baseUrl).hostname, vision: ai.visionModel, text: ai.textModel, images: inputs.length });
  if (mode !== "--live") return;
  if (!output) throw new Error("请指定独立的输出目录");
  fs.mkdirSync(output);
  const save = (name: string, data: unknown) =>
    fs.writeFileSync(path.join(output, name + ".json"), JSON.stringify(data, null, 2), { flag: "wx" });
  if (scope && scope !== "--ocr-only") throw new Error("不支持的测试选项");
  const scores: number[] = [];
  const training: number[] = [];
  for (const [index, item] of inputs.entries()) {
    let result;
    try {
      result = await ocrEssay(ai, item.images);
    } catch (error) {
      const failure = error as { code?: string; status?: number };
      console.error("OCR failed", failure.code, failure.status);
      throw error;
    }
    const stats = measureOcr(item.text, result.text);
    save("ocr-" + index, { result, stats });
    console.log("OCR", index, stats);
  }
  if (scope === "--ocr-only") return;
  for (let i = 0; i < 5; i++) {
    const result = await gradeEssay(ai, essay);
    scores.push(result.score.total);
    training.push(trainingScore(result.score.dimensions, result.meta.maxScore!)!);
    save("grade-" + i, result);
    console.log("grade", i + 1, result.score.total, result.score.dimensions.map(d => d.score));
  }
  const summary = { overall: dispersion(scores), training: dispersion(training) };
  save("stability", summary);
  console.log(summary);
}

run().catch(error => {
  console.error(error.code ?? "QUALITY_RUN_FAILED", error.name === "AppError" ? error.message : "请检查清单、目录或模型配置。");
  process.exitCode = 1;
});
