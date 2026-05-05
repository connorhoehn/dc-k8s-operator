import { ConfigManager } from '../../cluster/config/ConfigManager';

export interface ConfigEntry {
  key: string;
  value: unknown;
}

export interface ConfigSnapshot {
  entries: ConfigEntry[];
  keys: string[];
  timestamp: number;
}

export class ConfigController {
  private configManager: ConfigManager | null = null;

  attach(configManager: ConfigManager): void {
    this.configManager = configManager;
  }

  isAttached(): boolean {
    return this.configManager !== null;
  }

  getSnapshot(): ConfigSnapshot {
    if (!this.configManager) {
      return { entries: [], keys: [], timestamp: Date.now() };
    }

    const keys = this.configManager.getRegisteredKeys();
    const snapshot = this.configManager.getSnapshot();
    const entries: ConfigEntry[] = keys.map((key) => ({
      key,
      value: snapshot[key],
    }));

    return { entries, keys, timestamp: Date.now() };
  }

  get(key: string): { value: unknown; found: boolean } {
    if (!this.configManager) return { value: undefined, found: false };

    try {
      const value = this.configManager.get(key);
      return { value, found: true };
    } catch {
      return { value: undefined, found: false };
    }
  }

  async set(key: string, value: unknown): Promise<{ success: boolean; error?: string }> {
    if (!this.configManager) return { success: false, error: 'ConfigManager not attached' };

    try {
      await this.configManager.set(key, value);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async clear(key: string): Promise<{ success: boolean; error?: string }> {
    if (!this.configManager) return { success: false, error: 'ConfigManager not attached' };

    try {
      await this.configManager.clear(key);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  getRegisteredKeys(): string[] {
    if (!this.configManager) return [];
    return this.configManager.getRegisteredKeys();
  }
}
