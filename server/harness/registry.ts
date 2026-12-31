// Provider instance registry — port of upstream's ProviderInstanceRegistryLive behavior, minus Effect.
import { findCliCandidates } from "../env-path.ts";
import { installNpmEngine, npmAvailable, serverInstallFor, standaloneLookupPath } from "../engine-install.ts";
import { installStandaloneEngine, isAppStandaloneCopy, type StandaloneInstalled } from "../engine-standalone.ts";
import { pinnedNpmVersion } from "../engine-versions.ts";
import { withEngineMemory } from "../engine-memory.ts";
import { withEngineHomes } from "../engine-homes/engine-homes.ts";
import { driverName, providerCatalog } from "../drivers/catalog.ts";
import { withLocalContext } from "../drivers/local-inject.ts";
import { engineStatusFile, snapshotFrom } from "./engine-status-file.ts";
import { createRevisionProxy, executionKey, type RevisionContext } from "../turns/revision-proxy.ts";
import { withUnaskedStops } from "./unasked-stop.ts";
import { withWslNotice } from "./wsl-launch.ts";
import { modelManifest, startModelManifestRefresh } from "../model-manifest/manifest.ts";
export { engineMemory } from "../engine-memory.ts";
import { clientInstall } from "../contracts.ts";
import type {
  AnyProviderDriver,
  EngineAccess,
  InstanceConfigMap,
  InstanceId,
  ProviderAuthenticationStart,
  ProviderAuthenticationStatus,
  ProviderInstance,
  ProviderSnapshot,
  StandaloneRelease,
} from "../contracts.ts";

export interface ShadowInstance {
  instanceId: InstanceId;
  driverKind: string;
  displayName: string | undefined;
  cli: string | undefined;
  shadow: true;
  enabled?: boolean;
  reason: string;
}

export type RegistryEntry =
  | { instanceId: InstanceId; live: ProviderInstance; shadow?: undefined }
  | { instanceId: InstanceId; live?: undefined; shadow: ShadowInstance };

/** The pinned standalone release (URLs, hashes) stays on the server; the client sees only `server`. The app's own
 * standalone copy is not on the person's terminal PATH, so its terminal sign-in command is dropped and `appCopy` says so. */
function withServerInstall(install: AnyProviderDriver["install"], npmPresent: boolean, appCopy = false): AnyProviderDriver["install"] {
  if (!install) return undefined;
  const server = serverInstallFor(install, npmPresent);
  const platform = process.platform === "darwin" || process.platform === "linux" || process.platform === "win32" ? process.platform : undefined;
  return { ...clientInstall(install), platform, ...(server ? { server } : {}), ...(appCopy ? { signInCommand: undefined, appCopy: true } : {}) };
}

type InstallStandalone = (release: StandaloneRelease, options: { baseDir?: string }) => Promise<StandaloneInstalled>;

/** Installed; `useCli` when the copy this engine's CLI finds does not start and it should run the app's own copy instead. */
export type InstallResult = true | { useCli: string };

function cliDefaultOf(driver: AnyProviderDriver | undefined): string | undefined {
  if (!driver) return undefined;
  try {
    const cfg = driver.defaultConfig() as { cli?: unknown };
    return typeof cfg?.cli === "string" ? cfg.cli : undefined;
  } catch {
    return undefined;
  }
}

function cliOfRaw(raw: unknown): string | undefined {
  const cli = (raw as { cli?: unknown } | undefined)?.cli;
  return typeof cli === "string" && cli ? cli : undefined;
}

export const SNAPSHOT_DEADLINE_MS = 60_000;
/** How long a finished status read answers later reads, so a start-up's model lists and engine-list reads probe each CLI once. */
export const SNAPSHOT_REUSE_MS = 3_000;
/** How long the engine list people see answers from earlier reads before one is read again in the background. */
export const ENGINE_LIST_REUSE_MS = 60_000;
const SNAPSHOT_DEADLINE_REASON = "This engine did not report its status within a minute. Check that its CLI starts in a terminal.";

function withinDeadline(read: () => Promise<ProviderSnapshot>): Promise<ProviderSnapshot> {
  let deadline: NodeJS.Timeout | undefined;
  return Promise.race([
    read(),
    new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error(SNAPSHOT_DEADLINE_REASON)), SNAPSHOT_DEADLINE_MS);
      deadline.unref?.();
    }),
  ]).finally(() => clearTimeout(deadline));
}

