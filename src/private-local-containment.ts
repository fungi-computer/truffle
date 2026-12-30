import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { userInfo } from "node:os";
import {
  LocalBwrapUnavailable,
  type NativeSourceReader,
} from "./private-local-bwrap.js";
import { nativeSandboxHost } from "./private-local-host-support.js";
import {
  createNativePayloadStaging,
  type NativePayloadStaging,
} from "./private-local-native-staging.js";
import { linuxSandboxCommand } from "./private-local-linux-sandbox.js";
import { seatbeltCommand } from "./private-local-seatbelt.js";
import {
  sandboxWrites,
  type SandboxWrites,
} from "./private-local-sandbox-refusal.js";
import {
  sandboxPolicy,
  linuxSandboxProfile,
  UnsafeGitMarker,
  UnsafeHomeFolder,
  UnsafeHostCode,
  UnsafeNativePayload,
  UnsafeSandboxFolder,
} from "./private-local-sandbox-policy.js";
import { z } from "zod";
import type { LocalPermissionMode } from "./private-local-permission-mode.js";

export const sandboxUnavailableReasonSchema = z.strictObject({
  kind: z.enum([
    "unsupported",
    "install",
    "home-folder",
    "folder",
    "startup-refused",
  ]),
  message: z.string(),
  /** The cause and its fix without Spore's own flags, for other hosts to show. */
  diagnosis: z.string().optional(),
});

export type SandboxUnavailableReason = z.output<
  typeof sandboxUnavailableReasonSchema
>;

export class LocalSandboxUnavailable extends Error {
  override readonly name = "LocalSandboxUnavailable";
  constructor(readonly reason: SandboxUnavailableReason) {
    super(`Local sandbox unavailable: ${reason.message}`);
  }
}

/**
 * The staging of a host that cannot run the sandbox: it reads no native
 * package, and every use refuses with the host's own reason, so a sandboxed
 * mode is turned away before any Agent command or Files helper runs.
 */
function createUnsupportedHostStaging(message: string): NativePayloadStaging {
  const refuse = (): never => {
    throw new LocalSandboxUnavailable({ kind: "unsupported", message });
  };
  return {
    admitProject: refuse,
    patch: refuse,
    linux: refuse,
    probeFilter: refuse,
    close: () => undefined,
  };
}

/** The service's or one probe's staging: the host's refusal where it cannot sandbox. */
export function stageNativeForHost(
  project: string,
  readNativeSource?: NativeSourceReader,
): NativePayloadStaging {
  const host = nativeSandboxHost();
  return host.kind === "unsupported"
    ? createUnsupportedHostStaging(host.reason)
    : createNativePayloadStaging(project, readNativeSource);
}

export type SandboxCommand = Readonly<{
  executable: string;
  args: readonly string[];
  environment: Readonly<{
    TMPDIR: string;
    SSH_AUTH_SOCK?: string;
    /** Darwin only: Linux passes it to bwrap as an argument. */
    FUNGI_SANDBOX?: string;
  }>;
  /** Linux only: feed these verified bytes to fd3; never inherit arbitrary fds. */
  seccompFilter?: Uint8Array;
  /** What this launch may write, to recognise a refusal in its output. */
  writes: SandboxWrites;
}>;

/** Existing foreground/background owners retain process and cancellation lifetime. */
export type LocalSandbox = Readonly<{
  command(
    cwd: string,
    argv: readonly [string, ...string[]],
    readOnlyHelperFile?: string,
    readOnlyFiles?: readonly string[],
  ): SandboxCommand;
  close(): void;
}>;

export type SandboxAdmission =
  | Readonly<{ state: "ready"; sandbox: LocalSandbox }>
  | Readonly<{ state: "unavailable"; reason: SandboxUnavailableReason }>;

export function sandboxUnavailableReason(
  cause: unknown,
): SandboxUnavailableReason {
  // An owner that already knows why the sandbox is unavailable says so itself.
  if (cause instanceof LocalSandboxUnavailable) return cause.reason;
  if (cause instanceof UnsafeGitMarker)
    return { kind: "folder", message: cause.message };
  if (cause instanceof UnsafeSandboxFolder)
    return { kind: "folder", message: cause.message };
  if (cause instanceof UnsafeHomeFolder)
    return { kind: "home-folder", message: cause.message };
  if (cause instanceof UnsafeHostCode)
    return { kind: "install", message: cause.message };
  if (cause instanceof UnsafeNativePayload)
    return { kind: "install", message: cause.message };
  if (cause instanceof LocalBwrapUnavailable)
    return { kind: cause.reason, message: cause.message };
  return {
    kind: "startup-refused",
    message:
      cause instanceof Error ? cause.message : "Sandbox preparation failed.",
    // Unrecognised exception text stays on this side of the Computer's pipe.
    diagnosis: "The sandbox could not be prepared.",
  };
}

