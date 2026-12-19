type ReadinessOptions = {
  query: () => Promise<unknown>;
  log?: (message: string) => void;
};

// Matches "scheme://user:password@" so credentials never reach the log.
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;

function describeError(error: unknown): string {
  const message =
    error instanceof Error ? error.message.trim() : String(error).trim();
  if (message) return message;
  // Node reports a refused connection on IPv4 and IPv6 as an AggregateError without a message.
  const code = (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error ? error.name : "Error";
  return typeof code === "string" && code ? `${name} ${code}` : name;
}

function redact(text: string): string {
  return text.replace(URL_CREDENTIALS, "$1[redacted]@");
}

/**
 * Builds a readiness check that shares one in-flight query between callers and
 * logs why the app is not ready once per distinct reason.
 */
export function createReadinessCheck(
  options: ReadinessOptions,
): () => Promise<boolean> {
  const log = options.log ?? ((message: string) => console.error(message));
  let inFlight: Promise<boolean> | null = null;
  let lastReason: string | null = null;

  async function run(): Promise<boolean> {
    try {
      await options.query();
      lastReason = null;
      return true;
    } catch (error) {
      const reason = redact(describeError(error));
      if (reason !== lastReason) {
        lastReason = reason;
        log(`[health] Not ready: ${reason}`);
      }
      return false;
    }
  }

  return () => {
    inFlight ??= run().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}
