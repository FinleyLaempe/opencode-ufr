import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { validateModelsFile } from "../../src/shared/models-file"

const file = validateModelsFile(JSON.parse(await Bun.file(join(import.meta.dir, "..", "..", "models.json")).text()))

describe("the committed models.json", () => {
  test("is valid", () => {
    expect(file.schema).toBe(1)
  })

  test("every fallback target has an entry", () => {
    for (const id of file.fallbacks.free_escape_order) expect(file.models[id]).toBeDefined()
  })

  test("the priced local models carry the portal price, the ufr groups their backend's", () => {
    for (const id of ["glm-5.3-flash-llmlb", "ufr/reasoning-complex"]) {
      expect(file.models[id]?.price).toMatchObject({ input: 0.05, output: 0.05 })
    }
    for (const id of ["deepseek-v4.1-flash-llmlb", "ufr/coding-complex"]) {
      expect(file.models[id]?.price).toMatchObject({ input: 0.1, output: 0.1 })
    }
  })
})
