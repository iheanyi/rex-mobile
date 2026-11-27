export type Platform = 'ios' | 'android';

export type ProjectType =
  | 'native-ios'
  | 'native-android'
  | 'kmp'
  | 'expo'
  | 'react-native'
  | 'flutter'
  | 'unknown';

export type LockProviderType = 'builtin' | 'external';
export type PreviewCodec = 'auto' | 'mjpeg';
export type PreviewTheme = 'light' | 'dark';
export type SplitDirection = 'right' | 'below' | 'left' | 'above' | 'none';

export interface DisplayPreset {
  width: number;
  height: number;
  density: number;
}

export interface ExternalLockHooksConfig {
  /** Check if holder currently owns lock (exit 0 = yes, non-zero = no). Placeholders: {device} {target} {holder} */
  check?: string;
  /** Acquire or wait for lock. Placeholders: {device} {target} {holder} {ttl} {waitMinutes} {exclusiveFlag} */
  acquire?: string;
  /** Immediate non-waiting take (optional). Placeholders: {device} {target} {holder} {ttl} */
  take?: string;
  /** Release lock. Placeholders: {device} {target} {holder} */
  release?: string;
  /** Renew lock TTL. Placeholders: {device} {target} {holder} {minutes} */
  renew?: string;
  /** Print lock status text or JSON. Placeholders: {device} {target} */
  status?: string;
  /** Print slot lock name(s) or slot number(s) held by holder. Placeholders: {holder} */
  slot?: string;
  /** Optional dedicated iOS Simulator slot hooks (e.g. Camper scripts/sim-slot.sh) */
  slotCheck?: string;
  slotAcquire?: string;
  slotRelease?: string;
  slotRenew?: string;
  slotStatus?: string;
  /** Subprocess timeout in ms (default 30000 for check/release/status, waitMinutes*60000 + 10000 for acquire) */
  timeoutMs?: number;
}

export interface SpinCheckConfig {
  subsystem: string;
  category: string;
  message: string;
}

export interface IosConfig {
  bundleId?: string;
  testBundleId?: string;
  basePort: number;
  slots: number;
  slotSimulators?: string[];
  defaultSimulator?: string;
  spinCheck?: SpinCheckConfig;
}

export interface AndroidConfig {
  packageId?: string;
  mainActivity?: string;
  port: number;
  defaultDevice?: string;
  blockedDevices: string[];
  /** undefined = allow any AVD (zero-config default); string[] = strict allowlist */
  allowedAvds?: string[];
  codec: PreviewCodec;
}

export interface LocksConfig {
  provider: LockProviderType;
  dir: string;
  defaultTtlMinutes: number;
  maxTtlMinutes: number;
  defaultWaitMinutes: number;
  abandonedSeconds: number;
  simSlots: number;
  namedLocks?: string[];
  external?: ExternalLockHooksConfig;
}

export interface ViewportConfig {
  defaultSplit: SplitDirection;
  defaultRatio: number;
  rexSession?: string;
}

export interface PassConfig {
  outDir: string;
  displayPresets: Record<string, DisplayPreset>;
}

export interface McpConfig {
  requireLock: boolean;
  mutatingTools?: string[];
  readOnlyTools?: string[];
}

export interface RexMobileConfig {
  $schema?: string;
  projectType?: ProjectType;
  sessionName?: string;
  ios: IosConfig;
  android: AndroidConfig;
  locks: LocksConfig;
  viewport: ViewportConfig;
  pass: PassConfig;
  mcp: McpConfig;
}

export interface LoadedConfig {
  config: RexMobileConfig;
  configPath: string | null;
  source: 'rex-mobile.json' | 'package.json' | 'defaults';
  detected: DetectedProject;
}

export interface DetectedProject {
  type: ProjectType;
  platforms: Platform[];
  name: string;
  rootDir: string;
  signals: string[];
  ios?: {
    bundleId?: string;
    projectPath?: string;
  };
  android?: {
    packageId?: string;
    gradlePath?: string;
  };
}

