/**
 * 服务启动时执行一次：把「配置错了要到第一个请求才炸」的问题提前到启动阶段，
 * 例如数据目录指向 .next —— 那种配置下重新构建会清空账号与报告。
 * 校验失败直接退出进程：此时应用无法安全提供服务，交给 systemd 的重启日志暴露问题。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { resolveDataDir } = await import("./lib/data-dir");
  try {
    resolveDataDir();
  } catch (error) {
    console.error("[启动自检失败]", error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
