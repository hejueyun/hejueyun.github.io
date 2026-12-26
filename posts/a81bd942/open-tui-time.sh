#!/usr/bin/env bash
# 让 pi 界面（pi-open-tui）的工具用时自动进位：4.2s、5m 49s、12h 5m。
# 插件更新会盖掉这个改动，更新后再跑一次；重复跑没关系。跑完要重开 pi。
exec node - "$HOME/.pi/agent/npm/node_modules/pi-open-tui/extensions/open-tui" <<'JS'
const fs = require("fs"), dir = process.argv[2];
const body = "if (ms < 1000) return `${Math.round(ms)}ms`;\n\tif (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;\n\tconst minutes = Math.floor(ms / 60_000);\n\treturn minutes < 60 ? `${minutes}m ${Math.floor(ms / 1000) % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;";
const edits = [
  ["tool-view.ts", "return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;", body],
  ["tool-group-model.ts", "return `${Math.floor(ms / 60_000)}m ${Math.floor(ms / 1000) % 60}s`;", "const minutes = Math.floor(ms / 60_000);\n\treturn minutes < 60 ? `${minutes}m ${Math.floor(ms / 1000) % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;"],
];
for (const [name, from, to] of edits) {
  const file = `${dir}/${name}`, text = fs.readFileSync(file, "utf8");
  if (text.includes(to)) console.log(`${name}：已经改过`);
  else if (text.split(from).length === 2) { fs.writeFileSync(file, text.replace(from, () => to)); console.log(`${name}：改好了`); }
  else { console.log(`${name}：没找到要改的地方，新版插件可能变了，没有动它`); process.exitCode = 1; }
}
JS
