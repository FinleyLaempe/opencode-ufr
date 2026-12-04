import { expect, test } from "bun:test"

test("package.json ships the omo extension and keeps opencode's TUI peers required", async () => {
  const pkg = await Bun.file("package.json").json()
  expect(pkg.pi.extensions).toEqual(["./src/pi/index.ts"])
  expect(await Bun.file(pkg.pi.extensions[0]).exists()).toBe(true)
  expect(pkg.keywords).toContain("pi-package")
  // dist/tui.js imports them as externals; marking them optional could leave a fresh opencode install without the TUI part
  expect(pkg.peerDependenciesMeta).toBeUndefined()
  for (const p of ["@opentui/core", "@opentui/solid", "solid-js"]) expect(pkg.peerDependencies[p]).toBeDefined()
})
