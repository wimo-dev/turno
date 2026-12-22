/**
 * turno-core: what turno-cli and turno-browser share. Each part is also its own
 * entry point (`turno-core/paths`, `turno-core/secrets`, `turno-core/process`,
 * `turno-core/memory`), so a command that needs one loads only that module.
 */
export {
  BROWSER_NAMES_VAR,
  type BrowserPaths,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  type TurnoRoots,
  browserPaths,
  ensurePrivateDir,
  envValue,
  findOnPath,
  isPrivatePath,
  pathsFor,
  pathWithin,
  privateRoots,
  replaceFileSync,
  resetPrivateDirCache,
  TURNO_NAMES,
  turnoRoots,
  withTurnoNames,
  writePrivateFile,
} from "./paths.js";
export {
  DamagedSecretError,
  NO_SECRET_STORE,
  SecretError,
  type SecretStore,
  describeSecretStore,
  keychainAddLine,
  requireSecretStore,
  secretStore,
  securityQuote,
} from "./secrets.js";
export {
  type ProcInfo,
  type ProcTable,
  killTree,
  parentIsInit,
  parseProcTable,
  parseWindowsProcTable,
  pidAlive,
  readProcTable,
  signalProcess,
  treeKillCommand,
} from "./process.js";
export {
  type PressureLevel,
  type PressureProbe,
  darwinLevel,
  freeMemLevel,
  memoryPressureProbe,
  parsePsi,
} from "./memory.js";
