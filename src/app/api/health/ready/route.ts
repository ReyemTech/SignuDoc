import { getDb } from "@/lib/db/connection";
import { createReadinessCheck } from "@/lib/health";
import { readClientIpSettings } from "@/lib/security/request";

const isReady = createReadinessCheck({
  // Every request that reads the visitor's address fails with an invalid setting.
  validateConfig: () => readClientIpSettings(),
  // getDb() runs inside the query because it throws on missing secrets.
  query: () => {
    const query = { text: "SELECT 1", query_timeout: 2_000 };
    return getDb().query(query);
  },
});

export async function GET() {
  const status = (await isReady()) ? 204 : 503;
  return new Response(null, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}
