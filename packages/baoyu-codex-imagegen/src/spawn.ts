import { spawn } from "node:child_process";
import { writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { GenError, type CodexRunResult } from "./types.ts";
import { parseEventStream } from "./parser.ts";

export interface SpawnInput {
  instruction: string;
  timeoutMs: number;
  refImages?: string[];
  reasoningEffort?: "low" | "medium" | "high" | "ultra" | "inherit";
}

async function buildCodexEnv(): Promise<{ env: NodeJS.ProcessEnv; cleanup?: () => Promise<void> }> {
  // 2026-11-13 piece-180 三连挂死验尸定版：本适配器曾把 service_tier=default/priority/scale
  // 改写成 fast 并拷 config+auth 进极简临时 CODEX_HOME。实测该极简 HOME 会让 codex 起会话
  // 自举时的模型列表刷新子进程挂死（rollout 停在首条 user message 后，无任何模型事件，
  // no_image_gen_tool_use 假等待），且桌面端会把全局 config 反复还原成 default，导致每次
  // 运行都中招。codex-cli 0.168.0 已把 service_tier 当 Option<String>（default=标准路由），
  // 主配置直跑是 2026-09-09 18/18 定版配方。故永久移除自动隔离，env 原样透传。
  // 若未来 codex-cli 再出现 service_tier 枚举拒绝，走升级 CLI，不走隔离。
  return { env: process.env };
}

export async function runCodexExec(input: SpawnInput): Promise<CodexRunResult> {
  const start = Date.now();
  const logDir = await mkdtemp(path.join(tmpdir(), "codex-imggen-"));
  const rawLogPath = path.join(logDir, "stream.jsonl");

  // --skip-git-repo-check: lets the wrapper run from non-git cwds
  //   (e.g. /tmp, or a skill installed under ~/.claude/plugins/...).
  //   Without it, codex refuses with "Not inside a trusted directory".
  const args = [
    "exec",
    "--json",
    "--sandbox",
    "danger-full-access",
    "--skip-git-repo-check",
  ];
  // 2026-11-28 piece-181 实测：全局 ~/.codex/config.toml 常开 model_reasoning_effort="ultra"，
  // 生图外壳只需调用 image_gen，继承 ultra 会空烧 226s / 1.4M input；仅对子进程传 -c low
  // 实测降至 50s / 205K input（4.5x 提速、85% 省 token），画质无损且不碰全局 config 与 service_tier。
  if (input.reasoningEffort && input.reasoningEffort !== "inherit") {
    args.push("-c", `model_reasoning_effort="${input.reasoningEffort}"`);
  }
  for (const img of input.refImages ?? []) {
    args.push("--image", img);
  }
  args.push("-");

  const codexEnv = await buildCodexEnv();
  let timedOut = false;
  // detached: true 让 codex 独立进程组——超时后按组击杀（负 PID），否则 codex 自己
  // spawn 的孙进程（模型刷新 helper 等）握住 stdio 管道，"close" 永不触发，
  // wrapper 会无限挂死在自己的 timeout 之后（2026-11-13 三次实证）。
  const child = spawn("codex", args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: codexEnv.env,
    detached: true,
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  child.stdin.write(input.instruction);
  child.stdin.end();

  const killTree = (signal: NodeJS.Signals) => {
    if (child.pid == null) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    killTree("SIGTERM");
    setTimeout(() => killTree("SIGKILL"), 2000);
  }, input.timeoutMs);

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  clearTimeout(timer);
  await codexEnv.cleanup?.();

  await writeFile(rawLogPath, stdout + (stderr ? `\n--- stderr ---\n${stderr}` : ""));

  if (timedOut) {
    throw new GenError("timeout", `codex exec exceeded ${input.timeoutMs}ms (log: ${rawLogPath})`);
  }
  if (exit.code !== 0) {
    if (stderr.includes("command not found") || stderr.includes("not found: codex")) {
      throw new GenError("codex_not_installed", "codex CLI not installed", false);
    }
    throw new GenError(
      "spawn_failed",
      `codex exec exited ${exit.code} signal=${exit.signal} (log: ${rawLogPath})`,
    );
  }

  const parsed = parseEventStream(stdout);
  return {
    ...parsed,
    rawLogPath,
    durationMs: Date.now() - start,
  };
}