/** How long the start-up read waits on one CLI before probing the next, so a stuck CLI holds back no other for long. */
export const START_READ_STEP_MS = 5_000;

function settledOrAfter(read: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([read, new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  })]).finally(() => clearTimeout(timer));
}

/** The engines these selections name, the most named first, so the start-up read reaches the likeliest next turn's engine first. */
export function enginesByUse(selections: ReadonlyArray<{ instanceId: InstanceId } | undefined>): InstanceId[] {
  const uses = new Map<InstanceId, number>();
  for (const selection of selections) if (selection?.instanceId) uses.set(selection.instanceId, (uses.get(selection.instanceId) ?? 0) + 1);
  return [...uses].sort((a, b) => b[1] - a[1]).map(([instanceId]) => instanceId);
}

type SharedRead = { generation: number; settledAt?: number; read: Promise<ProviderSnapshot> };

/** Engines that rebuild their model list from the manifest without starting a CLI, so a downloaded change applies at once. */
const MANIFEST_REBUILT_DRIVERS = new Set(["claudeAgent", "grokAgent", "kimiAgent"]);

type Decorate = (instance: ProviderInstance) => ProviderInstance;
type CompatSource = RevisionContext & { current(): string | undefined; drivers(): AnyProviderDriver[] };

export class ProviderRegistry {
  private readonly compat?: CompatSource;
  private readonly revisions = new WeakMap<ProviderInstance, ReturnType<typeof createRevisionProxy>>();
  private byId = new Map<InstanceId, RegistryEntry>();
  private cliByInstance = new Map<InstanceId, string>();
  private lastSnapshots = new Map<InstanceId, ProviderSnapshot>();
  private seeds = new Map<InstanceId, ProviderSnapshot>();
  private seedObjects = new WeakSet<ProviderSnapshot>();
  /** Engines the start-up read has not probed yet; null outside that read. */
  private unread: Set<InstanceId> | null = null;
  private snapshotGeneration = 0;
  private manifestWatched = false;
  onLoginChanged?: (instanceId: InstanceId) => void;
  private readonly signedInListeners = new Set<(instanceId: InstanceId) => void>();
  /** Per instance object: settings that reload an engine make a new one, so its status is read afresh. */
  private readsOf = new WeakMap<ProviderInstance, { snapshot: ProviderSnapshot; at: number; generation: number }>();
  private activity = new WeakMap<ProviderInstance, { threads: Map<string, string | undefined>; unsubscribe: () => void }>();
  private readonly currentDrivers?: () => AnyProviderDriver[];
  private driversByKind: Map<string, AnyProviderDriver>;
  private readonly enginesBaseDir: string | undefined;
  private readonly npmPresent: () => boolean;
  private readonly status: ReturnType<typeof engineStatusFile> | null;
  private readonly installStandalone: InstallStandalone;

  constructor(
    drivers: readonly AnyProviderDriver[] & { current?: () => AnyProviderDriver[] },
    options: { enginesBaseDir?: string; npmAvailable?: () => boolean; statusFile?: string; installStandalone?: InstallStandalone; compat?: CompatSource } = {},
  ) {
    this.compat = options.compat;
    this.enginesBaseDir = options.enginesBaseDir;
    this.npmPresent = options.npmAvailable ?? npmAvailable;
    this.status = options.statusFile ? engineStatusFile(options.statusFile) : null;
    this.installStandalone = options.installStandalone ?? installStandaloneEngine;
    this.currentDrivers = drivers.current;
    this.driversByKind = new Map((drivers.current?.() ?? drivers).map((d) => [d.driverKind, d]));
  }

  private watchModelManifest(): void {
    if (this.manifestWatched) return;
    this.manifestWatched = true;
    modelManifest().onChange(() => {
      for (const instance of this.instances()) {
        // A catalog update changes the model list, not the CLI or sign-in being probed.
        if (MANIFEST_REBUILT_DRIVERS.has(instance.driverKind)) void instance.refreshModels?.().catch(() => {});
      }
    });
    startModelManifestRefresh();
  }

