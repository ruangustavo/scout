const importMetaEnv = "...import.meta?.env"

const result = await Bun.build({
  entrypoints: ["./src/cli.ts"],
  outdir: "./dist",
  target: "bun",
  format: "cjs",
  bytecode: true,
  plugins: [{
    name: "drop-import-meta-env",
    setup(build) {
      build.onLoad({ filter: /effect\/dist\/ConfigProvider\.js$/ }, async ({ path }) => {
        const source = await Bun.file(path).text()

        if (!source.includes(importMetaEnv)) throw new Error(`${path} no longer spreads ${importMetaEnv}; revisit build.ts`)

        return { contents: source.replace(importMetaEnv, ""), loader: "js" }
      })
    }
  }]
})

if (!result.success) {
  console.error(...result.logs)
  process.exit(1)
}
