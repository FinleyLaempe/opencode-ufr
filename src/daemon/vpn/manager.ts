/**
 * The built-in VPN's lifecycle: decides whether UFR is reachable directly,
 * brings a tunnel up when not (SSL-VPN or IPsec, both on the Fortinet gateway),
 * and exposes a Transport the daemon routes its UFR calls through. Nothing here
 * touches the system's routing — the tunnel lives entirely inside this process
 * (userspace TCP stack).
 */

import { type Ipv4, ipv4Parse } from "./ip"
import { TcpStack } from "./stack"
import { startProxy, type ProxyHandle } from "./proxy"
import { authenticate, openTunnel } from "./fortinet"
import { openIpsecTunnel } from "./ipsec"
import type { PppSession } from "./ppp"
import type { Tunnel, TunnelEvents, TunnelInfo } from "./tunnel"
import type { Transport } from "../transport"

export type VpnState = {
  mode: "off" | "connecting" | "up" | "failed"
  detail: string
  since: number
  innerIp?: string
  proxyPort?: number
  reconnectAttempt?: number
}

const DIRECT_CHECK_CACHE_MS = 60_000
const ESTABLISH_TIMEOUT_MS = 30_000
const LOGIN_TIMEOUT_MS = 15_000
const RECONNECT_BASE_MS = 5_000
const RECONNECT_MAX_MS = 10 * 60_000

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>
type Credentials = { user: string; pass: string }
type Protocol = "ssl" | "ipsec"
const LABEL: Record<Protocol, string> = { ssl: "SSL-VPN", ipsec: "IPsec" }

export class VpnManager {
  private state: VpnState
  private tunnel: Tunnel | null = null
  private stack: TcpStack | null = null
  private proxy: ProxyHandle | null = null
  private connecting: Promise<"direct" | "vpn" | "failed"> | null = null
  private directCheckedAt = 0
  private directOk = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private stopped = false
  /** "auto" tries the protocol that worked last first. */
  private lastProtocol: Protocol | null = null
  /** Fails the attempt that is waiting for its tunnel. */
  private abortAttempt: ((e: Error) => void) | null = null

  constructor(
    private readonly o: {
      gateway: string // https://fortivpn.uni-freiburg.de
      upstreamHost: string // openwebui.uni-freiburg.de
      baseUrl: string // https://openwebui.uni-freiburg.de/api — for the direct check
      credentials: Credentials | null
      /** Which tunnel to use; "auto" tries SSL-VPN, then IPsec. */
      protocol: "auto" | Protocol
      /** IPsec pre-shared key (the RZ publishes it; not a secret). */
      psk: string
      /** "always" skips the direct check: every UFR call goes through the tunnel. */
      mode?: "auto" | "always"
      log: (msg: string) => void
      /** Outgoing direct-leg fetch (injectable for tests). */
      fetch?: FetchFn
      /** The IPsec gateway's ports instead of 500/4500 (injectable for tests). */
      ipsecPorts?: { ike: number; natt: number }
      /** Deadline for the gateway login (default 15 s). */
      loginTimeoutMs?: number
    },
    private readonly now: () => number = Date.now,
  ) {
    this.state = { mode: "off", detail: "not checked", since: now() }
  }

  get status(): VpnState {
    return { ...this.state }
  }

  /** UFR transport: through the tunnel when it is up, direct otherwise. */
  transport(): Transport {
    const f = this.o.fetch ?? fetch
    return {
      name: "vpn",
      fetch: async (url, init) => {
        const path = await untilAborted(this.ensurePath(), init?.signal)
        if (path === "vpn") {
          const proxy = this.proxy
          // ensurePath answered "vpn" but teardown nulled the proxy meanwhile:
          // fail fast instead of silently falling through to a direct fetch
          if (!proxy) throw new Error("the vpn tunnel went down while the request was starting — retry")
          return await fetch(url, { ...init, proxy: `http://127.0.0.1:${proxy.port}` } as RequestInit)
        }
        const res = await f(url, init)
        // UFR's HTML (the VPN page, a proxy error) on the "direct" path may mean the route
        // changed since the last check: forget the cached verdict so the next call re-probes
        // and can fall back to the tunnel instead of repeating the VPN page for up to a minute.
        if ((res.headers.get("content-type") ?? "").includes("text/html")) {
          this.directOk = false
          this.directCheckedAt = 0
        }
        return res
      },
    }
  }

  /**
   * Make sure a working path to UFR exists. Cached direct checks avoid
   * hammering UFR with probes; the tunnel reconnects with backoff when it dies.
   */
  async ensurePath(): Promise<"direct" | "vpn" | "failed"> {
    if (this.stopped) return "failed"
    if (this.state.mode === "up" && this.proxy) return "vpn"
    const cacheFresh = this.now() - this.directCheckedAt < DIRECT_CHECK_CACHE_MS
    if (this.o.mode !== "always" && cacheFresh && this.directOk && this.state.mode !== "connecting") return "direct"
    if (this.connecting) return await this.connecting
    this.connecting = this.connect()
    try {
      return await this.connecting
    } finally {
      this.connecting = null
    }
  }

