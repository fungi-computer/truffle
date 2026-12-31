import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import type { NativeSourceReader } from "./private-local-bwrap.js";
import { z } from "zod";
import {
  establishLocalSandbox,
  LocalSandboxUnavailable,
  stageNativeForHost,
  sandboxUnavailableReason,
  sandboxUnavailableReasonSchema,
  type SandboxUnavailableReason,
  type LocalSandbox,
  type SandboxCommand,
} from "./private-local-containment.js";
import type { LocalPermissionMode } from "./private-local-permission-mode.js";
import type { LocalSandboxWrites } from "./private-invocation-files.js";
import {
  protectedSandboxPaths,
  fungiHiddenRecords,
  assertHostCodeOutsideAgent,
  UnsafeHostCode,
  resolveAgentFolder,
  sandboxPolicy,
  agentSandboxTemporaryDirectory,
} from "./private-local-sandbox-policy.js";
import type { NativePayloadStaging } from "./private-local-native-staging.js";

/** Availability is not a hostile-program security or an approval status. */
export const sandboxStatusSchema = z.strictObject({
  mode: z.enum(["full-access", "workspace", "read-only"]),
  available: z.boolean(),
  reason: sandboxUnavailableReasonSchema.optional(),
  /** This Agent's store said Full access, but this computer never gave it. */
  savedFullAccessIgnored: z.literal(true).optional(),
});
export type LocalSandboxStatus = z.output<typeof sandboxStatusSchema>;

export type LocalSandboxControls = LocalSandboxWrites &
  Readonly<{
    assertReady(): void;
    assertModeReady(mode: LocalPermissionMode): void;
    status(): LocalSandboxStatus;
    close(): void;
  }>;

/** Refusal before an Agent Files write can be staged or dispatched. */
export class ProtectedLocalFilesPath extends Error {
  override readonly name = "ProtectedLocalFilesPath";
  constructor(readonly path: string) {
    super(`Files write targets a protected Local path: ${path}`);
  }
}

function contains(root: string, path: string) {
  const within = relative(root, path);
  return (
    !isAbsolute(within) && within !== ".." && !within.startsWith(`..${sep}`)
  );
}

/**
 * Native Local owns the live mode; the adapter owns only preparation.
 * Every consumer calls this authority immediately before launching or writing.
 */
