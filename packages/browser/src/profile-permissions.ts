import { statSync } from "node:fs";
import { shellLine } from "./cli/setup.js";
import { identityDir, identityStateDir } from "./ids.js";
import { names } from "./names.js";
import { vaultPath } from "./vault.js";

export const PROFILE_PERMISSIONS_ENV = "TURNO_BROWSER_PROFILE_PERMISSIONS";
export const PROFILE_PERMISSIONS_SKIP = "profile permissions check skipped on Windows beta";

export function profilePermissionsEnabled(flag: string | undefined, env: NodeJS.ProcessEnv): boolean {
  return (flag ?? env[PROFILE_PERMISSIONS_ENV]) === "on";
}

interface Finding {
  path: string;
  reason: string;
  fix?: string;
}

function checkPath(path: string, mode: "700" | "600", uid: number | undefined, platform: NodeJS.Platform): Finding[] {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return [];
    const shared = (stat.mode & 0o077) !== 0;
    const otherOwner = uid !== undefined && stat.uid !== uid;
    if (!shared && !otherOwner) return [];
    const reasons: string[] = [];
    const fixes: string[] = [];
    if (otherOwner) {
      reasons.push(`owned by UID ${stat.uid}, expected UID ${uid}`);
      fixes.push(shellLine(["sudo", "chown", String(uid), path], platform));
    }
    if (shared) {
      reasons.push(`mode 0${(stat.mode & 0o777).toString(8).padStart(3, "0")} grants group or other access`);
      fixes.push(shellLine(["chmod", mode, path], platform));
    }
    return [{ path, reason: reasons.join(". "), fix: fixes.join(" && ") }];
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    return [{ path, reason: `could not read permissions${code ? ` (${code})` : ""}` }];
  }
}

/** Reads the identity's own paths without changing them. Missing paths are common before launch. */
export function profilePermissionFindings(
  id: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  extraProfile?: string,
): Finding[] {
  if (platform === "win32") return [];
  const uid = process.getuid?.();
  const dirs = new Set([identityDir(id, env), identityStateDir(id, env)]);
  if (extraProfile) dirs.add(extraProfile);
  return [
    ...[...dirs].flatMap((dir) => checkPath(dir, "700", uid, platform)),
    ...checkPath(vaultPath(id, env), "600", uid, platform),
  ];
}

export function reportProfilePermissions(id: string, env: NodeJS.ProcessEnv, extraProfile?: string): void {
  if (!profilePermissionsEnabled(undefined, env)) return;
  const program = names().browser;
  if (process.platform === "win32") {
    process.stderr.write(`${program}: ${PROFILE_PERMISSIONS_SKIP}\n`);
    return;
  }
  for (const { path, reason, fix } of profilePermissionFindings(id, env, process.platform, extraProfile)) {
    process.stderr.write(`${program}: profile permissions: ${path}: ${reason}.${fix ? ` Run ${fix}` : ""}\n`);
  }
}