  private async connect(): Promise<"direct" | "vpn" | "failed"> {
    // 1. is UFR reachable directly? ("always" skips this: tunnel unconditionally)
    if (this.o.mode !== "always") {
      const direct = await this.checkDirect()
      if (direct === "direct") {
        this.setState("off", "UFR reachable directly — tunnel not needed")
        return "direct"
      }
    }
    // 2. tunnel needed — do we have a login?
    if (!this.o.credentials) {
      this.setState("failed", "off campus and no uni login stored — add the uni login in opencode's /connect (Uni Freiburg)")
      return "failed"
    }
    // 3. bring the tunnel up
    try {
      await this.open()
      return "vpn"
    } catch (e) {
      if (this.stopped) return "failed" // shutting down: don't overwrite the stopped state
      const msg = (e as Error).message
      this.setState("failed", msg)
      this.scheduleReconnect(msg)
      return "failed"
    }
  }

  private async checkDirect(): Promise<"direct" | "tunnel-needed"> {
    try {
      const res = await (this.o.fetch ?? fetch)(`${this.o.baseUrl}/models`, {
        headers: { "User-Agent": "opencode-ufr" },
        signal: AbortSignal.timeout(6_000),
        redirect: "manual",
        keepalive: false, // measure the current route, not a socket pooled before it changed
      })
      const type = res.headers.get("content-type") ?? ""
      this.directCheckedAt = this.now()
      if (type.includes("application/json")) {
        this.directOk = true
        return "direct"
      }
      // HTML or anything unexpected: the tunnel is the only path left
      this.directOk = false
      return "tunnel-needed"
    } catch {
      this.directCheckedAt = this.now()
      this.directOk = false
      return "tunnel-needed" // unreachable: try the tunnel before giving up
    }
  }

  private async open(): Promise<void> {
    const order: Protocol[] =
      this.o.protocol !== "auto" ? [this.o.protocol] : this.lastProtocol === "ipsec" ? ["ipsec", "ssl"] : ["ssl", "ipsec"]
    const errors: string[] = []
    for (const protocol of order) {
      try {
        await this.openWith(protocol)
        this.lastProtocol = protocol
        return
      } catch (e) {
        if (this.stopped) throw e
        const msg = (e as Error).message
        errors.push(order.length > 1 ? `${LABEL[protocol]}: ${msg}` : msg)
      }
    }
    throw new Error(errors.join("; "))
  }

  /** One attempt over one protocol: bring the tunnel up, then put the TCP stack and the proxy on it. */
  private async openWith(protocol: Protocol): Promise<void> {
    const creds = this.o.credentials!
    const established = Promise.withResolvers<void>()
    // stop() or onDead can reject it while the backend is still connecting: not an unhandled rejection
    established.promise.catch(() => {})
    let link: { info: TunnelInfo; local: Ipv4 } | null = null
    let stack: TcpStack | null = null // set once the attempt succeeded
    let over: string | null = null // why the attempt failed or its tunnel died; later events are ignored

    const up = () => {
      const { innerIp } = link!.info
      this.reconnectAttempt = 0
      this.setState("up", `tunnel up over ${LABEL[protocol]} (inner ip ${innerIp})`, innerIp, this.proxy?.port)
    }
    const events: TunnelEvents = {
      onEstablished: (info) => {
        if (over !== null || this.stopped) return
        // both backends validate innerIp; this is a non-throwing assertion so a
        // malformed value can never surface as a "tunnel framing error"
        let local: Ipv4
        try {
          local = ipv4Parse(info.innerIp)
        } catch {
          this.o.log(`tunnel established with an invalid inner ip ("${info.innerIp}") — ignored`)
          return
        }
        link = { info, local }
        if (!stack) return established.resolve()
        stack.setLocal(local)
        up()
      },
      onDead: (reason) => {
        if (over !== null || this.stopped) return
        over = reason
        // before it is up only this attempt fails ("auto" goes on to the next protocol)
        if (!stack) return established.reject(new Error(reason))
        // IPsec can report death with its sockets still open (lifetime expiry); a dead SSL tunnel ignores this
        void this.tunnel?.close()
        this.teardown()
        this.setState("failed", `tunnel died: ${reason}`)
        this.scheduleReconnect(reason)
      },
      onIp: (datagram) => stack?.receive(datagram),
    }

    this.abortAttempt = established.reject
    const tunnel = await (protocol === "ssl" ? this.openSsl(creds, events) : this.openIpsec(creds, events))
    if (this.stopped) {
      // stop() ran while the connect was in flight and never saw this tunnel
      await tunnel.close()
      throw new Error("stopped")
    }
    this.tunnel = tunnel
    const deadline = setTimeout(() => established.reject(new Error("the tunnel did not come up within 30 s")), ESTABLISH_TIMEOUT_MS)
    try {
      await established.promise
      // fresh per attempt: the DNS answer can change with the route
      const remoteIp = await resolveIp(this.o.upstreamHost)
      if (this.stopped) throw new Error("stopped")
      if (over !== null) throw new Error(over)
      const { info, local } = link!
      stack = new TcpStack({ local, sink: (pkt) => tunnel.sendIp(pkt), opts: { mss: Math.min(info.mru - 40, 1360) } }, this.o.log)
      this.stack = stack
      this.proxy = startProxy({ stack, remoteIp, log: this.o.log })
      this.o.log(`proxy listening on 127.0.0.1:${this.proxy.port}`)
      up()
    } catch (e) {
      over = (e as Error).message
      // stop() takes this.tunnel and closes it itself
      if (this.tunnel === tunnel) {
        this.tunnel = null
        await tunnel.close()
      }
      throw e
    } finally {
      clearTimeout(deadline)
    }
  }