export function createLocalSandboxControls(
  input: Readonly<{
    project: string;
    folder: string;
    agentId?: string;
    mode(): LocalPermissionMode;
    defaultReason?: z.output<typeof sandboxUnavailableReasonSchema> | undefined;
    platform?: string;
    /** Computerd's RPC listener; ordinary Agent commands keep networking denied on macOS. */
    loopbackListener?: boolean;
    readNativePatchSource?: NativeSourceReader;
    native?: NativePayloadStaging | undefined;
    /** Test-only hook for inspecting probe launches without native execution. */
    runProbe?: Parameters<typeof establishLocalSandbox>[2];
  }>,
): LocalSandboxControls {
  const mode = input.mode();
  const folder = resolveAgentFolder(input.project, input.folder);
  // Before an Agent store exists, a probe has a disposable temporary owner,
  // not a fabricated Local store identity.
  const temporaryOwner =
    input.agentId ??
    `probe-${String(process.pid)}-${process.hrtime.bigint().toString(36)}`;
  // The packed Node wrapper passes the paths it actually loaded. In source
  // runs this module is the executing host authority instead. Check before
  // staging or probing. Full access never calls this admission.
  const assertHostCode = () => {
    try {
      const launcher = process.env.FUNGI_LAUNCHER;
      const cli =
        launcher === undefined
          ? fileURLToPath(import.meta.url)
          : process.env.FUNGI_BUNDLED_CLI;
      if (cli === undefined)
        throw new UnsafeHostCode(
          "Packed CLI entry was not provided by the launcher; reinstall Fungi outside the project.",
        );
      assertHostCodeOutsideAgent(input.project, cli, launcher ?? cli);
    } catch (cause) {
      throw new LocalSandboxUnavailable(
        cause instanceof UnsafeHostCode
          ? sandboxUnavailableReason(cause)
          : {
              kind: "install",
              message: `Fungi host JavaScript identity cannot be verified (${cause instanceof Error ? cause.message : String(cause)}); reinstall Fungi using a copying install outside the project.`,
            },
      );
    }
  };
  if (mode !== "full-access") assertHostCode();
  let hostCodeAdmitted = mode !== "full-access";
  let temporaryDirectory =
    mode === "full-access"
      ? undefined
      : agentSandboxTemporaryDirectory(temporaryOwner, input.project);
  const platform =
    input.platform === undefined ? {} : { platform: input.platform };
  // Seatbelt commands need no native helper. Linux needs bubblewrap at startup;
  // either platform verifies the patch helper when a Files patch requests it.
  const needsNativeSandbox = (input.platform ?? process.platform) === "linux";
  const ownNative = () => {
    try {
      return stageNativeForHost(input.project, input.readNativePatchSource);
    } catch (cause) {
      throw new LocalSandboxUnavailable(sandboxUnavailableReason(cause));
    }
  };
  const admitNative = (staging: NativePayloadStaging | undefined) => {
    try {
      staging?.admitProject(input.project);
    } catch (cause) {
      throw new LocalSandboxUnavailable(sandboxUnavailableReason(cause));
    }
  };
  let native: NativePayloadStaging | undefined;
  let nativeAdmitted = false;
  let initial: ReturnType<typeof establishLocalSandbox> | undefined;
  try {
    if (mode !== "full-access") {
      native = input.native ?? (needsNativeSandbox ? ownNative() : undefined);
      admitNative(native);
      nativeAdmitted = native !== undefined;
      initial = establishLocalSandbox(
        {
          project: input.project,
          folder: folder.absolute,
          mode,
          temporaryDirectory:
            temporaryDirectory ??
            agentSandboxTemporaryDirectory(temporaryOwner, input.project),
          ...platform,
          loopbackListener: input.loopbackListener === true,
        },
        native,
        input.runProbe,
      );
    }
  } catch (cause) {
    try {
      if (input.native === undefined) native?.close();
    } finally {
      if (temporaryDirectory !== undefined)
        rmSync(temporaryDirectory, { recursive: true, force: true });
    }
    throw cause;
  }
  let sandbox: LocalSandbox | undefined =
    initial?.state === "ready" ? initial.sandbox : undefined;
  let preparedMode: LocalPermissionMode | undefined =
    sandbox === undefined ? undefined : mode;
  let unavailable =
    initial?.state === "unavailable" ? initial.reason : input.defaultReason;
  if (unavailable !== undefined) {
    if (temporaryDirectory !== undefined)
      rmSync(temporaryDirectory, { recursive: true, force: true });
    if (unavailable.kind === "folder") {
      if (input.native === undefined) native?.close();
      throw new Error(unavailable.message);
    }
    if (mode !== "full-access") {
      if (input.native === undefined) native?.close();
      throw new LocalSandboxUnavailable(unavailable);
    }
  }
  let closed = false;
  const assertFolder = () => {
    if (closed) throw new Error("Local sandbox owner is closed");
    try {
      const current = resolveAgentFolder(input.project, input.folder);
      if (current.absolute === folder.absolute) return;
      throw new Error("Local Agent folder authority changed while open");
    } catch (cause) {
      unavailable = {
        kind: "folder",
        message: cause instanceof Error ? cause.message : String(cause),
      };
      throw new LocalSandboxUnavailable(unavailable);
    }
  };
  function prepareSandbox(
    nextMode: Exclude<LocalPermissionMode, "full-access">,
  ) {
    if (sandbox !== undefined && preparedMode === nextMode) return;
    sandbox?.close();
    sandbox = undefined;
    if (!hostCodeAdmitted) {
      assertHostCode();
      hostCodeAdmitted = true;
    }
    native ??= input.native ?? (needsNativeSandbox ? ownNative() : undefined);
    if (!nativeAdmitted) {
      admitNative(native);
      nativeAdmitted = true;
    }
    temporaryDirectory ??= agentSandboxTemporaryDirectory(
      temporaryOwner,
      input.project,
    );
    const admission = establishLocalSandbox(
      {
        project: input.project,
        folder: folder.absolute,
        mode: nextMode,
        temporaryDirectory,
        ...platform,
        loopbackListener: input.loopbackListener === true,
      },
      native,
      input.runProbe,
    );
    if (admission.state === "ready") {
      sandbox = admission.sandbox;
      preparedMode = nextMode;
      unavailable = undefined;
    } else {
      unavailable = admission.reason;
      throw new LocalSandboxUnavailable(unavailable);
    }
  }
  function launch(
    cwd: string,
    argv: readonly [string, ...string[]],
    readOnlyHelperFile?: string,
    readOnlyFiles?: readonly string[],
  ): SandboxCommand | undefined {
    assertFolder();
    if (input.mode() === "full-access") return undefined;
    if (readOnlyHelperFile !== undefined && native === undefined) {
      if (!hostCodeAdmitted) {
        assertHostCode();
        hostCodeAdmitted = true;
      }
      native = ownNative();
      nativeAdmitted = false;
      sandbox?.close();
      sandbox = undefined;
    }
    prepareSandbox(input.mode() === "read-only" ? "read-only" : "workspace");
    if (sandbox !== undefined) {
      try {
        const command = sandbox.command(
          cwd,
          argv,
          readOnlyHelperFile,
          readOnlyFiles,
        );
        unavailable = undefined;
        return command;
      } catch (cause) {
        unavailable =
          cause instanceof LocalSandboxUnavailable
            ? cause.reason
            : sandboxUnavailableReason(cause);
        throw new LocalSandboxUnavailable(unavailable);
      }
    }
    if (unavailable === undefined)
      throw new Error("Local sandbox preparation produced no result");
    if (unavailable.kind === "folder") throw new Error(unavailable.message);
    throw new LocalSandboxUnavailable(unavailable);
  }
  const hiddenRecords = () =>
    fungiHiddenRecords(
      process.env,
      userInfo().homedir,
      input.platform ?? process.platform,
    );
  const assertReady = () => {
    if (input.mode() === "full-access") return;
    launch(folder.absolute, ["/usr/bin/true"]);
  };
  return {
    launch,
    assertReady,
    assertModeReady: (nextMode) => {
      if (nextMode === "full-access") return;
      assertFolder();
      prepareSandbox(nextMode);
      if (sandbox === undefined)
        throw new Error("Local sandbox preparation produced no result");
      sandbox.command(folder.absolute, ["/usr/bin/true"]);
    },
    hiddenRecords: () =>
      input.mode() === "full-access"
        ? []
        : protectedSandboxPaths(hiddenRecords()),
    assertWrite: (paths) => {
      if (input.mode() === "full-access") return;
      assertReady();
      const policy = sandboxPolicy(input.project, folder.absolute);
      const protectedPaths = protectedSandboxPaths([
        ...policy.readOnly,
        join(policy.writableRoot, ".git"),
        ...hiddenRecords(),
      ]);
      // Workspace's memory folder is excepted from its own .fungi only.
      const memory = input.mode() === "workspace" ? policy.memory : undefined;
      const ownFungi = join(policy.writableRoot, ".fungi");
      for (const path of paths) {
        const target = resolve(path);
        const inMemory = memory !== undefined && contains(memory, target);
        if (
          !contains(policy.writableRoot, target) ||
          protectedPaths.some(
            (protectedPath) =>
              !(inMemory && protectedPath === ownFungi) &&
              contains(protectedPath, target),
          )
        )
          throw new ProtectedLocalFilesPath(target);
      }
    },
    status: () => {
      if (closed) throw new Error("Local sandbox owner is closed");
      return unavailable === undefined
        ? { mode: input.mode(), available: true }
        : { mode: input.mode(), available: false, reason: unavailable };
    },
    close: () => {
      if (closed) return;
      closed = true;
      try {
        sandbox?.close();
      } finally {
        if (input.native === undefined) native?.close();
        if (temporaryDirectory !== undefined)
          rmSync(temporaryDirectory, { recursive: true });
      }
    },
  };
}

