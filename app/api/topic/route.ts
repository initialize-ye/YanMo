import { errorResponse, readJsonBody } from "@/lib/server/errors";
import { requireUser } from "@/lib/server/auth";
import { extractTopic, requireAi } from "@/lib/server/ai";
import { parseTopicBody } from "@/lib/server/validate";
import { enforceRateLimit } from "@/lib/server/rate-limit";

export const runtime = "nodejs";
export const maxDuration = 120;

const LIMIT_PER_HOUR = 30;
const WINDOW_MS = 60 * 60 * 1000;

export async function POST(request: Request) {
  try {
    const user = await requireUser(request);
    enforceRateLimit(`topic:${user.id}`, LIMIT_PER_HOUR, WINDOW_MS, "题目识别");
    const ai = requireAi(request);
    const body = await readJsonBody(request);
    const { image } = parseTopicBody(body);
    const result = await extractTopic(ai, image, request.signal);
    return Response.json(result);
  } catch (error) {
    return errorResponse(error);
  }
}