  private async openSsl(creds: Credentials, events: TunnelEvents): Promise<Tunnel> {
    this.setState("connecting", "logging in to the uni VPN")
    const loginMs = this.o.loginTimeoutMs ?? LOGIN_TIMEOUT_MS
    const signal = AbortSignal.timeout(loginMs)
    const { cookie } = await authenticate({
      gateway: this.o.gateway,
      user: creds.user,
      pass: creds.pass,
      log: this.o.log,
      signal,
    }).catch((e) => {
      throw signal.aborted ? new Error(`the uni VPN gateway did not answer within ${Math.ceil(loginMs / 1000)} s`) : e
    })

    this.setState("connecting", "negotiating PPP")
    let session: PppSession | null = null
    const handle = await openTunnel({
      gateway: this.o.gateway,
      cookie,
      log: this.o.log,
      onPpp: (ppp) => {
        session = ppp
      },
      ...events,
    })
    return { sendIp: (datagram) => session?.sendIp(datagram), close: () => handle.close() }
  }

  private openIpsec(creds: Credentials, events: TunnelEvents): Promise<Tunnel> {
    this.setState("connecting", "negotiating IPsec")
    return openIpsecTunnel({
      ...events,
      host: new URL(this.o.gateway).hostname,
      psk: this.o.psk,
      user: creds.user,
      pass: creds.pass,
      log: this.o.log,
      ports: this.o.ipsecPorts,
    })
  }

  private teardown(): void {
    this.tunnel = null
    this.stack?.closeAll()
    this.stack = null
    this.proxy?.stop()
    this.proxy = null
  }

  private scheduleReconnect(reason: string): void {
    if (this.reconnectTimer || this.stopped) return
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempt, RECONNECT_MAX_MS)
    this.reconnectAttempt++
    this.o.log(`vpn reconnect in ${Math.round(delay / 1000)} s (${reason})`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.stopped) return
      void this.ensurePath()
    }, delay)
  }

  private setState(mode: VpnState["mode"], detail: string, innerIp?: string, proxyPort?: number): void {
    // an attempt still running after stop() must not overwrite "stopped"
    if (this.stopped && mode !== "off") return
    this.state = {
      mode,
      detail,
      since: this.state.mode === mode ? this.state.since : this.now(),
      innerIp: innerIp ?? this.state.innerIp,
      proxyPort: proxyPort ?? this.state.proxyPort,
      reconnectAttempt: this.reconnectAttempt || undefined,
    }
  }

  /** Shut everything down (daemon idle shutdown). */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    this.abortAttempt?.(new Error("stopped"))
    const t = this.tunnel
    this.teardown()
    if (t) await t.close()
    this.setState("off", "stopped")
  }
}

/** Waits for a shared attempt, but lets one caller give up on it (the attempt keeps running for the others). */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return p
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

const RESOLVE_TIMEOUT_MS = 10_000

/** Resolve the upstream host to an IPv4, with a deadline (a hung resolver must not stall the connect forever). */
async function resolveIp(host: string, timeoutMs = RESOLVE_TIMEOUT_MS): Promise<Ipv4> {
  const { lookup } = await import("node:dns/promises")
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const res = await Promise.race([
      lookup(host, { family: 4 }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`DNS lookup for ${host} did not answer within ${Math.ceil(timeoutMs / 1000)} s`)), timeoutMs)
        timer.unref?.()
      }),
    ])
    return ipv4Parse(res.address)
  } finally {
    if (timer) clearTimeout(timer)
  }
}
