import { build, context } from "esbuild";
const opts = { entryPoints: ["src/main.ts"], bundle: true, format: "cjs", platform: "browser", target: "es2020", external: ["obsidian"], outfile: "main.js", logLevel: "info" };
if (process.argv.includes("--watch")) await (await context(opts)).watch();
else await build(opts);
