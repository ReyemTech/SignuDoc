type ReadinessOptions = {
  query: () => Promise<unknown>;
  /** Runs before the query. Throws when a setting would break requests later. */
  validateConfig?: () => unknown;
  log?: (message: string) => void;
};

// Matches "scheme://" up to the last "@" of the same run of non-space characters, so a
// password containing "@", "/" or "#" is hidden entirely. Hiding too much is fine.
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)\S*@/gi;

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code ? code : undefined;
}

function describeError(error: unknown): string {
  const message =
    error instanceof Error ? error.message.trim() : String(error).trim();
  if (message) return message;
  // Node reports a refused connection on IPv4 and IPv6 as an AggregateError without a message.
  const inner = error instanceof AggregateError ? error.errors[0] : undefined;
  const code = errorCode(error) ?? errorCode(inner);
  const name = error instanceof Error ? error.name : "Error";
  if (code) return `${name} ${code}`;
  const innerMessage = inner instanceof Error ? inner.message.trim() : "";
  return innerMessage ? `${name}: ${innerMessage}` : name;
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
      options.validateConfig?.();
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
