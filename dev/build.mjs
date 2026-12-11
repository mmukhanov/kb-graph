// Builds dev/demo.html: the plugin UI on the demo data, without Obsidian.
import { build } from "esbuild";
import { readFileSync, writeFileSync } from "fs";
await build({ entryPoints: ["dev/harness.ts"], bundle: true, format: "iife", outfile: "dev/bundle.js", logLevel: "error" });
const css = readFileSync("styles.css", "utf8"), js = readFileSync("dev/bundle.js", "utf8"), data = readFileSync("dev/demo.json", "utf8");
const cfg = readFileSync("example-vault/.obsidian/plugins/kb-graph/data.json", "utf8");
writeFileSync("dev/demo.html", `<!DOCTYPE html><html><head><meta charset="utf-8"><title>KB Graph demo</title><style>html,body{margin:0;height:100%} #app{height:100vh}${css}</style></head><body><div id="app"></div><script>var KB_DATA=${data};var KB_CFG=${cfg};var KB_PINS=["Home","Mobile App","Offline mode"];</script><script>${js}</script></body></html>`);
console.log("dev/demo.html written");
