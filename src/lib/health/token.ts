import { createHash } from "crypto";

/**
 * Read-only monitor token derived from CRON_SECRET (sha256 of
 * CRON_SECRET + ":health", first 40 hex chars). Grants access to
 * GET /api/health only; it can't trigger pulls, scoring, or deletes.
 */
export function healthToken(): string | null {
  const s = process.env.CRON_SECRET;
  if (!s) return null;
  return createHash("sha256").update(`${s}:health`).digest("hex").slice(0, 40);
}
