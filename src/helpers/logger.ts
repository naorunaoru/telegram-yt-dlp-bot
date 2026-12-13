const priorities = { error: 0, warn: 1, info: 2, verbose: 3 } as const;
type Level = keyof typeof priorities;

export function createLogger(
  output: Pick<Console, "log" | "warn" | "error"> = console,
  env = process.env
) {
  const write = (level: Level, args: unknown[]) => {
    // Read at log time so dotenv can load .env after modules are imported.
    const configured = env.LOG_LEVEL;
    const threshold = configured === "error" || configured === "warn" || configured === "verbose"
      ? priorities[configured]
      : priorities.info;
    if (priorities[level] > threshold) return;

    const method = level === "verbose" || level === "info" ? "log" : level;
    output[method](...args);
  };

  return {
    error: (...args: unknown[]) => write("error", args),
    warn: (...args: unknown[]) => write("warn", args),
    info: (...args: unknown[]) => write("info", args),
    verbose: (...args: unknown[]) => write("verbose", args),
  };
}

export const logger = createLogger();
