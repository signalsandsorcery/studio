/**
 * esbuild bundler for the extension. Bundles src/extension.ts (+ its imports and
 * the SDK) into the single CJS file Live loads (manifest.entry). Mirrors the
 * Ableton create-extension scaffold's build.ts.
 *
 *   tsx build.ts            → dev build (sourcemaps, unminified)
 *   tsx build.ts --production → minified, no sourcemaps
 */
import * as esbuild from "esbuild";
import * as fs from "node:fs";

const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8")) as { entry: string };
const production = process.argv.includes("--production");

await esbuild.build({
  entryPoints: ["src/extension.ts"],
  outfile: manifest.entry,
  bundle: true,
  format: "cjs",
  platform: "node",
  sourcesContent: false,
  logLevel: "info",
  minify: production,
  sourcemap: !production,
});
