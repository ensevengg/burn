import { expect, test } from "bun:test";
import { holdLeft, localDeadline } from "../src/lib/keep-awake-meta";

test("remaining hold time reads in hours and minutes", () => {
  const now = 1_000_000;
  expect(holdLeft(null, now)).toBeNull();
  expect(holdLeft(now - 1, now)).toBeNull();
  expect(holdLeft(now + 20_000, now)).toBe("<1m");
  expect(holdLeft(now + 45 * 60_000, now)).toBe("45m");
  expect(holdLeft(now + 60 * 60_000, now)).toBe("1h");
  expect(holdLeft(now + 72 * 60_000 - 500, now)).toBe("1h 12m");
});

test("the deadline follows the phone's clock, not the machine's", () => {
  const machine = Date.parse("2026-12-11T00:01:00.000Z");
  const state = { generatedAt: new Date(machine).toISOString(), until: new Date(machine + 120 * 60_000).toISOString() };
  // A phone 2s behind the machine receives the fresh 2h hold.
  const received = machine - 2_000;
  const deadline = localDeadline(state, received)!;
  expect(holdLeft(deadline, received)).toBe("2h");
  expect(holdLeft(deadline, received + 61_000)).toBe("1h 59m");
  expect(localDeadline({ ...state, until: null }, received)).toBeNull();
  expect(localDeadline(undefined, received)).toBeNull();
});
