import { afterEach, expect, it, vi } from "vitest";
import { createMacSessions } from "../src/mac-session-processes.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const caller = 900;
/** Session 4000: its leader is gone, one member moved group, one is orphaned. */
const sessions = new Map([
  [0, caller],
  [1, 1],
  [process.pid, 4000],
  [4001, 4000],
  [4002, 4000],
  [5000, 5000],
]);
const table = {
  processIds: () => [0, 1, process.pid, 4001, 4002, 5000, 6000],
  sessionOf: (pid: number) => sessions.get(pid) ?? -1,
};

it("signals every process of the session, one by one, and nothing else", () => {
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  expect(createMacSessions(table).signal(4000, "SIGTERM")).toBe(true);
  expect(kill.mock.calls).toEqual([
    [4001, "SIGTERM"],
    [4002, "SIGTERM"],
  ]);
});

it("skips an id that was reused between the listing and its signal", () => {
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  const asked = new Map(sessions);
  const reused = createMacSessions({
    processIds: () => {
      asked.set(4001, 7000);
      return [4001, 4002];
    },
    sessionOf: (pid) => asked.get(pid) ?? -1,
  });
  expect(reused.signal(4000, "SIGKILL")).toBe(true);
  expect(kill.mock.calls).toEqual([[4002, "SIGKILL"]]);
});

it("reads an ended or foreign process as nothing left to signal", () => {
  vi.spyOn(process, "kill").mockImplementation((pid) => {
    throw Object.assign(new Error("kill"), {
      code: pid === 4001 ? "ESRCH" : "EPERM",
    });
  });
  expect(createMacSessions(table).alive(4000)).toBe(false);
  expect(createMacSessions(table).signal(4000, "SIGKILL")).toBe(false);
});

it("refuses an invalid session and the caller's own", () => {
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  for (const id of [0, 1, -4000, 1.5, Number.NaN, caller, process.pid])
    expect(() => createMacSessions(table).signal(id, "SIGKILL")).toThrow();
  expect(kill).not.toHaveBeenCalled();
});
