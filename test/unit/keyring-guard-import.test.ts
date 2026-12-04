import { expect, test } from "bun:test"
import "../support/daemon-env"

// `bun test` started from a subdirectory does not read the root bunfig.toml preload;
// every test that can reach plugin/extension code imports daemon-env, so it installs the guard too.
test("importing daemon-env installs the in-memory keyring", () => {
  expect((Bun.secrets as any)[Symbol.for("opencode-ufr.test-keyring")]).toBe(true)
})
