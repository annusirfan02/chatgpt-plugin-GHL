// Minimal GoHighLevel (LeadConnector) API v2 client for bulk contact upserts.

const BASE_URL = process.env.GHL_BASE_URL ?? "https://services.leadconnectorhq.com";
const API_VERSION = "2021-07-28";

export interface ContactInput {
  firstName?: string;
  lastName?: string;
  name?: string;
  email?: string;
  phone?: string;
  companyName?: string;
  address1?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
  website?: string;
  source?: string;
  tags?: string[];
}

export interface ImportResult {
  row: number;
  status: "created" | "updated" | "failed" | "skipped";
  contactId?: string;
  email?: string;
  phone?: string;
  error?: string;
}

export interface GhlConfig {
  token: string;
  locationId: string;
  concurrency?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function clean<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && v.trim() === "") continue;
    out[k] = typeof v === "string" ? v.trim() : v;
  }
  return out as Partial<T>;
}

async function ghlFetch(cfg: GhlConfig, path: string, init: RequestInit = {}, attempt = 0): Promise<any> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Version: API_VERSION,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });

  // Back off on rate limits and transient server errors.
  if ((res.status === 429 || res.status >= 500) && attempt < 5) {
    const reset = Number(res.headers.get("retry-after"));
    const wait = Number.isFinite(reset) && reset > 0 ? reset * 1000 : 500 * 2 ** attempt;
    await sleep(wait);
    return ghlFetch(cfg, path, init, attempt + 1);
  }

  const text = await res.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* keep raw text */
  }
  if (!res.ok) {
    const msg = typeof body === "object" ? body?.message ?? JSON.stringify(body) : body;
    throw new Error(`GHL ${res.status}: ${Array.isArray(msg) ? msg.join("; ") : msg}`);
  }
  return body;
}

export async function checkConnection(cfg: GhlConfig) {
  const loc = await ghlFetch(cfg, `/locations/${encodeURIComponent(cfg.locationId)}`);
  return { ok: true, locationId: cfg.locationId, locationName: loc?.location?.name ?? null };
}

export async function upsertContact(cfg: GhlConfig, contact: ContactInput) {
  const body = clean({ ...contact, locationId: cfg.locationId }) as Record<string, unknown>;
  const data = await ghlFetch(cfg, "/contacts/upsert", { method: "POST", body: JSON.stringify(body) });
  return { id: data?.contact?.id as string | undefined, isNew: Boolean(data?.new) };
}

/**
 * Upsert many contacts, applying any list-wide tags (optional) on top of per-contact tags.
 * Runs a small worker pool so we stay under GHL's burst limit (~100 req / 10 s per location).
 */
export async function bulkImport(
  cfg: GhlConfig,
  contacts: ContactInput[],
  listTags: string[] = [],
): Promise<{ summary: Record<string, number>; results: ImportResult[] }> {
  const baseTags = listTags.map((t) => t.trim()).filter(Boolean);
  const results: ImportResult[] = new Array(contacts.length);
  const concurrency = Math.max(1, Math.min(cfg.concurrency ?? 5, 10));
  let next = 0;

  async function worker() {
    while (true) {
      const i = next++;
      if (i >= contacts.length) return;
      const c = contacts[i];
      const row = i + 1;
      if (!c.email?.trim() && !c.phone?.trim()) {
        results[i] = { row, status: "skipped", error: "Needs an email or phone number" };
        continue;
      }
      const tags = Array.from(new Set([...(c.tags ?? []), ...baseTags]));
      try {
        // Omit tags entirely when there are none, so existing tags on the contact aren't touched.
        const r = await upsertContact(cfg, tags.length ? { ...c, tags } : { ...c, tags: undefined });
        results[i] = { row, status: r.isNew ? "created" : "updated", contactId: r.id, email: c.email, phone: c.phone };
      } catch (e: any) {
        results[i] = { row, status: "failed", email: c.email, phone: c.phone, error: String(e?.message ?? e) };
      }
      await sleep(100); // gentle pacing per worker
    }
  }

  await Promise.all(Array.from({ length: concurrency }, worker));

  const summary = { total: contacts.length, created: 0, updated: 0, failed: 0, skipped: 0 };
  for (const r of results) summary[r.status]++;
  return { summary, results };
}