  async load(configs: InstanceConfigMap, decorate?: (instance: ProviderInstance) => ProviderInstance) {
    if (this.currentDrivers) this.driversByKind = new Map(this.currentDrivers().map(d => [d.driverKind, d]));
    this.watchModelManifest();
    const slots = [...this.byId.keys()];
    const compat = new Set(this.compat?.drivers().map(driver => driver.driverKind));
    const revision = this.compat?.current() ?? "source";
    const loaded = await Promise.all(
      Object.entries(configs).map(async ([instanceId, entry]) => {
        const ready = await this.createEntry(instanceId, entry, decorate, compat.has(entry.driver) ? revision : undefined);
        this.byId.set(instanceId, ready);
        return ready;
      }),
    );
    // Config order, not completion order; an entry a dispose replaced meanwhile is not this load's to place.
    const placed = new Set(loaded.filter((entry) => this.byId.get(entry.instanceId) === entry).map((entry) => entry.instanceId));
    const entries = new Map(this.byId);
    this.byId.clear();
    for (const id of [...slots, ...[...entries.keys()].filter((id) => !placed.has(id)), ...placed]) {
      const entry = entries.get(id);
      if (entry && !this.byId.has(id)) this.byId.set(id, entry);
    }
  }

  private async createEntry(
    instanceId: InstanceId,
    entry: InstanceConfigMap[string],
    decorate?: Decorate,
    revision?: string,
  ): Promise<RegistryEntry> {
    await this.dispose(instanceId);
    const driver = this.driversByKind.get(entry.driver);
    if (!driver || entry.enabled === false) {
      return {
        instanceId,
        shadow: {
          instanceId,
          driverKind: entry.driver,
          displayName: entry.displayName ?? driverName(entry.driver),
          enabled: entry.enabled,
          cli: cliOfRaw(entry.config),
          shadow: true,
          reason: entry.enabled === false ? "This provider is disabled." : `unknown driver "${entry.driver}" — kept as configured, unavailable here`,
        },
      };
    }
    try {
      const live = await this.createLive(instanceId, entry, driver, decorate);
      const rawCli = cliOfRaw(entry.config);
      if (rawCli) this.cliByInstance.set(instanceId, rawCli);
      return this.track(live, revision);
    } catch (e) {
      return {
        instanceId,
        shadow: {
          instanceId,
          driverKind: entry.driver,
          displayName: entry.displayName ?? driver.metadata.displayName,
          cli: cliOfRaw(entry.config),
          shadow: true,
          reason: e instanceof Error ? e.message : String(e),
        },
      };
    }
  }

  private async createLive(instanceId: string, entry: InstanceConfigMap[string], driver: AnyProviderDriver, decorate?: Decorate) {
    const config = entry.config === undefined ? driver.defaultConfig() : driver.decodeConfig(entry.config);
    const live = withLocalContext(withUnaskedStops(withEngineHomes(withEngineMemory(await driver.create({
      instanceId,
      displayName: entry.displayName ?? driver.metadata.displayName,
      environment: entry.environment ?? {},
      enabled: entry.enabled ?? true,
      config,
    })))));
    this.shareSnapshot(live);
    return decorate ? decorate(live) : live;
  }

  private track(live: ProviderInstance, revision?: string) {
    const proxy = revision && this.compat && createRevisionProxy(live, revision, this.compat);
    const instance = proxy ? proxy.instance : live;
    if (proxy) this.revisions.set(instance, proxy);
    const threads = new Map<string, string | undefined>();
    const unsubscribe = instance.adapter.onEvent((event) => {
      const key = revision ? executionKey(event) : event.threadId;
      if (event.type === "turn.started") threads.set(key, event.turnId);
      if (event.type === "turn.completed" || event.type === "session.exited" || event.type === "cap.exhausted"
        || (event.type === "runtime.error" && event.terminal)) {
        if (revision || !event.turnId || event.turnId === threads.get(key)) threads.delete(key);
      }
    });
    this.activity.set(instance, { threads, unsubscribe });
    return { instanceId: instance.instanceId, live: instance };
  }

  revision(instance: ProviderInstance) {
    return this.revisions.get(instance)?.revision;
  }

