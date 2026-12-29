import { randomBytes, randomUUID, scrypt, timingSafeEqual, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { GradeResult, ReportSummary, UserProfile } from "../types";
import { DEFAULT_PROFILE, MAX_REPORTS } from "../constants";
import { resolveDataDir } from "../data-dir";
import { isArchiveProfile, type Archive } from "../archive";
import { AppError } from "./errors";
import { parseReport, toReportSummary } from "./report";

const scryptAsync = promisify(scrypt);

export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 天
/** 单账号最多保留的登录设备数，超出时挤掉最久未活跃的会话。 */
const MAX_SESSIONS_PER_USER = 10;

export interface UserRecord {
  id: string;
  email: string;
  emailLower: string;
  passwordHash: string;
  salt: string;
  createdAt: string;
}

interface SessionRecord {
  tokenHash: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
  userAgent?: string;
  lastSeenAt?: string;
}

/** 对外的会话视图：只暴露不透明的短 id，不返回 token 哈希。 */
export interface SessionView {
  id: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string | null;
  userAgent: string | null;
  current: boolean;
}

function dataDir(): string {
  return resolveDataDir();
}

const USERS_FILE = () => path.join(dataDir(), "users.json");
const SESSIONS_FILE = () => path.join(dataDir(), "sessions.json");
const REPORTS_DIR = () => path.join(dataDir(), "reports");
const PROFILES_DIR = () => path.join(dataDir(), "profiles");

// ---- 进程内串行写队列：单实例 Node 下避免并发写破坏 JSON ----
const queues = new Map<string, Promise<unknown>>();
function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  const guarded = next.catch(() => undefined);
  queues.set(key, guarded);
  void guarded.then(() => {
    if (queues.get(key) === guarded) queues.delete(key);
  });
  return next;
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function readJsonFile<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.promises.readFile(file, "utf8")) as T;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * 读 JSON：只有「文件不存在」才用 fallback。
 * 其他失败（权限、IO、JSON 损坏）必须抛出去——把读失败当成空库再写回，会把整份数据抹掉。
 * 主文件读不了时退到 .bak（写前留的上一版），保证服务仍可用。
 */
async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const value = await readJsonFile<T>(file);
    return value === null ? fallback : value;
  } catch (error) {
    const backup = await readJsonFile<T>(`${file}.bak`).catch(() => null);
    if (backup !== null) {
      console.error(`[store] 读取 ${file} 失败，已回退到 ${file}.bak`, error);
      return backup;
    }
    throw error;
  }
}

/**
 * 每次请求都要读 users.json / sessions.json，按 stat 结果缓存解析结果：
 * 单实例下省掉重复的整文件读取与 JSON.parse，文件被外部（CLI 脚本）原子替换后 ino/mtime 变化会自动失效。
 * 缓存返回的是同一份对象引用，调用方只能读或整体替换，禁止就地修改。
 */
interface CacheEntry {
  ino: number;
  mtimeMs: number;
  size: number;
  value: unknown;
}
const jsonCache = new Map<string, CacheEntry>();

