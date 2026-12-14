import { $, path } from "zx";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHostContainerClient } from "@avm/shared/host-client";
import {
  AVM_HOME,
  REPO_ROOT,
  avmAgentsMdFile,
  avmFilesDir,
  avmMirrorsDir,
  avmVolumesDir,
} from "./config.ts";
import { type AvmConfig, loadAvmConfig } from "./config-file.ts";
import { ensureDaemonRunning } from "./daemon.ts";

const distDir = dirname(fileURLToPath(import.meta.url));

/**
 * Register a container with the daemon and return its token.
 */
export async function registerContainer(name: string): Promise<string> {
  const { port, secret } = await ensureDaemonRunning();
  const client = createHostContainerClient(port, secret);
  const response = await client.registerContainer({ name });
  return response.token;
}

/**
 * Unregister a container from the daemon. Errors are silently ignored
 * (the daemon may not be running during cleanup).
 */
export async function unregisterContainer(name: string): Promise<void> {
  try {
    const { port, secret } = await ensureDaemonRunning();
    const client = createHostContainerClient(port, secret);
    await client.unregisterContainer({ name });
  } catch {
    // Daemon might not be running during cleanup — that's OK.
  }
}

/**
 * Ensure host-side `~/.avm/` scaffolding exists so docker volume mounts
 * don't fail on missing source dirs. Creates the standard subdirectories,
 * migrates any legacy `~/.avm/system/` layout to the new flat layout,
 * and (re)generates `~/.avm/AGENTS.md` from the current config.
 */
export function ensureHostScaffolding(): void {
  const requiredDirs = [
    avmMirrorsDir,
    avmVolumesDir,
    avmFilesDir,
    path.join(AVM_HOME, "build-context"),
  ];
  for (const dir of requiredDirs) {
    mkdirSync(dir, { recursive: true });
  }
  migrateLegacyLayout();
  const config = loadAvmConfig();
  generateAgentsMd(config);
}

type LegacyMove = {
  src: string;
  dst: string;
  /** Volume-line representation used in the migration hint snippet (`- name:target`). */
  volumeLine: string;
};

function migrateLegacyLayout(): void {
  const legacySystem = path.join(AVM_HOME, "system");
  if (!existsSync(legacySystem)) return;

  const moves: LegacyMove[] = [
    {
      src: path.join(legacySystem, "credentials", "ssh"),
      dst: path.join(avmVolumesDir, "ssh"),
      volumeLine: "- ssh:~/.ssh",
    },
    {
      src: path.join(legacySystem, "credentials", "git"),
      dst: path.join(avmVolumesDir, "git"),
      volumeLine: "- git:~/.config/git",
    },
    {
      src: path.join(legacySystem, "claude"),
      dst: path.join(avmVolumesDir, "claude"),
      volumeLine: "- claude:~/.claude",
    },
    {
      src: path.join(legacySystem, "claude.json"),
      dst: path.join(avmVolumesDir, "claude.json"),
      volumeLine: "- claude.json:~/.claude.json",
    },
  ];

  const collisions: { src: string; dst: string }[] = [];
  for (const m of moves) {
    if (existsSync(m.src)) {
      if (existsSync(m.dst)) {
        console.log(
          `    [migrate] ${m.dst} already exists — skipped move of ${m.src}`,
        );
        collisions.push({ src: m.src, dst: m.dst });
      } else {
        mkdirSync(path.dirname(m.dst), { recursive: true });
        renameSync(m.src, m.dst);
        console.log(`    [migrate] ${m.src} → ${m.dst}`);
      }
    }
  }

  // Old CLAUDE.md is regenerated as AGENTS.md by ensureHostScaffolding —
  // delete the legacy file so it doesn't linger.
  const legacyClaudeMd = path.join(legacySystem, "CLAUDE.md");
  if (existsSync(legacyClaudeMd)) {
    rmSync(legacyClaudeMd);
  }

  // Best-effort cleanup of now-empty legacy dirs.
  try {
    rmdirSync(path.join(legacySystem, "credentials"));
  } catch {
    // Not empty or already gone — ignore.
  }
  try {
    rmdirSync(legacySystem);
  } catch {
    // Not empty or already gone — ignore.
  }

  printMigrationHintIfNeeded(moves);
  printCollisionNoticeIfNeeded(collisions);
}

