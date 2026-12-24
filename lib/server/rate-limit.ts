import { AppError } from "./errors";

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * 进程内滑动窗口限流：用于会消耗 AI 额度的接口，按用户计。
 * 单实例部署足够；多实例部署需要换成 Redis 等共享存储。
 */
const buckets = new Map<string, Bucket>();

/** 桶数量超过阈值时顺手清掉已过期条目，避免长期运行后 Map 无限增长。 */
const MAX_BUCKETS = 5000;

function sweep(now: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

export function rateLimit(
  key: string,
  limit: number,
  windowMs: number
): { ok: true } | { ok: false; retryAfter: number } {
  const now = Date.now();
  if (buckets.size >= MAX_BUCKETS) sweep(now);
  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true };
  }
  if (existing.count >= limit) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
  }
  existing.count += 1;
  return { ok: true };
}

export function enforceRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  label = "操作"
): void {
  const result = rateLimit(key, limit, windowMs);
  if (!result.ok) {
    const minutes = Math.max(1, Math.ceil(result.retryAfter / 60));
    throw new AppError(
      429,
      "RATE_LIMITED",
      `${label}太频繁了，请约 ${minutes} 分钟后再试（每小时最多 ${limit} 次）。`,
      `retryAfter=${result.retryAfter}`
    );
  }
}

/** 仅供测试使用：清空所有窗口。 */
export function resetRateLimits(): void {
  buckets.clear();
}
