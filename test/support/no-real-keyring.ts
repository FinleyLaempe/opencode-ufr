/**
 * Preloaded for every `bun test` run (bunfig.toml): replaces Bun.secrets with an
 * in-memory store, so no test can read, write or delete the developer's real
 * UFR keys — code that builds a KeyringStore without an injected backend
 * (plugin.setup, the omo extension) would otherwise hit the OS keyring.
 */

export const TEST_KEYRING = Symbol.for("opencode-ufr.test-keyring")

const store = new Map<string, string>()
const id = (o: { service: string; name: string }) => `${o.service}\u0000${o.name}`

;(Bun as { secrets: unknown }).secrets = {
  [TEST_KEYRING]: true,
  async get(o: { service: string; name: string }) {
    return store.get(id(o)) ?? null
  },
  async set(o: { service: string; name: string; value: string }) {
    store.set(id(o), o.value)
  },
  async delete(o: { service: string; name: string }) {
    return store.delete(id(o))
  },
}
