import { describe, expect, test } from "bun:test";
import { localDate } from "../src/utils/localDay";

/** Run the check in a real process per time zone; TZ is fixed at start-up. */
function printedIn(zone: string): string {
  const run = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `import { localDate } from "./src/utils/localDay"; console.log(localDate("1971-06-20").toLocaleDateString("en-US"));`,
    ],
    cwd: `${import.meta.dir}/..`,
    env: { ...process.env, TZ: zone },
  });
  return run.stdout.toString().trim();
}

describe("a stored date prints as that date", () => {
  test("in Chicago, Karachi and Honolulu alike", () => {
    for (const zone of ["America/Chicago", "Asia/Karachi", "Pacific/Honolulu"]) {
      expect(printedIn(zone)).toBe("6/20/1971");
    }
  });

  test("a timestamp keeps its own moment, and nonsense stays invalid", () => {
    expect(localDate("2026-12-31T22:00:00.000Z").getTime()).toBe(Date.parse("2026-12-31T22:00:00.000Z"));
    expect(Number.isNaN(localDate("not a date").getTime())).toBe(true);
  });
});