  async reloadRevision(version: string, configs: InstanceConfigMap, decorate?: Decorate) {
    const source = this.compat!;
    const drivers = new Map(source.drivers().map(d => [d.driverKind, d]));
    if (!drivers.size) throw new Error("No compatibility drivers in candidate");
    const staged: ProviderInstance[] = [];
    const releases: Array<() => void> = [];
    const changes: Array<{ instanceId: string; existing?: RegistryEntry; candidate: ProviderInstance }> = [];
    const added: ProviderInstance[] = [];
    try {
      for (const [instanceId, entry] of Object.entries(configs)) {
        if (entry.enabled === false) continue;
        const previous = this.byId.get(instanceId);
        const existing = previous?.live;
        const proxy = existing && this.revisions.get(existing);
        if (existing && (!proxy || proxy.revision === version)) continue;
        const driver = drivers.get(entry.driver);
        if (!driver) {
          if (proxy) throw new Error("Missing driver " + entry.driver);
          continue;
        }
        const retained = proxy?.retain(version);
        if (retained) releases.push(retained.release);
        const candidate = retained?.live ?? await this.createLive(instanceId, entry, driver, decorate);
        if (!retained) {
          staged.push(candidate);
          const snapshot = await candidate.snapshot();
          if (snapshot.state === "unavailable" && existing && (await existing.snapshot()).state === "available") {
            throw new Error(snapshot.reason ?? "Provider candidate unavailable");
          }
        }
        changes.push({ instanceId, existing: previous, candidate });
      }
      if (source.current() !== version || changes.some(c => this.byId.get(c.instanceId) !== c.existing)) {
        throw new Error("Provider selection changed");
      }
    } catch (error) {
      for (const release of releases) release();
      await Promise.allSettled(staged.map(instance => instance.dispose()));
      throw error;
    }
    for (const { instanceId, existing, candidate } of changes) {
      if (existing?.live) {
        this.revisions.get(existing.live)!.select(version, candidate);
        this.readsOf.delete(existing.live);
      } else {
        const ready = this.track(candidate, version);
        this.byId.set(instanceId, ready);
        added.push(ready.live);
      }
      this.seeds.delete(instanceId);
      this.lastSnapshots.delete(instanceId);
    }
    for (const release of releases) release();
    for (const [kind, driver] of drivers) this.driversByKind.set(kind, driver);
    return added;
  }

  /**
   * One engine's status read, bounded and shared: callers join the probe in flight, and one that finished within
   * SNAPSHOT_REUSE_MS answers again, so the CLI is not spawned twice for the same answer. A failed read is never reused.
   * Replaced on the driver's own instance, beneath a decorator's checks, which still run on every read; an object
   * spread would evaluate getters such as `models` once.
   */
  private shareSnapshot(instance: ProviderInstance): void {
    const read = instance.snapshot.bind(instance);
    let held: SharedRead | undefined;
    instance.snapshot = () => {
      if (held && held.generation === this.snapshotGeneration
        && (held.settledAt === undefined || Date.now() - held.settledAt < SNAPSHOT_REUSE_MS)) return held.read;
      const current: SharedRead = { generation: this.snapshotGeneration, read: withinDeadline(read) };
      held = current;
      current.read.then(() => { current.settledAt = Date.now(); }, () => { if (held === current) held = undefined; });
      return current.read;
    };
  }

  /** Every engine's next status read probes its CLI again: an install, update, sign-in or key change may alter what it reports. */
  forgetSnapshots(): void {
    this.snapshotGeneration += 1;
    this.seeds.clear();
  }

