import { expect, test } from "bun:test"

test("package.json ships the omo extension and keeps opencode's TUI peers optional", async () => {
  const pkg = await Bun.file("package.json").json()
  expect(pkg.pi.extensions).toEqual(["./src/pi/index.ts"])
  expect(await Bun.file(pkg.pi.extensions[0]).exists()).toBe(true)
  expect(pkg.keywords).toContain("pi-package")
  for (const p of ["@opentui/core", "@opentui/solid", "solid-js"]) expect(pkg.peerDependenciesMeta[p].optional).toBe(true)
})
