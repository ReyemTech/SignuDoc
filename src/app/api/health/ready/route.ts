import { getDb } from "@/lib/db/connection";
import { createReadinessCheck } from "@/lib/health";

const isReady = createReadinessCheck({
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