function printCollisionNoticeIfNeeded(
  collisions: { src: string; dst: string }[],
): void {
  if (collisions.length === 0) return;
  // Compute a column width so the "(legacy)" / "(new — will be used)"
  // annotations line up regardless of path lengths.
  const width = Math.max(...collisions.map((c) => c.src.length), ...collisions.map((c) => c.dst.length));
  console.log();
  console.log(
    "==> Legacy data left in place — both paths exist:",
  );
  for (const c of collisions) {
    console.log(`      ${c.src.padEnd(width)}  (legacy)`);
    console.log(`      ${c.dst.padEnd(width)}  (new — will be used)`);
  }
  console.log(
    "    Inspect the legacy path and either delete it, or move its contents",
  );
  console.log("    into the new path manually.");
  console.log();
}

function printMigrationHintIfNeeded(allMoves: LegacyMove[]): void {
  // Determine which moves landed (dst exists, regardless of whether we
  // moved it just now or in a previous run).
  const landed = allMoves.filter((m) => existsSync(m.dst));
  if (landed.length === 0) return;

  const config = loadAvmConfig();
  const declaredSources = new Set(
    config.volumes.map((v) => v.source.replace(/^\/+/, "")),
  );
  const undeclared = landed.filter((m) => {
    // m.volumeLine looks like "- ssh:~/.ssh"; the source token is "ssh".
    const source = m.volumeLine.replace(/^- /, "").split(":")[0];
    return !declaredSources.has(source);
  });
  if (undeclared.length === 0) return;

  console.log();
  console.log(
    "==> Legacy ~/.avm/system layout detected. Files moved to ~/.avm/volumes.",
  );
  console.log(
    "    Declare them in ~/.avm/config.yaml to restore previous behaviour:",
  );
  console.log();
  console.log("      agents_md: ~/CLAUDE.md");
  console.log("      skills_dir: ~/.claude/skills");
  console.log("      volumes:");
  for (const m of undeclared) {
    console.log(`        ${m.volumeLine}`);
  }
  console.log("      integrations:");
  console.log(
    "        claude_notifications: true   # if previously enabled",
  );
  console.log(
    "        claude_desktop: true         # if previously enabled",
  );
  console.log();
  console.log("    Or copy examples/config.yaml as a starting point.");
  console.log();
}

/**
 * Post-creation setup run after `docker run` or `docker start`.
 * Persists the container PATH and AVM_* env vars for SSH, then symlinks
 * image-shipped skills into each configured skills_dir. (avm-bridge needs no
 * setup here — it's a Dockerfile symlink into the read-only dist/ mount,
 * already executable from the build.)
 */