/** Said once when a store's Full access did not come from this computer. */
export const savedFullAccessIgnoredNotice =
  "This Agent's saved Full access wasn't given on this computer, so it opened in Workspace. /permissions changes it.";

const sandboxFixes = {
  unsupported:
    "To get the sandbox, run fungi on macOS or on Linux with glibc 2.35 or newer.",
  install:
    "To get the sandbox, reinstall Fungi with npm install -g outside the folders you work in, or start fungi in a project folder that does not contain the install.",
  "home-folder": "Start fungi inside a project folder to get the sandbox.",
  folder: "To get the sandbox, start fungi in another folder.",
  "startup-refused":
    "To get the sandbox, fix that error and start fungi again. On Linux, a common cause is that unprivileged user namespaces are turned off.",
} satisfies Record<SandboxUnavailableReason["kind"], string>;

/** What a person is told when commands run unsandboxed because it cannot start. */
export function sandboxFullAccessNotice(reason: SandboxUnavailableReason) {
  const cause = reason.message.replace(/\.+$/u, "");
  const said =
    reason.kind === "home-folder"
      ? cause
      : `The sandbox couldn't start here (${cause})`;
  return {
    what: `${said}, so commands run with full access to this computer.`,
    fix: sandboxFixes[reason.kind],
  };
}

/** Probe a fresh Agent before deciding its mode; never treat an unavailable backend as a sandboxed run. */
export function probeLocalSandbox(
  project: string,
  folder: string,
  native?: NativePayloadStaging,
): SandboxUnavailableReason | undefined {
  // Starting the Linux sandbox creates `.fungi`; asking must leave no folder.
  const markers = [project, resolveAgentFolder(project, folder).absolute].map(
    (path) => join(path, ".fungi"),
  );
  const absent = markers.filter((path) => !existsSync(path));
  try {
    const controls = createLocalSandboxControls({
      project,
      folder,
      mode: () => "workspace",
      native,
    });
    controls.close();
    return undefined;
  } catch (cause) {
    if (cause instanceof LocalSandboxUnavailable) return cause.reason;
    throw cause;
  } finally {
    for (const path of new Set(absent))
      if (existsSync(path) && readdirSync(path).length === 0) rmdirSync(path);
  }
}