async function readJsonCached<T>(file: string, fallback: T): Promise<T> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    jsonCache.delete(file);
    return fallback;
  }
  const hit = jsonCache.get(file);
  if (hit && hit.ino === stat.ino && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.value as T;
  }
  const value = await readJson<T>(file, fallback);
  jsonCache.set(file, { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(value), "utf8");
  try {
    await fs.promises.copyFile(file, `${file}.bak`);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  await fs.promises.rename(tmp, file);
  jsonCache.delete(file);
}

async function removeFile(file: string): Promise<void> {
  await fs.promises.rm(file, { force: true });
  await fs.promises.rm(`${file}.bak`, { force: true });
}

// ---- 用户 ----
export async function findUserByEmail(email: string): Promise<UserRecord | null> {
  const users = await readJsonCached<UserRecord[]>(USERS_FILE(), []);
  const lower = email.trim().toLowerCase();
  return users.find((user) => user.emailLower === lower) ?? null;
}

export async function findUserById(id: string): Promise<UserRecord | null> {
  const users = await readJsonCached<UserRecord[]>(USERS_FILE(), []);
  return users.find((user) => user.id === id) ?? null;
}

function hashPassword(password: string, salt: string): Promise<Buffer> {
  return scryptAsync(password, salt, 64) as Promise<Buffer>;
}

export async function createUser(email: string, password: string): Promise<UserRecord> {
  const clean = email.trim();
  const lower = clean.toLowerCase();
  return serialize("users", async () => {
    const users = await readJson<UserRecord[]>(USERS_FILE(), []);
    if (users.some((user) => user.emailLower === lower)) {
      throw new Error("EMAIL_TAKEN");
    }
    const salt = randomBytes(16).toString("hex");
    const hash = await hashPassword(password, salt);
    const user: UserRecord = {
      id: randomUUID(),
      email: clean,
      emailLower: lower,
      passwordHash: hash.toString("hex"),
      salt,
      createdAt: new Date().toISOString()
    };
    await writeJsonAtomic(USERS_FILE(), [...users, user]);
    return user;
  });
}

export async function verifyPassword(user: UserRecord, password: string): Promise<boolean> {
  const hash = await hashPassword(password, user.salt);
  const stored = Buffer.from(user.passwordHash, "hex");
  if (stored.length !== hash.length) return false;
  return timingSafeEqual(stored, hash);
}

// ---- 会话 ----
function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function createSession(userId: string, userAgent?: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  return serialize("sessions", async () => {
    const sessions = await readJson<SessionRecord[]>(SESSIONS_FILE(), []);
    const now = Date.now();
    const alive = sessions.filter((s) => new Date(s.expiresAt).getTime() > now);
    const mine = alive
      .filter((s) => s.userId === userId)
      .sort(
        (a, b) =>
          new Date(b.lastSeenAt ?? b.createdAt).getTime() -
          new Date(a.lastSeenAt ?? a.createdAt).getTime()
      );
    const overflow = new Set(mine.slice(MAX_SESSIONS_PER_USER - 1).map((s) => s.tokenHash));
    const kept = alive.filter((s) => !overflow.has(s.tokenHash));
    kept.push({
      tokenHash: sha256(token),
      userId,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      ...(userAgent ? { userAgent: userAgent.slice(0, 200) } : {})
    });
    await writeJsonAtomic(SESSIONS_FILE(), kept);
    return token;
  });
}

/** 会话的短 id：取 token 哈希前 12 位，足够在列表里区分，又不可反推 token。 */
function sessionId(tokenHash: string): string {
  return tokenHash.slice(0, 12);
}

export async function getSessionUser(token: string): Promise<UserRecord | null> {
  if (!token) return null;
  const sessions = await readJsonCached<SessionRecord[]>(SESSIONS_FILE(), []);
  const tokenHash = sha256(token);
  const record = sessions.find((s) => s.tokenHash === tokenHash);
  if (!record) return null;
  if (new Date(record.expiresAt).getTime() <= Date.now()) {
    // 过期即顺手清理，避免 sessions.json 长期累积无效条目。
    void pruneSessions(tokenHash);
    return null;
  }
  void touchSession(tokenHash);
  return findUserById(record.userId);
}

/** 更新最后活跃时间（节流：5 分钟内不重复写盘）。 */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const lastTouch = new Map<string, number>();
function touchSession(tokenHash: string): void {
  const now = Date.now();
  const previous = lastTouch.get(tokenHash) ?? 0;
  if (now - previous < TOUCH_INTERVAL_MS) return;
  if (lastTouch.size > 5000) {
    for (const [key, seen] of lastTouch) {
      if (now - seen >= TOUCH_INTERVAL_MS) lastTouch.delete(key);
    }
  }
  lastTouch.set(tokenHash, now);
  void serialize("sessions", async () => {
    const sessions = await readJson<SessionRecord[]>(SESSIONS_FILE(), []);
    let changed = false;
    const next = sessions.map((session) => {
      if (session.tokenHash === tokenHash) {
        changed = true;
        return { ...session, lastSeenAt: new Date(now).toISOString() };
      }
      return session;
    });
    if (changed) await writeJsonAtomic(SESSIONS_FILE(), next);
  }).catch(() => undefined);
}

/** 列出某用户的全部有效会话（当前会话置顶）。 */
export async function listSessions(userId: string, currentToken: string): Promise<SessionView[]> {
  const sessions = await readJson<SessionRecord[]>(SESSIONS_FILE(), []);
  const now = Date.now();
  const currentHash = currentToken ? sha256(currentToken) : "";
  return sessions
    .filter((session) => session.userId === userId && new Date(session.expiresAt).getTime() > now)
    .map((session) => ({
      id: sessionId(session.tokenHash),
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      lastSeenAt: session.lastSeenAt ?? null,
      userAgent: session.userAgent ?? null,
      current: session.tokenHash === currentHash
    }))
    .sort((a, b) => Number(b.current) - Number(a.current));
}

/** 撤销某个会话（按短 id）；返回是否命中。 */
export async function revokeSession(userId: string, sessionIdToRevoke: string): Promise<boolean> {
  return serialize("sessions", async () => {
    const sessions = await readJson<SessionRecord[]>(SESSIONS_FILE(), []);
    const next = sessions.filter(
      (session) =>
        !(session.userId === userId && sessionId(session.tokenHash) === sessionIdToRevoke)
    );
    if (next.length === sessions.length) return false;
    await writeJsonAtomic(SESSIONS_FILE(), next);
    return true;
  });
}

/** 撤销该用户除当前会话外的全部会话，返回撤销数量。 */
export async function revokeOtherSessions(userId: string, currentToken: string): Promise<number> {
  const currentHash = currentToken ? sha256(currentToken) : "";
  return serialize("sessions", async () => {
    const sessions = await readJson<SessionRecord[]>(SESSIONS_FILE(), []);
    const kept = sessions.filter(
      (session) => session.userId !== userId || session.tokenHash === currentHash
    );
    const removed = sessions.length - kept.length;
    if (removed > 0) await writeJsonAtomic(SESSIONS_FILE(), kept);
    return removed;
  });
}

/** 撤销某用户的全部会话（改密/注销后使用）。 */
export async function revokeAllSessions(userId: string, exceptToken?: string): Promise<void> {
  const exceptHash = exceptToken ? sha256(exceptToken) : "";
  await serialize("sessions", async () => {
    const sessions = await readJson<SessionRecord[]>(SESSIONS_FILE(), []);
    const kept = sessions.filter(
      (session) => session.userId !== userId || (exceptHash && session.tokenHash === exceptHash)
    );
    await writeJsonAtomic(SESSIONS_FILE(), kept);
  });
}

/** 修改密码：重新加盐哈希并保存。 */
export async function updatePassword(userId: string, newPassword: string): Promise<void> {
  const salt = randomBytes(16).toString("hex");
  const hash = await hashPassword(newPassword, salt);
  await serialize("users", async () => {
    const users = await readJson<UserRecord[]>(USERS_FILE(), []);
    const next = users.map((user) =>
      user.id === userId
        ? { ...user, salt, passwordHash: hash.toString("hex") }
        : user
    );
    await writeJsonAtomic(USERS_FILE(), next);
  });
}

/** 注销账号：级联删除该用户的报告、资料、会话与账号本身。 */
export async function deleteUser(userId: string): Promise<void> {
  await revokeAllSessions(userId);
  await fs.promises.rm(userReportsDir(userId), { recursive: true, force: true });
  await removeFile(legacyReportsFile(userId));
  await removeFile(`${legacyReportsFile(userId)}.migrated`);
  await removeFile(profileFile(userId));
  await serialize("users", async () => {
    const users = await readJson<UserRecord[]>(USERS_FILE(), []);
    await writeJsonAtomic(
      USERS_FILE(),
      users.filter((user) => user.id !== userId)
    );
  });
}

async function pruneSessions(tokenHash?: string): Promise<void> {
  try {
    await serialize("sessions", async () => {
      const sessions = await readJson<SessionRecord[]>(SESSIONS_FILE(), []);
      const now = Date.now();
      const alive = sessions.filter(
        (s) => new Date(s.expiresAt).getTime() > now && s.tokenHash !== tokenHash
      );
      if (alive.length !== sessions.length) {
        await writeJsonAtomic(SESSIONS_FILE(), alive);
      }
    });
  } catch {
    // 清理失败不影响当前请求
  }
}

export async function destroySession(token: string): Promise<void> {
  if (!token) return;
  await serialize("sessions", async () => {
    const sessions = await readJson<SessionRecord[]>(SESSIONS_FILE(), []);
    const alive = sessions.filter((s) => s.tokenHash !== sha256(token));
    await writeJsonAtomic(SESSIONS_FILE(), alive);
  });
}

// ---- 报告 ----
// 每篇报告一个文件 + 一份轻量索引：列表页只读索引，详情只读单篇，
// 不再每次请求把整份档案（最多 100 篇）读进内存。
function legacyReportsFile(userId: string): string {
  return path.join(REPORTS_DIR(), `${userId}.json`);
}

function userReportsDir(userId: string): string {
  return path.join(REPORTS_DIR(), userId);
}

function reportIndexFile(userId: string): string {
  return path.join(userReportsDir(userId), "index.json");
}

function reportFile(userId: string, id: string): string {
  // id 来自客户端，不能直接拼进路径；用哈希做文件名既确定又安全。
  return path.join(userReportsDir(userId), `${sha256(id)}.json`);
}

function sortSummaries(list: ReportSummary[]): ReportSummary[] {
  return [...list].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

async function readIndex(userId: string): Promise<ReportSummary[]> {
  const index = await readJson<ReportSummary[]>(reportIndexFile(userId), []);
  if (!Array.isArray(index)) return [];
  return index.filter(
    (item) => item && typeof item.id === "string" && typeof item.createdAt === "string"
  );
}

/** 旧版「每用户一个 JSON」的档案：首次访问时拆成单篇文件 + 索引，原文件改名留底。 */
async function migrateLegacyReports(userId: string): Promise<void> {
  const legacy = legacyReportsFile(userId);
  let raw: string;
  try {
    raw = await fs.promises.readFile(legacy, "utf8");
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }

  let reports: GradeResult[] = [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      reports = parsed.filter(
        (item): item is GradeResult =>
          Boolean(item) &&
          typeof item.id === "string" &&
          Boolean(item.score) &&
          Boolean(item.meta)
      );
    }
  } catch (error) {
    console.error(`[store] 旧档案 ${legacy} 解析失败，已跳过迁移（文件保留）`, error);
    return;
  }

  for (const report of reports) {
    await writeJsonAtomic(reportFile(userId, report.id), report);
  }
  await writeJsonAtomic(
    reportIndexFile(userId),
    sortSummaries(reports.map(toReportSummary)).slice(0, MAX_REPORTS)
  );
  await fs.promises.rename(legacy, `${legacy}.migrated`);
}

async function ensureMigrated(userId: string): Promise<void> {
  try {
    await fs.promises.access(legacyReportsFile(userId));
  } catch {
    return;
  }
  await serialize(`reports:${userId}`, () => migrateLegacyReports(userId));
}

async function readReportFile(userId: string, id: string): Promise<GradeResult | null> {
  const report = await readJson<GradeResult | null>(reportFile(userId, id), null);
  if (!report || report.id !== id) return null;
  return report;
}

/** 列表页投影：直接读索引，不触碰正文文件。 */
export async function listReportSummaries(userId: string): Promise<ReportSummary[]> {
  await ensureMigrated(userId);
  return readIndex(userId);
}

// 备份不能自动回退到旧版 .bak，否则会把过期数据当作最新档案。
async function archiveJson(file: string, fallback?: unknown): Promise<unknown> {
  try {
    return JSON.parse(await fs.promises.readFile(file, "utf8"));
  } catch (error) {
    if (isNotFound(error) && fallback !== undefined && !fs.existsSync(file + ".bak")) return fallback;
    throw new AppError(409, "ARCHIVE_READ", "档案文件缺失或无法读取，请检查数据目录后重试。");
  }
}

export async function listReports(userId: string): Promise<GradeResult[]> {
  await ensureMigrated(userId);
  return serialize(`reports:${userId}`, async () => {
    const dir = userReportsDir(userId);
    const index = await archiveJson(reportIndexFile(userId), []);
    if (!Array.isArray(index) || index.length > MAX_REPORTS ||
        index.some(item => typeof item?.id !== "string" || !item.id) ||
        new Set(index.map(item => item.id)).size !== index.length ||
        fs.existsSync(legacyReportsFile(userId))) {
      throw new AppError(409, "ARCHIVE_INDEX", "档案索引异常，请检查数据后重试。");
    }
    if (!index.length && fs.existsSync(dir) && !fs.existsSync(reportIndexFile(userId)) &&
        (await fs.promises.readdir(dir)).length) {
      throw new AppError(409, "ARCHIVE_INDEX", "档案索引缺失，无法确认报告数量。");
    }
    return Promise.all(index.map(async ({ id }) => {
      const report = parseReport(await archiveJson(reportFile(userId, id)));
      if (!report || report.id !== id) {
        throw new AppError(409, "ARCHIVE_REPORT", "存在损坏或编号不匹配的报告，请检查后重试。");
      }
      return report;
    }));
  });
}

export async function exportArchive(userId: string): Promise<Archive> {
  const reports = await listReports(userId);
  const settings = await archiveJson(profileFile(userId), DEFAULT_PROFILE);
  if (!isArchiveProfile(settings)) {
    throw new AppError(409, "ARCHIVE_PROFILE", "个人设置不完整，请在设置页重新保存后再导出。");
  }
  const { exam, level, targetScore, examDate } = settings;
  return {
    archiveVersion: 1, exportedAt: new Date().toISOString(), reportCount: reports.length,
    profile: { exam, level, targetScore, examDate }, reports
  };
}

export async function getReport(userId: string, id: string): Promise<GradeResult | null> {
  if (!id) return null;
  await ensureMigrated(userId);
  return readReportFile(userId, id);
}

/** 新建或覆盖一篇报告（按 id）。返回是否成功保存。 */
export async function upsertReport(userId: string, report: GradeResult): Promise<boolean> {
  if (!report || typeof report.id !== "string") return false;
  await ensureMigrated(userId);
  return serialize(`reports:${userId}`, async () => {
    const index = await readIndex(userId);
    const next = sortSummaries([
      toReportSummary(report),
      ...index.filter((item) => item.id !== report.id)
    ]).slice(0, MAX_REPORTS);
    await writeJsonAtomic(reportFile(userId, report.id), report);
    // 先落索引再删被挤出上限的文件：中途崩溃只会留下孤儿文件，不会留下指向空文件的索引项。
    await writeJsonAtomic(reportIndexFile(userId), next);
    const kept = new Set(next.map((item) => item.id));
    for (const item of index) {
      if (!kept.has(item.id)) await removeFile(reportFile(userId, item.id));
    }
    return true;
  });
}

export async function deleteReport(userId: string, id: string): Promise<void> {
  await ensureMigrated(userId);
  await serialize(`reports:${userId}`, async () => {
    const index = await readIndex(userId);
    await writeJsonAtomic(
      reportIndexFile(userId),
      index.filter((item) => item.id !== id)
    );
    await removeFile(reportFile(userId, id));
  });
}

export async function clearReports(userId: string): Promise<void> {
  await serialize(`reports:${userId}`, async () => {
    await fs.promises.rm(userReportsDir(userId), { recursive: true, force: true });
    await removeFile(legacyReportsFile(userId));
    await removeFile(`${legacyReportsFile(userId)}.migrated`);
    await writeJsonAtomic(reportIndexFile(userId), []);
  });
}

/** 批量导入：按 id 去重后合并，超出上限丢弃最旧的。返回统计。 */
export async function mergeReports(
  userId: string,
  incoming: GradeResult[]
): Promise<{ added: number; dropped: number; droppedExisting: number }> {
  await ensureMigrated(userId);
  return serialize(`reports:${userId}`, async () => {
    const index = await readIndex(userId);
    const existingIds = new Set(index.map((item) => item.id));
    const seen = new Set<string>();
    const unique = incoming.filter((report) => {
      if (!report || typeof report.id !== "string") return false;
      if (existingIds.has(report.id) || seen.has(report.id)) return false;
      seen.add(report.id);
      return true;
    });

    for (const report of unique) {
      await writeJsonAtomic(reportFile(userId, report.id), report);
    }
    const merged = sortSummaries([...index, ...unique.map(toReportSummary)]);
    const kept = merged.slice(0, MAX_REPORTS);
    const keptIds = new Set(kept.map((item) => item.id));
    const added = unique.filter((report) => keptIds.has(report.id)).length;
    await writeJsonAtomic(reportIndexFile(userId), kept);
    for (const item of merged) {
      if (!keptIds.has(item.id)) await removeFile(reportFile(userId, item.id));
    }
    return {
      added,
      dropped: unique.length - added,
      droppedExisting: index.filter((item) => !keptIds.has(item.id)).length
    };
  });
}

// ---- 个人资料 ----
function profileFile(userId: string): string {
  return path.join(PROFILES_DIR(), `${userId}.json`);
}

export async function getProfile(userId: string): Promise<UserProfile> {
  const profile = await readJson<Partial<UserProfile>>(profileFile(userId), {});
  return { ...DEFAULT_PROFILE, ...(profile ?? {}) };
}

export async function saveProfile(userId: string, profile: UserProfile): Promise<void> {
  await serialize(`profile:${userId}`, async () => {
    await writeJsonAtomic(profileFile(userId), profile);
  });
}
