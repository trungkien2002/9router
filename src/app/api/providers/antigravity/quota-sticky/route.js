import { quotaStickyStatus } from "@/sse/services/antigravityQuotaSticky";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json(await quotaStickyStatus(), { headers: { "Cache-Control": "no-store" } });
}
