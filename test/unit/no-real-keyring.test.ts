import { expect, test } from "bun:test"
import { KeyringStore } from "../../src/shared/secrets"
const TEST_KEYRING = Symbol.for("opencode-ufr.test-keyring")

// Code under test that builds a KeyringStore without an injected backend (the plugin
// entry point, the omo extension) must land in an in-memory keyring during `bun test`:
// a test once wiped the developer's real UFR keys through plugin.setup().
test("a KeyringStore built during the test run never reaches the OS keyring", async () => {
  expect((Bun.secrets as any)[TEST_KEYRING]).toBe(true)
  const s = new KeyringStore()
  await s.set("guard-probe", "value")
  expect(await s.get("guard-probe")).toBe("value")
  expect(await s.delete("guard-probe")).toBe(true)
})
