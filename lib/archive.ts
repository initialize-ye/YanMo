import { maxScoreFor, MAX_REPORTS } from "./constants";
import { parseReport } from "./server/report";
import type { GradeResult, UserProfile } from "./types";

export function isArchiveProfile(value: unknown): value is UserProfile {
  if (!value || typeof value !== "object") return false;
  const { exam, level, targetScore, examDate } = value as UserProfile;
  return (exam === "english1" || exam === "english2") &&
    ["foundation", "steady", "advanced"].includes(level) &&
    Number.isFinite(targetScore) && targetScore >= 0 && targetScore <= maxScoreFor(exam, "essay") &&
    Number.isInteger(targetScore * 2) && typeof examDate === "string" && examDate.length <= 20;
}

export interface Archive {
  archiveVersion: 1;
  exportedAt: string;
  reportCount: number;
  profile: UserProfile;
  reports: GradeResult[];
}

export function validateArchive(value: unknown): Archive {
  const data = value as Partial<Archive> | null;
  if (data?.archiveVersion !== 1) throw new Error("备份版本无效，请刷新或更新研墨后重试。");
  const { reports, reportCount, profile } = data;
  if (!isArchiveProfile(profile) || !Array.isArray(reports) || reports.length > MAX_REPORTS ||
      reportCount !== reports.length || reports.some(item => !parseReport(item)) ||
      new Set(reports.map(item => item.id)).size !== reportCount) {
    throw new Error("备份不完整或报告重复，请重新导出。");
  }
  return data as Archive;
}