// ---- Locks ----

export interface LockWaiter {
  ticket: string;
  holder: string;
  ahead: number;
  etaMinutes: number;
}

export interface LockStatus {
  target: string;
  locked: boolean;
  holder: string | null;
  heldSeconds: number;
  ttlSeconds: number | null;
  remainingSeconds: number | null;
  expired: boolean;
  pid?: number | null;
  waiters: LockWaiter[];
  rawOutput?: string;
}

export interface LockAcquireOptions {
  target: string;
  holder: string;
  ttlMinutes?: number;
  waitMinutes?: number;
  noWait?: boolean;
  pid?: number;
  holdSeconds?: number;
}

export interface SlotAcquireOptions {
  holder: string;
  exclusive?: boolean;
  ttlMinutes?: number;
  waitMinutes?: number;
  noWait?: boolean;
  pid?: number;
  holdSeconds?: number;
}

export interface LockAcquireResult {
  target: string;
  holder: string;
  acquired: boolean;
  slots?: number[];
  ttlMinutes: number;
  message?: string;
}

export interface LockCheckResult {
  ok: boolean;
  target: string;
  holder: string;
  reason?: string;
  slots?: number[];
}

export interface LockProvider {
  readonly kind: LockProviderType;
  acquire(opts: LockAcquireOptions): Promise<LockAcquireResult>;
  release(target: string, holder: string): Promise<boolean>;
  renew(target: string, holder: string, minutes?: number): Promise<boolean>;
  check(target: string, holder: string): Promise<LockCheckResult>;
  status(target: string): Promise<LockStatus>;
  acquireSlot(opts: SlotAcquireOptions): Promise<LockAcquireResult>;
  releaseSlot(holder: string): Promise<boolean>;
  renewSlot(holder: string, minutes?: number): Promise<boolean>;
  checkSlot(holder: string): Promise<LockCheckResult>;
  slotsOf(holder: string): Promise<number[]>;
  slotStatus(): Promise<LockStatus[]>;
}

// ---- Runtime & Previews ----

export interface IosSimulatorDevice {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  isAvailable?: boolean;
}

export interface AndroidDeviceInfo {
  serial: string;
  hardwareSerial?: string;
  codename: string;
  model: string;
  kind: 'phone' | 'watch' | 'emulator';
  connection: 'usb' | 'wireless' | 'tailscale' | 'emulator';
  avdName?: string;
}

export interface PreviewState {
  holder: string;
  platform: Platform;
  device: string;
  slot?: number | null;
  codename?: string;
  avd?: string;
  codec?: PreviewCodec;
  port: number;
  url: string;
  avcc_url?: string;
  pid: number;
  buffer?: boolean;
  log: string;
  started: string;
}

export interface PreviewStatusEntry extends PreviewState {
  alive: boolean;
  stateFile: string;
}

export interface StartIosOptions {
  holder?: string;
  udid?: string;
  port?: number;
  buffer?: boolean;
  theme?: PreviewTheme;
  panes?: string;
  allowUnlocked?: boolean;
  waitMs?: number;
  noWait?: boolean;
}

export interface StartAndroidOptions {
  holder?: string;
  device?: string;
  port?: number;
  codec?: PreviewCodec;
  theme?: PreviewTheme;
  panes?: string;
  ownerApproved?: boolean;
  allowUnlocked?: boolean;
  waitMs?: number;
  noWait?: boolean;
}

export interface StartBothOptions {
  holder?: string;
  udid?: string;
  device?: string;
  iosPort?: number;
  androidPort?: number;
  buffer?: boolean;
  codec?: PreviewCodec;
  theme?: PreviewTheme;
  panes?: string;
  ownerApproved?: boolean;
  allowUnlocked?: boolean;
  open?: boolean;
  tabs?: boolean;
  waitMs?: number;
  noWait?: boolean;
}

export interface StopOptions {
  platform?: Platform;
  holder?: string;
  device?: string;
  all?: boolean;
}

