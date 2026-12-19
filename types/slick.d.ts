declare module '$slick' {
  export type SettingsSchema = Record<
    string,
    {
      type: string;
      label: string;
      description?: string;
      default?: unknown;
      min?: number;
      max?: number;
      maxLength?: number;
      hidden?: boolean;
      accept?: string;
      options?: readonly { value: string; label: string }[];
      when?: { setting: string; is: boolean | number | string };
      restartRequired?: boolean;
    }
  >;

  export type PluginSettings = { enabled: boolean; [key: string]: unknown };
  export type ComponentType<P = any> = (props: P) => unknown;
  export type SlackMessage = {
    text?: string;
    pretext?: string;
    blocks?: unknown;
    attachments?: unknown;
    [key: string]: unknown;
  };
  export type SlickFetchResponse = { status: number; body: string };
  export type SlickFetch = (url: string, init?: RequestInit) => Promise<SlickFetchResponse>;

  export type StoreLike<T> = {
    get(): T;
    set(next: T): void;
    update(updater: (value: T) => T): void;
    use(): T;
  };

  export type CacheLike<T> = {
    get(key: string, fetcher: (key: string) => Promise<T>): Promise<T>;
    peek(key: string): T | undefined;
    forget(key: string): void;
  };

  export type SlickStorage = {
    get<T>(key: string, fallback: T): Promise<T>;
    set(key: string, value: unknown): Promise<boolean>;
    delete(key: string): Promise<boolean>;
    keys(): Promise<string[]>;
    entries<T>(prefix?: string): Promise<Map<string, T>>;
    clear(): Promise<boolean>;
  };

  export type SlickSettingsTab = {
    label: string;
    icon?: unknown;
    render: () => unknown;
  };

  export type SlickSettingsAPI = {
    set(key: string, value: unknown): Promise<boolean>;
    addTab(tab: SlickSettingsTab): () => void;
    openTab(): Promise<boolean>;
    panel(render: () => unknown): () => void;
  };

  export type SlickAPI = {
    readonly id: string;
    readonly signal: AbortSignal;
    readonly loader?: 'electron' | 'extension' | 'userscript';
    isActive(): boolean;
    fetch: SlickFetch;
    Store: new <T>(initial: T) => StoreLike<T>;
    Cache: <T>(name: string, ttlMs?: number | ((value: T) => number), maxEntries?: number) => CacheLike<T>;
    storage: SlickStorage;
    settings: SlickSettingsAPI;
    patchComponent<P>(
      name:
        | string
        | { displayName?: string; filter?: (component: unknown) => boolean; component?: unknown },
      replacement: (Original: ComponentType<P>) => ComponentType<P>,
    ): () => void;
    setStyle(css: string | null, key?: string): void;
  };

  export abstract class SlickPlugin<Schema extends SettingsSchema = SettingsSchema> {
    static readonly id: string;
    static readonly pluginName: string;
    static readonly description: string;
    static readonly defaultEnabled: boolean;
    static readonly settings: SettingsSchema;
    static readonly requiredAPIs: readonly string[];
    static readonly liveSettings: readonly string[];
    static readonly relaunchSettings: readonly string[];
    protected api: SlickAPI;
    protected config: PluginSettings & { [K in keyof Schema]: any };
    constructor(api: SlickAPI, config: PluginSettings & { [K in keyof Schema]: any });
    abstract start(): void | Promise<void>;
    stop(): void | Promise<void>;
    onSettingsChange(changed: string[]): void | Promise<void>;
    protected log(...args: unknown[]): void;
  }

  export default SlickPlugin;
}
