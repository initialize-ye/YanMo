/**
 * 数据目录解析与校验。
 * 纯字符串逻辑、不依赖 node 模块：存储层与启动自检（instrumentation.ts）共用同一份规则。
 */
export function resolveDataDir(): string {
  const dir = process.env.YANMO_DATA_DIR || `${process.cwd()}/data`;
  // 数据落在构建产物里会在下次 build 时被整目录清空，宁可启动失败也不要静默丢账号。
  if (/(^|[\\/])\.next([\\/]|$)/.test(dir)) {
    throw new Error(
      `YANMO_DATA_DIR 不能指向 .next 内部（当前为 ${dir}），重新构建会清空账号与报告。`
    );
  }
  return dir;
}
