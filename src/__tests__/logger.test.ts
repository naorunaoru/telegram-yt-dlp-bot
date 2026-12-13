import { expect, it, vi } from "vitest";
import { createLogger } from "../helpers/logger";

it.each([
  [undefined, ["startup"], ["retry"]],
  ["invalid", ["startup"], ["retry"]],
  ["__proto__", ["startup"], ["retry"]],
  ["info", ["startup"], ["retry"]],
  ["warn", [], ["retry"]],
  ["error", [], []],
  ["verbose", ["startup", "raw metadata"], ["retry"]],
] as const)("filters output at LOG_LEVEL=%s without losing errors", (level, stdout, warnings) => {
  const output = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const logger = createLogger(output, { LOG_LEVEL: level });
  logger.error("failure");
  logger.warn("retry");
  logger.info("startup");
  logger.verbose("raw metadata");

  expect(output.error.mock.calls).toEqual([["failure"]]);
  expect(output.warn.mock.calls).toEqual(warnings.map((message) => [message]));
  expect(output.log.mock.calls).toEqual(stdout.map((message) => [message]));
});
