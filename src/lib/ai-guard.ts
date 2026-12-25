/**
 * ai-guard — the checks every paid AI route runs before it spends money.
 *
 * 1. Kill switch:   AI_ENABLED=false turns every AI route off with no redeploy of code.
 * 2. Origin check:  only this site (or origins listed in AI_ALLOWED_ORIGINS) may call.
 *                   Stops other websites from borrowing the key. A script can fake the
 *                   header, which is why 3 and 4 exist.
 * 3. Rate limit:    per visitor, per minute and per day.
 * 4. Daily ceiling: a total number of AI calls per day for this server instance.
 * 5. Body size:     requests over MAX_BODY_BYTES are refused before parsing.
 *
 * Limits live in memory, so each server instance counts on its own. That is enough to
 * stop one person running up a bill from a browser, not a determined attacker spread
 * across many instances. The real money ceiling is the monthly spend limit you set on
 * the provider's console (Anthropic Console > Limits, Google AI Studio > Billing).
 */

type Hit = { minute: number[]; dayKey: string; dayCount: number };

const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const LIMITS = {
  perMinute: num(process.env.AI_RATE_PER_MIN, 6),
  perDay: num(process.env.AI_RATE_PER_DAY, 60),
  globalPerDay: num(process.env.AI_GLOBAL_PER_DAY, 500),
  maxBodyBytes: num(process.env.AI_MAX_BODY_BYTES, 16_000),
};

const visitors = new Map<string, Hit>();
let global = { dayKey: '', count: 0 };

const today = (now: number) => new Date(now).toISOString().slice(0, 10);

function visitorKey(headers: Headers): string {
  const real = headers.get('x-real-ip');
  if (real) return real.trim();
  const fwd = headers.get('x-forwarded-for');
  if (fwd) return fwd.split(',')[0].trim();
  return 'unknown';
}

export function originAllowed(headers: Headers): boolean {
  const origin = headers.get('origin');
  // Browsers send Origin on every POST made with fetch. No Origin means not a browser
  // page on this site, so refuse.
  if (!origin) return false;
  const extra = (process.env.AI_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes(origin)) return true;
  try {
    const host = headers.get('x-forwarded-host') ?? headers.get('host');
    return !!host && new URL(origin).host === host;
  } catch {
    return false;
  }
}

export type GuardResult =
  | { ok: true; body: unknown }
  | { ok: false; status: number; error: string; retryAfter?: number };

/** Runs every check and, if they pass, returns the parsed JSON body. */
export async function guardAiRequest(req: Request, now = Date.now()): Promise<GuardResult> {
  if (process.env.AI_ENABLED === 'false') {
    return { ok: false, status: 503, error: 'AI features are paused.' };
  }
  if (!originAllowed(req.headers)) {
    return { ok: false, status: 403, error: 'Not allowed.' };
  }

  const key = visitorKey(req.headers);
  const dayKey = today(now);
  const hit = visitors.get(key) ?? { minute: [], dayKey, dayCount: 0 };
  if (hit.dayKey !== dayKey) {
    hit.dayKey = dayKey;
    hit.dayCount = 0;
  }
  hit.minute = hit.minute.filter((t) => now - t < 60_000);
  if (hit.minute.length >= LIMITS.perMinute) {
    const retryAfter = Math.ceil((60_000 - (now - hit.minute[0])) / 1000);
    return { ok: false, status: 429, error: 'Too many requests. Try again in a minute.', retryAfter };
  }
  if (hit.dayCount >= LIMITS.perDay) {
    return { ok: false, status: 429, error: 'Daily limit reached. Try again tomorrow.' };
  }
  if (global.dayKey !== dayKey) global = { dayKey, count: 0 };
  if (global.count >= LIMITS.globalPerDay) {
    return { ok: false, status: 503, error: 'AI is resting for today. Try again tomorrow.' };
  }

  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > LIMITS.maxBodyBytes) {
    return { ok: false, status: 413, error: 'Request too large.' };
  }
  const raw = await req.text();
  if (new TextEncoder().encode(raw).length > LIMITS.maxBodyBytes) {
    return { ok: false, status: 413, error: 'Request too large.' };
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON.' };
  }

  // Count only requests that will actually reach the model.
  hit.minute.push(now);
  hit.dayCount += 1;
  visitors.set(key, hit);
  global.count += 1;
  if (visitors.size > 10_000) visitors.clear(); // keep memory bounded

  return { ok: true, body };
}

/** Trim a string field to a maximum length; anything that isn't a string becomes ''. */
export function clip(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/** For tests only. */
export function __resetGuard() {
  visitors.clear();
  global = { dayKey: '', count: 0 };
}
