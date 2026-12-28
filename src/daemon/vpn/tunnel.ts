/** What a VPN backend tells the manager; both backends (SSL-VPN, IPsec) speak this. */
export type TunnelInfo = { innerIp: string; dns: string[]; mru: number } // PppConfig is structurally the same
export type TunnelEvents = {
  onEstablished: (cfg: TunnelInfo) => void
  /** The tunnel failed or died. Fires at most once, never after close(). */
  onDead: (reason: string) => void
  onIp: (datagram: Uint8Array) => void
}
export type Tunnel = { sendIp(datagram: Uint8Array): void; close(): Promise<void> }
