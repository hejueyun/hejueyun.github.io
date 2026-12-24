#!/usr/bin/env node
// Turns any checker command into a pi hook: exit code 0 lets pi finish, anything else sends it back to fix.
//   node pi-check.mjs add NAME 'COMMAND'   run in the project folder: register the check for this project
//   node pi-check.mjs run 'COMMAND'        called by the hook (@dianel/pi-hooks-rules, agent_before_settle)
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const CHECK_LIMIT_MS = 110_000; // the plugin stops a hook after 120 s
const SCAN_LIMIT_MS = 4_000;
const OUTPUT_CHARS = 4_000;
const SKIP_DIRS = new Set([".git", ".pi", "node_modules", ".venv", "venv", "__pycache__"]);

const fail = (text) => {
  console.error(text);
  process.exit(1);
};

function add(name, command) {
  if (!name || !command) fail("用法：node pi-check.mjs add 名字 '检查命令'");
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
    event: "agent_before_settle",
    command: "${node}",
    args: ["${agentDir}/pi-check.mjs", "run", command],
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
  console.log(`已给这个项目加上检查 ${name}：${command}\n请用户在 pi 里输入 /hooks reload 生效。`);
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

async function run(command) {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const payload = JSON.parse(input || "{}");
  const cwd = payload.cwd ?? process.cwd();
  if (payload.transcript_path && existsSync(payload.transcript_path)) {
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
      reason: `检查没有通过，还不能收工。\n命令：${command}\n输出（末尾）：\n${output.trim() || "（没有输出）"}\n\n请按输出修好你的改动。不要修改检查脚本，也不要删掉或绕过检查；认为检查本身有错，就告诉用户。`,
    }),
  );
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "add") add(rest[0], rest[1]);
else if (mode === "run") await run(rest[0]);
else fail("用法：node pi-check.mjs add 名字 '检查命令'");