  /**
   * The start-up read on an existing store. Engines that run a CLI are probed one at a time, the most used first, so
   * each CLI is read from a cold disk with no other in the way; `afterFirst` runs once the first has answered; engines
   * without a CLI are read at once. An engine the last run saw available that a probe now finds unavailable is probed
   * once more, warm, before the read ends. Until the read reaches an engine, a turn on it probes that engine itself
   * (`engineRead`) and `describe({ known: true })` answers it from the last run's status.
   */
  async readAtStart(first: readonly InstanceId[] = [], afterFirst: () => void = () => {}) {
    const live = this.instances().map((instance) => instance.instanceId);
    for (const [instanceId, snapshot] of this.status?.read((id) => this.byId.get(id)?.live ? this.cliTarget(id) : null) ?? []) {
      this.seeds.set(instanceId, snapshot);
      this.seedObjects.add(snapshot);
    }
    const seeded = new Map(this.seeds);
    this.unread = new Set(live);
    try {
      const withCli = new Set(live.filter((id) => this.cliTarget(id)?.cli));
      const withoutCli = this.engineRead(...live.filter((id) => !withCli.has(id)));
      for (const instanceId of new Set([...first.filter((id) => withCli.has(id)), ...withCli])) {
        const read = this.engineRead(instanceId);
        if (read) await settledOrAfter(read, START_READ_STEP_MS);
        afterFirst();
      }
      afterFirst();
      await Promise.all([withoutCli, this.engineRead(...live)]);
      const gone = [...seeded].filter(([id, seed]) => seed.state === "available" && this.lastSnapshots.get(id)?.state === "unavailable");
      if (gone.length) {
        this.forgetSnapshots();
        for (const [id] of gone) this.unread?.add(id);
        await this.engineRead(...gone.map(([id]) => id));
      }
    } finally {
      afterFirst();
      this.unread = null;
      this.seeds.clear();
    }
    const changed = [...seeded].some(([id, seed]) => JSON.stringify(snapshotFrom(this.lastSnapshots.get(id))) !== JSON.stringify(seed));
    return { engines: await this.describeWith(async (instance) => this.lastSnapshots.get(instance.instanceId) ?? this.read(instance)), changed };
  }

  /** Null unless the start-up read has yet to probe one of these engines; otherwise those engines' probes, shared with other readers. */
  engineRead(...instanceIds: Array<InstanceId | undefined>): Promise<void> | null {
    const reads = [...new Set(instanceIds)].flatMap((instanceId) => {
      const instance = instanceId ? this.get(instanceId) : null;
      return instance && this.unread?.has(instance.instanceId) ? [this.read(instance)] : [];
    });
    return reads.length ? Promise.all(reads).then(() => undefined) : null;
  }

  /** While the start-up read runs, or for engines described from the last run's status, a choice made from them would rest on that older status. */
  provisional(described?: ReadonlyArray<{ snapshot: ProviderSnapshot }>): boolean {
    return this.unread !== null || Boolean(described?.some((instance) => this.seedObjects.has(instance.snapshot)));
  }

  /** The status probed here, else the one the last run recorded: for reports, never for choosing where a turn runs. */
  knownSnapshot(instanceId: InstanceId): ProviderSnapshot | undefined {
    return this.lastSnapshot(instanceId) ?? (this.byId.get(instanceId)?.live ? this.seeds.get(instanceId) : undefined);
  }

  get(instanceId: InstanceId): ProviderInstance | null {
    return this.byId.get(instanceId)?.live ?? null;
  }

  lastSnapshot(instanceId: InstanceId): ProviderSnapshot | undefined {
    return this.byId.get(instanceId)?.live ? this.lastSnapshots.get(instanceId) : undefined;
  }

