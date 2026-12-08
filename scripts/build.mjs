import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { build } from "esbuild"

await build({
  entryPoints: ["src/index.ts"], outfile: "server.mjs", bundle: true,
  format: "esm", platform: "node", target: "es2022", packages: "external",
})
await copyFile("dist/gui-experimental.cjs", "gui-experimental.cjs")
// A distinct package directory bypasses the desktop loader's cached source entry.
await mkdir("runtime", { recursive: true })
const { version } = JSON.parse(await readFile("package.json", "utf8"))
await writeFile("runtime/package.json", JSON.stringify({
  name: "request-metrics", version, private: true, type: "module",
  exports: { ".": "./server.mjs", "./gui-experimental": "./gui-experimental.cjs" },
}, null, 2) + "\n")
await copyFile("server.mjs", "runtime/server.mjs")
await copyFile("gui-experimental.cjs", "runtime/gui-experimental.cjs")
