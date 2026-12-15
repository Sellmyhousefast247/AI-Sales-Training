import type { SupabaseClient } from "@supabase/supabase-js";
import type { IntegrationRow, NormalizedInboundCall } from "./types";
import { ingestNormalizedCall, processCallMedia } from "./ingest";
import { ensureGhlRep, ghlJson, type GhlClientOpts, type GhlUserInfo } from "./ghl-pull";
import { transcribeRecordingBuffer, transcriptionConfigured } from "@/lib/transcription/deepgram";

const CONVERSATIONS_VERSION = "2021-04-15";
const CONTACTS_VERSION = "2021-07-28";
const API_BASE = "https://services.leadconnectorhq.com";

/**
 * Targeted one-contact rescue: list EVERY call message in the contact's
 * conversations, probe each for a recording (and GHL's own transcription),
 * and ingest + transcribe + score any qualifying call the 5-min pull missed.
 *
 * Exists because the pull probes only one message id per call and writes a
 * recording-less message off after its grace; when GHL attaches the audio to
 * a twin message, delivers it very late, or only has its own transcription,
 * this is the recovery path — admin-triggered from the app session, no
 * CRON_SECRET needed. Read-only against GHL; idempotent against the app
 * (dedup by external_id).
 */
export interface RescueCallReport {
  message_id: string;
  conversation_id: string;
  date_added: string | null;
  direction: string | null;
  status: string | null;
  meta_duration_sec: number | null;
  recording: string; // "none (404/422)" | "<n> KB" | "error: …"
  ghl_transcription: string; // "none" | "<n> chars" | "error: …"
  action: string; // what the rescue did with it
  call_id?: string;
  /**
   * Raw GHL message fields that explain WHY a call has no recording — which
   * number/user dialed, the call source (web dialer vs mobile app vs
   * power dialer), the provider's status and any attachments GHL did keep.
   * Diagnostic only; compare a missing call against one that recorded.
   */
  raw?: Record<string, unknown>;
}

const RAW_SKIP_KEYS = new Set(["body", "id", "conversationId", "contactId", "locationId", "dateAdded", "messageType", "type", "direction", "status"]);

/** Compact copy of a GHL call message's non-body fields for the rescue report. */
export function rawCallFields(msg: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!msg || typeof msg !== "object") return out;
  for (const [k, v] of Object.entries(msg)) {
    if (RAW_SKIP_KEYS.has(k) || v == null) continue;
    if (Array.isArray(v)) out[k] = v.length > 0 && typeof v[0] === "string" ? v.map((s) => String(s).slice(0, 120)) : `[${v.length}]`;
    else if (typeof v === "object") out[k] = JSON.parse(JSON.stringify(v, (_k, val) => (typeof val === "string" ? val.slice(0, 120) : val)));
    else out[k] = typeof v === "string" ? v.slice(0, 120) : v;
  }
  return out;
}

export interface RescueReport {
  ok: boolean;
  contact_id: string;
  contact_name: string | null;
  conversations: number;
  call_messages: number;
  ingested: number;
  calls: RescueCallReport[];
  error?: string;
}