export async function applyPostCreationSetup(
  containerName: string,
): Promise<void> {
  // --- Persist the container PATH and AVM_* env vars for SSH sessions ---
  // Docker container env vars (set via `docker run -e`) are only inherited by
  // `docker exec` sessions. SSH sessions start fresh shells that don't see
  // them. Persist the image-composed PATH as well as AVM's runtime variables
  // in /etc/environment (read by pam_env for all session types) so every SSH
  // session — interactive, non-interactive, login or not — picks them up.
  // Reading PATH from the running container keeps user Dockerfiles
  // authoritative instead of hardcoding tool-specific directories in avm.
  const sshEnvironmentSetup = `
set -e
container_path="$(printenv PATH)"
sed -i -e '/^PATH=/d' -e '/^AVM_/d' /etc/environment
printf 'PATH="%s"\n' "$container_path" >> /etc/environment
env | grep '^AVM_' >> /etc/environment
`;
  await $({ input: sshEnvironmentSetup })`docker exec -i -u root ${containerName} bash`;

  // --- Symlink image-shipped skills into configured skills_dir(s) ---
  const config = loadAvmConfig();
  for (const raw of config.skills_dir) {
    const target = resolveContainerPath(raw);
    await $`docker exec ${containerName} bash -c ${
      `mkdir -p "${target}" && ` +
      `for d in /opt/avm/skills/*/; do ` +
      `ln -sfn "$d" "${target}/$(basename "$d")"; ` +
      `done`
    }`;
  }
}

/** Start the inner Docker daemon when the user has opted into eager startup. */
export async function startDockerDaemonIfConfigured(
  containerName: string,
  config: AvmConfig,
): Promise<void> {
  if (!config.docker.start_daemon) return;

  console.log(`==> Starting Docker daemon in ${containerName}...`);
  await $`docker exec -u root ${containerName} /opt/avm/start-dockerd.sh`;
}

/** Optional container-local hook executed as root on `avm create` and `avm start`. */
export const CONTAINER_ON_START_HOOK = "/etc/avm/on-start.sh";

/**
 * Run `/etc/avm/on-start.sh` inside the container when present and executable.
 * Runs after `/etc/environment` and `sshd` setup so container-local services
 * see the synced PATH and `AVM_*` variables while SSH remains available if
 * the hook fails.
 */
export async function runContainerOnStartHook(
  containerName: string,
): Promise<void> {
  const check =
    await $`docker exec -u root ${containerName} test -x ${CONTAINER_ON_START_HOOK}`
      .nothrow()
      .quiet();
  if (check.exitCode !== 0) return;

  console.log(`==> Running ${CONTAINER_ON_START_HOOK} in ${containerName}...`);
  await $({ stdio: "inherit" })`docker exec -u root ${containerName} ${CONTAINER_ON_START_HOOK}`;
}

/**
 * Generate the host-side `~/.avm/AGENTS.md` that every container sees
 * mounted to each path declared in `config.agents_md`. Updates propagate
 * to running containers immediately.
 *
 * Static content comes from `templates/agents.md`. This function appends
 * dynamic sections (e.g. host services listing).
 */
export function generateAgentsMd(config: AvmConfig): void {
  const template = readFileSync(
    join(REPO_ROOT, "templates", "agents.md"),
    "utf-8",
  );

  const parts = [template.trimEnd()];

  const serviceEntries = Object.entries(config.services);
  if (serviceEntries.length > 0) {
    parts.push("");
    parts.push("## Host services");
    parts.push("");
    parts.push("The following services are available on the host via `avm-bridge`.");
    parts.push("Consult the avm-services skill for usage.");
    parts.push("");
    for (const [name, svc] of serviceEntries) {
      const endpoint = svc.endpoint
        ? ` Its container endpoint is available through \`avm-bridge service endpoint ${name}\` ` +
          `(or \`--ipv4\` for clients that require a numeric host).`
        : "";
      parts.push(
        `- **${name}** — host service (health check: \`${svc.check.tcp}\`). ` +
          "Manage it with `avm-bridge service`; the health-check address is not a container endpoint." +
          endpoint,
      );
    }
  }

  parts.push("");

  writeFileSync(avmAgentsMdFile, parts.join("\n"));
}

/**
 * Build the `-v` flag array for `docker run`. Encodes the fixed avm
 * machinery mounts, the generated AGENTS.md mounted to each target in
 * `config.agents_md`, and user-configured volumes from config.yaml.
 *
 * Returns a flat array like `["-v", "src:dst", "-v", "src:dst", ...]`.
 */
export function getDockerMountArgs(config: AvmConfig): string[] {
  const args: string[] = [];

  // Fixed avm-machinery mounts.
  // Mount the whole built dist/ directory (read-only), not just
  // avm-bridge.mjs. A single-file bind mount binds to the host file's inode
  // at `docker run` time, so a host `pnpm build` (tsdown replaces the file)
  // detaches it in every running container and `avm-bridge` vanishes. A
  // directory mount resolves files by path on each access, so rebuilds are
  // picked up live. `/usr/local/bin/avm-bridge` is a symlink into this dir,
  // created in core.Dockerfile.
  args.push("-v", `${distDir}:/opt/avm/dist:ro`);
  args.push("-v", `${avmMirrorsDir}:/home/agent/mirrors`);
  args.push("-v", `${avmFilesDir}:/home/agent/.avm-files`);

  // Generated guidance file mounted to each configured target.
  for (const target of config.agents_md) {
    args.push("-v", `${avmAgentsMdFile}:${resolveContainerPath(target)}`);
  }

  // User-declared volumes.
  for (const volume of config.volumes) {
    const resolvedSource = volume.source.startsWith("/")
      ? volume.source
      : path.join(avmVolumesDir, volume.source);
    const resolvedTarget = resolveContainerPath(volume.target);
    if (!existsSync(resolvedSource)) {
      console.warn(
        `    [warn] volume source missing: ${resolvedSource} — skipping mount to ${resolvedTarget}`,
      );
      continue;
    }
    args.push("-v", `${resolvedSource}:${resolvedTarget}`);
  }
  return args;
}

function resolveContainerPath(raw: string): string {
  if (raw.startsWith("/")) return raw;
  if (raw.startsWith("~/")) return `/home/agent/${raw.slice(2)}`;
  return `/home/agent/${raw}`;
}
