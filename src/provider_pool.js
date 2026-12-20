/**
 * Lazy pool of provider managers keyed by (provider, account).
 *
 * - Default accounts of gemini / chatgpt / aistudio are created eagerly (managers are
 *   cheap: windows are still lazy-loaded), preserving the old single-account behaviour.
 * - Extra accounts are only instantiated on first use (0 MB RAM until called).
 */

const { session } = require("electron");
const { DEFAULT_ACCOUNT } = require("./account_registry");

class ProviderPool {
  /**
   * @param {import('./account_registry').AccountRegistry} registry
   * @param {Record<string, (ctx: {account: string, partition: string, isMain: boolean}) => any>} factories
   */
  constructor(registry, factories) {
    this.registry = registry;
    this.factories = factories;
    this.instances = new Map(); // key "provider@account" -> manager
  }

  static key(provider, account) {
    return `${provider}@${account}`;
  }

  providerNames() {
    return Object.keys(this.factories);
  }

  /** Get (or lazily create) the manager for provider + account ("" = provider's default account). */
  get(provider, account = "") {
    if (!this.factories[provider]) throw new Error(`Unknown provider: ${provider}`);
    const acc = this.registry.resolve(provider, account);
    const k = ProviderPool.key(provider, acc.name);
    let mgr = this.instances.get(k);
    if (!mgr) {
      mgr = this.factories[provider]({ account: acc.name, partition: acc.partition, isMain: acc.name === DEFAULT_ACCOUNT });
      mgr.accountName = acc.name;
      mgr.providerName = provider;
      this.instances.set(k, mgr);
    }
    return mgr;
  }

  peek(provider, account) {
    return this.instances.get(ProviderPool.key(provider, account)) || null;
  }

  /** All live instances: [{ provider, account, key, mgr }] */
  list() {
    return [...this.instances.entries()].map(([key, mgr]) => {
      const [provider, account] = key.split("@");
      return { provider, account, key, mgr };
    });
  }

  /** Human key for status output: "gemini" for the default account, "gemini@work" otherwise. */
  displayKey(provider, account) {
    try {
      return account === this.registry.defaultName(provider) ? provider : `${provider}@${account}`;
    } catch {
      return `${provider}@${account}`;
    }
  }

  async disposeInstance(provider, account) {
    const k = ProviderPool.key(provider, account);
    const mgr = this.instances.get(k);
    if (!mgr) return false;
    this.instances.delete(k);
    try {
      await mgr.disposeAll();
    } catch {}
    if (mgr._maintenanceTimer) {
      try {
        clearInterval(mgr._maintenanceTimer);
      } catch {}
    }
    return true;
  }

  /** Dispose every manager that uses this partition (e.g. gemini + aistudio of a Google account). */
  async disposeFamilyAccount(family, account) {
    const disposed = [];
    for (const { provider, account: a } of this.list()) {
      if (a !== account) continue;
      try {
        if (this.registry.resolve(provider, a).family !== family) continue;
      } catch {
        // Account already removed from registry: fall through by provider->family map
      }
      if (await this.disposeInstance(provider, a)) disposed.push(provider);
    }
    return disposed;
  }

  async clearPartitionData(partition) {
    const ses = session.fromPartition(partition);
    await ses.clearStorageData().catch(() => {});
    await ses.clearCache().catch(() => {});
    return true;
  }

  async disposeAll() {
    for (const { mgr } of this.list()) {
      try {
        await mgr.disposeAll();
      } catch {}
    }
  }

  forEach(fn) {
    for (const item of this.list()) fn(item.mgr, item);
  }
}

module.exports = { ProviderPool };
