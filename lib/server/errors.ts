export class AppError extends Error {
  status: number;
  code: string;
  detail?: string;

  constructor(status: number, code: string, message: string, detail?: string) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new AppError(400, "BAD_REQUEST", "请求内容不是合法的 JSON。");
  }
}

export function errorResponse(error: unknown): Response {
  if (error instanceof AppError) {
    // 4xx 属于预期内的客户端错误，用 warn；5xx 才需要告警。detail 只写日志，不回给客户端。
    if (error.status >= 500) {
      console.error(`[${error.code}] ${error.message}`, error.detail ?? "");
    } else if (error.status >= 400) {
      console.warn(`[${error.code}] ${error.message}`);
    }
    return Response.json({ error: error.message, code: error.code }, { status: error.status });
  }

  console.error("[UNEXPECTED]", error);
  return Response.json(
    { error: "服务器处理失败，请稍后重试。", code: "INTERNAL" },
    { status: 500 }
  );
}
