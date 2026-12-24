import { errorResponse } from "@/lib/server/errors";
import { requireUser } from "@/lib/server/auth";
import { serverAiInfo } from "@/lib/server/ai";

export const dynamic = "force-dynamic";

/** 服务端 AI 配置状态：只对登录用户开放，模型名不对匿名访客暴露。 */
export async function GET(request: Request) {
  try {
    await requireUser(request);
    const info = serverAiInfo();
    return Response.json({
      serverConfigured: info.configured,
      model: info.model,
      source: info.configured ? "env" : "none"
    });
  } catch (error) {
    return errorResponse(error);
  }
}