async function ghlBinary(
  opts: GhlClientOpts,
  path: string
): Promise<{ bytes: ArrayBuffer; contentType: string } | null> {
  const resp = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${opts.token}`,
      Version: CONVERSATIONS_VERSION,
      Accept: "*/*",
    },
  });
  if (resp.status === 404 || resp.status === 422 || resp.status === 429) return null;
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`GHL ${resp.status}: ${text.slice(0, 160)}`);
  }
  const bytes = await resp.arrayBuffer();
  if (bytes.byteLength === 0) return null;
  return { bytes, contentType: resp.headers.get("content-type") ?? "audio/wav" };
}

/** GHL's own call transcription, flattened to plain text; null when absent. */
async function ghlTranscriptionText(opts: GhlClientOpts, messageId: string): Promise<string | null> {
  try {
    const data: any = await ghlJson(
      opts,
      `/conversations/locations/${opts.locationId}/messages/${messageId}/transcription`,
      CONVERSATIONS_VERSION
    );
    const rows: any[] = Array.isArray(data) ? data : data?.transcriptions ?? data?.transcription ?? [];
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const text = rows
      .map((r) => String(r?.transcript ?? r?.sentence ?? r?.text ?? "").trim())
      .filter(Boolean)
      .join("\n");
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

/** Resolve a contact id from a free-text query (name or phone) via GHL contacts search. */
export async function findGhlContactId(
  integration: IntegrationRow,
  query: string
): Promise<{ id: string; name: string | null } | null> {
  const cfg = (integration.config_json ?? {}) as Record<string, any>;
  const token = process.env.GHL_API_TOKEN ?? null;
  const locationId = cfg.ghl_location_id ?? process.env.GHL_LOCATION_ID ?? null;
  if (!token || !locationId) return null;
  const opts: GhlClientOpts = { token, locationId };
  const data: any = await ghlJson(
    opts,
    `/contacts/?locationId=${encodeURIComponent(locationId)}&query=${encodeURIComponent(query)}&limit=5`,
    CONTACTS_VERSION
  );
  const rows: any[] = data?.contacts ?? [];
  const first = rows[0];
  if (!first?.id) return null;
  const name =
    pick(first, "contactName", "name", "fullName") ??
    [pick(first, "firstName"), pick(first, "lastName")].filter(Boolean).join(" ") ??
    null;
  return { id: String(first.id), name };
}

function pick(obj: any, ...keys: string[]): any {
  for (const k of keys) {
    const v = obj?.[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

function srcTag(contact: any): string | null {
  const tags = contact?.tags;
  if (!Array.isArray(tags)) return null;
  for (const t of tags) {
    const tag = String(t ?? "").trim();
    if (/^src[_-]/i.test(tag)) {
      const v = tag.replace(/^src[_-]/i, "").replace(/[_-]+/g, " ").trim();
      if (v) return v;
    }
  }
  return null;
}

export async function rescueGhlContact(
  admin: SupabaseClient,
  integration: IntegrationRow,
  contactId: string,
  win: { hours?: number; minSeconds?: number } = {}
): Promise<RescueReport> {
  const cfg = (integration.config_json ?? {}) as Record<string, any>;
  const token = process.env.GHL_API_TOKEN ?? null;
  const locationId = cfg.ghl_location_id ?? process.env.GHL_LOCATION_ID ?? null;
  const report: RescueReport = {
    ok: false,
    contact_id: contactId,
    contact_name: null,
    conversations: 0,
    call_messages: 0,
    ingested: 0,
    calls: [],
  };
  if (!token || !locationId) return { ...report, error: "GHL token/location not configured" };
  if (!transcriptionConfigured()) return { ...report, error: "DEEPGRAM_API_KEY is not configured" };
  const opts: GhlClientOpts = { token, locationId };

  const hours = Math.min(Math.max(win.hours ?? 72, 1), 24 * 14);
  const sinceMs = Date.now() - hours * 60 * 60 * 1000;
  const minSeconds = Math.max(win.minSeconds ?? 900, 300);

  // Contact (name/phone/address for the call row).
  let contact: any = null;
  try {
    const data: any = await ghlJson(opts, `/contacts/${contactId}`, CONTACTS_VERSION);
    contact = data?.contact ?? data ?? null;
  } catch {
    /* contact enrichment is optional */
  }
  report.contact_name =
    pick(contact, "name", "fullName") ??
    [pick(contact, "firstName"), pick(contact, "lastName")].filter(Boolean).join(" ") ??
    null;

  // Every conversation this contact has.
  let convs: any[] = [];
  try {
    const s: any = await ghlJson(
      opts,
      `/conversations/search?locationId=${encodeURIComponent(locationId)}&contactId=${encodeURIComponent(contactId)}&limit=20`,
      CONVERSATIONS_VERSION
    );
    convs = s?.conversations ?? [];
  } catch (err: any) {
    return { ...report, error: `conversation search failed: ${err?.message?.slice(0, 200)}` };
  }
  report.conversations = convs.length;

  const userCache = new Map<string, GhlUserInfo | null>();
  const lookupUser = async (userId: string): Promise<GhlUserInfo | null> => {
    if (userCache.has(userId)) return userCache.get(userId) ?? null;
    try {
      const data: any = await ghlJson(opts, `/users/${userId}`, CONTACTS_VERSION);
      const u = data?.user ?? data ?? {};
      const first = String(pick(u, "firstName", "first_name") ?? "").trim();
      const last = String(pick(u, "lastName", "last_name") ?? "").trim();
      const name = (pick(u, "name") ?? [first, last].filter(Boolean).join(" ") ?? "").toString().trim() || null;
      const emailRaw = pick(u, "email");
      const info: GhlUserInfo = {
        id: userId,
        name,
        email: emailRaw ? String(emailRaw).trim().toLowerCase() : null,
      };
      userCache.set(userId, info);
      return info;
    } catch {
      userCache.set(userId, null);
      return null;
    }
  };

  for (const c of convs) {
    let msgs: any[] = [];
    try {
      const m: any = await ghlJson(opts, `/conversations/${c.id}/messages?limit=100`, CONVERSATIONS_VERSION);
      msgs = m?.messages?.messages ?? m?.messages ?? [];
    } catch {
      continue;
    }
    for (const x of msgs) {
      if (!String(x.messageType ?? x.type ?? "").toUpperCase().includes("CALL")) continue;
      const id = String(x.id ?? "");
      const t = Date.parse(x.dateAdded);
      if (!id || !Number.isFinite(t) || t < sinceMs) continue;
      report.call_messages++;
      const durationSec = Number(x.meta?.call?.duration ?? NaN);
      const entry: RescueCallReport = {
        message_id: id,
        conversation_id: String(c.id),
        date_added: new Date(t).toISOString(),
        direction: x.direction ?? null,
        status: x.status ?? null,
        meta_duration_sec: Number.isFinite(durationSec) ? durationSec : null,
        recording: "not probed",
        ghl_transcription: "not probed",
        action: "",
        raw: rawCallFields(x),
      };
      report.calls.push(entry);

      // Probe the recording whatever the metadata says — this is a rescue.
      let rec: { bytes: ArrayBuffer; contentType: string } | null = null;
      try {
        rec = await ghlBinary(opts, `/conversations/messages/${id}/locations/${locationId}/recording`);
        entry.recording = rec ? `${(rec.bytes.byteLength / 1024).toFixed(0)} KB` : "none (404/422)";
      } catch (err: any) {
        entry.recording = `error: ${err?.message?.slice(0, 120)}`;
      }
      const ghlText = rec ? null : await ghlTranscriptionText(opts, id);
      if (!rec) entry.ghl_transcription = ghlText ? `${ghlText.length} chars` : "none";

      const longByMeta = Number.isFinite(durationSec) && durationSec >= minSeconds;
      const bigEnough = rec != null && (longByMeta || !Number.isFinite(durationSec) ? rec.bytes.byteLength >= 500_000 : true);
      if (!rec && !ghlText) {
        entry.action = longByMeta ? "QUALIFYING CALL — no audio and no GHL transcript" : "skipped (short/no audio)";
        continue;
      }
      if (!longByMeta && rec && rec.bytes.byteLength < 500_000) {
        entry.action = "skipped (tiny clip, no duration metadata)";
        continue;
      }
      if (!rec && ghlText && !longByMeta) {
        entry.action = "skipped (GHL transcript on a short call)";
        continue;
      }
      void bigEnough;

      try {
        // Transcript: Deepgram from audio when we have it, else GHL's own.
        let transcript: string | null = null;
        let measuredSec: number | null = null;
        if (rec) {
          const dg = await transcribeRecordingBuffer(rec.bytes, rec.contentType);
          transcript = dg.formatted;
          measuredSec = dg.durationSec;
          if (measuredSec != null && measuredSec < minSeconds) {
            entry.action = `skipped (audio measures ${measuredSec}s < ${minSeconds}s)`;
            continue;
          }
        } else {
          transcript = ghlText;
        }

        // Rep mapping: dialing user first, contact's assigned user as backup.
        const repHints: string[] = [];
        for (const uid of [x.userId, pick(contact, "assignedTo", "assigned_to", "assignedUserId")]) {
          if (!uid) continue;
          const user = await lookupUser(String(uid));
          if (String(uid) === String(x.userId ?? "") && user) {
            await ensureGhlRep(admin, integration, user, cfg);
          }
          repHints.push(String(uid));
          if (user?.email) repHints.push(user.email);
        }

        const norm: NormalizedInboundCall = {
          externalId: id,
          callDatetime: new Date(t).toISOString(),
          direction: x.direction === "inbound" ? "inbound" : x.direction === "outbound" ? "outbound" : null,
          durationSec: Number.isFinite(durationSec) ? durationSec : measuredSec,
          repHints,
          sellerName: report.contact_name,
          sellerPhone: pick(contact, "phone") ?? null,
          propertyAddress: pick(contact, "address1", "fullAddress") ?? null,
          leadSource: srcTag(contact) ?? pick(contact, "source") ?? null,
          externalContactId: contactId,
          recordingUrl: null,
          transcript,
        };
        const outcome = await ingestNormalizedCall(admin, integration, norm);
        entry.action = outcome.status + (outcome.detail ? ` (${outcome.detail})` : "");
        if (outcome.status === "created" && outcome.callId) {
          entry.call_id = outcome.callId;
          report.ingested++;
          await processCallMedia(admin, outcome.callId, { autoScore: cfg.auto_score ?? true });
          entry.action = "ingested + scoring started";
        } else if (outcome.status === "duplicate" && outcome.callId) {
          entry.call_id = outcome.callId;
        }
      } catch (err: any) {
        entry.action = `failed: ${err?.message?.slice(0, 200)}`;
      }
    }
  }

  // Forget rescued ids in the pull's junk registry so the two never fight.
  try {
    const rescuedIds = new Set(report.calls.filter((e) => e.call_id).map((e) => e.message_id));
    if (rescuedIds.size > 0) {
      const junk: string[] = Array.isArray(cfg.pull_junk_ids) ? cfg.pull_junk_ids : [];
      const next = junk.filter((j) => !rescuedIds.has(String(j).replace(/^final:/, "")));
      if (next.length !== junk.length) {
        await admin
          .from("integrations")
          .update({ config_json: { ...cfg, pull_junk_ids: next } })
          .eq("id", integration.id);
      }
    }
  } catch {
    /* cosmetic — dedup protects correctness */
  }

  report.ok = true;
  return report;
}
