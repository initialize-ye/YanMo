import { errorResponse, readJsonBody } from "@/lib/server/errors";
import { requireUser } from "@/lib/server/auth";
import { ocrEssay, requireAi } from "@/lib/server/ai";
import { parseOcrBody } from "@/lib/server/validate";
import { enforceRateLimit } from "@/lib/server/rate-limit";

export const runtime = "nodejs";
export const maxDuration = 120;

const LIMIT_PER_HOUR = 30;
const WINDOW_MS = 60 * 60 * 1000;

export async function POST(request: Request) {
  try {
    const user = await requireUser(request);
    enforceRateLimit(`ocr:${user.id}`, LIMIT_PER_HOUR, WINDOW_MS, "识别");
    const body = await readJsonBody(request);
    const { images } = parseOcrBody(body);
    const ai = requireAi(request);
    const result = await ocrEssay(ai, images, request.signal);
    return Response.json(result);
  } catch (error) {
    return errorResponse(error);
  }
}