/** bwrap's own words when the kernel or container refuses its namespaces. */
const namespaceRefusal =
  /^bwrap: .*(?:uid map|gid map|new namespace|namespace failed|RTM_NEWADDR|mount proc on|make \/ slave)/imu;

/** The two host facts that decide which namespace fix is true here. */
export type LinuxSandboxHost = Readonly<{
  appArmorRestrictsNamespaces: boolean;
  docker: boolean;
}>;

function linuxSandboxHost(): LinuxSandboxHost {
  const sysctl = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
  return {
    appArmorRestrictsNamespaces:
      existsSync(sysctl) && readFileSync(sysctl, "utf8").trim() === "1",
    docker: existsSync("/.dockerenv"),
  };
}

/** Only fixes for causes this host actually shows; none is a guess. */
function namespaceFixes(host: LinuxSandboxHost): readonly string[] {
  const fixes: string[] = [];
  if (host.appArmorRestrictsNamespaces)
    fixes.push(
      `AppArmor restricts unprivileged user namespaces here: run \`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\`${host.docker ? " on the Docker host" : ""}; this lifts the limit for every program on this machine until you restart it.`,
    );
  if (host.docker)
    fixes.push(
      "Docker is refusing user namespaces: start the container with `--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined`; this turns off most of Docker's protection for this container.",
    );
  return fixes;
}

function startupRefusal(
  mode: Exclude<LocalPermissionMode, "full-access">,
  platform: "linux" | "darwin",
  stderr: string,
  detail: string,
  host: () => LinuxSandboxHost,
): SandboxUnavailableReason {
  const name = mode === "workspace" ? "Workspace" : "Read-only";
  const kind = "startup-refused";
  if (platform === "darwin")
    return {
      kind,
      diagnosis: `The Seatbelt profile probe failed: ${detail}`,
      message: `${name} on this Mac needs a working sandbox-exec profile probe; use --yolo or check the failed Seatbelt profile probe. ${detail}`,
    };
  const fixes = namespaceRefusal.test(stderr) ? namespaceFixes(host()) : [];
  if (fixes.length > 0) {
    const diagnosis = `${fixes.join(" ")} ${detail}`;
    return {
      kind,
      diagnosis,
      message: `${name} on this Linux host cannot start its sandbox; fix the cause or use --yolo. ${diagnosis}`,
    };
  }
  return {
    kind,
    diagnosis: `The sandbox's startup check failed: ${detail}`,
    message: `${name} on this Linux host needs a working bwrap installation; use --yolo or fix the sandbox installation. ${detail}`,
  };
}

/**
 * The caller already owns the person's auto-approve choice. This module has no
 * mode, setting, bare-command branch, PATH fallback or permission to widen it.
 * A ready result proves only that the backend can start, not the escape matrix.
 */
