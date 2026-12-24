import { errorResponse, readJsonBody } from "@/lib/server/errors";
import { requireUser } from "@/lib/server/auth";
import { gradeEssay, requireAi } from "@/lib/server/ai";
import { parseGradeBody } from "@/lib/server/validate";
import { enforceRateLimit } from "@/lib/server/rate-limit";

export const runtime = "nodejs";
export const maxDuration = 120;

// 批改消耗服务端 AI Key，按用户限流，避免单人反复提交把额度刷掉。
const LIMIT_PER_HOUR = 20;
const WINDOW_MS = 60 * 60 * 1000;

export async function POST(request: Request) {
  try {
    // 批改会消耗服务端配置的 AI Key，必须登录后才能调用（BYOK 也在登录态下使用）。
    const user = await requireUser(request);
    enforceRateLimit(`grade:${user.id}`, LIMIT_PER_HOUR, WINDOW_MS, "批改");
    const ai = requireAi(request);
    const body = await readJsonBody(request);
    const parsed = parseGradeBody(body);
    const result = await gradeEssay(ai, parsed, request.signal);
    return Response.json(result);
  } catch (error) {
    return errorResponse(error);
  }
}
