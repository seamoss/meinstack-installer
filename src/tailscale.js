// The few Tailscale settings a workstation needs. The token is used during setup and never saved.
export class Tailscale {
  constructor(token, fetcher = fetch) { this.token = token; this.fetch = fetcher; }

  async call(method, path, body) {
    const r = await this.fetch("https://api.tailscale.com/api/v2" + path, {
      method, signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const text = await r.text();
    if (r.ok) return text ? JSON.parse(text) : {};
    if (r.status === 401) throw new Error("Tailscale did not accept that token. It may have expired; make a new one.");
    if (r.status === 403) throw new Error("That Tailscale account may not change its network's settings. Use an owner or admin's token.");
    let why = text; try { why = JSON.parse(text).message; } catch { /* not JSON */ }
    throw new Error(`Tailscale: ${String(why).slice(0, 200)}`);
  }

  /** Read-only. What `prepare` would have to turn on. */
  async check() {
    const [settings, dns] = await Promise.all([this.call("GET", "/tailnet/-/settings"), this.call("GET", "/tailnet/-/dns/preferences")]);
    return { needs: [...(dns.magicDNS ? [] : ["MagicDNS"]), ...(settings.httpsEnabled ? [] : ["HTTPS certificates"])] };
  }

  async prepare() {
    const { needs } = await this.check();
    if (needs.includes("MagicDNS")) await this.call("POST", "/tailnet/-/dns/preferences", { magicDNS: true });
    if (needs.includes("HTTPS certificates")) await this.call("PATCH", "/tailnet/-/settings", { httpsEnabled: true });
  }

  /** One machine, once, within the hour. */
  async joinKey() {
    const made = await this.call("POST", "/tailnet/-/keys", {
      description: "MeinStack setup", expirySeconds: 3600,
      capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true } } },
    });
    return made.key;
  }

  /** Otherwise the machine drops off the network after about six months. */
  keepForever(node) { return this.call("POST", `/device/${encodeURIComponent(node)}/key`, { keyExpiryDisabled: true }); }
}