export function establishLocalSandbox(
  input: Readonly<{
    project: string;
    /** Absolute folder selected by the Local owner. */
    folder: string;
    mode: Exclude<LocalPermissionMode, "full-access">;
    temporaryDirectory: string;
    platform?: string;
    loopbackListener?: boolean;
  }>,
  staging?: NativePayloadStaging,
  /** Host startup probe; a Linux command-generation test can supply its own runner. */
  runProbe?: (command: SandboxCommand) => Readonly<{
    status: number | null;
    stderr: string;
    signal: string | null;
    error?: Error;
  }>,
  /** Read only after a refused probe; tests supply the two facts. */
  host: () => LinuxSandboxHost = linuxSandboxHost,
): SandboxAdmission {
  try {
    sandboxPolicy(input.project, input.folder);
  } catch (cause) {
    return {
      state: "unavailable",
      reason: {
        kind: "folder",
        message:
          cause instanceof Error ? cause.message : "Invalid sandbox folder.",
      },
    };
  }
  const platform = input.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin")
    return {
      state: "unavailable",
      reason: {
        kind: "unsupported",
        message: `${input.mode === "workspace" ? "Workspace" : "Read-only"} on ${platform} needs a supported OS sandbox; use --yolo or run on macOS/Linux.`,
        diagnosis: `The sandbox runs on macOS and Linux, not ${platform}.`,
      },
    };

  let native: NativePayloadStaging | undefined;
  try {
    native =
      staging ??
      (platform === "linux" ? stageNativeForHost(input.project) : undefined);
    const environmentTmp =
      platform === "linux" ? "/tmp" : input.temporaryDirectory;
    let closed = false;
    const sandbox: LocalSandbox = {
      command: (cwd, argv, readOnlyHelperFile, readOnlyFiles) => {
        if (closed)
          throw new LocalSandboxUnavailable({
            kind: "startup-refused",
            message: "Sandbox has been closed.",
          });
        // Failed/incomplete authority discovery is not an unavailable backend:
        // it must not turn into an authorized unsandboxed retry.
        const policy = sandboxPolicy(input.project, input.folder);
        try {
          const profile = linuxSandboxProfile(
            policy,
            input.mode,
            input.temporaryDirectory,
            process.env,
            userInfo().homedir,
            platform,
          );
          const linuxPayload =
            platform === "linux" ? native?.linux(profile) : undefined;
          const stagedHelper =
            readOnlyHelperFile === undefined
              ? undefined
              : native?.patch(readOnlyHelperFile);
          const stagedArgv: readonly [string, ...string[]] =
            stagedHelper === undefined
              ? argv
              : [
                  argv[0] === readOnlyHelperFile ? stagedHelper : argv[0],
                  ...argv
                    .slice(1)
                    .map((argument) =>
                      argument === readOnlyHelperFile ? stagedHelper : argument,
                    ),
                ];
          const launch =
            linuxPayload !== undefined
              ? linuxSandboxCommand(
                  profile,
                  linuxPayload,
                  cwd,
                  stagedArgv,
                  undefined,
                  stagedHelper,
                  readOnlyFiles,
                )
              : seatbeltCommand(profile, stagedArgv, input.loopbackListener);
          let environment: SandboxCommand["environment"] = {
            TMPDIR: environmentTmp,
          };
          // bwrap sets this itself; Seatbelt passes the environment through.
          if (platform === "darwin")
            environment = {
              TMPDIR: environmentTmp,
              FUNGI_SANDBOX: input.mode,
            };
          if (platform === "linux" && profile.sshAgentSocket !== undefined)
            environment = {
              TMPDIR: environmentTmp,
              SSH_AUTH_SOCK: profile.sshAgentSocket,
            };
          return {
            ...launch,
            environment,
            writes: sandboxWrites(profile, platform),
          };
        } catch (cause) {
          throw new LocalSandboxUnavailable(sandboxUnavailableReason(cause));
        }
      },
      close: () => {
        if (closed) return;
        closed = true;
        if (staging === undefined) native?.close();
      },
    };
    const command = sandbox.command(realpathSync(input.folder), [
      "/usr/bin/true",
    ]);
    let filterDescriptor: number | undefined;
    const probe = () => {
      if (command.seccompFilter !== undefined) {
        const path = native?.probeFilter(command.seccompFilter);
        if (path === undefined)
          throw new Error("No Linux filter staging owner");
        filterDescriptor = openSync(path, "r");
      }
      return spawnSync(command.executable, [...command.args], {
        cwd: input.folder,
        env: { ...command.environment },
        encoding: "utf8",
        timeout: 5_000,
        // Node's maintained spawn allowlist closes every other inherited fd.
        // bwrap loads and closes fd3 before exec (seccomp_program_new).
        stdio: [
          "ignore",
          "pipe",
          "pipe",
          ...(filterDescriptor === undefined ? [] : [filterDescriptor]),
        ],
      });
    };
    const result = (() => {
      try {
        return runProbe?.(command) ?? probe();
      } finally {
        if (filterDescriptor !== undefined) closeSync(filterDescriptor);
      }
    })();
    if (result.status !== 0) {
      sandbox.close();
      const stderr = result.error === undefined ? result.stderr.trim() : "";
      const detail =
        result.error?.message ??
        (stderr.length > 0
          ? stderr
          : `Sandbox startup exited ${String(result.status)} (${String(result.signal)}).`);
      return {
        state: "unavailable",
        reason: startupRefusal(input.mode, platform, stderr, detail, host),
      };
    }
    return { state: "ready", sandbox };
  } catch (cause) {
    if (staging === undefined) native?.close();
    return {
      state: "unavailable",
      reason:
        cause instanceof LocalSandboxUnavailable
          ? cause.reason
          : sandboxUnavailableReason(cause),
    };
  }
}
