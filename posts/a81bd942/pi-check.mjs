#!/usr/bin/env node
// Turns any checker command into a pi hook: exit code 0 lets pi finish, anything else sends it back to fix.
//   node pi-check.mjs add NAME 'COMMAND'   run in the project folder: register the check for this project, run before pi finishes
//   node pi-check.mjs add NAME 'COMMAND' --before 'REGEX'   run it instead before every command that matches (compile, commit, ...)
//   node pi-check.mjs run 'COMMAND'        called by the hook (@dianel/pi-hooks-rules, agent_before_settle)
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const CHECK_LIMIT_MS = 110_000; // the plugin stops a hook after 120 s
const SCAN_LIMIT_MS = 4_000;
const OUTPUT_CHARS = 4_000;
const USAGE = "用法：node pi-check.mjs add 名字 '检查命令' [--before '命令的正则']";
const SKIP_DIRS = new Set([".git", ".pi", "node_modules", ".venv", "venv", "__pycache__"]);

const fail = (text) => {
  console.error(text);
  process.exit(1);
};

function add(name, command, before) {
  if (!name || !command) fail(USAGE);
  if (before !== undefined) {
    try {
      if (!before || new RegExp(before).test("")) throw new Error("不能是空的，也不能什么都匹配");
    } catch (error) {
      fail(`--before 后面的正则不能用：${error.message}`);
    }
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) fail(`名字只能用英文字母、数字、点、横线、下划线：${name}`);
  const cwd = process.cwd();
  if (cwd === homedir()) fail("请在项目文件夹里运行，不要在家目录运行。");
  const file = join(cwd, ".pi", "hooks-rules.json");
  let config = { version: 1, hooks: [] };
  if (existsSync(file)) {
    try {
      config = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      fail(`${file} 不是正确的 JSON，没有改动它：${error.message}`);
    }
    if (config.version !== 1 || !Array.isArray(config.hooks)) fail(`${file} 的格式不对，没有改动它。`);
  }
  config.hooks = config.hooks.filter((hook) => hook.id !== name);
  config.hooks.push({
    id: name,
    ...(before ? { event: "tool_call", tools: ["bash", "bg_run"] } : { event: "agent_before_settle" }),
    command: "${node}",
    args: ["${agentDir}/pi-check.mjs", "run", command, ...(before ? ["--before", before] : [])],
    timeoutMs: 120_000,
    enabled: true,
  });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(config, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
  // pi only asks "trust this project?" (needed for project hooks) when it finds one of its own config files.
  const settings = join(cwd, ".pi", "settings.json");
  if (!existsSync(settings)) writeFileSync(settings, "{}\n");
  // pi-review stops looking for guidelines at the first folder with .pi, so link the global ones here.
  const guidelines = join(homedir(), "REVIEW_GUIDELINES.md");
  if (existsSync(guidelines) && !existsSync(join(cwd, "REVIEW_GUIDELINES.md"))) {
    symlinkSync(guidelines, join(cwd, "REVIEW_GUIDELINES.md"));
    const git = spawnSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd, encoding: "utf8" });
    if (git.status === 0) {
      const exclude = resolve(cwd, git.stdout.trim());
      mkdirSync(dirname(exclude), { recursive: true });
      appendFileSync(exclude, "\nREVIEW_GUIDELINES.md\n");
    }
  }
  // pi decides on trust when it starts: before that, /hooks reload says "Reloaded" and still leaves this project's hooks out.
  const how = trusted(cwd)
    ? "让用户在 pi 里输入 /hooks reload（第一下回车是选中补全，再按一下才执行）。"
    : "这个文件夹还没有被 pi 信任，/hooks reload 没有用（它会显示成功，但不加载）。让用户退出 pi，在同一个文件夹运行 pi -c 接着聊，弹出询问时选 Trust。";
  console.log(`已给这个项目加上检查 ${name}：${command}\n${before ? `运行匹配 ${before} 的命令之前` : "每次改了文件、收工之前"}会先跑它，不通过就不放行。\n还没有生效。${how}\n生效后，界面最下面 hooks: 后面的第一个数字会变大。`);
}

function trusted(folder) {
  const file = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "trust.json");
  if (!existsSync(file)) return false;
  const saved = JSON.parse(readFileSync(file, "utf8"));
  for (let at = folder; ; at = dirname(at)) {
    if (at in saved) return saved[at] === true;
    if (at === dirname(at)) return false;
  }
}