export interface StatusOptions {
  holder?: string;
  json?: boolean;
}

export interface RecordOptions {
  avccUrl: string;
  outPath: string;
  durationSeconds?: number;
  ffmpegPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RecordResult {
  outPath: string;
  bytesWritten: number;
}

// ---- Pass / Evidence ----

export interface PassGitRevision {
  commit: string;
  dirty: boolean;
}

export interface PassState {
  task: string;
  platform: Platform;
  device: string;
  lock: string;
  model?: string;
  avd?: string;
  bundle?: string;
  package?: string;
  size?: string;
  out: string;
  revision: PassGitRevision;
  build: Record<string, string>;
  started: string;
  recorderPid?: number;
  avcc_recorder?: number;
  avcc_url?: string;
}

export interface PassManifest extends PassState {
  ended: string;
  recordings: string[];
  screenshots: string[];
  notes?: string[];
  main_thread_spins?: string[];
}

export interface PassStartOptions {
  task: string;
  platform: Platform;
  device?: string;
  out?: string;
  size?: string;
  bundle?: string;
  packageId?: string;
  noRecord?: boolean;
  ownerApproved?: boolean;
  allowUnlocked?: boolean;
}

export interface PassShotOptions {
  task: string;
  name?: string;
  out?: string;
}

export interface PassNoteOptions {
  task: string;
  message: string;
  out?: string;
}

export interface PassEndOptions {
  task: string;
  out?: string;
}

// ---- Viewport & Doctor ----

export interface ViewportOpenOptions {
  url: string;
  split?: SplitDirection;
  ratio?: number;
  newTab?: boolean;
  sshHost?: string;
  label?: string;
  session?: string;
}

export interface ViewportOpenResult {
  method:
    | 'rex-split'
    | 'rex-session'
    | 'terminal-browser-tab'
    | 'terminal-browser'
    | 'terminal-browser-ssh'
    | 'url';
  url: string;
  browserKey?: string;
  session?: string;
}

export interface TerminalBrowserTab {
  id: string;
  url?: string;
  title?: string;
  active?: boolean;
}

export interface TerminalBrowserInstance {
  key: string;
  pane?: string;
  tab?: string;
  tabs?: TerminalBrowserTab[];
}

export interface TerminalBrowserListOutput {
  self?: { tab?: string; pane?: string };
  browsers: TerminalBrowserInstance[];
}

export interface WorkspaceOptions {
  sessionName: string;
  cwd: string;
  dryRun?: boolean;
}

export interface WorkspaceResult {
  sessionName: string;
  created: boolean;
  dryRun: boolean;
  commands: string[];
}

export type DoctorCheckGroup = 'control-plane' | 'platform' | 'optional-viewport' | 'optional-web';

export interface ToolCheckResult {
  name: string;
  installed: boolean;
  required: boolean;
  path: string | null;
  version: string | null;
  group: DoctorCheckGroup;
  note?: string;
}

export interface DoctorReport {
  ok: boolean;
  control_plane_ok: boolean;
  viewport_ok: boolean;
  rex_on_path: boolean;
  platform: NodeJS.Platform;
  tools: Record<string, ToolCheckResult>;
}

// ---- Exec ----

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
  reject?: boolean;
  signal?: AbortSignal;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

export interface BinaryResolution {
  name: string;
  path: string;
  source: 'local-bin' | 'package-bin' | 'path' | 'extra-path' | 'npx';
}

// ---- Stage 1/2 Command Dependency Injection ----

export interface CommandDeps {
  createLockProvider: (config: RexMobileConfig) => LockProvider;
  openViewport?: (config: RexMobileConfig, opts: ViewportOpenOptions) => Promise<ViewportOpenResult>;
  recordAvcc?: (opts: RecordOptions) => Promise<{ outPath: string; bytesWritten: number }>;
  setupSkill?: (opts: { project?: boolean; cwd?: string }) => Promise<void>;
}