  access(instanceId: InstanceId): EngineAccess | undefined {
    const entry = this.byId.get(instanceId);
    return entry ? this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind)?.metadata.access ?? "subscription" : undefined;
  }

  /** From the registry's config, never an HTTP body. */
  cliTarget(instanceId: InstanceId): { driverKind: string; cli: string | null } | null {
    const entry = this.byId.get(instanceId);
    if (!entry) return null;
    const driverKind = entry.shadow?.driverKind ?? entry.live!.driverKind;
    const driver = this.driversByKind.get(driverKind);
    return {
      driverKind,
      cli: this.cliByInstance.get(instanceId) ?? entry.shadow?.cli ?? cliDefaultOf(driver) ?? null,
    };
  }

  driverForProbe(driverKind: string) {
    return this.driversByKind.get(driverKind);
  }

  catalog() {
    const installed = this.currentDrivers ? new Map(this.currentDrivers().map(d => [d.driverKind, d])) : this.driversByKind;
    return providerCatalog(installed, this.entries().map(({ instanceId, live, shadow }) => {
      const instance = live ?? shadow;
      return {
        instanceId, driverKind: instance.driverKind,
        displayName: instance.displayName ?? driverName(instance.driverKind) ?? instanceId,
        enabled: instance.enabled !== false,
        running: Boolean(live && this.activity.get(live)?.threads.size),
      };
    }));
  }

  entries(): RegistryEntry[] {
    return [...this.byId.values()];
  }

  instances(): ProviderInstance[] {
    return [...this.byId.values()].flatMap((e) => (e.live ? [e.live] : []));
  }

  /** Settings' Check and Refresh, and OpenCode's key policy changing: the engine's status is read again too. */
  async refreshModels(instanceId: InstanceId): Promise<boolean> {
    const instance = this.get(instanceId);
    if (!instance) return false;
    try {
      await instance.refreshModels?.();
    } finally {
      this.forgetSnapshots();
    }
    return true;
  }

  async installRuntime(instanceId: InstanceId): Promise<InstallResult | false> {
    const entry = this.byId.get(instanceId);
    if (!entry) return false;
    try {
      if (entry.live?.installRuntime) {
        await entry.live.installRuntime();
        return true;
      }
      // Then the vendor's own build for this platform, then npm.
      const driver = this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind);
      const server = serverInstallFor(driver?.install, this.npmPresent());
      if (server?.standalone && driver?.install?.standalone) {
        const installed = await this.installStandalone(driver.install.standalone, { baseDir: this.enginesBaseDir });
        return (await this.appCopyAdvice(instanceId, driver, installed)) ?? true;
      }
      if (!server?.package) return false;
      await installNpmEngine(server.package, { baseDir: this.enginesBaseDir, cli: cliDefaultOf(driver), version: driver ? pinnedNpmVersion(driver.driverKind) : undefined });
      return true;
    } finally {
      this.forgetSnapshots();
    }
  }

  async startAuthentication(instanceId: InstanceId): Promise<ProviderAuthenticationStart | null> {
    const instance = this.get(instanceId);
    return instance?.startAuthentication ? instance.startAuthentication() : null;
  }

  async getAuthentication(instanceId: InstanceId, flowId: string): Promise<ProviderAuthenticationStatus | null> {
    const instance = this.get(instanceId);
    return instance?.getAuthentication ? instance.getAuthentication(flowId) : null;
  }

  async completeAuthentication(instanceId: InstanceId, flowId: string, callbackUrl: string): Promise<boolean> {
    const instance = this.get(instanceId);
    if (!instance?.completeAuthentication) return false;
    await instance.completeAuthentication(flowId, callbackUrl);
    return true;
  }

  async cancelAuthentication(instanceId: InstanceId): Promise<boolean> {
    const instance = this.get(instanceId);
    if (!instance?.cancelAuthentication) return false;
    await instance.cancelAuthentication();
    return true;
  }

  /** After the app's own copy installed: when this engine's CLI still finds another copy (a launcher stranded when Node.js
   * was removed, an old npm install) and that copy does not start, the engine should run the app's copy. Its own status
   * read is the check, so the copy is found and started exactly as the engine's processes do it. */
  private async appCopyAdvice(instanceId: InstanceId, driver: AnyProviderDriver, installed: StandaloneInstalled): Promise<{ useCli: string } | null> {
    const live = this.get(instanceId);
    const cli = cliDefaultOf(driver);
    // A CLI the person set with Set CLI is theirs to change, unless it runs another program altogether (an install
    // command pasted as the path); otherwise only the default name gets pointed elsewhere.
    const configured = this.cliByInstance.get(instanceId);
    const theirs = configured !== undefined && configured !== cli;
    if (!live || !cli || !installed.executablePath || (!theirs && this.appStandaloneCopy(driver, cli))) return null;
    this.forgetSnapshots();
    let snapshot: ProviderSnapshot;
    try {
      snapshot = await live.snapshot();
    } catch {
      snapshot = { state: "unavailable" };
    }
    if (snapshot.state === "available" || (theirs && snapshot.notEngineCli !== true)) return null;
    return { useCli: installed.executablePath };
  }

  /** Set by the instance routes: points an engine whose saved CLI path runs another program at its own installed CLI, as
   * Set CLI would, and reloads it. */
  private cliHealer: ((instanceId: InstanceId, cli: string) => Promise<unknown>) | null = null;
  private healing = new Set<InstanceId>();
  onWrongCli(heal: (instanceId: InstanceId, cli: string) => Promise<unknown>): void {
    this.cliHealer = heal;
  }

  /** A saved CLI path that answered as another program, while the engine's own CLI is installed (the app's copy, or one
   * on PATH): the engine runs its own instead, with nobody having to Reset the path. */
  private healWrongCli(instanceId: InstanceId, snapshot: ProviderSnapshot): void {
    const driver = this.driversByKind.get(this.byId.get(instanceId)?.live?.driverKind ?? "");
    const cli = cliDefaultOf(driver);
    const saved = this.cliByInstance.get(instanceId);
    if (snapshot.notEngineCli !== true || !this.cliHealer || !cli || saved === undefined || saved === cli || this.healing.has(instanceId)) return;
    const own = findCliCandidates(cli, driver?.install?.standalone ? standaloneLookupPath(this.enginesBaseDir) : undefined)[0];
    // The path found is the one already saved: it is that one that answers as another program.
    if (!own || own === saved) return;
    this.healing.add(instanceId);
    void this.cliHealer(instanceId, own).catch(() => {}).finally(() => this.healing.delete(instanceId));
  }

  /** Whether this engine's CLI runs the app's own standalone copy, looked up the way its spawns look it up. */
  private appStandaloneCopy(driver: AnyProviderDriver | undefined, cli: string | undefined): boolean {
    if (cli === undefined || !driver?.install?.standalone) return false;
    return isAppStandaloneCopy(cli, this.enginesBaseDir, standaloneLookupPath(this.enginesBaseDir));
  }

  /** `reuse`: answer from a status read since the last forgetSnapshots(); one older than `ms` is read again in the background
   * and `changed` runs when that read differs. */
  describe(options: { known?: boolean; reuse?: { ms: number; changed(): void } } = {}) {
    return this.describeWith((instance) => {
      const seed = options.known && this.unread?.has(instance.instanceId) ? this.seeds.get(instance.instanceId) : undefined;
      if (seed) return Promise.resolve(seed);
      const last = options.reuse && this.readsOf.get(instance);
      if (!options.reuse || !last || last.generation !== this.snapshotGeneration) return this.read(instance);
      if (Date.now() - last.at >= options.reuse.ms) {
        const { changed } = options.reuse;
        void this.read(instance).then((snapshot) => { if (JSON.stringify(snapshot) !== JSON.stringify(last.snapshot)) changed(); });
      }
      return Promise.resolve(last.snapshot);
    });
  }

  private async read(instance: ProviderInstance): Promise<ProviderSnapshot> {
    let snapshot: ProviderSnapshot;
    const generation = this.snapshotGeneration;
    const revision = this.revision(instance);
    try {
      snapshot = await instance.snapshot();
      if (revision === this.revision(instance)) this.readsOf.set(instance, { snapshot, at: Date.now(), generation });
    } catch (e) {
      snapshot = { state: "unavailable", reason: e instanceof Error ? e.message : String(e) };
    }
    // Only while this is still the live instance: a reload may have replaced it during the read.
    if (this.byId.get(instance.instanceId)?.live === instance && revision === this.revision(instance)) {
      const before = this.lastSnapshots.get(instance.instanceId) ?? this.seeds.get(instance.instanceId);
      if (before && (before.authenticated !== snapshot.authenticated || before.account?.email !== snapshot.account?.email
        || before.account?.method !== snapshot.account?.method || before.billing !== snapshot.billing)) {
        this.onLoginChanged?.(instance.instanceId);
      }
      this.lastSnapshots.set(instance.instanceId, snapshot);
      this.unread?.delete(instance.instanceId);
      this.saveStatus();
      this.healWrongCli(instance.instanceId, snapshot);
      if (before?.authenticated === false && snapshot.state === "available" && snapshot.authenticated === true) {
        for (const listener of this.signedInListeners) listener(instance.instanceId);
      }
    }
    return snapshot;
  }

  /** `listener` hears of each engine whose status read turns from signed out to signed in, however the sign-in happened:
   * in the app, in the engine's own browser callback, or in a terminal. */
  onSignedIn(listener: (instanceId: InstanceId) => void): void {
    this.signedInListeners.add(listener);
  }

  private saveStatus(): void {
    this.status?.save(this.instances().flatMap(({ instanceId, driverKind }) => {
      const snapshot = this.lastSnapshots.get(instanceId) ?? this.seeds.get(instanceId);
      return snapshot ? [{ instanceId, driverKind, cli: this.cliTarget(instanceId)?.cli ?? null, snapshot }] : [];
    }));
  }

  private async describeWith(statusOf: (instance: ProviderInstance) => Promise<ProviderSnapshot>) {
    const candidatesByName = new Map<string, string[]>();
    const candidatesFor = (driver: AnyProviderDriver | undefined): string[] => {
      const name = cliDefaultOf(driver);
      if (!name) return [];
      const cached = candidatesByName.get(name);
      if (cached) return cached;
      const found = findCliCandidates(name);
      candidatesByName.set(name, found);
      return found;
    };
    const npmPresent = this.npmPresent();
    return Promise.all(
      this.entries().map(async (entry) => {
        const driver = this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind);
        if (entry.shadow) {
          return {
            instanceId: entry.instanceId,
            driverKind: entry.shadow.driverKind,
            displayName: entry.shadow.displayName ?? entry.shadow.driverKind,
            snapshot: { state: "unavailable", reason: entry.shadow.reason } satisfies ProviderSnapshot,
            models: { default: "", options: [] },
            capabilities: { computerMcp: false, agentsMcp: false, localComputerMcp: false },
            access: driver?.metadata.access ?? "subscription",
            install: withServerInstall(driver?.install, npmPresent),
            cli: entry.shadow.cli,
            cliDefault: cliDefaultOf(driver),
            cliCandidates: candidatesFor(driver),
          };
        }
        const inst = entry.live;
        const cli = this.cliByInstance.get(inst.instanceId);
        const snapshot = withWslNotice(await statusOf(inst), cli);
        return {
          instanceId: inst.instanceId,
          driverKind: inst.driverKind,
          displayName: inst.displayName ?? inst.driverKind,
          snapshot,
          models: inst.models,
          ...(inst.modelsUnconfirmed ? { modelsUnconfirmed: true } : {}),
          capabilities: {
            computerMcp: inst.adapter.capabilities.computerMcp === true,
            agentsMcp: inst.adapter.capabilities.agentsMcp === true,
            composioMcp: inst.adapter.capabilities.composioMcp === true,
            phoneMcp: inst.adapter.capabilities.phoneMcp === true,
            deviceMcp: inst.adapter.capabilities.deviceMcp === true,
            dataMcp: inst.adapter.capabilities.dataMcp === true,
            emailMcp: inst.adapter.capabilities.emailMcp === true,
            browserMcp: inst.adapter.capabilities.browserMcp === true,
            images: inst.adapter.capabilities.images === true,
            effortLevels: inst.adapter.capabilities.effortLevels,
            modelVariants: inst.adapter.capabilities.modelVariants === true,
            queueing: inst.adapter.capabilities.queueing === true,
            localComputerMcp: inst.adapter.capabilities.localComputerMcp === true,
            approvalReview: inst.reviewPermission !== undefined,
            backgroundText: inst.generateText !== undefined || inst.generateMemoryText !== undefined,
          },
          access: driver?.metadata.access ?? "subscription",
          install: withServerInstall(driver?.install, npmPresent, this.appStandaloneCopy(driver, cli ?? cliDefaultOf(driver))),
          authentication: inst.startAuthentication
            ? {
                method: inst.authenticationMethod ?? (inst.getAuthentication && inst.completeAuthentication
                  ? "paste-code" as const // a link to open, then a code pasted back (Claude)
                  : inst.getAuthentication
                    ? "device-code" as const // a code to enter at the provider's page (Codex)
                    : "callback-url" as const), // a link and a callback URL (managed engines)
                signOut: inst.signOut !== undefined,
              }
            : undefined,
          cli,
          cliDefault: cliDefaultOf(driver),
          cliCandidates: candidatesFor(driver),
        };
      }),
    );
  }

  private async disposeInstance(instance: ProviderInstance) {
    this.activity.get(instance)?.unsubscribe();
    this.activity.delete(instance);
    await instance.dispose();
  }

  async disposeAll() {
    await Promise.allSettled(this.instances().map((i) => this.disposeInstance(i)));
    this.byId.clear();
    this.cliByInstance.clear();
    this.lastSnapshots.clear();
    this.seeds.clear();
  }

  async dispose(instanceId: InstanceId) {
    const entry = this.byId.get(instanceId);
    this.byId.delete(instanceId);
    this.cliByInstance.delete(instanceId);
    this.onLoginChanged?.(instanceId);
    this.lastSnapshots.delete(instanceId);
    this.seeds.delete(instanceId);
    if (entry?.live) await this.disposeInstance(entry.live);
  }
}