// When the user's current request started: messages sent while the model was still working belong to the same request.
function requestStart(transcript) {
  let start;
  let working = false;
  for (const line of readFileSync(transcript, "utf8").split("\n")) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const role = entry.message?.role;
    if (role === "user") {
      if (!working) start = Date.parse(entry.timestamp);
      working = true;
    } else if (role === "assistant" && ["stop", "length"].includes(entry.message.stopReason)) {
      working = false;
    }
  }
  return start;
}

// A background subagent (@tintinweb/pi-subagents) that has not reported back: its last record says so, unless a notice about it came later.
function subagentRunning(transcript) {
  const running = new Set();
  for (const line of readFileSync(transcript, "utf8").split("\n")) {
    if (!line.includes("subagent")) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "custom" && entry.customType === "subagents:record") {
      if (entry.data?.background && ["queued", "running"].includes(entry.data.status)) running.add(entry.data.id);
      else running.delete(entry.data?.id);
    } else if (entry.type === "custom_message" && entry.customType === "subagent-notification") {
      for (const id of running) if (JSON.stringify(entry.content).includes(id)) running.delete(id);
    }
  }
  return running.size > 0;
}

function changedSince(root, time) {
  const deadline = Date.now() + SCAN_LIMIT_MS;
  const folders = [root];
  while (folders.length) {
    if (Date.now() > deadline) return true;
    const folder = folders.pop();
    try {
      // A folder's own time changes when something in it is created, renamed or deleted.
      if (folder !== root && statSync(folder).mtimeMs >= time) return true;
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) folders.push(path);
        } else if (entry.isFile() && statSync(path).mtimeMs >= time) return true;
      }
    } catch {
      // vanished or unreadable: ignore
    }
  }
  return statSync(root).mtimeMs >= time;
}

async function run(command, before) {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const payload = JSON.parse(input || "{}");
  const cwd = payload.cwd ?? process.cwd();
  if (before) {
    // rtk has put "rtk " in front of commands by now: "^git commit" has to match "rtk git commit" too.
    const line = payload.tool_input?.command ?? "";
    if (![line, line.replace(/(^|[\s;&|(])rtk\s+(?:proxy\s+)?(?=[^\s-])/g, "$1")].some((text) => new RegExp(before).test(text))) return;
  } else if (payload.transcript_path && existsSync(payload.transcript_path)) {
    if (subagentRunning(payload.transcript_path)) return; // half-done work; it runs this check itself, and its end wakes the main chat
    const start = requestStart(payload.transcript_path);
    if (start && !changedSince(cwd, start)) return;
  }
  const child = spawn("bash", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const collect = (chunk) => (output = (output + chunk).slice(-OUTPUT_CHARS));
  child.stdout.setEncoding("utf8").on("data", collect);
  child.stderr.setEncoding("utf8").on("data", collect);
  let timedOut = false;
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, CHECK_LIMIT_MS);
  process.on("SIGTERM", () => {
    stop();
    process.exit(1);
  });
  const code = await new Promise((done) => child.on("error", () => done(127)).on("close", done));
  clearTimeout(timer);
  if (code === 0) return;
  // The check itself is broken: tell the user, do not send the model off to "fix" its work.
  if (timedOut) fail(`检查超过 ${CHECK_LIMIT_MS / 1000} 秒，没有跑完：${command}`);
  if (code === 126 || code === 127) fail(`检查命令无法运行：${command}\n${output}`);
  console.log(
    JSON.stringify({
      decision: "block",
      reason: `检查没有通过，${before ? "这条命令没有执行" : "还不能收工"}。\n命令：${command}\n输出（末尾）：\n${output.trim() || "（没有输出）"}\n\n请按输出修好你的改动${before ? "，再重新运行这条命令" : ""}。不要修改检查脚本，也不要删掉或绕过检查；认为检查本身有错，就告诉用户。`,
    }),
  );
}

const [mode, name, ...rest] = process.argv.slice(2);
if (mode === "add" && (rest.length === 1 || (rest.length === 3 && rest[1] === "--before"))) add(name, rest[0], rest[2]);
else if (mode === "run") await run(name, rest[0] === "--before" ? rest[1] : undefined);
else fail(USAGE);
