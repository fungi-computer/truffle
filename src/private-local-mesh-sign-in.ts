import type { PrivateLocalConfigRoot } from "./private-local-config-root.js";
import { capturePrivateLocalConfigRoot } from "./private-local-config-root.js";
import {
  createLocalMachineEnrollmentAccount,
  freshFungiAccess,
  fungiAccessExpiry,
  readFungiAccountTeams,
} from "./private-fungi-account.js";
import { FungiSignInRequiredError } from "./private-fungi-auth-error.js";
import {
  MachineRebindRefused,
  rebindPrivateLocalMesh,
} from "./private-local-mesh-enrollment.js";
import type { LocalMachineEnrollment } from "./private-local-mesh-record.js";

/** The Hub ends a login whose refresh token has gone 30 days unrotated. */
const loginLifetimeMs = 30 * 24 * 60 * 60_000;

type EnrolledRecord = Extract<LocalMachineEnrollment, { state: "enrolled" }>;

/**
 * The person's sign-in behind an enrolled machine. Each answer is the sentence
 * to show when that sign-in cannot keep the machine on its Team, or undefined.
 * The same question is not asked again until the saved credential changes.
 */
export function createMachineSignIn(options: {
  credentialPath: string;
  configRoot: PrivateLocalConfigRoot;
  signal?: AbortSignal | undefined;
}) {
  const { signal, ...account } = options;
  const answered = new Map<
    string,
    { expiry: number | undefined; notice: string }
  >();

  function endedNotice(expiry: number | undefined): string {
    // The date is known only when the login ran out by age. A sign-out
    // from elsewhere ends it earlier, on a day this machine never learns.
    const ranOut = (expiry ?? Infinity) + loginLifetimeMs;
    const when =
      ranOut <= Date.now()
        ? `ended on ${new Date(ranOut).toISOString().slice(0, 10)}`
        : "has ended";
    return `This computer's sign-in ${when}. Run fungi login.`;
  }

  /** The Team's name when this sign-in can see it. */
  async function teamName(origin: string, teamId: string): Promise<string> {
    const { teams } = await readFungiAccountTeams(account);
    const team = teams.find((candidate) => candidate.teamId === teamId);
    return team?.name ?? `the Team at ${origin}`;
  }

  async function refusedNotice(
    refusal: MachineRebindRefused,
    origin: string,
    teamId: string,
  ): Promise<string> {
    if (refusal.reason === "no_access")
      return "This computer is linked to a Team this sign-in cannot use. Run fungi login as the member who linked it, or run fungi logout to remove the link.";
    const team = await teamName(origin, teamId);
    return refusal.reason === "another_member"
      ? `This computer is linked to another member of ${team}. Ask them to run fungi login on it, or run fungi logout to remove their link.`
      : `This computer was removed from ${team}. Run fungi logout to clear its old link.`;
  }

  async function ask(
    question: string,
    act: () => Promise<void>,
    explain: (cause: MachineRebindRefused) => Promise<string>,
  ): Promise<string | undefined> {
    const expiry = await fungiAccessExpiry(options.credentialPath);
    const prior = answered.get(question);
    if (prior !== undefined && prior.expiry === expiry) return prior.notice;
    let notice: string;
    try {
      await act();
      answered.delete(question);
      return undefined;
    } catch (cause) {
      if (cause instanceof FungiSignInRequiredError)
        notice = endedNotice(expiry);
      else if (cause instanceof MachineRebindRefused)
        notice = await explain(cause);
      else throw cause;
    }
    answered.set(question, { expiry, notice });
    return notice;
  }

  return {
    renew: (origin: string) =>
      ask(
        "renew",
        async () => {
          await freshFungiAccess(origin, account);
        },
        (refusal) => Promise.reject(refusal),
      ),
    rebind: (origin: string, record: EnrolledRecord) =>
      ask(
        record.deviceId,
        () => rebindPrivateLocalMesh(record, { ...account, origin, signal }),
        (refusal) => refusedNotice(refusal, origin, record.scopeId),
      ),
  };
}

/**
 * For a foreground check: why an enrolled machine is off its Team, if its
 * sign-in is the cause. Asking the Hub also moves the machine to a newer
 * sign-in of the same member. An aborted check answers nothing at once; a
 * token refresh already under way still finishes and is saved.
 */
export async function readMachineSignInNotice(input: {
  credentialPath: string;
  configRoot?: PrivateLocalConfigRoot;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const { signal } = input;
  if (signal === undefined) return await askForMachines(input);
  if (signal.aborted) return undefined;
  const gaveUp = new Promise<undefined>((resolve) => {
    signal.addEventListener(
      "abort",
      () => {
        resolve(undefined);
      },
      { once: true },
    );
  });
  return await Promise.race([askForMachines(input), gaveUp]);
}

async function askForMachines(input: {
  credentialPath: string;
  configRoot?: PrivateLocalConfigRoot;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const options = {
    credentialPath: input.credentialPath,
    configRoot: input.configRoot ?? capturePrivateLocalConfigRoot(),
    signal: input.signal,
  };
  const saved = await createLocalMachineEnrollmentAccount(
    options.credentialPath,
  ).read();
  const signIn = createMachineSignIn(options);
  for (const { kind, origin, enrollments } of saved) {
    if (kind !== "oauth") continue;
    for (const record of enrollments) {
      if (record.state !== "enrolled") continue;
      const notice =
        (await signIn.renew(origin)) ?? (await signIn.rebind(origin, record));
      if (notice !== undefined) return notice;
    }
  }
  return undefined;
}
