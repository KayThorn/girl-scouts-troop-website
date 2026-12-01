// Actions for the Girl Scouts troop website.
//
// Each adult has their own login (name + PIN). A login returns a session
// token the client keeps and passes back; every other action validates the
// token server-side and only returns what that adult is allowed to see:
// their own tasks, their linked scouts' tasks, and troop-wide tasks.
// Kayla Thornhill is the site admin and can manage people, links, and
// troop settings.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { asc, desc, eq, getTableColumns, getTableName, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import * as schema from "./schema";
import { LEVEL_BADGE_CATALOG } from "./badge-catalog";

type Db = ReturnType<Ctx["db"]>;

async function hashPin(salt: string, pin: string): Promise<string> {
  const data = new TextEncoder().encode(`${salt}:${pin}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function requireAdult(ctx: Ctx, token: string) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ adult: schema.adults, session: schema.sessions })
    .from(schema.sessions)
    .innerJoin(schema.adults, eq(schema.sessions.adultId, schema.adults.id))
    .where(eq(schema.sessions.token, token))
    .limit(1);
  const row = rows[0];
  if (!row) throw new Error("Your session has expired — please log in again.");
  // 10-minute inactivity timeout: a session idle longer than that is
  // deleted and the member logs in again. Any action counts as activity
  // and refreshes the stamp (throttled to once a minute per session so
  // busy pages don't write on every call). Sessions created before the
  // stamp existed carry 0 and are treated as fresh this once.
  const now = Date.now();
  const lastSeen = row.session.lastSeenAtMs;
  if (lastSeen > 0 && now - lastSeen > SESSION_IDLE_MS) {
    await db.delete(schema.sessions).where(eq(schema.sessions.token, token));
    throw new Error(
      "You've been logged out after 10 minutes without activity — please log in again.",
    );
  }
  if (lastSeen === 0 || now - lastSeen > 60 * 1000) {
    await db
      .update(schema.sessions)
      .set({ lastSeenAtMs: now })
      .where(eq(schema.sessions.token, token));
  }
  // A disabled test login loses its live sessions immediately.
  if (row.adult.isTestAccount === 1 && !(await testLoginEnabled(db))) {
    await db.delete(schema.sessions).where(eq(schema.sessions.token, token));
    throw new Error("Your session has expired — please log in again.");
  }
  return { db, adult: row.adult };
}

// --- Login two-factor (codeword from new devices/browsers) ---
// After a correct PIN, a login from a device/browser the member hasn't
// verified before needs their personal codeword (set in Settings) as the
// second factor. A successful entry trusts that device/browser, so later
// logins from it skip the codeword. The site sends NO emails for login
// (Kayla, 2026-11-30: "Nevermind on the email sends. I will supply the new
// code if the login attempts go over and 2FA will just be a codeword").
// The login_challenges table is kept purely as the attempt budget: each
// new-device login opens a window with 5 tries; wrong codewords count it
// down, and at 0 the window locks — the member cannot open a new one on
// their own. The only way back is the admin issuing a temporary codeword
// (adminIssueTempCodeword), which replaces the member's codeword and
// clears the lockout; the admin gives that code to the member personally.
// A member's first-ever login (no trusted devices yet) trusts that
// browser without a codeword, so 2FA never locks existing members out of
// their usual browser. The stored challenge code is a random value that
// is never sent or shown anywhere — only the codeword is ever checked.
const LOGIN_CODE_ATTEMPTS = 5;
const LOGIN_CODE_TTL_MS = 60 * 60 * 1000;
// How long a successful codeword entry covers a device/browser: within
// 12 hours of the last successful entry, login from that device is PIN
// only; past 12 hours (or from a device never verified) the codeword is
// required again (Kayla, 2026-11-30).
const CODEWORD_WINDOW_MS = 12 * 60 * 60 * 1000;
const TEMP_PIN = "1234";
// Sessions end after 10 minutes without activity (Kayla, 2026-11-30).
const SESSION_IDLE_MS = 10 * 60 * 1000;

async function createSession(db: Db, adultId: number): Promise<string> {
  const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  await db
    .insert(schema.sessions)
    .values({ token, adultId, lastSeenAtMs: Date.now() });
  return token;
}

// A temporary codeword the admin can read out / hand to a member: 10
// characters from an alphabet without look-alikes (no 0/O, 1/l/I), all
// lowercase so relaying it can't go wrong on capitalization — codewords
// are case-sensitive, and the member types it exactly as shown.
function newTempCodeword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const buf = new Uint32Array(10);
  crypto.getRandomValues(buf);
  return [...buf].map((n) => alphabet[n % alphabet.length] ?? "x").join("");
}

// Opens a fresh attempt window for a new-device login (superseding
// nothing — callers expire stale windows first). The code fields hold a
// hash of a random value nobody ever sees; the row exists to carry the
// attempt budget and the lock state.
async function issueLoginChallenge(
  db: Db,
  adult: typeof schema.adults.$inferSelect,
  networkKey: string,
  source: "login" | "admin",
): Promise<typeof schema.loginChallenges.$inferSelect> {
  const salt = `code-${crypto.randomUUID().slice(0, 8)}`;
  const inserted = await db
    .insert(schema.loginChallenges)
    .values({
      adultId: adult.id,
      networkKey,
      codeSalt: salt,
      codeHash: await hashPin(salt, crypto.randomUUID()),
      attemptsLeft: LOGIN_CODE_ATTEMPTS,
      status: "pending",
      source,
      expiresAtMs: Date.now() + LOGIN_CODE_TTL_MS,
    })
    .returning();
  const challenge = inserted[0];
  if (!challenge) throw new Error("Could not start login verification — try again.");
  return challenge;
}

// The member's open challenge for this network: an exact-network pending
// challenge first, then an admin-issued one with no network attached.
async function findPendingChallenge(
  db: Db,
  adultId: number,
  networkKey: string,
): Promise<typeof schema.loginChallenges.$inferSelect | null> {
  const rows = await db
    .select()
    .from(schema.loginChallenges)
    .where(eq(schema.loginChallenges.adultId, adultId))
    .orderBy(desc(schema.loginChallenges.id));
  const pending = rows.filter((c) => c.status === "pending");
  return (
    pending.find((c) => c.networkKey === networkKey) ??
    pending.find((c) => c.networkKey === "") ??
    null
  );
}

// Records (or refreshes) a device/browser as verified for a member,
// stamping when the verification happened — a successful codeword entry
// restarts that device's 12-hour PIN-only window.
async function trustNetwork(db: Db, adultId: number, networkKey: string): Promise<void> {
  if (!networkKey) return;
  const rows = await db
    .select()
    .from(schema.trustedNetworks)
    .where(eq(schema.trustedNetworks.adultId, adultId));
  const existing = rows.find((r) => r.networkKey === networkKey);
  if (existing) {
    await db
      .update(schema.trustedNetworks)
      .set({ lastVerifiedAtMs: Date.now() })
      .where(eq(schema.trustedNetworks.id, existing.id));
  } else {
    await db
      .insert(schema.trustedNetworks)
      .values({ adultId, networkKey, lastVerifiedAtMs: Date.now() });
  }
}

// The next occurrence of a birthday ("MM-DD" or "YYYY-MM-DD") on or
// after todayStr ("YYYY-MM-DD"): this year's date if it's still ahead,
// otherwise next year's. Feb 29 birthdays are observed on Mar 1 in
// non-leap years. Used to key birthday gift-prompt dismissals to one
// occurrence.
function nextBirthdayOccurrence(birthday: string, todayStr: string): string {
  const mmdd = birthday.slice(-5);
  const year = Number(todayStr.slice(0, 4));
  const valid = (d: string) => {
    const dt = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === d;
  };
  const thisYear = `${year}-${mmdd}`;
  if (valid(thisYear) && thisYear >= todayStr) return thisYear;
  if (!valid(thisYear) && `${year}-03-01` >= todayStr) return `${year}-03-01`;
  const nextYear = `${year + 1}-${mmdd}`;
  return valid(nextYear) ? nextYear : `${year + 1}-03-01`;
}

// --- Holidays shown on the troop calendar ---
// A fixed list of widely observed US holidays with Gregorian-computable
// dates (fixed dates, nth-weekday rules, and Easter by the Gregorian
// computus). Adults may designate in Settings which of these they do or
// do not observe — optional and informational only (see
// holiday_observances). Holidays whose dates follow other calendars
// (e.g. Hanukkah, Ramadan/Eid) aren't in the list because their dates
// can't be computed from the Gregorian rules below; the free-text
// religious affiliation field is where anything else can be noted.
function ymd(year: number, month: number, day: number): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${year}-${p(month)}-${p(day)}`;
}
function nthWeekdayOfMonth(year: number, month: number, weekday: number, n: number): string {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (weekday - first.getUTCDay() + 7) % 7;
  return ymd(year, month, 1 + offset + (n - 1) * 7);
}
function lastWeekdayOfMonth(year: number, month: number, weekday: number): string {
  const last = new Date(Date.UTC(year, month, 0));
  const offset = (last.getUTCDay() - weekday + 7) % 7;
  return ymd(year, month, last.getUTCDate() - offset);
}
function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return ymd(year, month, day);
}

const HOLIDAY_DEFS: Array<{ key: string; name: string; dateFor: (year: number) => string }> = [
  { key: "new-years-day", name: "New Year's Day", dateFor: (y) => ymd(y, 1, 1) },
  { key: "mlk-day", name: "Martin Luther King Jr. Day", dateFor: (y) => nthWeekdayOfMonth(y, 1, 1, 3) },
  { key: "valentines-day", name: "Valentine's Day", dateFor: (y) => ymd(y, 2, 14) },
  { key: "presidents-day", name: "Presidents' Day", dateFor: (y) => nthWeekdayOfMonth(y, 2, 1, 3) },
  { key: "st-patricks-day", name: "St. Patrick's Day", dateFor: (y) => ymd(y, 3, 17) },
  { key: "easter", name: "Easter Sunday", dateFor: (y) => easterSunday(y) },
  { key: "mothers-day", name: "Mother's Day", dateFor: (y) => nthWeekdayOfMonth(y, 5, 0, 2) },
  { key: "memorial-day", name: "Memorial Day", dateFor: (y) => lastWeekdayOfMonth(y, 5, 1) },
  { key: "juneteenth", name: "Juneteenth", dateFor: (y) => ymd(y, 6, 19) },
  { key: "fathers-day", name: "Father's Day", dateFor: (y) => nthWeekdayOfMonth(y, 6, 0, 3) },
  { key: "independence-day", name: "Independence Day", dateFor: (y) => ymd(y, 7, 4) },
  { key: "labor-day", name: "Labor Day", dateFor: (y) => nthWeekdayOfMonth(y, 9, 1, 1) },
  { key: "halloween", name: "Halloween", dateFor: (y) => ymd(y, 10, 31) },
  { key: "veterans-day", name: "Veterans Day", dateFor: (y) => ymd(y, 11, 11) },
  { key: "thanksgiving", name: "Thanksgiving Day", dateFor: (y) => nthWeekdayOfMonth(y, 11, 4, 4) },
  { key: "christmas-eve", name: "Christmas Eve", dateFor: (y) => ymd(y, 12, 24) },
  { key: "christmas-day", name: "Christmas Day", dateFor: (y) => ymd(y, 12, 25) },
  { key: "new-years-eve", name: "New Year's Eve", dateFor: (y) => ymd(y, 12, 31) },
];

function holidaysForYears(years: number[]): Array<{ key: string; name: string; date: string }> {
  const out: Array<{ key: string; name: string; date: string }> = [];
  for (const y of years) {
    for (const h of HOLIDAY_DEFS) out.push({ key: h.key, name: h.name, date: h.dateFor(y) });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// Profile fields that may not apply to a person. Each is a required setup
// item, answered either with a real value or an explicit "N/A" mark stored
// in the profileNa key list.
const ADULT_NA_FIELDS = [
  "allergies",
  "dietaryRestrictions",
  "accommodations",
  "workSchedule",
  "extracurricularSchedule",
] as const;
const SCOUT_NA_FIELDS = [
  "allergies",
  "dietaryRestrictions",
  "accommodations",
  "extracurricularSchedule",
] as const;

function parseKeyList(s: string): string[] {
  return s
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
}

function addKey(list: string, key: string): string {
  const keys = parseKeyList(list);
  if (!keys.includes(key)) keys.push(key);
  return keys.join(",");
}

// --- Personal-detail visibility ---
// Personal details (phone, email, address, birthdays, health/schedule
// details) are admin-only by default. A non-admin can see another member's
// detail only when (a) that member opted in to sharing it (contactSharing
// "troop" for contact details, showBirthday for birthdays), or (b) the
// admin granted the viewer's role access to that detail type (stored as
// settings rows vis_roles_<detail> = comma-separated role names).
const VISIBILITY_DETAILS = ["phone", "email", "address", "birthdays", "health"] as const;
type VisibilityDetail = (typeof VISIBILITY_DETAILS)[number];

async function loadVisibilityGrants(
  db: Db,
): Promise<Record<VisibilityDetail, string[]>> {
  const rows = await db.select().from(schema.settings);
  const grants = {} as Record<VisibilityDetail, string[]>;
  for (const detail of VISIBILITY_DETAILS) {
    const row = rows.find((r) => r.key === `vis_roles_${detail}`);
    grants[detail] = row ? parseKeyList(row.value) : [];
  }
  return grants;
}

function roleGranted(
  grants: Record<VisibilityDetail, string[]>,
  detail: VisibilityDetail,
  viewerRole: string,
): boolean {
  const granted = grants[detail];
  if (granted.length === 0) return false;
  return roleParts(viewerRole).some((part) =>
    granted.some((g) => g.trim().toLowerCase() === part),
  );
}

// --- Admin-section access by role ---
// The admin area is split into sections (the same keys the client's
// Admin tab uses). The admin (is_admin) can open all of them. A role
// (position) can also be given access to chosen sections — stored on
// the position itself (positions.adminSections, a comma-separated list
// of section keys) and set from Admin → Roles. A member whose role
// grants a section can open that section and use its actions; every
// admin action checks its section server-side (requireAdminSection),
// so this is enforcement, not just hidden buttons. Positions with no
// sections listed grant nothing — the long-standing behavior.
const ADMIN_SECTIONS = [
  "tasks",
  "inbox",
  "badges",
  "order",
  "fees",
  "people",
  "roles",
  "report",
  "records",
  "troop",
  "migration",
] as const;
type AdminSection = (typeof ADMIN_SECTIONS)[number];

async function adminSectionsFor(
  db: Db,
  adult: typeof schema.adults.$inferSelect,
): Promise<AdminSection[]> {
  if (adult.isAdmin === 1) return [...ADMIN_SECTIONS];
  const mine = roleParts(adult.role);
  if (mine.length === 0) return [];
  const rows = await db.select().from(schema.positions);
  const granted = new Set<string>();
  for (const p of rows) {
    if (!mine.includes(p.name.trim().toLowerCase())) continue;
    for (const key of parseKeyList(p.adminSections)) {
      if ((ADMIN_SECTIONS as readonly string[]).includes(key)) granted.add(key);
    }
  }
  return ADMIN_SECTIONS.filter((key) => granted.has(key));
}

async function hasAdminSection(
  db: Db,
  adult: typeof schema.adults.$inferSelect,
  section: AdminSection,
): Promise<boolean> {
  if (adult.isAdmin === 1) return true;
  return (await adminSectionsFor(db, adult)).includes(section);
}

async function requireAdminSection(
  db: Db,
  adult: typeof schema.adults.$inferSelect,
  section: AdminSection,
): Promise<void> {
  if (!(await hasAdminSection(db, adult, section))) {
    throw new Error("Admins only.");
  }
}

// Settings-page guard: profile/preference changes must be authorized with
// the adult's current PIN. Throws (so nothing saves) when the PIN is
// missing or doesn't match.
async function requireCurrentPin(
  adult: typeof schema.adults.$inferSelect,
  pin: string,
): Promise<void> {
  if (!pin) {
    throw new Error("Enter your current PIN to save these changes — nothing was saved.");
  }
  if ((await hashPin(adult.pinSalt, pin)) !== adult.pinHash) {
    throw new Error("That PIN doesn't match your current PIN — nothing was saved.");
  }
}

// Inactive members: when the admin marks a member inactive
// (adults.inactiveDate = the date it was set, "YYYY-MM-DD"), their login
// becomes limited and read-only. They can view only items dated before
// their inactive date, and only information about themself and their own
// scout(s) — no troop-wide information (troop tasks, shared calendar,
// updates, positions) and nothing about other scouts or families, even
// from before that date. Admins are never limited. Returns the cutoff
// for an inactive adult, or null when the adult is fully active.
function inactiveCutoff(
  adult: typeof schema.adults.$inferSelect,
): { date: string; instant: Date } | null {
  if (adult.isAdmin === 1 || adult.inactiveDate === "") return null;
  return {
    date: adult.inactiveDate,
    instant: new Date(`${adult.inactiveDate}T00:00:00.000Z`),
  };
}

// Write guard for inactive members: an inactive (non-admin) adult can't
// take new actions — every mutating action calls this right after
// requireAdult. Login, PIN verification, and marking notifications read
// are exempt so the limited login stays usable.
function assertCanAct(adult: typeof schema.adults.$inferSelect): void {
  if (inactiveCutoff(adult)) {
    throw new Error(
      "Your account is inactive — you can view past items for your scout, but you can't make changes. Talk to the admin if you think this is a mistake.",
    );
  }
}

async function linkedScoutIds(db: Db, adultId: number): Promise<number[]> {
  const rows = await db
    .select()
    .from(schema.adultScouts)
    .where(eq(schema.adultScouts.adultId, adultId));
  return rows.map((r) => r.scoutId);
}

async function notifyAdults(
  db: Db,
  adultIds: number[],
  kind: string,
  text: string,
  excludeAdultId?: number,
): Promise<void> {
  const targets = [...new Set(adultIds)].filter((id) => id !== excludeAdultId);
  for (const adultId of targets) {
    await db.insert(schema.notifications).values({ adultId, kind, text });
  }
}

async function allAdultIds(db: Db): Promise<number[]> {
  const rows = await db.select({ id: schema.adults.id }).from(schema.adults);
  return rows.map((r) => r.id);
}

// An adult's role field can hold several roles separated by commas (e.g.
// "Co-Leader, Treasurer"). A task assigned to one role reaches every adult
// whose role list includes it. Matching is case-insensitive and ignores
// surrounding spaces.
function roleParts(role: string): string[] {
  return role
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
}

function sameRole(adultRole: string, taskRole: string): boolean {
  const wanted = new Set(roleParts(taskRole));
  if (wanted.size === 0) return false;
  return roleParts(adultRole).some((p) => wanted.has(p));
}

async function canTouchTask(
  db: Db,
  adult: typeof schema.adults.$inferSelect,
  task: typeof schema.tasks.$inferSelect,
): Promise<boolean> {
  if (adult.isAdmin === 1) return true;
  if (await hasAdminSection(db, adult, "tasks")) return true;
  if (task.assigneeType === "troop") return true;
  if (task.assigneeType === "adult") return task.adultId === adult.id;
  if (task.assigneeType === "role") return sameRole(adult.role, task.assigneeRole);
  if (task.assigneeType === "scout" && task.scoutId != null) {
    const ids = await linkedScoutIds(db, adult.id);
    return ids.includes(task.scoutId);
  }
  return false;
}

const adultOut = z.object({
  id: z.number(),
  name: z.string(),
  role: z.string(),
  isAdmin: z.boolean(),
  birthday: z.string(),
  showBirthday: z.boolean(),
  roundUpMode: z.string(),
  roundUpAmountCents: z.number(),
  roundUpScoutId: z.number().nullable(),
  receiptPreference: z.string(),
  shirtSize: z.string(),
  bottomsSize: z.string(),
  shoeSize: z.string(),
  allergies: z.string(),
  dietaryRestrictions: z.string(),
  accommodations: z.string(),
  workSchedule: z.string(),
  extracurricularSchedule: z.string(),
  photoOptIn: z.boolean(),
  email: z.string(),
  phone: z.string(),
  address: z.string(),
  contactSharing: z.string(),
  naFields: z.array(z.string()),
  // "" while active; the "YYYY-MM-DD" the admin set the member inactive
  // on otherwise (see the inactive-member rules at inactiveCutoff).
  inactiveDate: z.string(),
  // Whether the member has set a personal login codeword (the word itself
  // is never sent to clients — only admins can view it, via the
  // access-logged adminGetCredentials).
  hasCodeword: z.boolean(),
  // "yes" / "no" / "" (not indicated): whether the adult has a background
  // check / driving record on file with Girl Scouts corporate.
  backgroundCheck: z.string(),
  drivingRecord: z.string(),
  // Optional self-reported religious affiliation (information only —
  // see the schema note). "" = not shared.
  religiousAffiliation: z.string(),
});

function toAdultOut(a: typeof schema.adults.$inferSelect) {
  return {
    id: a.id,
    name: a.name,
    role: a.role,
    isAdmin: a.isAdmin === 1,
    birthday: a.birthday,
    showBirthday: a.showBirthday === 1,
    roundUpMode: a.roundUpMode,
    roundUpAmountCents: a.roundUpAmountCents,
    roundUpScoutId: a.roundUpScoutId,
    receiptPreference: a.receiptPreference,
    shirtSize: a.shirtSize,
    bottomsSize: a.bottomsSize,
    shoeSize: a.shoeSize,
    allergies: a.allergies,
    dietaryRestrictions: a.dietaryRestrictions,
    accommodations: a.accommodations,
    workSchedule: a.workSchedule,
    extracurricularSchedule: a.extracurricularSchedule,
    photoOptIn: a.photoOptIn === 1,
    email: a.email,
    phone: a.phone,
    address: a.address,
    contactSharing: a.contactSharing,
    naFields: parseKeyList(a.profileNa),
    inactiveDate: a.inactiveDate,
    hasCodeword: a.codewordHash !== "",
    backgroundCheck: a.backgroundCheck,
    drivingRecord: a.drivingRecord,
    religiousAffiliation: a.religiousAffiliation,
  };
}

// Shared result shape for the two login steps (login,
// verifyLoginCodeword): "ok" carries a session token; the other statuses
// tell the login screen what to show next.
const loginResult = z.object({
  status: z.enum([
    "ok",
    "bad_pin",
    "codeword_required",
    "locked_out",
    "wrong_code",
    "no_codeword",
  ]),
  token: z.string(),
  mustChangePin: z.boolean(),
  adult: adultOut.nullable(),
  attemptsLeft: z.number(),
});

type LoginResult = z.infer<typeof loginResult>;

function loginFailure(
  status: LoginResult["status"],
  extra?: Partial<LoginResult>,
): LoginResult {
  return {
    status,
    token: "",
    mustChangePin: false,
    adult: null,
    attemptsLeft: 0,
    ...extra,
  };
}

async function finishLogin(
  ctx: Ctx,
  db: Db,
  adult: typeof schema.adults.$inferSelect,
): Promise<LoginResult> {
  const token = await createSession(db, adult.id);
  ctx.invalidateQueries();
  return {
    status: "ok",
    token,
    mustChangePin: adult.mustChangePin === 1,
    adult: toAdultOut(adult),
    attemptsLeft: 0,
  };
}

// --- Troop order round-up (troop financial reserve) helpers ---
// Each adult can round their order up to the next $5: per item, on the
// order total, or by a set amount they choose. Prices come from the order
// repository (priceCents) or, for badges, the "Price: $X.XX" recorded in
// the badge's catalog notes. Items with no known price can't be counted.

const ROUND_UP_STEP_CENTS = 500; // next $5 increment

function roundUpToNext5(cents: number): number {
  if (cents <= 0) return 0;
  const rem = cents % ROUND_UP_STEP_CENTS;
  return rem === 0 ? 0 : ROUND_UP_STEP_CENTS - rem;
}

function parseQuantity(q: string): number {
  const n = Number.parseInt(q, 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function parseBadgePriceCents(notes: string): number | null {
  const m = /Price:\s*\$(\d+(?:\.\d{1,2})?)/.exec(notes);
  if (!m || m[1] == null) return null;
  const cents = Math.round(Number(m[1]) * 100);
  return Number.isFinite(cents) ? cents : null;
}

// The recorded price for an order item name: the order repository's price,
// or — for badges — the "Price: $X.XX" in the badge's catalog notes. Null
// when no price is recorded anywhere.
function priceForItemName(
  catalogRows: Array<typeof schema.orderCatalog.$inferSelect>,
  badgeRows: Array<typeof schema.badges.$inferSelect>,
  itemName: string,
): number | null {
  const cat = catalogRows.find((c) => c.name === itemName);
  if (cat) return cat.priceCents;
  const m = /^(.+) \((?:Daisy|Brownie|Junior|Cadette|Senior|Ambassador) badge\)$/.exec(itemName);
  const badge = m
    ? badgeRows.find((b) => b.name === m[1])
    : badgeRows.find((b) => b.name === itemName);
  return badge ? parseBadgePriceCents(badge.notes) : null;
}

// The first web link in a notes string, cleaned of trailing punctuation
// — for badge catalog notes that's the Girl Scout Shop product link
// ("Price: … · Shop: https://… · Requirements in: …"). "" when the notes
// carry no link.
function extractShopUrl(notes: string): string {
  const m = /https?:\/\/\S+/.exec(notes);
  return m ? m[0].replace(/[).,]+$/, "") : "";
}

// Where a member can view an order item on the shop website, when a link
// is on record: the catalog entry's notes, or the badge's catalog notes
// (badges are ordered under their "Name (Level badge)" name). "" when no
// link is known — order items show a "view on the website" link only
// when this returns one (Kayla, 2026-11-30: a link in the meantime,
// until item images arrive).
function shopUrlForItemName(
  catalogRows: Array<typeof schema.orderCatalog.$inferSelect>,
  badgeRows: Array<typeof schema.badges.$inferSelect>,
  itemName: string,
): string {
  const cat = catalogRows.find((c) => c.name === itemName);
  if (cat) return cat.shopUrl || extractShopUrl(cat.notes);
  const m = /^(.+) \((?:Daisy|Brownie|Junior|Cadette|Senior|Ambassador) badge\)$/.exec(itemName);
  const badge = m
    ? badgeRows.find((b) => b.name === m[1])
    : badgeRows.find((b) => b.name === itemName);
  return badge ? extractShopUrl(badge.notes) : "";
}

// Splits `total` cents across buckets in proportion to their weights using
// largest remainders, so the parts always add back up to the total exactly.
// Used to allocate a receipt's tax across its items by purchase price.
function allocateProportional(total: number, weights: number[]): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const weightSum = weights.reduce((a, b) => a + b, 0);
  if (total <= 0 || weightSum <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (total * w) / weightSum);
  const parts = exact.map((x) => Math.floor(x));
  let remainder = total - parts.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, i) => ({ i, frac: x - Math.floor(x) }))
    .sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (remainder <= 0) break;
    parts[i] = (parts[i] ?? 0) + 1;
    remainder--;
  }
  return parts;
}

// Splits `total` cents into `count` shares as evenly as possible (shares
// differ by at most a cent, earliest shares take the extra cents). Used to
// split a receipt's shipping evenly across the order's items.
function splitEvenly(total: number, count: number): number[] {
  if (count <= 0) return [];
  const base = Math.floor(total / count);
  const extra = total - base * count;
  return Array.from({ length: count }, (_, i) => base + (i < extra ? 1 : 0));
}

// The Daisy petal set is mandatory for all Daisies (Kayla, 2026-11-30),
// so it carries no interest level to set: the "Daisy Petal Set" entry
// itself plus the individual petal entries (named "X Petal — …"). The
// rule is name-based so it survives catalog re-imports.
function isMandatoryBadge(b: { name: string; level: string }): boolean {
  return b.level === "Daisy" && (b.name === "Daisy Petal Set" || b.name.includes(" Petal — "));
}

async function firstAdmin(db: Db) {
  const admins = await db
    .select()
    .from(schema.adults)
    .where(eq(schema.adults.isAdmin, 1))
    .orderBy(asc(schema.adults.id));
  return admins[0] ?? null;
}

// When a calendar item lands on the shared troop calendar, the admin gets
// two follow-up tasks due the day of the event: take attendance, and write
// up the meeting/event notes. Idempotent per item — re-sharing an event
// never duplicates them (checked via tasks.calendarItemId + title prefix).
async function ensureEventFollowUpTasks(
  db: Db,
  item: typeof schema.calendarItems.$inferSelect,
  creatorAdultId: number,
): Promise<void> {
  const admin = await firstAdmin(db);
  if (!admin) return;
  const existing = await db
    .select()
    .from(schema.tasks)
    .where(eq(schema.tasks.calendarItemId, item.id));
  const kinds: Array<{ prefix: string; title: string; notes: string }> = [
    {
      prefix: "Take attendance:",
      title: `Take attendance: “${item.title}” (${item.eventDate})`,
      notes:
        `Attendance for “${item.title}” on ${item.eventDate}. Open the Calendar tab, find the event, ` +
        "and use its Attendance panel to mark who was there — it feeds the troop reports.",
    },
    {
      prefix: "Write up notes:",
      title: `Write up notes: “${item.title}” (${item.eventDate})`,
      notes:
        `Notes for “${item.title}” on ${item.eventDate}. Open the Calendar tab, find the event, ` +
        "and add the meeting/event notes there — they'll also be collected on the Resources page.",
    },
  ];
  for (const kind of kinds) {
    if (existing.some((t) => t.title.startsWith(kind.prefix))) continue;
    await db.insert(schema.tasks).values({
      title: kind.title,
      notes: kind.notes,
      dueDate: item.eventDate,
      assigneeType: "adult",
      adultId: admin.id,
      calendarItemId: item.id,
      createdByAdultId: creatorAdultId,
    });
    if (admin.id !== creatorAdultId) {
      await notifyAdults(db, [admin.id], "task", `New task for you: “${kind.title}”`);
    }
  }
}

type PricedLine = { priceCents: number | null; lineTotalCents: number | null };

function summarizeRoundUp(
  adult: typeof schema.adults.$inferSelect,
  lines: PricedLine[],
  itemCount: number,
): { subtotalCents: number; roundUpCents: number; totalCents: number; unpricedCount: number } {
  let subtotal = 0;
  let perItem = 0;
  let unpriced = 0;
  for (const line of lines) {
    if (line.lineTotalCents == null) {
      unpriced++;
      continue;
    }
    subtotal += line.lineTotalCents;
    perItem += roundUpToNext5(line.lineTotalCents);
  }
  let roundUp = 0;
  if (adult.roundUpMode === "per_item") roundUp = perItem;
  else if (adult.roundUpMode === "per_order") roundUp = roundUpToNext5(subtotal);
  else if (adult.roundUpMode === "fixed") roundUp = itemCount > 0 ? adult.roundUpAmountCents : 0;
  return { subtotalCents: subtotal, roundUpCents: roundUp, totalCents: subtotal + roundUp, unpricedCount: unpriced };
}

// --- Splitting additional funds (round-up allocations) ---
// An adult's round-up can be split by percentage between their scouts
// and the general troop reserves (round_up_allocations rows). Adults
// with no rows fall back to their legacy single designation:
// round_up_scout_id at 100%, or 100% to the general reserves when null.
type RoundUpAllocationPart = {
  scoutId: number | null;
  scoutName: string;
  percent: number;
  cents: number;
};

const allocationPart = z.object({
  scoutId: z.number().nullable(),
  scoutName: z.string(),
  percent: z.number(),
  cents: z.number(),
});

function effectiveAllocations(
  adult: typeof schema.adults.$inferSelect,
  rows: Array<typeof schema.roundUpAllocations.$inferSelect>,
): Array<{ scoutId: number | null; percent: number }> {
  const mine = rows
    .filter((r) => r.adultId === adult.id)
    .sort((x, y) => x.id - y.id);
  if (mine.length > 0) {
    return mine.map((r) => ({ scoutId: r.scoutId, percent: r.percent }));
  }
  if (adult.roundUpScoutId != null) {
    return [{ scoutId: adult.roundUpScoutId, percent: 100 }];
  }
  return [{ scoutId: null, percent: 100 }];
}

// Splits a cent amount across the allocations by percent, largest
// remainder first, so the parts always add back up to the total exactly.
function splitRoundUpCents(
  totalCents: number,
  allocations: Array<{ scoutId: number | null; percent: number }>,
  scoutName: (id: number | null) => string,
): RoundUpAllocationPart[] {
  const raw = allocations.map((a) => {
    const exact = (totalCents * a.percent) / 100;
    const cents = Math.floor(exact);
    return { scoutId: a.scoutId, percent: a.percent, cents, frac: exact - cents };
  });
  let remainder = totalCents - raw.reduce((n, r) => n + r.cents, 0);
  const order = raw
    .map((_, i) => i)
    .sort((x, y) => (raw[y]?.frac ?? 0) - (raw[x]?.frac ?? 0));
  for (const i of order) {
    if (remainder <= 0) break;
    const part = raw[i];
    if (part) {
      part.cents += 1;
      remainder -= 1;
    }
  }
  return raw.map((r) => ({
    scoutId: r.scoutId,
    scoutName: r.scoutId != null ? scoutName(r.scoutId) : "Troop reserves",
    percent: r.percent,
    cents: r.cents,
  }));
}

// One-line designation for lists and receipts: the scout's name when
// everything goes to one scout, "Troop reserves (general)" when it all
// goes to the reserves, otherwise each destination with its percent.
function designationLabel(parts: RoundUpAllocationPart[]): string {
  if (parts.length === 1) {
    const only = parts[0];
    return only && only.scoutId != null ? only.scoutName : "Troop reserves (general)";
  }
  return parts.map((p) => `${p.scoutName} ${p.percent}%`).join(" · ");
}

const scoutOut = z.object({
  id: z.number(),
  name: z.string(),
  level: z.string(),
  shirtSize: z.string(),
  bottomsSize: z.string(),
  shoeSize: z.string(),
  birthday: z.string(),
  showBirthday: z.boolean(),
  allergies: z.string(),
  dietaryRestrictions: z.string(),
  accommodations: z.string(),
  extracurricularSchedule: z.string(),
  naFields: z.array(z.string()),
});

function toScoutOut(s: typeof schema.scouts.$inferSelect) {
  return {
    id: s.id,
    name: s.name,
    level: s.level,
    shirtSize: s.shirtSize,
    bottomsSize: s.bottomsSize,
    shoeSize: s.shoeSize,
    birthday: s.birthday,
    showBirthday: s.showBirthday === 1,
    allergies: s.allergies,
    dietaryRestrictions: s.dietaryRestrictions,
    accommodations: s.accommodations,
    extracurricularSchedule: s.extracurricularSchedule,
    naFields: parseKeyList(s.profileNa),
  };
}

const taskOut = z.object({
  id: z.number(),
  title: z.string(),
  notes: z.string(),
  dueDate: z.string(),
  status: z.string(),
  assigneeType: z.string(),
  adultId: z.number().nullable(),
  scoutId: z.number().nullable(),
  assigneeRole: z.string(),
  assigneeName: z.string(),
  // Who created the task (drives the edit permission: members may edit
  // private tasks they created; the admin may edit any task).
  createdByAdultId: z.number().nullable(),
});

function toTaskOut(
  task: typeof schema.tasks.$inferSelect,
  adultName: (id: number | null) => string,
  scoutName: (id: number | null) => string,
) {
  return {
    id: task.id,
    title: task.title,
    notes: task.notes,
    dueDate: task.dueDate,
    status: task.status,
    assigneeType: task.assigneeType,
    adultId: task.adultId,
    scoutId: task.scoutId,
    assigneeRole: task.assigneeRole,
    createdByAdultId: task.createdByAdultId,
    assigneeName:
      task.assigneeType === "adult"
        ? adultName(task.adultId)
        : task.assigneeType === "scout"
          ? scoutName(task.scoutId)
          : task.assigneeType === "role"
            ? `Role: ${task.assigneeRole}`
            : "Whole troop",
  };
}

async function nameMaps(db: Db) {
  const allAdults = await db.select().from(schema.adults);
  const allScouts = await db.select().from(schema.scouts);
  const aMap = new Map(allAdults.map((a) => [a.id, a.name]));
  const sMap = new Map(allScouts.map((s) => [s.id, s.name]));
  return {
    allAdults,
    allScouts,
    adultName: (id: number | null) => (id != null ? (aMap.get(id) ?? "") : ""),
    scoutName: (id: number | null) => (id != null ? (sMap.get(id) ?? "") : ""),
  };
}

// Creates one task per scout for the same assignment (e.g. a booklet Kayla
// wants every scout to read), so each family sees it under their own scout
// and can check off their own copy. Skips any scout who already has a task
// with the same title, so re-running it never duplicates the assignment.
// Notifies each scout's linked adults, except the adult who created it.
async function assignTaskToAllScouts(
  db: Db,
  opts: { title: string; notes: string; dueDate: string; createdByAdultId: number | null },
): Promise<{ created: number; skipped: number }> {
  const allScouts = await db.select().from(schema.scouts);
  const existing = await db.select().from(schema.tasks);
  const have = new Set(
    existing
      .filter((t) => t.assigneeType === "scout" && t.title === opts.title)
      .map((t) => t.scoutId),
  );
  const { scoutName } = await nameMaps(db);
  let created = 0;
  let skipped = 0;
  for (const scout of allScouts) {
    if (have.has(scout.id)) {
      skipped++;
      continue;
    }
    await db.insert(schema.tasks).values({
      title: opts.title,
      notes: opts.notes,
      dueDate: opts.dueDate,
      assigneeType: "scout",
      scoutId: scout.id,
      createdByAdultId: opts.createdByAdultId,
    });
    const links = await db
      .select()
      .from(schema.adultScouts)
      .where(eq(schema.adultScouts.scoutId, scout.id));
    await notifyAdults(
      db,
      links.map((l) => l.adultId),
      "task",
      `New task for ${scoutName(scout.id)}: “${opts.title}”`,
      opts.createdByAdultId ?? undefined,
    );
    created++;
  }
  return { created, skipped };
}

async function settingsMap(db: Db) {
  const rows = await db.select().from(schema.settings);
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    council: map.get("council") ?? "",
    troopNumber: map.get("troop_number") ?? "",
    troopEmail: map.get("troop_email") ?? "",
    meeting: map.get("meeting") ?? "",
    meetingLocation: map.get("meeting_location") ?? "",
    // Order estimates the admin sets so families see an estimated total —
    // estimated tax (a percent of the item prices) and estimated shipping
    // (a flat amount per order) — before they submit. "" / 0 = not set.
    estTaxRatePercent: map.get("est_tax_rate_percent") ?? "",
    estShippingCents: Number(map.get("est_shipping_cents") ?? 0) || 0,
  };
}

// The hidden test login (Kayla, 2026-11-30) stays open during the
// testing phase; the admin can switch it off whenever she decides —
// and back on the same way — from Admin → Troop & ideas → Test login
// (adminSetTestLoginEnabled). Absent/"1" = open, "0" = disabled. While
// disabled, the test account can't log in and any live session it holds
// stops working (requireAdult rejects it).
async function testLoginEnabled(db: Db): Promise<boolean> {
  const rows = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, "test_login_enabled"))
    .limit(1);
  return (rows[0]?.value ?? "1") !== "0";
}

const feeOut = z.object({
  id: z.number(),
  label: z.string(),
  amountCents: z.number(),
  dueDate: z.string(),
  notes: z.string(),
  status: z.string(),
  paymentMethod: z.string(),
  scoutId: z.number().nullable(),
  adultId: z.number().nullable(),
  forName: z.string(),
});

function toFeeOut(
  fee: typeof schema.fees.$inferSelect,
  adultName: (id: number | null) => string,
  scoutName: (id: number | null) => string,
) {
  return {
    id: fee.id,
    label: fee.label,
    amountCents: fee.amountCents,
    dueDate: fee.dueDate,
    notes: fee.notes,
    status: fee.status,
    paymentMethod: fee.paymentMethod,
    scoutId: fee.scoutId,
    adultId: fee.adultId,
    forName: fee.scoutId != null ? scoutName(fee.scoutId) : adultName(fee.adultId),
  };
}

const eventNoteOut = z.object({
  noteType: z.string(),
  body: z.string(),
  updatedByName: z.string(),
  updatedAt: z.string(),
});

const calendarItemOut = z.object({
  id: z.number(),
  title: z.string(),
  notes: z.string(),
  eventDate: z.string(),
  eventTime: z.string(),
  location: z.string(),
  categoryId: z.number().nullable(),
  categoryName: z.string(),
  categoryColor: z.string(),
  shared: z.boolean(),
  mandatory: z.boolean(),
  createdByName: z.string(),
  isMine: z.boolean(),
  // The meeting/event write-up for this event, when one has been saved.
  note: eventNoteOut.nullable(),
  // Who has opted in to this (optional) event: adults for themselves and
  // scouts via a linked adult. Shown on the event as its attendee list.
  optIns: z.array(
    z.object({
      adultId: z.number().nullable(),
      scoutId: z.number().nullable(),
      name: z.string(),
    }),
  ),
});

function toCalendarItemOut(
  item: typeof schema.calendarItems.$inferSelect,
  viewerId: number,
  adultName: (id: number | null) => string,
  optIns: Array<{ adultId: number | null; scoutId: number | null; name: string }> = [],
  note: {
    noteType: string;
    body: string;
    updatedByName: string;
    updatedAt: string;
  } | null = null,
  category: { name: string; color: string } | null = null,
) {
  return {
    id: item.id,
    title: item.title,
    notes: item.notes,
    eventDate: item.eventDate,
    eventTime: item.eventTime,
    location: item.location,
    categoryId: item.categoryId ?? null,
    categoryName: category?.name ?? "",
    categoryColor: category?.color ?? "",
    shared: item.shared === 1,
    mandatory: item.mandatory === 1,
    createdByName: adultName(item.createdByAdultId),
    isMine: item.createdByAdultId === viewerId,
    note,
    optIns,
  };
}

// --- Receipts ---
// A receipt line: one order item with its purchase price, the tax portion
// allocated to it (in proportion to purchase prices), and its shipping
// portion (the order's shipping split evenly across the items).
const receiptLine = z.object({
  itemName: z.string(),
  quantity: z.number(),
  size: z.string(),
  level: z.string(),
  unitPriceCents: z.number(),
  lineTotalCents: z.number(),
  taxCents: z.number(),
  shippingCents: z.number(),
});
type ReceiptLine = z.infer<typeof receiptLine>;

const receiptOut = z.object({
  id: z.number(),
  adultId: z.number(),
  adultName: z.string(),
  title: z.string(),
  note: z.string(),
  taxRatePercent: z.string(),
  lines: z.array(receiptLine),
  subtotalCents: z.number(),
  taxCents: z.number(),
  shippingCents: z.number(),
  roundUpCents: z.number(),
  roundUpDesignation: z.string(),
  totalCents: z.number(),
  unpricedCount: z.number(),
  createdByName: z.string(),
  createdAt: z.string(),
});

function toReceiptOut(
  r: typeof schema.receipts.$inferSelect,
  adultName: (id: number | null) => string,
) {
  let lines: ReceiptLine[] = [];
  try {
    const parsed: unknown = JSON.parse(r.linesJson);
    if (Array.isArray(parsed)) lines = parsed as ReceiptLine[];
  } catch {
    lines = [];
  }
  return {
    id: r.id,
    adultId: r.adultId,
    adultName: adultName(r.adultId),
    title: r.title,
    note: r.note,
    taxRatePercent: r.taxRatePercent,
    lines,
    subtotalCents: r.subtotalCents,
    taxCents: r.taxCents,
    shippingCents: r.shippingCents,
    roundUpCents: r.roundUpCents,
    roundUpDesignation: r.roundUpDesignation,
    totalCents: r.totalCents,
    unpricedCount: r.unpricedCount,
    createdByName: adultName(r.createdByAdultId),
    createdAt: r.createdAt.toISOString(),
  };
}

const settingsOut = z.object({
  council: z.string(),
  troopNumber: z.string(),
  troopEmail: z.string(),
  meeting: z.string(),
  meetingLocation: z.string(),
  estTaxRatePercent: z.string(),
  estShippingCents: z.number(),
});

const tokenArg = { token: z.string().min(1).max(200) };

// --- Migration to GitHub + Cloudflare Workers (initiated 2026-11-30) ---
// Kayla created a public GitHub repo and a Cloudflare Worker, both
// named "girl-scouts-troop-website", and connected them. The site is
// served from the Worker's workers.dev address (Kayla, 2026-11-30:
// Cloudflare uses workers.dev, not pages.dev). The repo holds
// CODE ONLY — no member data, no PINs/codewords, no secrets (those live
// in this site's database and, on the new host, in Cloudflare's own
// settings). The checklist state lives in settings rows
// migration_step_<key> ("1" = done). The data export deliberately
// EXCLUDES every credential and session table: PIN hashes and recorded
// PIN/codeword text, codeword hashes, sessions, trusted devices, login
// challenges, and the credential access log never leave this site, so
// members get fresh logins on the new host (temporary PIN flow).
const MIGRATION_STEPS = [
  { key: "repo_created", label: "GitHub repo created — girl-scouts-troop-website" },
  { key: "worker_created", label: "Cloudflare Worker created — girl-scouts-troop-website" },
  { key: "repo_connected", label: "Repo connected to the Cloudflare Worker" },
  { key: "data_exported", label: "Troop data export downloaded from here" },
  { key: "code_ready", label: "Site code package in the repo — the transfer download carries the site's real code (client/, server/, drizzle/, and the repo config files)" },
  { key: "cloudflare_build", label: "First Cloudflare build succeeded" },
  { key: "backend_port", label: "Backend port ready — Worker entry point, D1 database wiring, and the data import file prepared" },
  { key: "backend_landed", label: "Backend port landed — the ported logins & database running in the Worker against D1, checked at the new address" },
  { key: "data_imported", label: "Troop data imported on the new host" },
  { key: "logins_reissued", label: "Members' new logins issued on the new host (PINs and codewords don't transfer)" },
] as const;

type MigrationStepKey = (typeof MIGRATION_STEPS)[number]["key"];

const migrationCounts = z.object({
  adults: z.number(),
  scouts: z.number(),
  tasks: z.number(),
  fees: z.number(),
  calendarItems: z.number(),
  badges: z.number(),
  orderItems: z.number(),
  orderCatalog: z.number(),
  updates: z.number(),
  receipts: z.number(),
});

const migrationOut = z.object({
  githubRepo: z.string(),
  cloudflareProject: z.string(),
  workersHost: z.string(),
  steps: z.array(z.object({ key: z.string(), label: z.string(), done: z.boolean() })),
  counts: migrationCounts,
});

type MigrationOut = z.infer<typeof migrationOut>;

async function loadMigration(db: Db): Promise<MigrationOut> {
  const rows = await db.select().from(schema.settings);
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const githubRepo = map.get("migration_github_repo") ?? "girl-scouts-troop-website";
  const cloudflareProject =
    map.get("migration_cloudflare_project") ?? "girl-scouts-troop-website";
  const [
    adults,
    scouts,
    tasks,
    fees,
    calendarItems,
    badges,
    orderItems,
    orderCatalog,
    updates,
    receipts,
  ] = await Promise.all([
    db.select({ id: schema.adults.id }).from(schema.adults),
    db.select({ id: schema.scouts.id }).from(schema.scouts),
    db.select({ id: schema.tasks.id }).from(schema.tasks),
    db.select({ id: schema.fees.id }).from(schema.fees),
    db.select({ id: schema.calendarItems.id }).from(schema.calendarItems),
    db.select({ id: schema.badges.id }).from(schema.badges),
    db.select({ id: schema.orderItems.id }).from(schema.orderItems),
    db.select({ id: schema.orderCatalog.id }).from(schema.orderCatalog),
    db.select({ id: schema.updates.id }).from(schema.updates),
    db.select({ id: schema.receipts.id }).from(schema.receipts),
  ]);
  return {
    githubRepo,
    cloudflareProject,
    workersHost: `${cloudflareProject}.workers.dev`,
    steps: MIGRATION_STEPS.map((s) => ({
      key: s.key,
      label: s.label,
      done: map.get(`migration_step_${s.key}`) === "1",
    })),
    counts: {
      adults: adults.length,
      scouts: scouts.length,
      tasks: tasks.length,
      fees: fees.length,
      calendarItems: calendarItems.length,
      badges: badges.length,
      orderItems: orderItems.length,
      orderCatalog: orderCatalog.length,
      updates: updates.length,
      receipts: receipts.length,
    },
  };
}

async function setMigrationStep(db: Db, key: MigrationStepKey, done: boolean) {
  const settingKey = `migration_step_${key}`;
  await db
    .insert(schema.settings)
    .values({ key: settingKey, value: done ? "1" : "0" })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: done ? "1" : "0" } });
}

// --- Backend port: the D1 data import file ---
// The Cloudflare version of the backend stores its data in D1
// (Cloudflare's SQLite database). This builder turns the current
// site's live records into a single self-contained SQL file (run with
// `wrangler d1 execute --file`): it opens with the CREATE TABLE /
// CREATE INDEX statements for every table the site needs — read from
// this database's own schema and rewritten as IF NOT EXISTS, so the
// file creates the schema itself on a brand-new D1 database and
// harmlessly skips tables that already exist (e.g. when the repo's
// drizzle migrations were applied first) — then clears each table and
// inserts the real records. (The file originally assumed the
// migrations step had already created the tables; run against a fresh
// D1 whose migrations folder never arrived, it failed on its first
// statement with "no such table: settings".) The credential rule
// matches the JSON data export: no usable credential ever transfers —
// the adults' PIN/codeword salts, hashes, and recorded credential text
// are written as empty strings (an empty hash matches no PIN, and the
// columns are NOT NULL so they can't simply be omitted), the
// session/trust/challenge/credential-log tables are never emitted,
// and pickup photo keys are blanked (photo uploads are on hold and
// the bytes live in this site's blob storage). Members get fresh
// logins on the new host, which set real credentials. Because the
// migrations seed a few starter rows (positions, catalog entries, the
// hidden test account), the file first deletes every row in each
// table — children first, so foreign keys resolve — and then inserts
// the real records parents-first.
function sqlLiteral(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (v instanceof Date) return String(v.getTime());
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "bigint") return v.toString();
  return `'${String(v).replace(/'/g, "''")}'`;
}

const D1_IMPORT_TABLES: Array<{
  table: SQLiteTable;
  blankJsKeys?: ReadonlySet<string>;
}> = [
  {
    table: schema.adults,
    blankJsKeys: new Set([
      "pinSalt",
      "pinHash",
      "codewordSalt",
      "codewordHash",
      "pinText",
      "codewordText",
    ]),
  },
  { table: schema.scouts },
  { table: schema.adultScouts },
  { table: schema.positions },
  { table: schema.badges },
  { table: schema.badgeSteps },
  { table: schema.badgeInterest },
  { table: schema.calendarItems },
  { table: schema.tasks },
  { table: schema.fees },
  { table: schema.updates },
  { table: schema.notifications },
  { table: schema.orderCatalog },
  { table: schema.orderItems },
  { table: schema.activityIdeas },
  { table: schema.roleSignups },
  { table: schema.eventOptins },
  { table: schema.memberMessages },
  { table: schema.accountFunds },
  { table: schema.birthdayPromptDismissals },
  { table: schema.favorites },
  { table: schema.roundUpAllocations },
  { table: schema.holidayObservances },
  { table: schema.attendance },
  { table: schema.eventNotes },
  { table: schema.emergencyContacts },
  { table: schema.pickupPeople, blankJsKeys: new Set(["photoBlobKey"]) },
  { table: schema.scoutRestrictions },
  { table: schema.permissionSlips },
  { table: schema.loginRequests },
  { table: schema.receipts },
  { table: schema.settings },
];

async function d1TableImportSql(
  db: Db,
  spec: (typeof D1_IMPORT_TABLES)[number],
): Promise<{ lines: string[]; count: number }> {
  const tableName = getTableName(spec.table);
  const entries = Object.entries(getTableColumns(spec.table));
  const rows = (await db.select().from(spec.table)) as Array<Record<string, unknown>>;
  const lines: string[] = [`-- ${tableName}: ${rows.length} row(s)`];
  if (rows.length > 0) {
    const colList = entries.map(([, col]) => `"${col.name}"`).join(", ");
    for (const row of rows) {
      const values = entries
        .map(([jsKey]) => sqlLiteral(spec.blankJsKeys?.has(jsKey) ? "" : row[jsKey]))
        .join(", ");
      lines.push(`INSERT INTO "${tableName}" (${colList}) VALUES (${values});`);
    }
  }
  return { lines, count: rows.length };
}

// Tables that carry no import data (sessions, device trust, login
// challenges, the credential access log) still need to EXIST in D1 —
// the ported Worker runs the same actions against them — so the
// schema section below covers them too; they just start empty.
const D1_SCHEMA_ONLY_TABLES: SQLiteTable[] = [
  schema.sessions,
  schema.trustedNetworks,
  schema.loginChallenges,
  schema.credentialAccessLog,
];

// Rewrite one CREATE statement from sqlite_master as an
// IF NOT EXISTS create, so the import file can build the schema on a
// fresh D1 database and skip whatever is already there.
function createIfMissing(ddl: string): string {
  const body = ddl.trim().replace(/;\s*$/, "");
  if (/^CREATE TABLE IF NOT EXISTS/i.test(body)) return `${body};`;
  if (/^CREATE TABLE /i.test(body)) {
    return `${body.replace(/^CREATE TABLE /i, "CREATE TABLE IF NOT EXISTS ")};`;
  }
  if (/^CREATE UNIQUE INDEX IF NOT EXISTS/i.test(body)) return `${body};`;
  if (/^CREATE UNIQUE INDEX /i.test(body)) {
    return `${body.replace(/^CREATE UNIQUE INDEX /i, "CREATE UNIQUE INDEX IF NOT EXISTS ")};`;
  }
  if (/^CREATE INDEX IF NOT EXISTS/i.test(body)) return `${body};`;
  if (/^CREATE INDEX /i.test(body)) {
    return `${body.replace(/^CREATE INDEX /i, "CREATE INDEX IF NOT EXISTS ")};`;
  }
  return `${body};`;
}

// The schema section of the import file: the exact CREATE TABLE
// statements this site's own database was built with (read back from
// sqlite_master, so they can never drift from the real schema),
// whitelisted to the site's tables, parents first, with the explicit
// indexes after them.
async function d1SchemaSql(db: Db): Promise<string[]> {
  const orderedTables: SQLiteTable[] = [
    ...D1_IMPORT_TABLES.map((spec) => spec.table),
    ...D1_SCHEMA_ONLY_TABLES,
  ];
  const wanted = new Set(orderedTables.map((t) => getTableName(t)));
  const rows = await db.all<{
    type: string;
    name: string;
    tbl_name: string;
    sql: string | null;
  }>(
    sql`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table', 'index')`,
  );
  const tableDdl = new Map<string, string>();
  const indexDdl: string[] = [];
  for (const row of rows) {
    if (!row.sql) continue;
    if (row.type === "table" && wanted.has(row.name)) {
      tableDdl.set(row.name, row.sql);
    } else if (row.type === "index" && wanted.has(row.tbl_name)) {
      indexDdl.push(row.sql);
    }
  }
  const lines: string[] = [];
  for (const table of orderedTables) {
    const ddl = tableDdl.get(getTableName(table));
    if (ddl) lines.push(createIfMissing(ddl));
  }
  for (const ddl of indexDdl) lines.push(createIfMissing(ddl));
  return lines;
}

export const Actions = {
  listLoginAdults: defineAction({
    description: "Lists the adults who can log in (names and roles only) for the login picker. The hidden test account is never listed.",
    request: z.object({}),
    response: z.object({
      adults: z.array(z.object({ id: z.number(), name: z.string(), role: z.string() })),
      settings: settingsOut,
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.adults).orderBy(asc(schema.adults.name));
      return {
        adults: rows
          .filter((a) => a.isTestAccount !== 1)
          .map((a) => ({ id: a.id, name: a.name, role: a.role })),
        settings: await settingsMap(db),
      };
    },
  }),

  login: defineAction({
    description: "First login step: checks an adult's PIN. The codeword second factor is required only from a device/browser the member has never verified, or when more than 12 hours have passed since their last successful codeword entry on that device — otherwise (verified device, within 12 hours, or their first-ever login) the PIN alone returns a session token. When required, it returns status 'codeword_required' and the session is only created by verifyLoginCodeword once they enter their personal codeword (the site's only second factor; no codes are emailed). After 5 wrong codeword entries the login locks and only an admin-issued temporary codeword (adminIssueTempCodeword) clears it.",
    request: z.object({
      adultId: z.number().int().positive(),
      pin: z.string().min(4).max(12),
      // The device/browser this login comes from: "dev:<per-browser id>"
      // (a random id the browser keeps in localStorage).
      networkKey: z.string().trim().min(1).max(120),
    }),
    response: loginResult,
    handler: async (ctx, args): Promise<LoginResult> => {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.adults)
        .where(eq(schema.adults.id, args.adultId))
        .limit(1);
      const adult = rows[0];
      if (!adult || (await hashPin(adult.pinSalt, args.pin)) !== adult.pinHash) {
        return loginFailure("bad_pin");
      }
      // A disabled test login fails exactly like a wrong PIN — nothing
      // about the response reveals that the account exists.
      if (adult.isTestAccount === 1 && !(await testLoginEnabled(db))) {
        return loginFailure("bad_pin");
      }
      const trusted = await db
        .select()
        .from(schema.trustedNetworks)
        .where(eq(schema.trustedNetworks.adultId, adult.id));
      const thisDevice = trusted.find((t) => t.networkKey === args.networkKey);
      if (
        thisDevice &&
        thisDevice.lastVerifiedAtMs > 0 &&
        Date.now() - thisDevice.lastVerifiedAtMs <= CODEWORD_WINDOW_MS
      ) {
        // Verified device, and the member entered their codeword within
        // the last 12 hours: PIN only.
        return finishLogin(ctx, db, adult);
      }
      if (trusted.length === 0) {
        // First login since 2FA was switched on: trust this browser
        // without a codeword so nobody is locked out of their usual
        // browser. They set a codeword in Settings for the next new one.
        await trustNetwork(db, adult.id, args.networkKey);
        return finishLogin(ctx, db, adult);
      }
      // A device/browser never verified, or one whose last successful
      // codeword entry is more than 12 hours ago. A locked attempt
      // window locks the member out of the second factor entirely —
      // only an admin-issued temporary codeword (which supersedes the
      // locked window) lets them back in.
      const challenges = await db
        .select()
        .from(schema.loginChallenges)
        .where(eq(schema.loginChallenges.adultId, adult.id));
      if (challenges.some((c) => c.status === "locked")) {
        return loginFailure("locked_out");
      }
      if (!adult.codewordHash) {
        // No codeword set yet and this browser isn't verified: the admin
        // issues them a temporary codeword to get in with.
        return loginFailure("no_codeword");
      }
      // An attempt window still open from a just-repeated login stands —
      // its remaining tries carry over rather than resetting.
      const pending = await findPendingChallenge(db, adult.id, args.networkKey);
      if (pending && pending.expiresAtMs > Date.now()) {
        return loginFailure("codeword_required", {
          attemptsLeft: pending.attemptsLeft,
        });
      }
      if (pending) {
        await db
          .update(schema.loginChallenges)
          .set({ status: "expired" })
          .where(eq(schema.loginChallenges.id, pending.id));
      }
      const challenge = await issueLoginChallenge(db, adult, args.networkKey, "login");
      ctx.invalidateQueries();
      return loginFailure("codeword_required", {
        attemptsLeft: challenge.attemptsLeft,
      });
    },
  }),

  verifyLoginCodeword: defineAction({
    description: "Second login step: checks the member's personal codeword at a new-device/browser login. A correct codeword (typed exactly as set — codewords are case-sensitive) trusts the device/browser and returns the session token. Each wrong entry counts down the attempt window's 5 tries; at 0 the window locks and only an admin-issued temporary codeword can clear it.",
    request: z.object({
      adultId: z.number().int().positive(),
      networkKey: z.string().trim().min(1).max(120),
      codeword: z.string().trim().min(1).max(60),
    }),
    response: loginResult,
    handler: async (ctx, args): Promise<LoginResult> => {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.adults)
        .where(eq(schema.adults.id, args.adultId))
        .limit(1);
      const adult = rows[0];
      if (!adult) return loginFailure("no_codeword");
      if (adult.isTestAccount === 1 && !(await testLoginEnabled(db))) {
        return loginFailure("no_codeword");
      }
      const challenges = await db
        .select()
        .from(schema.loginChallenges)
        .where(eq(schema.loginChallenges.adultId, adult.id));
      if (challenges.some((c) => c.status === "locked")) {
        return loginFailure("locked_out");
      }
      if (!adult.codewordHash) return loginFailure("no_codeword");
      // The attempt window: reuse the open one; an expired one is closed
      // and a fresh window (full tries) opens in its place.
      let challenge = await findPendingChallenge(db, adult.id, args.networkKey);
      if (challenge && challenge.expiresAtMs <= Date.now()) {
        await db
          .update(schema.loginChallenges)
          .set({ status: "expired" })
          .where(eq(schema.loginChallenges.id, challenge.id));
        challenge = null;
      }
      if (!challenge) {
        challenge = await issueLoginChallenge(db, adult, args.networkKey, "login");
      }
      const given = await hashPin(adult.codewordSalt, args.codeword.trim());
      if (given === adult.codewordHash) {
        await db
          .update(schema.loginChallenges)
          .set({ status: "used" })
          .where(eq(schema.loginChallenges.id, challenge.id));
        await trustNetwork(db, adult.id, args.networkKey);
        return finishLogin(ctx, db, adult);
      }
      const attemptsLeft = challenge.attemptsLeft - 1;
      await db
        .update(schema.loginChallenges)
        .set({
          attemptsLeft,
          status: attemptsLeft <= 0 ? "locked" : "pending",
        })
        .where(eq(schema.loginChallenges.id, challenge.id));
      ctx.invalidateQueries();
      return attemptsLeft <= 0
        ? loginFailure("locked_out")
        : loginFailure("wrong_code", { attemptsLeft });
    },
  }),

  logout: defineAction({
    description: "Ends the current login session.",
    request: z.object({ ...tokenArg }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.sessions).where(eq(schema.sessions.token, args.token));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  changePin: defineAction({
    description: "Changes the logged-in adult's PIN after verifying the current one. New PINs must be at least 6 numbers (existing shorter PINs still work to log in and as the current PIN here — the longer rule applies to the new one). The new PIN is also recorded in the admin-only credential record so an admin can look it up for a locked-out member; that record is only ever returned by the access-logged adminGetCredentials.",
    request: z.object({
      ...tokenArg,
      currentPin: z.string().min(4).max(12),
      newPin: z.string().min(6).max(12),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      if ((await hashPin(adult.pinSalt, args.currentPin)) !== adult.pinHash) {
        return { ok: false, message: "That current PIN doesn't match." };
      }
      if (args.newPin === args.currentPin) {
        return { ok: false, message: "Pick a new PIN that's different from the temporary one." };
      }
      await db
        .update(schema.adults)
        .set({
          pinHash: await hashPin(adult.pinSalt, args.newPin),
          pinText: args.newPin,
          mustChangePin: 0,
        })
        .where(eq(schema.adults.id, adult.id));
      ctx.invalidateQueries();
      return { ok: true, message: "PIN updated." };
    },
  }),

  updateMyCompliance: defineAction({
    description: "Saves the logged-in adult's indications of whether they have a background check and a driving record on file with Girl Scouts corporate ('yes' or 'no' each). Set in Settings, PIN-gated like every Settings save; shown to admins in Admin → People.",
    request: z.object({
      ...tokenArg,
      pin: z.string().max(20),
      backgroundCheck: z.enum(["yes", "no"]),
      drivingRecord: z.enum(["yes", "no"]),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      await db
        .update(schema.adults)
        .set({ backgroundCheck: args.backgroundCheck, drivingRecord: args.drivingRecord })
        .where(eq(schema.adults.id, adult.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setCodeword: defineAction({
    description: "Sets or changes the logged-in adult's personal login codeword — the second factor at login: from a device/browser they haven't verified before, they enter the codeword after their PIN to finish logging in (the site sends no login emails or codes). PIN-gated like every Settings save (the current PIN is re-checked server-side). The codeword is stored as a salted hash for verification plus a plain-text copy in the admin-only credential record, which only the access-logged adminGetCredentials ever returns.",
    request: z.object({
      ...tokenArg,
      pin: z.string().max(20),
      codeword: z.string().trim().min(4).max(60),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      // Codewords are case-sensitive: the hash is of the word exactly as
      // typed (trimmed), and verification compares exactly.
      const exact = args.codeword.trim();
      const salt = `word-${crypto.randomUUID().slice(0, 8)}`;
      await db
        .update(schema.adults)
        .set({
          codewordSalt: salt,
          codewordHash: await hashPin(salt, exact),
          codewordText: exact,
        })
        .where(eq(schema.adults.id, adult.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  verifyCurrentPin: defineAction({
    description: "Checks the logged-in adult's current PIN so the Settings page can unlock editing. Returns ok only when the PIN matches; throws otherwise. Changes nothing.",
    request: z.object({ ...tokenArg, pin: z.string().max(20) }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { adult } = await requireAdult(ctx, args.token);
      await requireCurrentPin(adult, args.pin);
      return { ok: true };
    },
  }),

  getDashboard: defineAction({
    description: "Returns the logged-in adult's own tasks, tasks assigned to their role, their linked scouts with those scouts' tasks, and troop-wide tasks.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      me: adultOut,
      mustChangePin: z.boolean(),
      setupComplete: z.boolean(),
      setupMissing: z.array(z.string()),
      myTasks: z.array(taskOut),
      roleTasks: z.array(taskOut),
      myFees: z.array(feeOut),
      myScouts: z.array(
        z.object({ scout: scoutOut, tasks: z.array(taskOut), fees: z.array(feeOut) }),
      ),
      troopTasks: z.array(taskOut),
      settings: settingsOut,
      // Which Admin sections this member may open: every section for the
      // admin, the sections their roles grant otherwise (usually none).
      adminSections: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const { adultName, scoutName } = await nameMaps(db);
      const allTasks = await db
        .select()
        .from(schema.tasks)
        .orderBy(asc(schema.tasks.dueDate), asc(schema.tasks.id));
      const myIds = await linkedScoutIds(db, adult.id);
      const scoutRows = await db.select().from(schema.scouts).orderBy(asc(schema.scouts.name));
      const mine = scoutRows.filter((s) => myIds.includes(s.id));
      const out = (t: typeof schema.tasks.$inferSelect) => toTaskOut(t, adultName, scoutName);
      const allFees = await db
        .select()
        .from(schema.fees)
        .orderBy(asc(schema.fees.dueDate), asc(schema.fees.id));
      const feeOutFn = (f: typeof schema.fees.$inferSelect) => toFeeOut(f, adultName, scoutName);
      // Setup completeness: every setup item is required — answered with a
      // real value, an active choice, or an explicit "N/A" mark.
      const answeredKeys = parseKeyList(adult.setupAnswered);
      const myNa = parseKeyList(adult.profileNa);
      const fieldDone = (value: string, key: string) => value.trim() !== "" || myNa.includes(key);
      const setupMissing: string[] = [];
      if (adult.mustChangePin === 1) setupMissing.push("Set your own PIN");
      if (adult.email.trim() === "") setupMissing.push("Email address");
      if (adult.phone.trim() === "") setupMissing.push("Phone number");
      if (adult.address.trim() === "") setupMissing.push("Mailing address");
      if (!answeredKeys.includes("contact")) setupMissing.push("Contact sharing choice");
      if (adult.receiptPreference === "") setupMissing.push("Receipt preference");
      if (!answeredKeys.includes("photo")) setupMissing.push("Photo opt-in choice");
      const adultFieldLabels: Array<[string, string]> = [
        ["allergies", "Your allergies (or N/A)"],
        ["dietaryRestrictions", "Your dietary restrictions (or N/A)"],
        ["accommodations", "Your accommodation requests (or N/A)"],
        ["workSchedule", "Your work schedule (or N/A)"],
        ["extracurricularSchedule", "Your extracurricular schedule (or N/A)"],
      ];
      const adultValues: Record<string, string> = {
        allergies: adult.allergies,
        dietaryRestrictions: adult.dietaryRestrictions,
        accommodations: adult.accommodations,
        workSchedule: adult.workSchedule,
        extracurricularSchedule: adult.extracurricularSchedule,
      };
      for (const [key, label] of adultFieldLabels) {
        if (!fieldDone(adultValues[key] ?? "", key)) setupMissing.push(label);
      }
      const scoutFieldLabels: Array<[string, string]> = [
        ["allergies", "allergies"],
        ["dietaryRestrictions", "dietary restrictions"],
        ["accommodations", "accommodation requests"],
        ["extracurricularSchedule", "extracurricular schedule"],
      ];
      for (const s of mine) {
        const sNa = parseKeyList(s.profileNa);
        const sValues: Record<string, string> = {
          allergies: s.allergies,
          dietaryRestrictions: s.dietaryRestrictions,
          accommodations: s.accommodations,
          extracurricularSchedule: s.extracurricularSchedule,
        };
        for (const [key, label] of scoutFieldLabels) {
          if ((sValues[key] ?? "").trim() === "" && !sNa.includes(key)) {
            setupMissing.push(`${s.name}: ${label} (or N/A)`);
          }
        }
      }
      // Inactive members get the limited view: no role or troop tasks
      // (troop-wide), and their own and their scouts' tasks and fees only
      // from before their inactive date. Setup is treated as complete so
      // they land on this read-only view instead of the setup screen
      // (their saves are blocked while inactive anyway).
      const cutoff = inactiveCutoff(adult);
      const beforeCutoff = (createdAt: Date) => !cutoff || createdAt < cutoff.instant;
      return {
        me: toAdultOut(adult),
        mustChangePin: cutoff ? false : adult.mustChangePin === 1,
        setupComplete: cutoff ? true : setupMissing.length === 0,
        setupMissing: cutoff ? [] : setupMissing,
        myTasks: allTasks
          .filter((t) => t.assigneeType === "adult" && t.adultId === adult.id && beforeCutoff(t.createdAt))
          .map(out),
        roleTasks: cutoff
          ? []
          : allTasks
              .filter((t) => t.assigneeType === "role" && sameRole(adult.role, t.assigneeRole))
              .map(out),
        myFees: allFees.filter((f) => f.adultId === adult.id && beforeCutoff(f.createdAt)).map(feeOutFn),
        myScouts: mine.map((s) => ({
          scout: toScoutOut(s),
          tasks: allTasks
            .filter((t) => t.assigneeType === "scout" && t.scoutId === s.id && beforeCutoff(t.createdAt))
            .map(out),
          fees: allFees.filter((f) => f.scoutId === s.id && beforeCutoff(f.createdAt)).map(feeOutFn),
        })),
        troopTasks: cutoff
          ? []
          : allTasks.filter((t) => t.assigneeType === "troop").map(out),
        settings: await settingsMap(db),
        adminSections: await adminSectionsFor(db, adult),
      };
    },
  }),

  getRoster: defineAction({
    description: "Returns the full troop roster for any logged-in adult. A birthday is included only when its family chose to show it on the troop calendar, or when the viewer is that person, their linked adult, or an admin.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      scouts: z.array(
        z.object({
          scout: scoutOut,
          adultNames: z.array(z.string()),
        }),
      ),
      adults: z.array(
        z.object({ id: z.number(), name: z.string(), role: z.string(), isAdmin: z.boolean(), birthday: z.string(), showBirthday: z.boolean(), scoutNames: z.array(z.string()), email: z.string(), phone: z.string(), address: z.string(), contactSharing: z.string() }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult: viewer } = await requireAdult(ctx, args.token);
      const { allAdults, allScouts } = await nameMaps(db);
      const links = await db.select().from(schema.adultScouts);
      const myScoutIds = await linkedScoutIds(db, viewer.id);
      const aMap = new Map(allAdults.map((a) => [a.id, a.name]));
      const sMap = new Map(allScouts.map((s) => [s.id, s.name]));
      const grants = await loadVisibilityGrants(db);
      // Personal details are admin-only by default. A detail is visible to
      // this viewer when it's their own (or their scout's), when the member
      // opted in to sharing it, or when the admin granted the viewer's role
      // access to that detail type.
      const scoutVisible = (s: typeof schema.scouts.$inferSelect) =>
        s.showBirthday === 1 ||
        viewer.isAdmin === 1 ||
        myScoutIds.includes(s.id) ||
        roleGranted(grants, "birthdays", viewer.role);
      const scoutHealthVisible = (s: typeof schema.scouts.$inferSelect) =>
        viewer.isAdmin === 1 ||
        myScoutIds.includes(s.id) ||
        roleGranted(grants, "health", viewer.role);
      const adultBirthdayVisible = (a: typeof schema.adults.$inferSelect) =>
        a.showBirthday === 1 ||
        viewer.isAdmin === 1 ||
        a.id === viewer.id ||
        roleGranted(grants, "birthdays", viewer.role);
      const contactVisible = (a: typeof schema.adults.$inferSelect, detail: VisibilityDetail) =>
        a.contactSharing === "troop" ||
        viewer.isAdmin === 1 ||
        a.id === viewer.id ||
        roleGranted(grants, detail, viewer.role);
      const rosterScouts = allScouts
        .slice()
        .sort((x, y) => x.name.localeCompare(y.name))
        .map((s) => ({
          scout: {
            ...toScoutOut(s),
              birthday: scoutVisible(s) ? s.birthday : "",
              // Health/dietary/accommodation details are only for the
              // scout's own family, the admin, and any role the admin has
              // granted health access — other families get blanks.
              allergies: scoutHealthVisible(s) ? s.allergies : "",
              dietaryRestrictions: scoutHealthVisible(s) ? s.dietaryRestrictions : "",
              accommodations: scoutHealthVisible(s) ? s.accommodations : "",
              extracurricularSchedule: scoutHealthVisible(s) ? s.extracurricularSchedule : "",
              naFields: scoutHealthVisible(s) ? parseKeyList(s.profileNa) : [],
            },
            adultNames: links
              .filter((l) => l.scoutId === s.id)
              .map((l) => aMap.get(l.adultId) ?? "")
              .filter(Boolean),
          }));
      const rosterAdults = allAdults
        // The hidden test account is never listed for real members.
        .filter((a) => viewer.isTestAccount === 1 || a.isTestAccount !== 1)
        .slice()
          .sort((x, y) => x.name.localeCompare(y.name))
          .map((a) => ({
            id: a.id,
            name: a.name,
            role: a.role,
            isAdmin: a.isAdmin === 1,
            birthday: adultBirthdayVisible(a) ? a.birthday : "",
            showBirthday: a.showBirthday === 1,
            email: contactVisible(a, "email") ? a.email : "",
            phone: contactVisible(a, "phone") ? a.phone : "",
            address: contactVisible(a, "address") ? a.address : "",
            contactSharing: a.contactSharing,
            scoutNames: links
              .filter((l) => l.adultId === a.id)
              .map((l) => sMap.get(l.scoutId) ?? "")
              .filter(Boolean),
          }));
      // Inactive members see only themself and their own scout(s) on the
      // roster — nothing about other families.
      const cutoff = inactiveCutoff(viewer);
      return {
        scouts: cutoff
          ? rosterScouts.filter((x) => myScoutIds.includes(x.scout.id))
          : rosterScouts,
        adults: cutoff ? rosterAdults.filter((x) => x.id === viewer.id) : rosterAdults,
      };
    },
  }),

  getBirthdayCalendar: defineAction({
    description: "Returns the troop birthday calendar in calendar order. Regular members see only birthdays whose family chose to show them (plus their own and their scouts'). Admins (and roles the admin granted birthday access) see every birthday; each entry's 'shared' flag says whether it appears on the calendar other families see, so an admin can tell a family's hidden birthday apart from a shared one. Entries for shared birthdays also carry that person's saved favorite order items as birthday gift ideas; hidden birthdays never carry favorites.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      entries: z.array(
        z.object({
          name: z.string(),
          detail: z.string(),
          birthday: z.string(),
          personType: z.string(),
          personId: z.number(),
          shared: z.boolean(),
          favorites: z.array(z.string()),
          giftPromptDismissed: z.boolean(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult: viewer } = await requireAdult(ctx, args.token);
      const { allAdults, allScouts } = await nameMaps(db);
      const grants = await loadVisibilityGrants(db);
      const myScoutIds = await linkedScoutIds(db, viewer.id);
      const favoriteRows = await db.select().from(schema.favorites);
      const favoritesFor = (subject: { adultId?: number; scoutId?: number }) =>
        favoriteRows
          .filter((f) =>
            subject.scoutId != null
              ? f.subjectScoutId === subject.scoutId
              : f.subjectAdultId === subject.adultId,
          )
          .map((f) => f.itemName);
      // This viewer's gift-prompt dismissals: a prompt (favorites or the
      // add-funds option) shows for a shared birthday only until the
      // viewer dismisses it for that birthday's next occurrence.
      const dismissalRows = await db
        .select()
        .from(schema.birthdayPromptDismissals)
        .where(eq(schema.birthdayPromptDismissals.viewerAdultId, viewer.id));
      const todayStr = new Date().toISOString().slice(0, 10);
      const giftDismissed = (birthday: string, subject: { adultId?: number; scoutId?: number }) =>
        dismissalRows.some(
          (d) =>
            d.occurrenceDate === nextBirthdayOccurrence(birthday, todayStr) &&
            (subject.scoutId != null
              ? d.subjectScoutId === subject.scoutId
              : d.subjectAdultId === subject.adultId),
        );
      // A birthday appears when the family opted to show it, or the viewer
      // is the person / their linked adult / the admin, or the admin has
      // granted the viewer's role access to birthdays.
      const canSeeBirthdays = viewer.isAdmin === 1 || roleGranted(grants, "birthdays", viewer.role);
      // Inactive members see only their own and their scouts' birthdays.
      const cutoff = inactiveCutoff(viewer);
      const entries = [
        ...allScouts
          .filter(
            (s) =>
              s.birthday !== "" &&
              (s.showBirthday === 1 || canSeeBirthdays || myScoutIds.includes(s.id)) &&
              (!cutoff || myScoutIds.includes(s.id)),
          )
          .map((s) => ({
            name: s.name,
            detail: `Scout · ${s.level}`,
            birthday: s.birthday,
            personType: "scout",
            personId: s.id,
            shared: s.showBirthday === 1,
            favorites: s.showBirthday === 1 ? favoritesFor({ scoutId: s.id }) : [],
            giftPromptDismissed: giftDismissed(s.birthday, { scoutId: s.id }),
          })),
        ...allAdults
          .filter(
            (a) =>
              a.birthday !== "" &&
              (a.showBirthday === 1 || canSeeBirthdays || a.id === viewer.id) &&
              (!cutoff || a.id === viewer.id),
          )
          .map((a) => ({
            name: a.name,
            detail: a.role ? `Adult · ${a.role}` : "Adult",
            birthday: a.birthday,
            personType: "adult",
            personId: a.id,
            shared: a.showBirthday === 1,
            favorites: a.showBirthday === 1 ? favoritesFor({ adultId: a.id }) : [],
            giftPromptDismissed: giftDismissed(a.birthday, { adultId: a.id }),
          })),
      ].sort((x, y) => {
        const key = (b: string) => {
          const m = /^(?:\d{4}-)?(\d{2})-(\d{2})$/.exec(b);
          return m ? Number(m[1]) * 100 + Number(m[2]) : 9999;
        };
        const d = key(x.birthday) - key(y.birthday);
        return d !== 0 ? d : x.name.localeCompare(y.name);
      });
      return { entries };
    },
  }),

  setBirthdayVisibility: defineAction({
    description: "Lets a parent choose whether a birthday shows on the troop calendar: their own birthday and their linked scouts' birthdays. Admins can set anyone's. Non-admins must authorize with their current PIN (the Settings page collects it); the admin's own editor passes no PIN.",
    request: z.object({
      ...tokenArg,
      personType: z.enum(["scout", "adult"]),
      personId: z.number().int().positive(),
      show: z.boolean(),
      pin: z.string().max(20).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      if (adult.isAdmin !== 1) {
        await requireCurrentPin(adult, args.pin);
      } else if (args.pin) {
        await requireCurrentPin(adult, args.pin);
      }
      if (adult.isAdmin !== 1) {
        if (args.personType === "adult" && args.personId !== adult.id) {
          throw new Error("You can only change your own birthday sharing.");
        }
        if (args.personType === "scout") {
          const ids = await linkedScoutIds(db, adult.id);
          if (!ids.includes(args.personId)) {
            throw new Error("You can only change birthday sharing for your own scout.");
          }
        }
      }
      if (args.personType === "scout") {
        await db
          .update(schema.scouts)
          .set({ showBirthday: args.show ? 1 : 0 })
          .where(eq(schema.scouts.id, args.personId));
      } else {
        await db
          .update(schema.adults)
          .set({ showBirthday: args.show ? 1 : 0 })
          .where(eq(schema.adults.id, args.personId));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getCalendar: defineAction({
    description: "Returns the shared troop calendar (only items whose creator checked 'Add to everyone's calendar') plus the viewer's own personal calendar items that are not shared, and the site's holiday list placed on its dates for the current year and the years either side (public dates, shown to everyone).",
    request: z.object({ ...tokenArg }),
    response: z.object({
      sharedItems: z.array(calendarItemOut),
      myPersonalItems: z.array(calendarItemOut),
      holidays: z.array(z.object({ key: z.string(), name: z.string(), date: z.string() })),
      categories: z.array(
        z.object({ id: z.number(), name: z.string(), color: z.string() }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const { adultName, scoutName } = await nameMaps(db);
      const all = await db
        .select()
        .from(schema.calendarItems)
        .orderBy(asc(schema.calendarItems.eventDate), asc(schema.calendarItems.id));
      const optinRows = await db
        .select()
        .from(schema.eventOptins)
        .orderBy(asc(schema.eventOptins.id));
      const optinsByItem = new Map<
        number,
        Array<{ adultId: number | null; scoutId: number | null; name: string }>
      >();
      for (const o of optinRows) {
        const list = optinsByItem.get(o.calendarItemId) ?? [];
        list.push({
          adultId: o.adultId,
          scoutId: o.scoutId,
          name: o.scoutId != null ? scoutName(o.scoutId) : adultName(o.adultId),
        });
        optinsByItem.set(o.calendarItemId, list);
      }
      const noteRows = await db.select().from(schema.eventNotes);
      const noteByItem = new Map(
        noteRows.map((n) => [
          n.calendarItemId,
          {
            noteType: n.noteType,
            body: n.body,
            updatedByName: adultName(n.updatedByAdultId ?? n.createdByAdultId),
            updatedAt: n.updatedAt.toISOString(),
          },
        ]),
      );
      const catRows = await db
        .select()
        .from(schema.eventCategories)
        .orderBy(asc(schema.eventCategories.sortOrder), asc(schema.eventCategories.id));
      const catById = new Map(catRows.map((c) => [c.id, c]));
      const out = (i: typeof schema.calendarItems.$inferSelect) =>
        toCalendarItemOut(
          i,
          adult.id,
          adultName,
          optinsByItem.get(i.id) ?? [],
          noteByItem.get(i.id) ?? null,
          i.categoryId != null ? (catById.get(i.categoryId) ?? null) : null,
        );
      // Inactive members: the shared calendar is troop-wide, so it's
      // hidden entirely; their own personal items stay, as long as they
      // are dated before their inactive date.
      const cutoff = inactiveCutoff(adult);
      const thisYear = new Date().getFullYear();
      return {
        sharedItems: cutoff ? [] : all.filter((i) => i.shared === 1).map(out),
        myPersonalItems: all
          .filter(
            (i) =>
              i.shared !== 1 &&
              i.createdByAdultId === adult.id &&
              (!cutoff ||
                (i.eventDate !== "" ? i.eventDate < cutoff.date : i.createdAt < cutoff.instant)),
          )
          .map(out),
        holidays: holidaysForYears([thisYear - 1, thisYear, thisYear + 1]),
        categories: catRows.map((c) => ({ id: c.id, name: c.name, color: c.color })),
      };
    },
  }),

  addCalendarItem: defineAction({
    description: "Adds a calendar item for the logged-in adult. It appears on the shared troop calendar only when 'shared' is true (the 'Add to everyone's calendar' checkbox); otherwise it stays personal to the creator. 'mandatory' marks the event as one everyone is expected at (no opt-in); optional events let adults opt in. A shared item also creates the admin's two follow-up tasks — take attendance and write up notes — due the day of the event.",
    request: z.object({
      ...tokenArg,
      title: z.string().trim().min(1).max(200),
      notes: z.string().max(1000).default(""),
      eventDate: z.string().min(10).max(10),
      eventTime: z.string().max(60).default(""),
      location: z.string().max(200).default(""),
      categoryId: z.number().int().positive().nullable().default(null),
      shared: z.boolean().default(false),
      mandatory: z.boolean().default(false),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(args.eventDate)) {
        throw new Error("Pick a date for this calendar item.");
      }
      if (args.categoryId != null) {
        const cats = await db
          .select()
          .from(schema.eventCategories)
          .where(eq(schema.eventCategories.id, args.categoryId))
          .limit(1);
        if (!cats[0]) throw new Error("That category no longer exists.");
      }
      const result = await db
        .insert(schema.calendarItems)
        .values({
          title: args.title,
          notes: args.notes,
          eventDate: args.eventDate,
          eventTime: args.eventTime,
          location: args.location,
          categoryId: args.categoryId,
          shared: args.shared ? 1 : 0,
          mandatory: args.mandatory ? 1 : 0,
          createdByAdultId: adult.id,
        })
        .returning({ id: schema.calendarItems.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not save that calendar item.");
      if (args.shared) {
        await notifyAdults(
          db,
          await allAdultIds(db),
          "calendar",
          `New on the troop calendar: “${args.title}” (${args.eventDate})`,
          adult.id,
        );
        // A shared event triggers the admin's same-day follow-ups: take
        // attendance and write up the notes, both due the event day.
        await ensureEventFollowUpTasks(
          db,
          {
            id: inserted.id,
            title: args.title,
            notes: args.notes,
            eventDate: args.eventDate,
            eventTime: args.eventTime,
            location: args.location,
            categoryId: args.categoryId,
            shared: 1,
            mandatory: args.mandatory ? 1 : 0,
            createdByAdultId: adult.id,
            createdAt: new Date(),
          },
          adult.id,
        );
      }
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  updateCalendarItem: defineAction({
    description: "Edits a calendar item's title, date, time, location, category and notes. The item's creator or an admin can edit.",
    request: z.object({
      ...tokenArg,
      itemId: z.number().int().positive(),
      title: z.string().trim().min(1).max(200),
      notes: z.string().max(1000).default(""),
      eventDate: z.string().min(10).max(10),
      eventTime: z.string().max(60).default(""),
      location: z.string().max(200).default(""),
      categoryId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(args.eventDate)) {
        throw new Error("Pick a date for this calendar item.");
      }
      const rows = await db
        .select()
        .from(schema.calendarItems)
        .where(eq(schema.calendarItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That calendar item no longer exists.");
      if (adult.isAdmin !== 1 && item.createdByAdultId !== adult.id) {
        throw new Error("You can only edit your own calendar items.");
      }
      if (args.categoryId != null) {
        const cats = await db
          .select()
          .from(schema.eventCategories)
          .where(eq(schema.eventCategories.id, args.categoryId))
          .limit(1);
        if (!cats[0]) throw new Error("That category no longer exists.");
      }
      await db
        .update(schema.calendarItems)
        .set({
          title: args.title,
          notes: args.notes,
          eventDate: args.eventDate,
          eventTime: args.eventTime,
          location: args.location,
          categoryId: args.categoryId,
        })
        .where(eq(schema.calendarItems.id, args.itemId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  upsertEventCategory: defineAction({
    description: "Creates or renames/recolors an event category (Troop-section admins). Categories label calendar events and carry the color shown for them.",
    request: z.object({
      ...tokenArg,
      categoryId: z.number().int().positive().nullable().default(null),
      name: z.string().trim().min(1).max(60),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireAdminSection(db, adult, "troop");
      if (args.categoryId != null) {
        await db
          .update(schema.eventCategories)
          .set({ name: args.name, color: args.color })
          .where(eq(schema.eventCategories.id, args.categoryId));
        ctx.invalidateQueries();
        return { id: args.categoryId };
      }
      const existing = await db.select().from(schema.eventCategories);
      const result = await db
        .insert(schema.eventCategories)
        .values({ name: args.name, color: args.color, sortOrder: existing.length + 1 })
        .returning({ id: schema.eventCategories.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not save that category.");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  deleteEventCategory: defineAction({
    description: "Deletes an event category (Troop-section admins). Events that had it keep everything else and simply show no category.",
    request: z.object({ ...tokenArg, categoryId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireAdminSection(db, adult, "troop");
      await db
        .update(schema.calendarItems)
        .set({ categoryId: null })
        .where(eq(schema.calendarItems.categoryId, args.categoryId));
      await db
        .delete(schema.eventCategories)
        .where(eq(schema.eventCategories.id, args.categoryId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setCalendarItemShared: defineAction({
    description: "Moves one of the logged-in adult's calendar items onto the shared troop calendar, or back to personal. Admins can change any item.",
    request: z.object({
      ...tokenArg,
      itemId: z.number().int().positive(),
      shared: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.calendarItems)
        .where(eq(schema.calendarItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That calendar item no longer exists.");
      if (adult.isAdmin !== 1 && item.createdByAdultId !== adult.id) {
        throw new Error("You can only change sharing on your own calendar items.");
      }
      await db
        .update(schema.calendarItems)
        .set({ shared: args.shared ? 1 : 0 })
        .where(eq(schema.calendarItems.id, args.itemId));
      if (args.shared && item.shared !== 1) {
        await notifyAdults(
          db,
          await allAdultIds(db),
          "calendar",
          `New on the troop calendar: “${item.title}” (${item.eventDate})`,
          adult.id,
        );
        await ensureEventFollowUpTasks(db, item, adult.id);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteCalendarItem: defineAction({
    description: "Deletes a calendar item the logged-in adult created (admins can delete any item).",
    request: z.object({ ...tokenArg, itemId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.calendarItems)
        .where(eq(schema.calendarItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That calendar item no longer exists.");
      if (adult.isAdmin !== 1 && item.createdByAdultId !== adult.id) {
        throw new Error("You can only delete your own calendar items.");
      }
      await db
        .delete(schema.eventOptins)
        .where(eq(schema.eventOptins.calendarItemId, args.itemId));
      await db
        .delete(schema.attendance)
        .where(eq(schema.attendance.calendarItemId, args.itemId));
      await db
        .delete(schema.eventNotes)
        .where(eq(schema.eventNotes.calendarItemId, args.itemId));
      await db.delete(schema.calendarItems).where(eq(schema.calendarItems.id, args.itemId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setEventMandatory: defineAction({
    description: "Marks a shared calendar event mandatory (everyone expected, no opt-in) or optional (adults opt in). Only the item's creator or the admin can change it. Switching an event to mandatory clears its opt-ins, since nobody needs to opt in to a mandatory event.",
    request: z.object({
      ...tokenArg,
      itemId: z.number().int().positive(),
      mandatory: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.calendarItems)
        .where(eq(schema.calendarItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That calendar item no longer exists.");
      if (adult.isAdmin !== 1 && item.createdByAdultId !== adult.id) {
        throw new Error("You can only change events you added (or ask the admin).");
      }
      await db
        .update(schema.calendarItems)
        .set({ mandatory: args.mandatory ? 1 : 0 })
        .where(eq(schema.calendarItems.id, args.itemId));
      if (args.mandatory) {
        await db
          .delete(schema.eventOptins)
          .where(eq(schema.eventOptins.calendarItemId, args.itemId));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setEventOptIn: defineAction({
    description: "Opts the logged-in adult — or one of their linked scouts, when scoutId is given — in or out of an optional shared calendar event. Mandatory events don't take opt-ins (everyone is expected). Admins can opt any scout in or out. Opt-ins are recorded and shown on the event as its attendee list.",
    request: z.object({
      ...tokenArg,
      itemId: z.number().int().positive(),
      scoutId: z.number().int().positive().nullable().default(null),
      optedIn: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.calendarItems)
        .where(eq(schema.calendarItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That calendar item no longer exists.");
      if (item.shared !== 1) {
        throw new Error("Opt-ins are only for events on the shared troop calendar.");
      }
      if (item.mandatory === 1) {
        throw new Error("This event is mandatory — everyone is expected, so there's no opt-in.");
      }
      if (args.scoutId != null && adult.isAdmin !== 1) {
        const ids = await linkedScoutIds(db, adult.id);
        if (!ids.includes(args.scoutId)) {
          throw new Error("You can only opt in scouts linked to your login.");
        }
      }
      const existing = await db
        .select()
        .from(schema.eventOptins)
        .where(eq(schema.eventOptins.calendarItemId, args.itemId));
      const match = existing.find((o) =>
        args.scoutId != null ? o.scoutId === args.scoutId : o.adultId === adult.id,
      );
      if (args.optedIn && !match) {
        await db.insert(schema.eventOptins).values({
          calendarItemId: args.itemId,
          adultId: args.scoutId != null ? null : adult.id,
          scoutId: args.scoutId,
          recordedByAdultId: adult.id,
        });
      } else if (!args.optedIn && match) {
        await db.delete(schema.eventOptins).where(eq(schema.eventOptins.id, match.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateContactInfo: defineAction({
    description: "Saves the logged-in adult's email address, phone number, mailing address, and contact-sharing preference ('troop' = the whole troop can see them on the roster; 'admin' = only the admin sees them — the admin always sees everyone's). Email, phone, and address are required at profile setup. Requires the adult's current PIN (Settings/setup authorization); nothing saves without it.",
    request: z.object({
      ...tokenArg,
      email: z.string().trim().min(3).max(200),
      phone: z.string().trim().min(7).max(40),
      address: z.string().trim().min(5).max(300),
      contactSharing: z.enum(["admin", "troop"]),
      pin: z.string().max(20),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.email)) {
        throw new Error("That email address doesn't look complete — check it and try again.");
      }
      await db
        .update(schema.adults)
        .set({
          email: args.email,
          phone: args.phone,
          address: args.address,
          contactSharing: args.contactSharing,
          setupAnswered: addKey(adult.setupAnswered, "contact"),
        })
        .where(eq(schema.adults.id, adult.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateMyProfile: defineAction({
    description: "Saves the logged-in adult's own profile details. Two independent groups, either or both per call: the health/schedule group (allergies, dietary restrictions, accommodation requests, work schedule, extracurricular schedule / availability notes, with their N/A marks) and the adult's own clothing sizes (shirt, bottoms, shoe). Only fields actually sent are changed, so the sizes form never wipes the health details or the other way around. The admin sees these in Admin → People so she can schedule around them. Requires the adult's current PIN (Settings page authorization); nothing saves without it.",
    request: z.object({
      ...tokenArg,
      allergies: z.string().trim().max(1000).optional(),
      dietaryRestrictions: z.string().trim().max(1000).optional(),
      accommodations: z.string().trim().max(1000).optional(),
      workSchedule: z.string().trim().max(1000).optional(),
      extracurricularSchedule: z.string().trim().max(1000).optional(),
      // Field keys the adult explicitly marked "N/A" (setup counts them as
      // answered). A key with a real value is never stored as N/A.
      naFields: z.array(z.enum(ADULT_NA_FIELDS)).max(5).optional(),
      shirtSize: z.string().trim().max(40).optional(),
      bottomsSize: z.string().trim().max(40).optional(),
      shoeSize: z.string().trim().max(40).optional(),
      pin: z.string().max(20),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      const patch: Partial<typeof schema.adults.$inferInsert> = {};
      if (args.allergies !== undefined) patch.allergies = args.allergies;
      if (args.dietaryRestrictions !== undefined) {
        patch.dietaryRestrictions = args.dietaryRestrictions;
      }
      if (args.accommodations !== undefined) patch.accommodations = args.accommodations;
      if (args.workSchedule !== undefined) patch.workSchedule = args.workSchedule;
      if (args.extracurricularSchedule !== undefined) {
        patch.extracurricularSchedule = args.extracurricularSchedule;
      }
      if (args.naFields !== undefined) {
        const values: Record<string, string> = {
          allergies: args.allergies ?? "",
          dietaryRestrictions: args.dietaryRestrictions ?? "",
          accommodations: args.accommodations ?? "",
          workSchedule: args.workSchedule ?? "",
          extracurricularSchedule: args.extracurricularSchedule ?? "",
        };
        patch.profileNa = args.naFields
          .filter((k) => (values[k] ?? "") === "")
          .join(",");
      }
      if (args.shirtSize !== undefined) patch.shirtSize = args.shirtSize;
      if (args.bottomsSize !== undefined) patch.bottomsSize = args.bottomsSize;
      if (args.shoeSize !== undefined) patch.shoeSize = args.shoeSize;
      if (Object.keys(patch).length > 0) {
        await db.update(schema.adults).set(patch).where(eq(schema.adults.id, adult.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateScoutProfile: defineAction({
    description: "Saves a scout's profile details. Two independent groups, either or both per call: the health/schedule group (allergies, dietary restrictions, accommodation requests, extracurricular schedule, with their N/A marks) and the clothing sizes (shirt, bottoms, shoe). Only fields actually sent are changed, so the sizes form never wipes the health details or the other way around. Only the scout's linked adult(s) or the admin can edit these. The admin sees them in Admin → People so she can schedule around them. Requires the editing adult's current PIN (Settings page authorization); nothing saves without it.",
    request: z.object({
      ...tokenArg,
      scoutId: z.number().int().positive(),
      allergies: z.string().trim().max(1000).optional(),
      dietaryRestrictions: z.string().trim().max(1000).optional(),
      accommodations: z.string().trim().max(1000).optional(),
      extracurricularSchedule: z.string().trim().max(1000).optional(),
      naFields: z.array(z.enum(SCOUT_NA_FIELDS)).max(4).optional(),
      shirtSize: z.string().trim().max(40).optional(),
      bottomsSize: z.string().trim().max(40).optional(),
      shoeSize: z.string().trim().max(40).optional(),
      pin: z.string().max(20),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      if (adult.isAdmin !== 1) {
        const ids = await linkedScoutIds(db, adult.id);
        if (!ids.includes(args.scoutId)) {
          throw new Error("You can only edit profile details for scouts linked to your login.");
        }
      }
      const patch: Partial<typeof schema.scouts.$inferInsert> = {};
      if (args.allergies !== undefined) patch.allergies = args.allergies;
      if (args.dietaryRestrictions !== undefined) {
        patch.dietaryRestrictions = args.dietaryRestrictions;
      }
      if (args.accommodations !== undefined) patch.accommodations = args.accommodations;
      if (args.extracurricularSchedule !== undefined) {
        patch.extracurricularSchedule = args.extracurricularSchedule;
      }
      if (args.naFields !== undefined) {
        const values: Record<string, string> = {
          allergies: args.allergies ?? "",
          dietaryRestrictions: args.dietaryRestrictions ?? "",
          accommodations: args.accommodations ?? "",
          extracurricularSchedule: args.extracurricularSchedule ?? "",
        };
        patch.profileNa = args.naFields
          .filter((k) => (values[k] ?? "") === "")
          .join(",");
      }
      if (args.shirtSize !== undefined) patch.shirtSize = args.shirtSize;
      if (args.bottomsSize !== undefined) patch.bottomsSize = args.bottomsSize;
      if (args.shoeSize !== undefined) patch.shoeSize = args.shoeSize;
      if (Object.keys(patch).length > 0) {
        await db.update(schema.scouts).set(patch).where(eq(schema.scouts.id, args.scoutId));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setTaskStatus: defineAction({
    description: "Marks a task done or reopens it, if the logged-in adult is allowed to touch that task.",
    request: z.object({
      ...tokenArg,
      taskId: z.number().int().positive(),
      done: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db.select().from(schema.tasks).where(eq(schema.tasks.id, args.taskId)).limit(1);
      const task = rows[0];
      if (!task) throw new Error("That task no longer exists.");
      if (!(await canTouchTask(db, adult, task))) {
        throw new Error("You can only update your own tasks, your scout's tasks, or troop tasks.");
      }
      await db
        .update(schema.tasks)
        .set({ status: args.done ? "done" : "open", completedAt: args.done ? new Date() : null })
        .where(eq(schema.tasks.id, args.taskId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addTask: defineAction({
    description: "Adds a task for the logged-in adult, one of their linked scouts, the whole troop, or everyone holding a given role. Admins can assign to anyone, including by role.",
    request: z.object({
      ...tokenArg,
      title: z.string().trim().min(1).max(200),
      notes: z.string().max(1000).default(""),
      dueDate: z.string().max(10).default(""),
      assigneeType: z.enum(["adult", "scout", "troop", "role"]),
      assigneeId: z.number().int().positive().nullable().default(null),
      // The role name when assigneeType is "role" (e.g. "Treasurer").
      assigneeRole: z.string().trim().max(120).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      let adultId: number | null = null;
      let scoutId: number | null = null;
      let assigneeRole = "";
      let roleHolderIds: number[] = [];
      // The admin — or a member whose role grants the Tasks admin
      // section — can assign tasks to anyone, like in Admin -> Tasks.
      const canManageTasks = await hasAdminSection(db, adult, "tasks");
      if (args.assigneeType === "adult") {
        adultId = args.assigneeId ?? adult.id;
        if (adultId !== adult.id && !canManageTasks) {
          throw new Error("Only the admin can assign a task to another adult.");
        }
      } else if (args.assigneeType === "scout") {
        scoutId = args.assigneeId;
        if (scoutId == null) throw new Error("Pick a scout for this task.");
        if (!canManageTasks) {
          const ids = await linkedScoutIds(db, adult.id);
          if (!ids.includes(scoutId)) {
            throw new Error("You can only add tasks for your own scout.");
          }
        }
      } else if (args.assigneeType === "role") {
        if (!canManageTasks) {
          throw new Error("Only the admin can assign a task to a role.");
        }
        assigneeRole = args.assigneeRole.trim();
        if (!assigneeRole) throw new Error("Pick a role for this task.");
        const { allAdults } = await nameMaps(db);
        roleHolderIds = allAdults.filter((a) => sameRole(a.role, assigneeRole)).map((a) => a.id);
        if (roleHolderIds.length === 0) {
          throw new Error(`No adult currently has the role “${assigneeRole}”.`);
        }
      }
      const result = await db
        .insert(schema.tasks)
        .values({
          title: args.title,
          notes: args.notes,
          dueDate: args.dueDate,
          assigneeType: args.assigneeType,
          adultId,
          scoutId,
          assigneeRole,
          createdByAdultId: adult.id,
        })
        .returning({ id: schema.tasks.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not save that task.");
      if (args.assigneeType === "adult" && adultId != null) {
        await notifyAdults(db, [adultId], "task", `New task for you: “${args.title}”`, adult.id);
      } else if (args.assigneeType === "scout" && scoutId != null) {
        const links = await db
          .select()
          .from(schema.adultScouts)
          .where(eq(schema.adultScouts.scoutId, scoutId));
        const { scoutName } = await nameMaps(db);
        await notifyAdults(
          db,
          links.map((l) => l.adultId),
          "task",
          `New task for ${scoutName(scoutId)}: “${args.title}”`,
          adult.id,
        );
      } else if (args.assigneeType === "role") {
        await notifyAdults(
          db,
          roleHolderIds,
          "task",
          `New task for your role (${assigneeRole}): “${args.title}”`,
          adult.id,
        );
      } else if (args.assigneeType === "troop") {
        await notifyAdults(
          db,
          await allAdultIds(db),
          "task",
          `New troop task: “${args.title}”`,
          adult.id,
        );
      }
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  addTaskToAllScouts: defineAction({
    description: "Admin only: assigns the same task to every scout in the troop — one task per scout, so each family can check off their own scout's copy. Skips scouts who already have a task with the same title.",
    request: z.object({
      ...tokenArg,
      title: z.string().trim().min(1).max(200),
      notes: z.string().max(1000).default(""),
      dueDate: z.string().max(10).default(""),
    }),
    response: z.object({ created: z.number(), skipped: z.number() }),
    handler: async (ctx, args): Promise<{ created: number; skipped: number }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      if (!(await hasAdminSection(db, adult, "tasks"))) {
        throw new Error("Only the admin can assign a task to all scouts.");
      }
      const res = await assignTaskToAllScouts(db, {
        title: args.title,
        notes: args.notes,
        dueDate: args.dueDate,
        createdByAdultId: adult.id,
      });
      ctx.invalidateQueries();
      return res;
    },
  }),

  assignFunOfBeingGirlScout: defineAction({
    description: "Assigns the GSUSA booklet “The Fun of Being a Girl Scout” (PDF) to every scout, as Kayla requested on 2026-11-30: one task per scout with the PDF link in the notes, attributed to the troop admin. Idempotent — scouts who already have the task are skipped.",
    request: z.object({}),
    response: z.object({ created: z.number(), skipped: z.number() }),
    handler: async (ctx): Promise<{ created: number; skipped: number }> => {
      const db = ctx.db<typeof schema>();
      const admins = await db.select().from(schema.adults).where(eq(schema.adults.isAdmin, 1));
      const admin = admins[0];
      const res = await assignTaskToAllScouts(db, {
        title: "Read “The Fun of Being a Girl Scout”",
        notes:
          "Girl Scouts booklet (PDF) — read it together with your scout: https://www.girlscouts.org/content/dam/gsusa/forms-and-documents/get-involved/The_Fun_Of_Being_a_Girl_Scout.pdf",
        dueDate: "",
        createdByAdultId: admin ? admin.id : null,
      });
      ctx.invalidateQueries();
      return res;
    },
  }),

  deleteTask: defineAction({
    description: "Deletes a task the logged-in adult is allowed to manage (admin, or the task's owner).",
    request: z.object({ ...tokenArg, taskId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db.select().from(schema.tasks).where(eq(schema.tasks.id, args.taskId)).limit(1);
      const task = rows[0];
      if (!task) throw new Error("That task no longer exists.");
      const owns =
        adult.isAdmin === 1 ||
        task.createdByAdultId === adult.id ||
        (task.assigneeType === "adult" && task.adultId === adult.id) ||
        (task.assigneeType === "role" && sameRole(adult.role, task.assigneeRole));
      if (!owns) throw new Error("You can only delete tasks you created or that are assigned to you.");
      await db.delete(schema.tasks).where(eq(schema.tasks.id, args.taskId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateTask: defineAction({
    description: "Edits a task's title, notes, and due date, and (when assignee fields are sent) who it's for. The admin can edit any task for anyone. A member can edit only a private task they created — one assigned to themself or to one of their own scouts — and can only reassign it between themself and their own scouts.",
    request: z.object({
      ...tokenArg,
      taskId: z.number().int().positive(),
      title: z.string().trim().min(1).max(200),
      notes: z.string().max(1000).default(""),
      dueDate: z.string().max(10).default(""),
      // Omit to keep the current assignee.
      assigneeType: z.enum(["adult", "scout", "troop", "role"]).optional(),
      assigneeId: z.number().int().positive().nullable().default(null),
      assigneeRole: z.string().trim().max(120).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db.select().from(schema.tasks).where(eq(schema.tasks.id, args.taskId)).limit(1);
      const task = rows[0];
      if (!task) throw new Error("That task no longer exists.");
      const isAdmin = adult.isAdmin === 1;
      if (!isAdmin) {
        // A member's editable tasks are the private ones they created:
        // assigned to themself, or to one of their own scouts.
        const myScoutIds = await linkedScoutIds(db, adult.id);
        const isPrivateOwn =
          task.createdByAdultId === adult.id &&
          ((task.assigneeType === "adult" && task.adultId === adult.id) ||
            (task.assigneeType === "scout" && task.scoutId != null && myScoutIds.includes(task.scoutId)));
        if (!isPrivateOwn) {
          throw new Error("You can only edit private tasks you created — the admin can edit any task.");
        }
      }
      let adultId = task.adultId;
      let scoutId = task.scoutId;
      let assigneeRole = task.assigneeRole;
      let assigneeType = task.assigneeType;
      let roleHolderIds: number[] = [];
      const currentTargetId =
        task.assigneeType === "adult" ? task.adultId : task.assigneeType === "scout" ? task.scoutId : null;
      const assigneeChangeRequested =
        args.assigneeType != null &&
        (args.assigneeType !== task.assigneeType ||
          args.assigneeId !== currentTargetId ||
          args.assigneeRole !== task.assigneeRole);
      if (assigneeChangeRequested) {
        // The assignee is changing — validate it the same way addTask does.
        assigneeType = args.assigneeType ?? task.assigneeType;
        adultId = null;
        scoutId = null;
        assigneeRole = "";
        if (assigneeType === "adult") {
          adultId = args.assigneeId ?? adult.id;
          if (adultId !== adult.id && !isAdmin) {
            throw new Error("Only the admin can assign a task to another adult.");
          }
        } else if (assigneeType === "scout") {
          scoutId = args.assigneeId;
          if (scoutId == null) throw new Error("Pick a scout for this task.");
          if (!isAdmin) {
            const ids = await linkedScoutIds(db, adult.id);
            if (!ids.includes(scoutId)) {
              throw new Error("You can only assign tasks to your own scout.");
            }
          }
        } else if (assigneeType === "role") {
          if (!isAdmin) throw new Error("Only the admin can assign a task to a role.");
          assigneeRole = args.assigneeRole.trim();
          if (!assigneeRole) throw new Error("Pick a role for this task.");
          const { allAdults } = await nameMaps(db);
          roleHolderIds = allAdults.filter((a) => sameRole(a.role, assigneeRole)).map((a) => a.id);
          if (roleHolderIds.length === 0) {
            throw new Error(`No adult currently has the role “${assigneeRole}”.`);
          }
        }
        // assigneeType "troop" needs no target.
      }
      const changedAssignee =
        assigneeType !== task.assigneeType || adultId !== task.adultId || scoutId !== task.scoutId || assigneeRole !== task.assigneeRole;
      await db
        .update(schema.tasks)
        .set({
          title: args.title,
          notes: args.notes,
          dueDate: args.dueDate,
          assigneeType,
          adultId,
          scoutId,
          assigneeRole,
        })
        .where(eq(schema.tasks.id, args.taskId));
      if (changedAssignee) {
        if (assigneeType === "adult" && adultId != null) {
          await notifyAdults(db, [adultId], "task", `A task was assigned to you: “${args.title}”`, adult.id);
        } else if (assigneeType === "scout" && scoutId != null) {
          const links = await db.select().from(schema.adultScouts).where(eq(schema.adultScouts.scoutId, scoutId));
          const { scoutName } = await nameMaps(db);
          await notifyAdults(db, links.map((l) => l.adultId), "task", `A task for ${scoutName(scoutId)}: “${args.title}”`, adult.id);
        } else if (assigneeType === "role") {
          await notifyAdults(db, roleHolderIds, "task", `A task for your role (${assigneeRole}): “${args.title}”`, adult.id);
        } else if (assigneeType === "troop") {
          await notifyAdults(db, await allAdultIds(db), "task", `Troop task: “${args.title}”`, adult.id);
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getAdminData: defineAction({
    description: "Admin area data: everyone, every link, every task, and troop settings. The admin gets all of it; a member whose role grants admin sections gets only the parts their sections cover (people, tasks, fees), with personal details in the people part redacted under the same per-detail rules as the roster unless their role is granted that detail.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      adults: z.array(
        z.object({ id: z.number(), name: z.string(), role: z.string(), isAdmin: z.boolean(), mustChangePin: z.boolean(), birthday: z.string(), showBirthday: z.boolean(), roundUpMode: z.string(), roundUpAmountCents: z.number(), roundUpScoutId: z.number().nullable(), receiptPreference: z.string(), shirtSize: z.string(), bottomsSize: z.string(), shoeSize: z.string(), allergies: z.string(), dietaryRestrictions: z.string(), accommodations: z.string(), workSchedule: z.string(), extracurricularSchedule: z.string(), photoOptIn: z.boolean(), email: z.string(), phone: z.string(), address: z.string(), contactSharing: z.string(), naFields: z.array(z.string()), inactiveDate: z.string(), hasCodeword: z.boolean(), loginLockedOut: z.boolean(), backgroundCheck: z.string(), drivingRecord: z.string(), religiousAffiliation: z.string(), holidayObservances: z.array(z.object({ holidayKey: z.string(), holidayName: z.string(), observes: z.boolean() })) }),
      ),
      scouts: z.array(scoutOut),
      links: z.array(z.object({ adultId: z.number(), scoutId: z.number() })),
      tasks: z.array(taskOut),
      fees: z.array(feeOut),
      settings: settingsOut,
      // Whether the hidden test login is currently open (admin-only
      // surface; the toggle lives in Admin → Troop & ideas).
      testLoginEnabled: z.boolean(),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const mySections = await adminSectionsFor(db, adult);
      if (mySections.length === 0) throw new Error("Admins only.");
      const canPeople = mySections.includes("people");
      // Scouts ride along with People — and with Troop & ideas, whose
      // permission-slip form picks scouts from this list. Their health
      // and birthday fields are redacted below for non-admin viewers
      // under the same per-detail rules as adults'. Names and levels
      // are roster information every member can already see.
      const canTasks = mySections.includes("tasks");
      const canFees = mySections.includes("fees");
      // Troop settings feed the Troop & ideas screens and the order /
      // fee screens' estimates, so any of those sections includes them.
      const canSettings =
        mySections.includes("troop") || mySections.includes("order") || canFees;
      // Personal-detail redaction for non-admin viewers, mirroring the
      // roster: a detail shows when the owner opted in to sharing it,
      // when it's the viewer's own record, or when one of the viewer's
      // roles is granted that detail type. Health details have no
      // sharing opt-in — own record or a health grant only. The admin
      // sees everything.
      const grants = await loadVisibilityGrants(db);
      const detailOk = (
        a: typeof schema.adults.$inferSelect,
        detail: VisibilityDetail,
      ): boolean =>
        adult.isAdmin === 1 ||
        a.id === adult.id ||
        (detail === "birthdays"
          ? a.showBirthday === 1
          : detail === "health"
            ? false
            : a.contactSharing === "troop") ||
        roleGranted(grants, detail, adult.role);
      const scoutHealthOk = (): boolean =>
        adult.isAdmin === 1 || roleGranted(grants, "health", adult.role);
      const scoutBirthdayOk = (sc: typeof schema.scouts.$inferSelect): boolean =>
        adult.isAdmin === 1 ||
        sc.showBirthday === 1 ||
        roleGranted(grants, "birthdays", adult.role);
      const { allAdults, allScouts, adultName, scoutName } = await nameMaps(db);
      const lockedChallenges = await db
        .select()
        .from(schema.loginChallenges)
        .where(eq(schema.loginChallenges.status, "locked"));
      const lockedOutIds = new Set(lockedChallenges.map((c) => c.adultId));
      const links = await db.select().from(schema.adultScouts);
      const observanceRows = await db.select().from(schema.holidayObservances);
      const holidayNameByKey = new Map(HOLIDAY_DEFS.map((h) => [h.key, h.name]));
      const allTasks = await db
        .select()
        .from(schema.tasks)
        .orderBy(asc(schema.tasks.dueDate), asc(schema.tasks.id));
      const allFees = await db
        .select()
        .from(schema.fees)
        .orderBy(asc(schema.fees.dueDate), asc(schema.fees.id));
      return {
        adults: !canPeople
          ? []
          : allAdults
          // The hidden test account isn't a troop member — it never
          // appears in People management.
          .filter((a) => a.isTestAccount !== 1)
          .slice()
          .sort((x, y) => x.name.localeCompare(y.name))
          .map((a) => ({
            id: a.id,
            name: a.name,
            role: a.role,
            isAdmin: a.isAdmin === 1,
            mustChangePin: a.mustChangePin === 1,
            birthday: detailOk(a, "birthdays") ? a.birthday : "",
            showBirthday: a.showBirthday === 1,
            roundUpMode: a.roundUpMode,
            roundUpAmountCents: a.roundUpAmountCents,
            roundUpScoutId: a.roundUpScoutId,
            receiptPreference: a.receiptPreference,
            shirtSize: a.shirtSize,
            bottomsSize: a.bottomsSize,
            shoeSize: a.shoeSize,
            allergies: detailOk(a, "health") ? a.allergies : "",
            dietaryRestrictions: detailOk(a, "health") ? a.dietaryRestrictions : "",
            accommodations: detailOk(a, "health") ? a.accommodations : "",
            workSchedule: detailOk(a, "health") ? a.workSchedule : "",
            extracurricularSchedule: detailOk(a, "health") ? a.extracurricularSchedule : "",
            photoOptIn: a.photoOptIn === 1,
            email: detailOk(a, "email") ? a.email : "",
            phone: detailOk(a, "phone") ? a.phone : "",
            address: detailOk(a, "address") ? a.address : "",
            contactSharing: a.contactSharing,
            naFields: detailOk(a, "health") ? parseKeyList(a.profileNa) : [],
            inactiveDate: a.inactiveDate,
            hasCodeword: a.codewordHash !== "",
            loginLockedOut: lockedOutIds.has(a.id),
            backgroundCheck: a.backgroundCheck,
            drivingRecord: a.drivingRecord,
            religiousAffiliation: detailOk(a, "health") ? a.religiousAffiliation : "",
            holidayObservances: !detailOk(a, "health")
              ? []
              : observanceRows
              .filter((o) => o.adultId === a.id)
              .map((o) => ({
                holidayKey: o.holidayKey,
                holidayName: holidayNameByKey.get(o.holidayKey) ?? o.holidayKey,
                observes: o.observes === 1,
              })),
          })),
        scouts: !(canPeople || mySections.includes("troop"))
          ? []
          : allScouts
              .slice()
              .sort((x, y) => x.name.localeCompare(y.name))
              .map((sc) => {
                const out = toScoutOut(sc);
                if (adult.isAdmin === 1) return out;
                return {
                  ...out,
                  birthday: scoutBirthdayOk(sc) ? out.birthday : "",
                  allergies: scoutHealthOk() ? out.allergies : "",
                  dietaryRestrictions: scoutHealthOk() ? out.dietaryRestrictions : "",
                  accommodations: scoutHealthOk() ? out.accommodations : "",
                  extracurricularSchedule: scoutHealthOk()
                    ? out.extracurricularSchedule
                    : "",
                  naFields: scoutHealthOk() ? out.naFields : [],
                };
              }),
        links: !canPeople ? [] : links.map((l) => ({ adultId: l.adultId, scoutId: l.scoutId })),
        tasks: canTasks ? allTasks.map((t) => toTaskOut(t, adultName, scoutName)) : [],
        fees: canFees ? allFees.map((f) => toFeeOut(f, adultName, scoutName)) : [],
        settings: canSettings
          ? await settingsMap(db)
          : {
              council: "",
              troopNumber: "",
              troopEmail: "",
              meeting: "",
              meetingLocation: "",
              estTaxRatePercent: "",
              estShippingCents: 0,
            },
        testLoginEnabled: mySections.includes("troop")
          ? await testLoginEnabled(db)
          : false,
      };
    },
  }),

  adminSaveSettings: defineAction({
    description: "Admin only: saves troop number, troop email, council, meeting details, and the order estimates — the estimated tax rate (percent) and estimated flat shipping per order that families see in their order total before submitting. Both estimates are simple settings the admin can dial in as real orders come in; they are never hardcoded.",
    request: z.object({
      ...tokenArg,
      troopNumber: z.string().max(40),
      troopEmail: z.string().max(120).default(""),
      council: z.string().trim().min(1).max(120),
      meeting: z.string().max(200),
      meetingLocation: z.string().max(200),
      estTaxRatePercent: z.number().min(0).max(40).default(0),
      estShippingCents: z.number().int().min(0).max(1000000).default(0),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "troop");
      const pairs: Array<[string, string]> = [
        ["troop_number", args.troopNumber],
        ["troop_email", args.troopEmail],
        ["council", args.council],
        ["meeting", args.meeting],
        ["meeting_location", args.meetingLocation],
        ["est_tax_rate_percent", String(args.estTaxRatePercent)],
        ["est_shipping_cents", String(args.estShippingCents)],
      ];
      for (const [key, value] of pairs) {
        await db
          .insert(schema.settings)
          .values({ key, value })
          .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminSetTestLoginEnabled: defineAction({
    description: "Admin only: opens or disables the hidden test login. It's open for now (the testing phase); disabling it blocks the test account's logins and ends any session it holds, and it can be re-enabled here at any time. The test account never appears in the member login picker or member lists either way.",
    request: z.object({ ...tokenArg, enabled: z.boolean() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "troop");
      await db
        .insert(schema.settings)
        .values({ key: "test_login_enabled", value: args.enabled ? "1" : "0" })
        .onConflictDoUpdate({
          target: schema.settings.key,
          set: { value: args.enabled ? "1" : "0" },
        });
      if (!args.enabled) {
        const testRows = await db
          .select()
          .from(schema.adults)
          .where(eq(schema.adults.isTestAccount, 1));
        for (const t of testRows) {
          await db.delete(schema.sessions).where(eq(schema.sessions.adultId, t.id));
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminUpsertAdult: defineAction({
    description: "Admin only: adds a new adult login or updates an adult's name, role, and admin flag. New adults start with the temporary PIN the admin sets (1234 when she leaves it as-is).",
    request: z.object({
      ...tokenArg,
      adultId: z.number().int().positive().nullable().default(null),
      name: z.string().trim().min(1).max(80),
      role: z.string().max(120).default(""),
      isAdmin: z.boolean().default(false),
      tempPin: z.string().trim().min(4).max(32).default(TEMP_PIN),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      if (args.adultId != null) {
        await db
          .update(schema.adults)
          .set({ name: args.name, role: args.role, isAdmin: args.isAdmin ? 1 : 0 })
          .where(eq(schema.adults.id, args.adultId));
        ctx.invalidateQueries();
        return { id: args.adultId };
      }
      const salt = `salt-${crypto.randomUUID().slice(0, 8)}`;
      const result = await db
        .insert(schema.adults)
        .values({
          name: args.name,
          role: args.role,
          isAdmin: args.isAdmin ? 1 : 0,
          pinSalt: salt,
          pinHash: await hashPin(salt, args.tempPin),
          pinText: args.tempPin,
          mustChangePin: 1,
        })
        .returning({ id: schema.adults.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not add that adult.");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  adminSetAdultInactive: defineAction({
    description: "Admin only: marks a member inactive, or reactivates them. Marking inactive records the date the admin supplies (her local today, 'YYYY-MM-DD'); from then on that member's login is limited and read-only — they can view only items dated before that date and only information about their own scout(s), and they can't make changes. Reactivating clears the date and restores full access. Admin accounts can't be marked inactive.",
    request: z.object({
      ...tokenArg,
      adultId: z.number().int().positive(),
      inactive: z.boolean(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const rows = await db
        .select()
        .from(schema.adults)
        .where(eq(schema.adults.id, args.adultId))
        .limit(1);
      const target = rows[0];
      if (!target) throw new Error("That member no longer exists.");
      if (args.inactive) {
        if (target.isAdmin === 1) {
          throw new Error(
            "Admin accounts can't be marked inactive — remove their admin access first if they are leaving.",
          );
        }
        if (!args.date) throw new Error("A date is needed to mark a member inactive.");
        await db
          .update(schema.adults)
          .set({ inactiveDate: args.date })
          .where(eq(schema.adults.id, args.adultId));
      } else {
        await db
          .update(schema.adults)
          .set({ inactiveDate: "" })
          .where(eq(schema.adults.id, args.adultId));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminResetPin: defineAction({
    description: "Admin only: resets an adult's PIN to the temporary PIN the admin chooses (1234 when she leaves it as-is) and requires a change at next login.",
    request: z.object({ ...tokenArg, adultId: z.number().int().positive(), tempPin: z.string().trim().min(4).max(32).default(TEMP_PIN), }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const rows = await db.select().from(schema.adults).where(eq(schema.adults.id, args.adultId)).limit(1);
      const target = rows[0];
      if (!target) throw new Error("That adult no longer exists.");
      await db
        .update(schema.adults)
        .set({ pinHash: await hashPin(target.pinSalt, args.tempPin), pinText: args.tempPin, mustChangePin: 1 })
        .where(eq(schema.adults.id, args.adultId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminIssueTempCodeword: defineAction({
    description: "Admin only: issues a member a new temporary codeword for the new-device login step. The site sends nothing — the action returns the temporary codeword to the admin, who gives it to the member personally. It replaces the member's current codeword (they can set their own again in Settings) and supersedes any pending or locked attempt window, so it is also the only way back in after a codeword lockout. The temporary codeword is recorded in the member's credential record like any codeword they set themself.",
    request: z.object({ ...tokenArg, adultId: z.number().int().positive() }),
    response: z.object({
      ok: z.literal(true),
      tempCodeword: z.string(),
      memberName: z.string(),
    }),
    handler: async (
      ctx,
      args,
    ): Promise<{ ok: true; tempCodeword: string; memberName: string }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const rows = await db.select().from(schema.adults).where(eq(schema.adults.id, args.adultId)).limit(1);
      const target = rows[0];
      if (!target) throw new Error("That member no longer exists.");
      const tempCodeword = newTempCodeword();
      const salt = `word-${crypto.randomUUID().slice(0, 8)}`;
      await db
        .update(schema.adults)
        .set({
          codewordSalt: salt,
          codewordHash: await hashPin(salt, tempCodeword),
          codewordText: tempCodeword,
        })
        .where(eq(schema.adults.id, target.id));
      // Clear the lockout: every open or locked attempt window for this
      // member is superseded, so their next new-device login starts with
      // a fresh set of tries against the temporary codeword.
      const challenges = await db
        .select()
        .from(schema.loginChallenges)
        .where(eq(schema.loginChallenges.adultId, target.id));
      for (const c of challenges) {
        if (c.status === "pending" || c.status === "locked") {
          await db
            .update(schema.loginChallenges)
            .set({ status: "superseded" })
            .where(eq(schema.loginChallenges.id, c.id));
        }
      }
      ctx.invalidateQueries();
      return { ok: true, tempCodeword, memberName: target.name };
    },
  }),

  adminGetCredentials: defineAction({
    description: "Admin only: returns every member's recorded PIN and login codeword so the admin can help a locked-out member. This is the ONLY action that returns PIN/codeword values, and every call writes one credential-access-log row per member shown (which admin, whose record, when) for adminGetCredentialAccessLog. PINs set before credential records were kept show as not recorded — reset the member's PIN to record it.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      credentials: z.array(
        z.object({
          adultId: z.number(),
          name: z.string(),
          pin: z.string(),
          pinRecorded: z.boolean(),
          mustChangePin: z.boolean(),
          codeword: z.string(),
          hasCodeword: z.boolean(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const rows = await db.select().from(schema.adults).orderBy(asc(schema.adults.name));
      for (const target of rows) {
        await db.insert(schema.credentialAccessLog).values({
          adminAdultId: adult.id,
          targetAdultId: target.id,
        });
      }
      ctx.invalidateQueries();
      return {
        credentials: rows.map((a) => ({
          adultId: a.id,
          name: a.name,
          pin: a.pinText,
          pinRecorded: a.pinText !== "",
          mustChangePin: a.mustChangePin === 1,
          codeword: a.codewordText,
          hasCodeword: a.codewordHash !== "",
        })),
      };
    },
  }),

  adminGetCredentialAccessLog: defineAction({
    description: "Admin only: the credential access log — every time an admin viewed members' PIN/codeword records, newest first: which admin, whose record, and when. Reading the log is not itself logged.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      entries: z.array(
        z.object({
          id: z.number(),
          adminName: z.string(),
          targetName: z.string(),
          accessedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const { adultName } = await nameMaps(db);
      const rows = await db
        .select()
        .from(schema.credentialAccessLog)
        .orderBy(desc(schema.credentialAccessLog.id))
        .limit(300);
      return {
        entries: rows.map((r) => ({
          id: r.id,
          adminName: adultName(r.adminAdultId),
          targetName: adultName(r.targetAdultId),
          accessedAt: r.createdAt.toISOString(),
        })),
      };
    },
  }),

  adminUpsertScout: defineAction({
    description: "Admin only: adds a scout or updates a scout's name, level, and clothing sizes (shirt, bottoms, shoe).",
    request: z.object({
      ...tokenArg,
      scoutId: z.number().int().positive().nullable().default(null),
      name: z.string().trim().min(1).max(80),
      level: z.enum(["Daisy", "Brownie", "Junior", "Cadette", "Senior", "Ambassador"]),
      shirtSize: z.string().max(20).default(""),
      bottomsSize: z.string().max(20).default(""),
      shoeSize: z.string().max(20).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      if (args.scoutId != null) {
        await db
          .update(schema.scouts)
          .set({
            name: args.name,
            level: args.level,
            shirtSize: args.shirtSize,
            bottomsSize: args.bottomsSize,
            shoeSize: args.shoeSize,
          })
          .where(eq(schema.scouts.id, args.scoutId));
        ctx.invalidateQueries();
        return { id: args.scoutId };
      }
      const result = await db
        .insert(schema.scouts)
        .values({
          name: args.name,
          level: args.level,
          shirtSize: args.shirtSize,
          bottomsSize: args.bottomsSize,
          shoeSize: args.shoeSize,
        })
        .returning({ id: schema.scouts.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not add that scout.");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  adminSetLink: defineAction({
    description: "Admin only: links or unlinks an adult to a scout (which scouts' tasks that adult can see).",
    request: z.object({
      ...tokenArg,
      adultId: z.number().int().positive(),
      scoutId: z.number().int().positive(),
      linked: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const existing = await db.select().from(schema.adultScouts);
      const found = existing.find((l) => l.adultId === args.adultId && l.scoutId === args.scoutId);
      if (args.linked && !found) {
        await db.insert(schema.adultScouts).values({ adultId: args.adultId, scoutId: args.scoutId });
      } else if (!args.linked && found) {
        await db.delete(schema.adultScouts).where(eq(schema.adultScouts.id, found.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminAddFee: defineAction({
    description: "Admin only: assigns a fee to a scout or an adult. Payment method is a placeholder note — no real payment processing.",
    request: z.object({
      ...tokenArg,
      label: z.string().trim().min(1).max(120),
      amountCents: z.number().int().min(0).max(100000000),
      dueDate: z.string().max(10).default(""),
      notes: z.string().max(500).default(""),
      paymentMethod: z.string().max(80).default(""),
      scoutId: z.number().int().positive().nullable().default(null),
      adultId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "fees");
      if (args.scoutId == null && args.adultId == null) {
        throw new Error("Assign the fee to a scout or an adult.");
      }
      if (args.scoutId != null && args.adultId != null) {
        throw new Error("Assign the fee to a scout or an adult, not both.");
      }
      const result = await db
        .insert(schema.fees)
        .values({
          label: args.label,
          amountCents: args.amountCents,
          dueDate: args.dueDate,
          notes: args.notes,
          paymentMethod: args.paymentMethod,
          scoutId: args.scoutId,
          adultId: args.adultId,
        })
        .returning({ id: schema.fees.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not save that fee.");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  adminSetFeeStatus: defineAction({
    description: "Admin only: marks a fee paid or unpaid, optionally recording the payment method used (placeholder note).",
    request: z.object({
      ...tokenArg,
      feeId: z.number().int().positive(),
      paid: z.boolean(),
      paymentMethod: z.string().max(80).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "fees");
      await db
        .update(schema.fees)
        .set({
          status: args.paid ? "paid" : "unpaid",
          paidAt: args.paid ? new Date() : null,
          ...(args.paymentMethod ? { paymentMethod: args.paymentMethod } : {}),
        })
        .where(eq(schema.fees.id, args.feeId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminDeleteFee: defineAction({
    description: "Admin only: deletes a fee.",
    request: z.object({ ...tokenArg, feeId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "fees");
      await db.delete(schema.fees).where(eq(schema.fees.id, args.feeId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminSetBirthday: defineAction({
    description: "Admin only: sets or clears a scout's or adult's birthday (\"MM-DD\", or \"YYYY-MM-DD\" when the year is known).",
    request: z.object({
      ...tokenArg,
      personType: z.enum(["scout", "adult"]),
      personId: z.number().int().positive(),
      birthday: z.string().max(10),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const b = args.birthday.trim();
      if (b !== "") {
        const m = /^(?:(\d{4})-)?(\d{2})-(\d{2})$/.exec(b);
        const month = m ? Number(m[2]) : 0;
        const day = m ? Number(m[3]) : 0;
        if (!m || month < 1 || month > 12 || day < 1 || day > 31) {
          throw new Error("Use MM-DD, or YYYY-MM-DD when the year is known.");
        }
      }
      if (args.personType === "scout") {
        await db.update(schema.scouts).set({ birthday: b }).where(eq(schema.scouts.id, args.personId));
      } else {
        await db.update(schema.adults).set({ birthday: b }).where(eq(schema.adults.id, args.personId));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  seedBadges: defineAction({
    description: "Seeds the badge catalog mirrored from Kayla's Troop Space records: Brownie (58) and Junior (57) badges with prices, shop links, and earning steps from the bundled catalog pulled from the Girl Scout Shop on 2026-11-30. Skips badges already present. If no Daisy badges exist yet, starts a background task that reads the Daisy catalog (55 badges with steps) from the Troop Space and saves it through importBadgeCatalog.",
    request: z.object({}),
    response: z.object({
      added: z.number(),
      skipped: z.number(),
      daisyTaskStarted: z.boolean(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.badges);
      const have = new Set(existing.map((b) => b.name.trim().toLowerCase()));
      let added = 0;
      let skipped = 0;
      for (const b of LEVEL_BADGE_CATALOG) {
        if (have.has(b.name.trim().toLowerCase())) {
          skipped++;
          continue;
        }
        const r = await db
          .insert(schema.badges)
          .values({ name: b.name, level: b.level, category: b.category, notes: b.notes })
          .returning({ id: schema.badges.id });
        const row = r[0];
        if (!row) {
          skipped++;
          continue;
        }
        for (let i = 0; i < b.steps.length; i++) {
          const label = b.steps[i];
          if (label) await db.insert(schema.badgeSteps).values({ badgeId: row.id, label, sortOrder: i });
        }
        added++;
      }
      const hasDaisy = existing.some((b) => b.level === "Daisy");
      let daisyTaskStarted = false;
      if (!hasDaisy) {
        const res = await ctx.agent.spawnTask(
          "Read the Daisy badge catalog from Kayla's Troop Space (web artifact slug: girl-scouts-troop) and save it into this website's badge catalog. Use the Troop Space's published actions to list its badges for level Daisy, including each badge's name, level, category, notes (price and shop link text), and its earning steps in order. There should be 55 Daisy badges. Then return the complete list through this artifact's importBadgeCatalog action exactly as that action's schema asks: an array of badges, each with name, level (\"Daisy\"), category, notes, and steps (array of step strings in order). Do not invent or rename any badge, price, link, or step — copy them exactly from the Troop Space records. If a Daisy badge has no steps recorded there, send an empty steps array for it.",
          { expectsAction: "importBadgeCatalog", dedupeKey: "import-daisy-badges-v2" },
        );
        daisyTaskStarted = res.ok;
      }
      ctx.invalidateQueries();
      return { added, skipped, daisyTaskStarted };
    },
  }),

  importBadgeCatalog: defineAction({
    description: "Saves badge catalog entries (name, level, category, notes, earning steps) mirrored from Kayla's Troop Space records. Skips any badge whose name already exists, so it never duplicates or overwrites entries.",
    request: z.object({
      badges: z
        .array(
          z.object({
            name: z.string().trim().min(1).max(200),
            level: z.string().max(40),
            category: z.string().max(120).default(""),
            notes: z.string().max(4000).default(""),
            steps: z.array(z.string().max(2000)).max(30).default([]),
          }),
        )
        .min(1)
        .max(200),
    }),
    response: z.object({ added: z.number(), skipped: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.badges);
      const have = new Set(existing.map((b) => b.name.trim().toLowerCase()));
      let added = 0;
      let skipped = 0;
      for (const b of args.badges) {
        if (have.has(b.name.trim().toLowerCase())) {
          skipped++;
          continue;
        }
        const r = await db
          .insert(schema.badges)
          .values({ name: b.name, level: b.level, category: b.category, notes: b.notes })
          .returning({ id: schema.badges.id });
        const row = r[0];
        if (!row) {
          skipped++;
          continue;
        }
        for (let i = 0; i < b.steps.length; i++) {
          const label = b.steps[i];
          if (label) await db.insert(schema.badgeSteps).values({ badgeId: row.id, label, sortOrder: i });
        }
        have.add(b.name.trim().toLowerCase());
        added++;
      }
      ctx.invalidateQueries();
      return { added, skipped };
    },
  }),

  getBadges: defineAction({
    description: "Returns the badge catalog (Daisy, Brownie, Junior) with earning steps, the logged-in adult's interest level per badge — their own general pick plus a separate pick for each of their linked scouts, so a family with several children can mark each kid's interest separately — and every family's interest picks (each labeled with the scout it's for, when it is for one) so the troop can see what's popular. Each badge is flagged when it's mandatory (the Daisy petal set — no interest level) and when it's already assigned to one of the viewer's scouts. Also returns the viewer's My Badges list: per scout, the badges in progress — ones the admin assigned (with their earning steps, and the petal set's steps via its petals) plus, for Daisies, the mandatory petal set.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      badges: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          level: z.string(),
          category: z.string(),
          notes: z.string(),
          steps: z.array(z.string()),
          mandatory: z.boolean(),
          assignedToMyScout: z.boolean(),
          myInterest: z.string(),
          scoutInterests: z.array(
            z.object({ scoutId: z.number(), scoutName: z.string(), interest: z.string() }),
          ),
          highCount: z.number(),
          mediumCount: z.number(),
          lowCount: z.number(),
          picks: z.array(
            z.object({ adultName: z.string(), scoutName: z.string(), interest: z.string() }),
          ),
        }),
      ),
      myBadges: z.array(
        z.object({
          scoutId: z.number(),
          scoutName: z.string(),
          badgeId: z.number(),
          badgeName: z.string(),
          level: z.string(),
          steps: z.array(z.string()),
          parts: z.array(z.object({ name: z.string(), steps: z.array(z.string()) })),
          paymentRequired: z.boolean(),
          mandatory: z.boolean(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const allBadges = await db
        .select()
        .from(schema.badges)
        .orderBy(asc(schema.badges.level), asc(schema.badges.name));
      const allSteps = await db
        .select()
        .from(schema.badgeSteps)
        .orderBy(asc(schema.badgeSteps.sortOrder), asc(schema.badgeSteps.id));
      const allInterest = await db.select().from(schema.badgeInterest);
      const { allAdults, allScouts, scoutName } = await nameMaps(db);
      const aMap = new Map(allAdults.map((a) => [a.id, a.name]));
      const myScoutIds = await linkedScoutIds(db, adult.id);
      // Badges the admin assigned to a scout (order items carrying a
      // scout) are in progress for that scout until the item is marked
      // received; they leave the general list for that scout's family
      // and live under My Badges instead (Kayla, 2026-11-30).
      const orderItems = await db.select().from(schema.orderItems);
      const assignedItems = orderItems.filter(
        (i) => i.forScoutId != null && i.status !== "received",
      );
      const badgeItemName = (b: (typeof allBadges)[number]) => `${b.name} (${b.level} badge)`;
      const stepsOf = (badgeId: number) =>
        allSteps.filter((s) => s.badgeId === badgeId).map((s) => s.label);
      const petalSet = allBadges.find((b) => b.level === "Daisy" && b.name === "Daisy Petal Set");
      const petalParts = allBadges
        .filter((b) => b.level === "Daisy" && b.name.includes(" Petal — "))
        .map((b) => ({ name: b.name, steps: stepsOf(b.id) }));
      const myBadges: Array<{
        scoutId: number;
        scoutName: string;
        badgeId: number;
        badgeName: string;
        level: string;
        steps: string[];
        parts: Array<{ name: string; steps: string[] }>;
        paymentRequired: boolean;
        mandatory: boolean;
      }> = [];
      for (const s of allScouts.filter((x) => myScoutIds.includes(x.id))) {
        let petalCovered = false;
        for (const i of assignedItems.filter((x) => x.forScoutId === s.id)) {
          const b = allBadges.find((x) => badgeItemName(x) === i.itemName);
          if (!b) continue;
          const isPetalSet = petalSet != null && b.id === petalSet.id;
          if (isPetalSet) petalCovered = true;
          myBadges.push({
            scoutId: s.id,
            scoutName: s.name,
            badgeId: b.id,
            badgeName: b.name,
            level: b.level,
            steps: stepsOf(b.id),
            parts: isPetalSet ? petalParts : [],
            paymentRequired: i.paymentRequired === 1,
            mandatory: isMandatoryBadge(b),
          });
        }
        // The petal set is in progress for every Daisy automatically.
        if (s.level === "Daisy" && petalSet && !petalCovered) {
          myBadges.push({
            scoutId: s.id,
            scoutName: s.name,
            badgeId: petalSet.id,
            badgeName: petalSet.name,
            level: petalSet.level,
            steps: stepsOf(petalSet.id),
            parts: petalParts,
            paymentRequired: false,
            mandatory: true,
          });
        }
      }
      return {
        badges: allBadges.map((b) => {
          const picks = allInterest
            .filter((i) => i.badgeId === b.id)
            .map((i) => ({
              adultName: aMap.get(i.adultId) ?? "",
              scoutName: i.scoutId != null ? scoutName(i.scoutId) : "",
              interest: i.interest,
            }))
            .filter((p) => p.adultName !== "")
            .sort(
              (x, y) =>
                x.adultName.localeCompare(y.adultName) || x.scoutName.localeCompare(y.scoutName),
            );
          const mine = allInterest.find(
            (i) => i.badgeId === b.id && i.adultId === adult.id && i.scoutId == null,
          );
          return {
            id: b.id,
            name: b.name,
            level: b.level,
            category: b.category,
            notes: b.notes,
            steps: allSteps.filter((s) => s.badgeId === b.id).map((s) => s.label),
            mandatory: isMandatoryBadge(b),
            assignedToMyScout: assignedItems.some(
              (i) => i.forScoutId != null && myScoutIds.includes(i.forScoutId) && i.itemName === badgeItemName(b),
            ),
            myInterest: mine?.interest ?? "",
            scoutInterests: myScoutIds.map((sid) => ({
              scoutId: sid,
              scoutName: scoutName(sid),
              interest:
                allInterest.find(
                  (i) => i.badgeId === b.id && i.adultId === adult.id && i.scoutId === sid,
                )?.interest ?? "",
            })),
            highCount: picks.filter((p) => p.interest === "high").length,
            mediumCount: picks.filter((p) => p.interest === "medium").length,
            lowCount: picks.filter((p) => p.interest === "low").length,
            picks,
          };
        }),
        myBadges,
      };
    },
  }),

  setBadgeInterest: defineAction({
    description: "Sets an interest level (high, medium, low) for a badge, or clears it with 'none'. Without a scoutId it's the logged-in adult's own general pick; with a scoutId the pick is for that scout specifically — the scout must be one of the adult's linked scouts (the admin may set picks for any scout) — so each child in a family can have their own interest level on the same badge.",
    request: z.object({
      ...tokenArg,
      badgeId: z.number().int().positive(),
      interest: z.enum(["high", "medium", "low", "none"]),
      scoutId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const badgeRows = await db
        .select()
        .from(schema.badges)
        .where(eq(schema.badges.id, args.badgeId))
        .limit(1);
      const badge = badgeRows[0];
      if (badge && isMandatoryBadge(badge)) {
        throw new Error(
          "The Daisy petal set is mandatory for all Daisies, so there's no interest level to set for it.",
        );
      }
      if (args.scoutId != null && adult.isAdmin !== 1) {
        const ids = await linkedScoutIds(db, adult.id);
        if (!ids.includes(args.scoutId)) {
          throw new Error("You can only set badge interest for your own scouts.");
        }
      }
      const existing = await db.select().from(schema.badgeInterest);
      const mine = existing.find(
        (i) =>
          i.badgeId === args.badgeId &&
          i.adultId === adult.id &&
          (i.scoutId ?? null) === args.scoutId,
      );
      if (args.interest === "none") {
        if (mine) await db.delete(schema.badgeInterest).where(eq(schema.badgeInterest.id, mine.id));
      } else if (mine) {
        await db
          .update(schema.badgeInterest)
          .set({ interest: args.interest })
          .where(eq(schema.badgeInterest.id, mine.id));
      } else {
        await db
          .insert(schema.badgeInterest)
          .values({
            badgeId: args.badgeId,
            adultId: adult.id,
            scoutId: args.scoutId,
            interest: args.interest,
          });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getUpdates: defineAction({
    description: "Returns the Important Updates posts for the whole troop, pinned first, newest first, and whether the logged-in adult may post (admin or troop leadership).",
    request: z.object({ ...tokenArg }),
    response: z.object({
      canPost: z.boolean(),
      updates: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          body: z.string(),
          pinned: z.boolean(),
          authorName: z.string(),
          createdAt: z.string(),
          isMine: z.boolean(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      // Updates are troop-wide posts — inactive members don't see them.
      if (inactiveCutoff(adult)) return { canPost: false, updates: [] };
      const { adultName } = await nameMaps(db);
      const rows = await db
        .select()
        .from(schema.updates)
        .orderBy(desc(schema.updates.pinned), desc(schema.updates.createdAt), desc(schema.updates.id));
      return {
        canPost: adult.isAdmin === 1 || /leader/i.test(adult.role),
        updates: rows.map((u) => ({
          id: u.id,
          title: u.title,
          body: u.body,
          pinned: u.pinned === 1,
          authorName: adultName(u.createdByAdultId),
          createdAt: u.createdAt.toISOString(),
          isMine: u.createdByAdultId === adult.id,
        })),
      };
    },
  }),

  addUpdate: defineAction({
    description: "Posts an Important Update for the whole troop. Admin and troop leadership only. Notifies every other adult.",
    request: z.object({
      ...tokenArg,
      title: z.string().trim().min(1).max(200),
      body: z.string().max(4000).default(""),
      pinned: z.boolean().default(false),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      if (adult.isAdmin !== 1 && !/leader/i.test(adult.role)) {
        throw new Error("Only troop leadership can post Important Updates.");
      }
      const result = await db
        .insert(schema.updates)
        .values({
          title: args.title,
          body: args.body,
          pinned: args.pinned ? 1 : 0,
          createdByAdultId: adult.id,
        })
        .returning({ id: schema.updates.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not post that update.");
      await notifyAdults(
        db,
        await allAdultIds(db),
        "update",
        `New Important Update: “${args.title}”`,
        adult.id,
      );
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  deleteUpdate: defineAction({
    description: "Deletes an Important Update the logged-in adult posted (admins can delete any update).",
    request: z.object({ ...tokenArg, updateId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.updates)
        .where(eq(schema.updates.id, args.updateId))
        .limit(1);
      const update = rows[0];
      if (!update) throw new Error("That update no longer exists.");
      if (adult.isAdmin !== 1 && update.createdByAdultId !== adult.id) {
        throw new Error("You can only delete updates you posted.");
      }
      await db.delete(schema.updates).where(eq(schema.updates.id, args.updateId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getNotifications: defineAction({
    description: "Returns the logged-in adult's notifications (new updates, new tasks for them or their scout, new shared calendar items), newest first, with the unread count.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      unreadCount: z.number(),
      notifications: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          text: z.string(),
          createdAt: z.string(),
          read: z.boolean(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const rows = await db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.adultId, adult.id))
        .orderBy(desc(schema.notifications.createdAt), desc(schema.notifications.id));
      // Inactive members see only their notifications from before their
      // inactive date.
      const cutoff = inactiveCutoff(adult);
      const visible = cutoff ? rows.filter((n) => n.createdAt < cutoff.instant) : rows;
      const latest = visible.slice(0, 50);
      return {
        unreadCount: visible.filter((n) => n.readAt == null).length,
        notifications: latest.map((n) => ({
          id: n.id,
          kind: n.kind,
          text: n.text,
          createdAt: n.createdAt.toISOString(),
          read: n.readAt != null,
        })),
      };
    },
  }),

  markNotificationsRead: defineAction({
    description: "Marks all of the logged-in adult's notifications as read.",
    request: z.object({ ...tokenArg }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await db
        .update(schema.notifications)
        .set({ readAt: new Date() })
        .where(eq(schema.notifications.adultId, adult.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  clearNotifications: defineAction({
    description: "Clears the logged-in adult's 'What's new for you' list. Notification rows are per-adult copies (one row per recipient), so this deletes only the acting adult's own copies — the troop updates themselves and every other member's list are untouched, and notifications that arrive afterwards still show up.",
    request: z.object({ ...tokenArg }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await db
        .delete(schema.notifications)
        .where(eq(schema.notifications.adultId, adult.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  getOrderItems: defineAction({
    description: "Returns the next troop order: every requested item with who requested it, its status (Requested / Ordered / Received), its price when one is known (from the order repository, or the price recorded in a badge's catalog notes), and whether the requesting family has confirmed they received it. Also returns the logged-in adult's round-up choice and what it adds to their order, how that round-up is split between their scouts and the general troop reserves (per-destination percents and cent amounts), their estimated total (items + round-up + estimated tax and shipping from the admin's estimate settings), plus — for the admin — every adult's round-up with its split and the total heading to the troop reserve.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      isAdmin: z.boolean(),
      items: z.array(
        z.object({
          id: z.number(),
          itemName: z.string(),
          quantity: z.string(),
          size: z.string(),
          level: z.string(),
          notes: z.string(),
          status: z.string(),
          requestedByName: z.string(),
          isMine: z.boolean(),
          createdAt: z.string(),
          priceCents: z.number().nullable(),
          lineTotalCents: z.number().nullable(),
          // Link to view the item on the shop website, when one is on
          // record (badge catalog notes); "" when none is known.
          shopUrl: z.string(),
          receivedConfirmedAt: z.string().nullable(),
          receivedConfirmedByName: z.string(),
          // Admin badge assignments: the scout the item is for, whether
          // the member must pay for it, and their payment acknowledgment.
          forScoutId: z.number().nullable(),
          forScoutName: z.string(),
          paymentRequired: z.boolean(),
          payAckAt: z.string().nullable(),
          payAckByName: z.string(),
          canAcknowledge: z.boolean(),
        }),
      ),
      // The logged-in adult's estimated total for their part of the order,
      // shown before they submit: item subtotal + their round-up +
      // estimated tax (the admin's estimated rate on the subtotal) +
      // estimated shipping (the admin's flat per-order estimate, counted
      // only when they have priced items). Estimates only — the generated
      // receipt carries the actual tax and shipping.
      myEstimate: z.object({
        taxRatePercent: z.string(),
        estTaxCents: z.number(),
        estShippingCents: z.number(),
        estimatedTotalCents: z.number(),
      }),
      myRoundUp: z.object({
        mode: z.string(),
        fixedAmountCents: z.number(),
        subtotalCents: z.number(),
        roundUpCents: z.number(),
        totalCents: z.number(),
        unpricedCount: z.number(),
        designatedScoutId: z.number().nullable(),
        designatedScoutName: z.string(),
        allocations: z.array(allocationPart),
      }),
      myReceiptPreference: z.string(),
      roundUps: z.array(
        z.object({
          adultId: z.number(),
          adultName: z.string(),
          mode: z.string(),
          fixedAmountCents: z.number(),
          subtotalCents: z.number(),
          roundUpCents: z.number(),
          totalCents: z.number(),
          receiptPreference: z.string(),
          designatedScoutName: z.string(),
          allocations: z.array(allocationPart),
        }),
      ),
      reserveTotalCents: z.number(),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const { allAdults, adultName, scoutName } = await nameMaps(db);
      const rows = await db
        .select()
        .from(schema.orderItems)
        .orderBy(desc(schema.orderItems.createdAt), desc(schema.orderItems.id));
      const catalogRows = await db.select().from(schema.orderCatalog);
      const badgeRows = await db.select().from(schema.badges);
      const priceFor = (itemName: string): number | null => {
        const cat = catalogRows.find((c) => c.name === itemName);
        if (cat) return cat.priceCents;
        const m = /^(.+) \((?:Daisy|Brownie|Junior|Cadette|Senior|Ambassador) badge\)$/.exec(itemName);
        const badge = m
          ? badgeRows.find((b) => b.name === m[1])
          : badgeRows.find((b) => b.name === itemName);
        return badge ? parseBadgePriceCents(badge.notes) : null;
      };
      const priced = rows.map((i) => {
        const priceCents = priceFor(i.itemName);
        return {
          row: i,
          priceCents,
          lineTotalCents: priceCents != null ? priceCents * parseQuantity(i.quantity) : null,
        };
      });
      const allocationRows = await db.select().from(schema.roundUpAllocations);
      const summaryFor = (a: typeof schema.adults.$inferSelect) => {
        const mine = priced.filter((p) => p.row.requestedByAdultId === a.id);
        return summarizeRoundUp(a, mine, mine.length);
      };
      const splitFor = (a: typeof schema.adults.$inferSelect, roundUpCents: number) =>
        splitRoundUpCents(roundUpCents, effectiveAllocations(a, allocationRows), scoutName);
      const mySummary = summaryFor(adult);
      const mySplit = splitFor(adult, mySummary.roundUpCents);
      const isAdmin = adult.isAdmin === 1;
      const myScoutIdSet = new Set(await linkedScoutIds(db, adult.id));
      // Inactive members see only their own order items (from before
      // their inactive date) — the shared order list and the troop
      // reserve total are other families' / troop-wide information.
      const cutoff = inactiveCutoff(adult);
      const roundUps = isAdmin
        ? allAdults
            .map((a) => {
              const s = summaryFor(a);
              const split = splitFor(a, s.roundUpCents);
              return {
                adultId: a.id,
                adultName: a.name,
                mode: a.roundUpMode,
                fixedAmountCents: a.roundUpAmountCents,
                subtotalCents: s.subtotalCents,
                roundUpCents: s.roundUpCents,
                totalCents: s.totalCents,
                receiptPreference: a.receiptPreference,
                designatedScoutName: s.roundUpCents > 0 ? designationLabel(split) : "",
                allocations: split,
              };
            })
            .filter((r) => r.subtotalCents > 0 || r.roundUpCents > 0 || r.mode !== "none")
            .sort((x, y) => x.adultName.localeCompare(y.adultName))
        : [];
      return {
        isAdmin,
        items: priced
          .filter(
            ({ row: i }) =>
              !cutoff || (i.requestedByAdultId === adult.id && i.createdAt < cutoff.instant),
          )
          .map(({ row: i, priceCents, lineTotalCents }) => ({
          id: i.id,
          itemName: i.itemName,
          quantity: i.quantity,
          size: i.size,
          level: i.level,
          notes: i.notes,
          status: i.status,
          requestedByName: adultName(i.requestedByAdultId),
          isMine: i.requestedByAdultId === adult.id,
          createdAt: i.createdAt.toISOString(),
          priceCents,
          lineTotalCents,
          shopUrl: shopUrlForItemName(catalogRows, badgeRows, i.itemName),
          receivedConfirmedAt: i.receivedConfirmedAt ? i.receivedConfirmedAt.toISOString() : null,
          receivedConfirmedByName: adultName(i.receivedConfirmedBy),
          forScoutId: i.forScoutId ?? null,
          forScoutName: i.forScoutId != null ? scoutName(i.forScoutId) : "",
          paymentRequired: i.paymentRequired === 1,
          payAckAt: i.payAckAt ? i.payAckAt.toISOString() : null,
          payAckByName: adultName(i.payAckBy),
          canAcknowledge:
            i.paymentRequired === 1 &&
            i.payAckAt == null &&
            i.forScoutId != null &&
            myScoutIdSet.has(i.forScoutId),
        })),
        myRoundUp: {
          mode: adult.roundUpMode,
          fixedAmountCents: adult.roundUpAmountCents,
          subtotalCents: mySummary.subtotalCents,
          roundUpCents: mySummary.roundUpCents,
          totalCents: mySummary.totalCents,
          unpricedCount: mySummary.unpricedCount,
          designatedScoutId: adult.roundUpScoutId,
          designatedScoutName: mySummary.roundUpCents > 0 ? designationLabel(mySplit) : "",
          allocations: mySplit,
        },
        myReceiptPreference: adult.receiptPreference,
        roundUps,
        reserveTotalCents: cutoff
          ? mySummary.roundUpCents
          : isAdmin
            ? roundUps.reduce((n, r) => n + r.roundUpCents, 0)
            : allAdults.reduce((n, a) => n + summaryFor(a).roundUpCents, 0),
        myEstimate: await (async () => {
          const settings = await settingsMap(db);
          const rate = Number(settings.estTaxRatePercent) || 0;
          const estTaxCents = Math.round((mySummary.subtotalCents * rate) / 100);
          const estShippingCents = mySummary.subtotalCents > 0 ? settings.estShippingCents : 0;
          return {
            taxRatePercent: settings.estTaxRatePercent,
            estTaxCents,
            estShippingCents,
            estimatedTotalCents:
              mySummary.subtotalCents + mySummary.roundUpCents + estTaxCents + estShippingCents,
          };
        })(),
      };
    },
  }),

  setRoundUpPreference: defineAction({
    description: "Saves the logged-in adult's troop-order round-up choice: none, round each item up to the next $5, round the order total up to the next $5, or add a set amount (fixed) — plus how those additional funds are split: a list of destinations (each one of the adult's own scouts, or the general troop reserves) with a percent for each, adding up to 100. An empty list means everything goes to the general troop reserves. The split is recorded with the choice and shows per scout in the admin reserve breakdowns and reports. Requires the adult's current PIN (Settings page authorization); nothing saves without it.",
    request: z.object({
      ...tokenArg,
      mode: z.enum(["none", "per_item", "per_order", "fixed"]),
      amountCents: z.number().int().min(0).max(100000).default(0),
      allocations: z
        .array(
          z.object({
            scoutId: z.number().int().positive().nullable(),
            percent: z.number().int().min(1).max(100),
          }),
        )
        .max(20)
        .default([]),
      pin: z.string().max(20),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      if (args.mode === "fixed" && args.amountCents < 1) {
        throw new Error("Enter the amount you'd like to add, like $5.");
      }
      const seen = new Set<string>();
      for (const a of args.allocations) {
        const key = a.scoutId == null ? "reserves" : `scout-${a.scoutId}`;
        if (seen.has(key)) {
          throw new Error(
            "Each scout (and the troop reserves) can only appear once in the split — combine them into one percentage.",
          );
        }
        seen.add(key);
      }
      if (args.allocations.length > 0) {
        const total = args.allocations.reduce((n, a) => n + a.percent, 0);
        if (total !== 100) {
          throw new Error(
            `The split percentages add up to ${total}% — they need to add up to 100%.`,
          );
        }
        const links = await db
          .select()
          .from(schema.adultScouts)
          .where(eq(schema.adultScouts.adultId, adult.id));
        const myScoutIds = new Set(links.map((l) => l.scoutId));
        for (const a of args.allocations) {
          if (a.scoutId != null && !myScoutIds.has(a.scoutId)) {
            throw new Error("The split can only include your own scouts.");
          }
        }
      }
      // The legacy single-designation field stays in sync for anything
      // that still reads it: the scout's id only when the whole amount
      // goes to that one scout, otherwise null (split or all-reserves).
      const sole = args.allocations.length === 1 ? args.allocations[0] : undefined;
      const syncedScoutId =
        sole && sole.percent === 100 && sole.scoutId != null ? sole.scoutId : null;
      await db
        .update(schema.adults)
        .set({
          roundUpMode: args.mode,
          roundUpAmountCents: args.amountCents,
          roundUpScoutId: syncedScoutId,
        })
        .where(eq(schema.adults.id, adult.id));
      await db
        .delete(schema.roundUpAllocations)
        .where(eq(schema.roundUpAllocations.adultId, adult.id));
      for (const a of args.allocations) {
        await db.insert(schema.roundUpAllocations).values({
          adultId: adult.id,
          scoutId: a.scoutId,
          percent: a.percent,
        });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setReceiptPreference: defineAction({
    description: "Saves the logged-in adult's receipt preference: receipts for their ordered items, for direct donations (including round-up contributions), for both, or no receipts. Shown to the admin so she knows what paperwork each adult wants. Requires the adult's current PIN (Settings/setup authorization); nothing saves without it.",
    request: z.object({
      ...tokenArg,
      preference: z.enum(["items", "donations", "both", "none"]),
      pin: z.string().max(20),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      await db
        .update(schema.adults)
        .set({ receiptPreference: args.preference })
        .where(eq(schema.adults.id, adult.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addOrderItem: defineAction({
    description: "Adds an item to the next troop order for the logged-in adult. Required catalog items whose color/design depends on the scout's level (all of them except the flag patch and the World Trefoil pin) must include the scout level. Automatically creates a task on the admin's page and notifies the admin.",
    request: z.object({
      ...tokenArg,
      itemName: z.string().trim().min(1).max(200),
      quantity: z.string().trim().max(60).default("1"),
      size: z.string().trim().max(60).default(""),
      level: z.string().trim().max(40).default(""),
      forScout: z.string().trim().max(80).default(""),
      notes: z.string().max(1000).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const ORDER_LEVELS = ["Daisy", "Brownie", "Junior", "Cadette", "Senior", "Ambassador", "Adult"];
      if (args.level !== "" && !ORDER_LEVELS.includes(args.level)) {
        throw new Error("That isn't a scout level the order recognizes.");
      }
      // If this is one of the level-specific catalog items, the level is
      // required — without it the admin can't tell which color/design to order.
      const catalogMatch = await db
        .select()
        .from(schema.orderCatalog)
        .where(eq(schema.orderCatalog.name, args.itemName))
        .limit(1);
      if (catalogMatch[0]?.levelSpecific === 1 && args.level === "") {
        throw new Error(
          `Pick the scout level for “${args.itemName}” — its color/design depends on the level, so the right one can't be ordered without it.`,
        );
      }
      const result = await db
        .insert(schema.orderItems)
        .values({
          itemName: args.itemName,
          quantity: args.quantity || "1",
          size: args.size,
          level: args.level,
          notes: args.notes,
          requestedByAdultId: adult.id,
        })
        .returning({ id: schema.orderItems.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not add that item to the order.");
      const admins = await db
        .select()
        .from(schema.adults)
        .where(eq(schema.adults.isAdmin, 1))
        .orderBy(asc(schema.adults.id));
      const admin = admins[0];
      if (admin) {
        const taskResult = await db
          .insert(schema.tasks)
          .values({
            title: `Troop order: ${args.itemName} × ${args.quantity || "1"}${args.level ? ` · ${args.level}` : ""}${args.size ? ` · Size ${args.size}` : ""}`,
            notes:
              `Requested by ${adult.name} for the next troop order.` +
              (args.forScout ? ` For: ${args.forScout}.` : "") +
              (args.level ? ` Level: ${args.level}.` : "") +
              (args.size ? ` Size: ${args.size}.` : "") +
              (args.notes ? ` Notes: ${args.notes}` : "") +
              " Update the item's status on the Troop Order page as it moves from Requested to Ordered to Received.",
            assigneeType: "adult",
            adultId: admin.id,
            scoutId: null,
            createdByAdultId: adult.id,
          })
          .returning({ id: schema.tasks.id });
        const task = taskResult[0];
        if (task) {
          await db
            .update(schema.orderItems)
            .set({ taskId: task.id })
            .where(eq(schema.orderItems.id, inserted.id));
        }
        if (admin.id !== adult.id) {
          await notifyAdults(
            db,
            [admin.id],
            "task",
            `New troop order item: “${args.itemName}” requested by ${adult.name}`,
          );
        }
      }
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  adminAssignBadge: defineAction({
    description: "Admin only: assigns a badge to a specific scout — the only way badges enter an order (a member applied for it, or earned it through an event). Creates the badge's order item for that scout on the next troop order and a tracking task on the admin's page, and notifies the scout's linked adults. When memberPays is set (troop reserves can't cover the badge), the item is flagged payment-required: the family acknowledges the requirement to pay before the next order date, and the badge isn't issued until it's paid.",
    request: z.object({
      ...tokenArg,
      scoutId: z.number().int().positive(),
      badgeId: z.number().int().positive(),
      memberPays: z.boolean().default(false),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "badges");
      const badgeRows = await db
        .select()
        .from(schema.badges)
        .where(eq(schema.badges.id, args.badgeId))
        .limit(1);
      const badge = badgeRows[0];
      if (!badge) throw new Error("That badge no longer exists.");
      const scoutRows = await db
        .select()
        .from(schema.scouts)
        .where(eq(schema.scouts.id, args.scoutId))
        .limit(1);
      const scout = scoutRows[0];
      if (!scout) throw new Error("That scout no longer exists.");
      const itemName = `${badge.name} (${badge.level} badge)`;
      const result = await db
        .insert(schema.orderItems)
        .values({
          itemName,
          quantity: "1",
          size: "",
          level: badge.level,
          notes: args.memberPays
            ? "Badge assigned by the admin. Payment required before the next order date — the badge is issued once it's paid."
            : "Badge assigned by the admin (applied for, or earned through an event).",
          forScoutId: scout.id,
          paymentRequired: args.memberPays ? 1 : 0,
          requestedByAdultId: null,
        })
        .returning({ id: schema.orderItems.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not assign that badge.");
      const taskResult = await db
        .insert(schema.tasks)
        .values({
          title: `Issue badge: ${badge.name} to ${scout.name}`,
          notes:
            `Badge assigned by ${adult.name} for the next troop order.` +
            (args.memberPays
              ? " The member pays for this badge: it isn't issued until it's paid, and the family acknowledges the payment requirement on the Troop Order page."
              : " Troop reserves cover this badge.") +
            " Update the item's status on the Troop Order page as it moves from Requested to Ordered to Received.",
          assigneeType: "adult",
          adultId: adult.id,
          scoutId: null,
          createdByAdultId: adult.id,
        })
        .returning({ id: schema.tasks.id });
      const task = taskResult[0];
      if (task) {
        await db
          .update(schema.orderItems)
          .set({ taskId: task.id })
          .where(eq(schema.orderItems.id, inserted.id));
      }
      const linkRows = await db
        .select()
        .from(schema.adultScouts)
        .where(eq(schema.adultScouts.scoutId, scout.id));
      const familyIds = [...new Set(linkRows.map((r) => r.adultId))].filter(
        (id) => id !== adult.id,
      );
      if (familyIds.length > 0) {
        await notifyAdults(
          db,
          familyIds,
          "order",
          args.memberPays
            ? `Badge assigned: “${badge.name}” for ${scout.name} is on the next troop order. It needs payment before the next order date — please acknowledge the payment requirement on the Troop Order page; the badge is issued once it's paid.`
            : `Badge assigned: “${badge.name}” for ${scout.name} is on the next troop order, covered by the troop.`,
        );
      }
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  acknowledgeOrderItemPayment: defineAction({
    description: "Records a family's acknowledgment that a payment-required order item (an admin-assigned badge the reserves can't cover) must be paid before the next order date, and that the badge isn't issued until it's paid. Only an adult linked to the scout the item is for can acknowledge. Acknowledging twice keeps the first acknowledgment.",
    request: z.object({ ...tokenArg, itemId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That order item no longer exists.");
      if (item.paymentRequired !== 1) {
        throw new Error("That item doesn't need a payment acknowledgment.");
      }
      if (item.payAckAt != null) return { ok: true };
      const mine =
        item.forScoutId != null &&
        (await linkedScoutIds(db, adult.id)).includes(item.forScoutId);
      if (!mine) {
        throw new Error("Only that scout's own family can acknowledge this payment.");
      }
      await db
        .update(schema.orderItems)
        .set({ payAckAt: new Date(), payAckBy: adult.id })
        .where(eq(schema.orderItems.id, args.itemId));
      const admins = await db
        .select()
        .from(schema.adults)
        .where(eq(schema.adults.isAdmin, 1));
      const adminIds = admins.map((a) => a.id).filter((id) => id !== adult.id);
      if (adminIds.length > 0) {
        await notifyAdults(
          db,
          adminIds,
          "order",
          `${adult.name} acknowledged the payment requirement for “${item.itemName}”.`,
        );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminSetOrderStatus: defineAction({
    description: "Admin only: changes a troop order item's status (requested / ordered / received). Marking it received completes the linked task on the admin's page and notifies the requester.",
    request: z.object({
      ...tokenArg,
      itemId: z.number().int().positive(),
      status: z.enum(["requested", "ordered", "received"]),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "order");
      const rows = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That order item no longer exists.");
      await db
        .update(schema.orderItems)
        .set({ status: args.status })
        .where(eq(schema.orderItems.id, args.itemId));
      if (item.taskId != null) {
        await db
          .update(schema.tasks)
          .set({
            status: args.status === "received" ? "done" : "open",
            completedAt: args.status === "received" ? new Date() : null,
          })
          .where(eq(schema.tasks.id, item.taskId));
      }
      if (item.requestedByAdultId != null && item.requestedByAdultId !== adult.id) {
        const label =
          args.status === "ordered" ? "Ordered" : args.status === "received" ? "Received" : "Requested";
        await notifyAdults(
          db,
          [item.requestedByAdultId],
          "order",
          `Troop order update: “${item.itemName}” is now ${label}`,
        );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteOrderItem: defineAction({
    description: "Deletes a troop order item the logged-in adult requested (admins can delete any item). Also removes the auto-created admin task if it is still open.",
    request: z.object({ ...tokenArg, itemId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That order item no longer exists.");
      if (adult.isAdmin !== 1 && item.requestedByAdultId !== adult.id) {
        throw new Error("You can only remove items you requested.");
      }
      await db.delete(schema.orderItems).where(eq(schema.orderItems.id, args.itemId));
      if (item.taskId != null) {
        const t = await db.select().from(schema.tasks).where(eq(schema.tasks.id, item.taskId)).limit(1);
        if (t[0] && t[0].status !== "done") {
          await db.delete(schema.tasks).where(eq(schema.tasks.id, item.taskId));
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getMyFavorites: defineAction({
    description: "Returns the favorite order items saved for the logged-in adult and each of their linked scouts (favorites are per person). Used by the Settings favorites sections.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      favorites: z.array(
        z.object({
          id: z.number(),
          subjectType: z.string(),
          subjectId: z.number(),
          subjectName: z.string(),
          itemName: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const { adultName, scoutName } = await nameMaps(db);
      const myScoutIds = await linkedScoutIds(db, adult.id);
      const rows = await db
        .select()
        .from(schema.favorites)
        .orderBy(asc(schema.favorites.itemName));
      return {
        favorites: rows
          .filter(
            (f) =>
              f.subjectAdultId === adult.id ||
              (f.subjectScoutId != null && myScoutIds.includes(f.subjectScoutId)),
          )
          .map((f) =>
            f.subjectScoutId != null
              ? {
                  id: f.id,
                  subjectType: "scout",
                  subjectId: f.subjectScoutId,
                  subjectName: scoutName(f.subjectScoutId),
                  itemName: f.itemName,
                }
              : {
                  id: f.id,
                  subjectType: "adult",
                  subjectId: f.subjectAdultId ?? 0,
                  subjectName: adultName(f.subjectAdultId),
                  itemName: f.itemName,
                },
          ),
      };
    },
  }),

  addFavorite: defineAction({
    description: "Saves an order-repository item as a favorite for a person: the logged-in adult themself, or one of their linked scouts (the admin may save for anyone). The item must be a current repository item (a catalog item name, or a badge's 'Name (Level badge)' name). Saving the same favorite twice keeps one copy. Requires the adult's current PIN (Settings page authorization).",
    request: z.object({
      ...tokenArg,
      subjectType: z.enum(["adult", "scout"]),
      subjectId: z.number().int().positive(),
      itemName: z.string().trim().min(1).max(200),
      pin: z.string().max(20),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      if (adult.isAdmin !== 1) {
        if (args.subjectType === "adult" && args.subjectId !== adult.id) {
          throw new Error("You can only save favorites for yourself and your own scouts.");
        }
        if (args.subjectType === "scout") {
          const ids = await linkedScoutIds(db, adult.id);
          if (!ids.includes(args.subjectId)) {
            throw new Error("You can only save favorites for yourself and your own scouts.");
          }
        }
      }
      const catalogRows = await db.select().from(schema.orderCatalog);
      const badgeRows = await db.select().from(schema.badges);
      const validNames = new Set([
        ...catalogRows.map((c) => c.name),
        ...badgeRows.map((b) => `${b.name} (${b.level} badge)`),
      ]);
      if (!validNames.has(args.itemName)) {
        throw new Error("That item isn't in the order repository anymore.");
      }
      const existing = await db.select().from(schema.favorites);
      const dupe = existing.some(
        (f) =>
          f.itemName === args.itemName &&
          (args.subjectType === "adult"
            ? f.subjectAdultId === args.subjectId
            : f.subjectScoutId === args.subjectId),
      );
      if (!dupe) {
        await db.insert(schema.favorites).values({
          subjectAdultId: args.subjectType === "adult" ? args.subjectId : null,
          subjectScoutId: args.subjectType === "scout" ? args.subjectId : null,
          itemName: args.itemName,
          createdByAdultId: adult.id,
        });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  removeFavorite: defineAction({
    description: "Removes one saved favorite. Only the favorites of the logged-in adult and their linked scouts can be removed (the admin may remove anyone's). Requires the adult's current PIN (Settings page authorization).",
    request: z.object({
      ...tokenArg,
      favoriteId: z.number().int().positive(),
      pin: z.string().max(20),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      const rows = await db
        .select()
        .from(schema.favorites)
        .where(eq(schema.favorites.id, args.favoriteId))
        .limit(1);
      const fav = rows[0];
      if (!fav) throw new Error("That favorite no longer exists.");
      if (adult.isAdmin !== 1) {
        const mine =
          fav.subjectAdultId === adult.id ||
          (fav.subjectScoutId != null &&
            (await linkedScoutIds(db, adult.id)).includes(fav.subjectScoutId));
        if (!mine) {
          throw new Error("You can only change favorites for yourself and your own scouts.");
        }
      }
      await db.delete(schema.favorites).where(eq(schema.favorites.id, args.favoriteId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  dismissBirthdayGiftPrompt: defineAction({
    description: "Dismisses the birthday gift prompt (favorite gift ideas / add-funds option) for one person for their upcoming birthday occurrence, so it does not come back for that occurrence. Next year's birthday is a new occurrence and may prompt again. A plain viewing preference — no PIN required.",
    request: z.object({
      ...tokenArg,
      personType: z.enum(["adult", "scout"]),
      personId: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult: viewer } = await requireAdult(ctx, args.token);
      let birthday = "";
      if (args.personType === "scout") {
        const rows = await db
          .select()
          .from(schema.scouts)
          .where(eq(schema.scouts.id, args.personId))
          .limit(1);
        birthday = rows[0]?.birthday ?? "";
      } else {
        const rows = await db
          .select()
          .from(schema.adults)
          .where(eq(schema.adults.id, args.personId))
          .limit(1);
        birthday = rows[0]?.birthday ?? "";
      }
      if (!birthday) return { ok: true };
      const occurrenceDate = nextBirthdayOccurrence(
        birthday,
        new Date().toISOString().slice(0, 10),
      );
      const existing = await db
        .select()
        .from(schema.birthdayPromptDismissals)
        .where(eq(schema.birthdayPromptDismissals.viewerAdultId, viewer.id));
      const already = existing.some(
        (d) =>
          d.occurrenceDate === occurrenceDate &&
          (args.personType === "scout"
            ? d.subjectScoutId === args.personId
            : d.subjectAdultId === args.personId),
      );
      if (!already) {
        await db.insert(schema.birthdayPromptDismissals).values({
          viewerAdultId: viewer.id,
          subjectAdultId: args.personType === "adult" ? args.personId : null,
          subjectScoutId: args.personType === "scout" ? args.personId : null,
          occurrenceDate,
        });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addAccountFunds: defineAction({
    description: "Records funds a member adds to another person's account as a gift — the birthday-gift flow's alternative to buying an item, and the option offered when the birthday person has no favorites. Like the site's other money records, this records the gift only; no payment is processed. The recipient's family (or the member themself) and the admins are notified.",
    request: z.object({
      ...tokenArg,
      subjectType: z.enum(["adult", "scout"]),
      subjectId: z.number().int().positive(),
      amountCents: z.number().int().min(1).max(1000000),
      note: z.string().max(300).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult: giver } = await requireAdult(ctx, args.token);
      assertCanAct(giver);
      const { allAdults, allScouts } = await nameMaps(db);
      let subjectName = "";
      if (args.subjectType === "scout") {
        const s = allScouts.find((x) => x.id === args.subjectId);
        if (!s) throw new Error("That scout wasn't found.");
        subjectName = s.name;
      } else {
        const a = allAdults.find((x) => x.id === args.subjectId);
        if (!a) throw new Error("That member wasn't found.");
        subjectName = a.name;
      }
      await db.insert(schema.accountFunds).values({
        subjectAdultId: args.subjectType === "adult" ? args.subjectId : null,
        subjectScoutId: args.subjectType === "scout" ? args.subjectId : null,
        amountCents: args.amountCents,
        note: args.note.trim(),
        givenByAdultId: giver.id,
      });
      const recipients: number[] = [];
      if (args.subjectType === "adult") {
        recipients.push(args.subjectId);
      } else {
        const links = await db
          .select()
          .from(schema.adultScouts)
          .where(eq(schema.adultScouts.scoutId, args.subjectId));
        for (const l of links) recipients.push(l.adultId);
      }
      for (const a of allAdults) if (a.isAdmin === 1) recipients.push(a.id);
      await notifyAdults(
        db,
        recipients,
        "calendar",
        `${giver.name} added $${(args.amountCents / 100).toFixed(2)} to ${subjectName}'s account.`,
        giver.id,
      );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getAccountFunds: defineAction({
    description: "Lists the account-funds gift records the viewer may see (admins see all; a member sees funds they gave, funds for themself, and funds for their linked scouts), plus — per scout the viewer may see — the round-up amounts members designated to that scout from their troop orders, so each person's Settings can show the funds specifically designated for them, apart from the general troop reserves.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      funds: z.array(
        z.object({
          id: z.number(),
          subjectType: z.string(),
          subjectId: z.number(),
          subjectName: z.string(),
          amountCents: z.number(),
          note: z.string(),
          giverName: z.string(),
          createdAt: z.string(),
        }),
      ),
      designatedRoundUps: z.array(z.object({ scoutId: z.number(), cents: z.number() })),
    }),
    handler: async (
      ctx,
      args,
    ): Promise<{
      funds: Array<{
        id: number;
        subjectType: string;
        subjectId: number;
        subjectName: string;
        amountCents: number;
        note: string;
        giverName: string;
        createdAt: string;
      }>;
      designatedRoundUps: Array<{ scoutId: number; cents: number }>;
    }> => {
      const { db, adult: viewer } = await requireAdult(ctx, args.token);
      const { allScouts, adultName, scoutName } = await nameMaps(db);
      const isAdmin = viewer.isAdmin === 1;
      const myScoutIds = await linkedScoutIds(db, viewer.id);
      const rows = await db.select().from(schema.accountFunds);
      const funds = rows
        .filter(
          (f) =>
            isAdmin ||
            f.givenByAdultId === viewer.id ||
            f.subjectAdultId === viewer.id ||
            (f.subjectScoutId != null && myScoutIds.includes(f.subjectScoutId)),
        )
        .map((f) => ({
          id: f.id,
          subjectType: f.subjectScoutId != null ? "scout" : "adult",
          subjectId: (f.subjectScoutId ?? f.subjectAdultId) as number,
          subjectName:
            f.subjectScoutId != null
              ? scoutName(f.subjectScoutId) || "Scout"
              : adultName(f.subjectAdultId) || "Member",
          amountCents: f.amountCents,
          note: f.note,
          giverName: adultName(f.givenByAdultId) || "A member",
          createdAt: f.createdAt.toISOString(),
        }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const visibleScoutIds = isAdmin ? allScouts.map((s) => s.id) : myScoutIds;
      const designated = new Map<number, number>();
      if (visibleScoutIds.length > 0) {
        const [items, catalogRows, badgeRows, adultRows, allocRows] = await Promise.all([
          db.select().from(schema.orderItems),
          db.select().from(schema.orderCatalog),
          db.select().from(schema.badges),
          db.select().from(schema.adults),
          db.select().from(schema.roundUpAllocations),
        ]);
        const scoutNameById = (id: number | null) => scoutName(id);
        for (const a of adultRows) {
          const mine = items.filter((i) => i.requestedByAdultId === a.id);
          if (mine.length === 0) continue;
          const lines: PricedLine[] = mine.map((i) => {
            const price = priceForItemName(catalogRows, badgeRows, i.itemName);
            return {
              priceCents: price,
              lineTotalCents: price != null ? price * parseQuantity(i.quantity) : null,
            };
          });
          const summary = summarizeRoundUp(a, lines, mine.length);
          if (summary.roundUpCents <= 0) continue;
          const parts = splitRoundUpCents(
            summary.roundUpCents,
            effectiveAllocations(a, allocRows),
            scoutNameById,
          );
          for (const part of parts) {
            if (part.scoutId != null && visibleScoutIds.includes(part.scoutId)) {
              designated.set(part.scoutId, (designated.get(part.scoutId) ?? 0) + part.cents);
            }
          }
        }
      }
      return {
        funds,
        designatedRoundUps: [...designated.entries()].map(([scoutId, cents]) => ({
          scoutId,
          cents,
        })),
      };
    },
  }),

  getMyHolidayPreferences: defineAction({
    description: "Returns the site's holiday list plus the logged-in adult's own optional holiday designations (which listed holidays they observe / do not observe) and religious affiliation. This information is entirely optional and for information purposes only — it helps the troop keep an inclusive environment for all scouts — and only admins can see it, like the other private profile details.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      holidays: z.array(z.object({ key: z.string(), name: z.string() })),
      religiousAffiliation: z.string(),
      observances: z.array(z.object({ holidayKey: z.string(), observes: z.boolean() })),
    }),
    handler: async (
      ctx,
      args,
    ): Promise<{
      holidays: Array<{ key: string; name: string }>;
      religiousAffiliation: string;
      observances: Array<{ holidayKey: string; observes: boolean }>;
    }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      const rows = await db
        .select()
        .from(schema.holidayObservances)
        .where(eq(schema.holidayObservances.adultId, adult.id));
      return {
        holidays: HOLIDAY_DEFS.map((h) => ({ key: h.key, name: h.name })),
        religiousAffiliation: adult.religiousAffiliation,
        observances: rows.map((o) => ({
          holidayKey: o.holidayKey,
          observes: o.observes === 1,
        })),
      };
    },
  }),

  setHolidayPreferences: defineAction({
    description: "Saves the logged-in adult's optional holiday designations and religious affiliation, replacing their previous designations (a holiday left out of the list goes back to 'no designation'). Entirely optional, informational only, admin-visible only. Requires the adult's current PIN (Settings page authorization).",
    request: z.object({
      ...tokenArg,
      religiousAffiliation: z.string().max(200).default(""),
      observances: z
        .array(
          z.object({
            holidayKey: z.string().max(60),
            observes: z.boolean(),
          }),
        )
        .max(40)
        .default([]),
      pin: z.string().max(20),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      const validKeys = new Set(HOLIDAY_DEFS.map((h) => h.key));
      const seen = new Set<string>();
      const designations = args.observances.filter((o) => {
        if (!validKeys.has(o.holidayKey) || seen.has(o.holidayKey)) return false;
        seen.add(o.holidayKey);
        return true;
      });
      await db
        .update(schema.adults)
        .set({ religiousAffiliation: args.religiousAffiliation.trim() })
        .where(eq(schema.adults.id, adult.id));
      await db
        .delete(schema.holidayObservances)
        .where(eq(schema.holidayObservances.adultId, adult.id));
      for (const o of designations) {
        await db.insert(schema.holidayObservances).values({
          adultId: adult.id,
          holidayKey: o.holidayKey,
          observes: o.observes ? 1 : 0,
        });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getOrderCatalog: defineAction({
    description: "Returns the troop order repository: the admin-managed catalog items (the required uniform pieces plus the Essentials-guide clothing/uniform items, each with its program level, product code, and size options) plus every badge from the badge catalog, so adults can filter by level, search by name or product code, and add items to the order quickly. Also returns the viewer's own name (meName) and recorded clothing sizes (meSizes) so the 'who is this for' picker can offer the adult themself for adult apparel and items and auto-fill their size, plus the scout list for that picker with recorded sizes for the same auto-fill (names and levels only in the picker itself — clothing sizes are never shown there, and a scout's recorded sizes are only included for her own linked adults and the admin; anyone else ordering for her gets no sizes and no auto-fill). Items with no shop link on record (the item's shop_url, or a link in a badge's notes) are hidden from non-admin members until the admin adds a link; admins receive every item with hasShopLink flagging the linkless ones. Also returns meId and myScouts (the viewer's own linked scouts, id + name) so the order page can offer per-person favorite saving.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      meId: z.number(),
      meName: z.string(),
      myScouts: z.array(z.object({ id: z.number(), name: z.string() })),
      meSizes: z.object({
        shirtSize: z.string(),
        bottomsSize: z.string(),
        shoeSize: z.string(),
      }),
      catalog: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          category: z.string(),
          notes: z.string(),
          priceCents: z.number().nullable(),
          isClothing: z.boolean(),
          sizes: z.array(z.string()),
          level: z.string(),
          productCode: z.string(),
          levelSpecific: z.boolean(),
          shopUrl: z.string(),
          hasShopLink: z.boolean(),
        }),
      ),
      badges: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          level: z.string(),
          notes: z.string(),
          shopUrl: z.string(),
          hasShopLink: z.boolean(),
        }),
      ),
      scouts: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          level: z.string(),
          shirtSize: z.string(),
          bottomsSize: z.string(),
          shoeSize: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const catalog = await db
        .select()
        .from(schema.orderCatalog)
        .orderBy(asc(schema.orderCatalog.category), asc(schema.orderCatalog.name));
      const badgeRows = await db
        .select()
        .from(schema.badges)
        .orderBy(asc(schema.badges.level), asc(schema.badges.name));
      const scoutRows = await db
        .select()
        .from(schema.scouts)
        .orderBy(asc(schema.scouts.name));
      const myScoutIds = new Set(await linkedScoutIds(db, adult.id));
      // Items with no shop link on record are hidden from members until
      // the admin adds a link (Kayla, 2026-11-30); admins see every item,
      // with hasShopLink flagging the ones still missing a link.
      const isAdmin = adult.isAdmin === 1;
      const catalogOut = catalog
        .map((c) => {
          const shopUrl = c.shopUrl || extractShopUrl(c.notes);
          return {
            id: c.id,
            name: c.name,
            category: c.category,
            notes: c.notes,
            priceCents: c.priceCents,
            isClothing: c.isClothing === 1,
            sizes: c.sizes
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
            level: c.level,
            productCode: c.productCode,
            levelSpecific: c.levelSpecific === 1,
            shopUrl,
            hasShopLink: shopUrl !== "",
          };
        })
        .filter((c) => isAdmin || c.hasShopLink);
      // Badges are no longer orderable from the repository (Kayla,
      // 2026-11-30): they live in the "how to earn" areas, and enter
      // orders only when the admin assigns one to a specific scout. So
      // the badge list goes to admins only (for the assign-a-badge
      // picker); members never see badges as order items.
      const badgesOut = isAdmin
        ? badgeRows.map((b) => {
            const shopUrl = extractShopUrl(b.notes);
            return {
              id: b.id,
              name: b.name,
              level: b.level,
              notes: b.notes,
              shopUrl,
              hasShopLink: shopUrl !== "",
            };
          })
        : [];
      return {
        meId: adult.id,
        meName: adult.name,
        myScouts: scoutRows
          .filter((s) => myScoutIds.has(s.id))
          .map((s) => ({ id: s.id, name: s.name })),
        meSizes: {
          shirtSize: adult.shirtSize,
          bottomsSize: adult.bottomsSize,
          shoeSize: adult.shoeSize,
        },
        catalog: catalogOut,
        badges: badgesOut,
        // Privacy (Kayla, 2026-11-30): a scout's recorded sizes are only
        // sent to her own linked adult(s) — and to the admin, for
        // verification. Anyone else ordering for that scout sees her name
        // and level in the picker but no sizes, and gets no auto-fill.
        scouts: scoutRows.map((s) => {
          const sizesVisible =
            adult.isAdmin === 1 || myScoutIds.has(s.id);
          return {
            id: s.id,
            name: s.name,
            level: s.level,
            shirtSize: sizesVisible ? s.shirtSize : "",
            bottomsSize: sizesVisible ? s.bottomsSize : "",
            shoeSize: sizesVisible ? s.shoeSize : "",
          };
        }),
      };
    },
  }),

  adminUpsertCatalogItem: defineAction({
    description: "Admin only: adds an item to the order repository or updates one (name, category, price in dollars, notes, clothing sizes, program level, product code, shop link, and whether a scout level must be picked when ordering it). An item with no shop link stays hidden from members until a link is added.",
    request: z.object({
      ...tokenArg,
      itemId: z.number().int().positive().nullable().default(null),
      name: z.string().trim().min(1).max(200),
      category: z.string().max(120).default(""),
      notes: z.string().max(1000).default(""),
      priceCents: z.number().int().min(0).max(100000000).nullable().default(null),
      isClothing: z.boolean().default(false),
      sizes: z.string().max(600).default(""),
      level: z.string().max(40).default(""),
      productCode: z.string().max(200).default(""),
      levelSpecific: z.boolean().default(false),
      shopUrl: z.string().trim().max(500).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "order");
      if (args.shopUrl !== "" && !/^https?:\/\//i.test(args.shopUrl)) {
        throw new Error("The shop link should be a full web address starting with https://");
      }
      if (args.itemId != null) {
        await db
          .update(schema.orderCatalog)
          .set({
            name: args.name,
            category: args.category,
            notes: args.notes,
            priceCents: args.priceCents,
            isClothing: args.isClothing ? 1 : 0,
            sizes: args.isClothing ? args.sizes : "",
            level: args.level,
            productCode: args.productCode,
            levelSpecific: args.levelSpecific ? 1 : 0,
            shopUrl: args.shopUrl,
          })
          .where(eq(schema.orderCatalog.id, args.itemId));
        ctx.invalidateQueries();
        return { id: args.itemId };
      }
      const result = await db
        .insert(schema.orderCatalog)
        .values({
          name: args.name,
          category: args.category,
          notes: args.notes,
          priceCents: args.priceCents,
          isClothing: args.isClothing ? 1 : 0,
          sizes: args.isClothing ? args.sizes : "",
          level: args.level,
          productCode: args.productCode,
          levelSpecific: args.levelSpecific ? 1 : 0,
          shopUrl: args.shopUrl,
        })
        .returning({ id: schema.orderCatalog.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not save that catalog item.");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  adminDeleteCatalogItem: defineAction({
    description: "Admin only: removes an item from the order repository.",
    request: z.object({ ...tokenArg, itemId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "order");
      await db.delete(schema.orderCatalog).where(eq(schema.orderCatalog.id, args.itemId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
  getActivityIdeas: defineAction({
    description: "Admin only: the admin's collected activity ideas for the troop (title, notes, optional link), newest first.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      ideas: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          notes: z.string(),
          link: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "troop");
      const rows = await db
        .select()
        .from(schema.activityIdeas)
        .orderBy(desc(schema.activityIdeas.createdAt), desc(schema.activityIdeas.id));
      return {
        ideas: rows.map((i) => ({
          id: i.id,
          title: i.title,
          notes: i.notes,
          link: i.link,
          createdAt: i.createdAt.toISOString(),
        })),
      };
    },
  }),

  addActivityIdea: defineAction({
    description: "Admin only: saves an activity idea to the admin's Activities Ideas collection.",
    request: z.object({
      ...tokenArg,
      title: z.string().trim().min(1).max(200),
      notes: z.string().max(2000).default(""),
      link: z.string().max(500).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "troop");
      const result = await db
        .insert(schema.activityIdeas)
        .values({
          title: args.title,
          notes: args.notes,
          link: args.link,
          createdByAdultId: adult.id,
        })
        .returning({ id: schema.activityIdeas.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not save that idea.");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  setPhotoOptIn: defineAction({
    description: "Saves the logged-in adult's photo opt-in choice: whether photos of them and their linked scout(s) may be used within the troop website and the troop group chat. Defaults to not opted in until the adult chooses. The admin sees each family's status in Admin → People and the report. Requires the adult's current PIN (Settings/setup authorization); nothing saves without it.",
    request: z.object({ ...tokenArg, optedIn: z.boolean(), pin: z.string().max(20) }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      await requireCurrentPin(adult, args.pin);
      await db
        .update(schema.adults)
        .set({
          photoOptIn: args.optedIn ? 1 : 0,
          setupAnswered: addKey(adult.setupAnswered, "photo"),
        })
        .where(eq(schema.adults.id, adult.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getAdminReport: defineAction({
    description: "Admin only: the troop report dashboard. Per member (adult/family): amount due and fee counts, open/done tasks (theirs, their role's, and their scouts'), troop order item counts by status, order subtotal, donated amount (their round-up contribution toward the troop reserve on the current order — the only donations the site tracks), whether allergies/dietary/accommodation/schedule details are indicated, event opt-in counts, positions held, and photo opt-in status. Per scout: level, amount due, tasks, needs indicated, opt-ins, photo coverage, and real attendance (events attended out of the shared events held so far, from the admin's attendance records). Plus troop totals: scouts per level, total amount due, order statuses, reserve total, positions filled/open, opt-in totals, and attendance totals. Plus account standings: the total funds added to members' accounts, and per person the funds designated specifically for them (account gifts plus, for scouts, designated round-ups) against their own fees due and paid.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      levels: z.array(z.object({ level: z.string(), scoutCount: z.number() })),
      totals: z.object({
        adultCount: z.number(),
        scoutCount: z.number(),
        amountDueCents: z.number(),
        feesPaidCents: z.number(),
        orderRequested: z.number(),
        orderOrdered: z.number(),
        orderReceived: z.number(),
        reserveCents: z.number(),
        reserveGeneralCents: z.number(),
        reserveDesignated: z.array(z.object({ scoutName: z.string(), cents: z.number() })),
        positionsTotal: z.number(),
        positionsFilled: z.number(),
        openSpots: z.number(),
        optionalEvents: z.number(),
        totalOptIns: z.number(),
        photoOptedInFamilies: z.number(),
        attendanceEvents: z.number(),
        attendancePresent: z.number(),
      }),
      members: z.array(
        z.object({
          adultId: z.number(),
          name: z.string(),
          role: z.string(),
          isAdmin: z.boolean(),
          photoOptIn: z.boolean(),
          scoutNames: z.array(z.string()),
          amountDueCents: z.number(),
          unpaidFeeCount: z.number(),
          paidFeeCount: z.number(),
          tasksOpen: z.number(),
          tasksDone: z.number(),
          orderRequested: z.number(),
          orderOrdered: z.number(),
          orderReceived: z.number(),
          orderSubtotalCents: z.number(),
          donatedCents: z.number(),
          donatedDesignation: z.string(),
          donatedAllocations: z.array(allocationPart),
          roundUpMode: z.string(),
          allergiesIndicated: z.boolean(),
          dietaryIndicated: z.boolean(),
          accommodationsIndicated: z.boolean(),
          workScheduleIndicated: z.boolean(),
          extracurricularIndicated: z.boolean(),
          eventOptIns: z.number(),
          positionsHeld: z.array(z.string()),
        }),
      ),
      scouts: z.array(
        z.object({
          scoutId: z.number(),
          name: z.string(),
          level: z.string(),
          adultIds: z.array(z.number()),
          adultNames: z.array(z.string()),
          amountDueCents: z.number(),
          unpaidFeeCount: z.number(),
          tasksOpen: z.number(),
          tasksDone: z.number(),
          allergiesIndicated: z.boolean(),
          dietaryIndicated: z.boolean(),
          accommodationsIndicated: z.boolean(),
          extracurricularIndicated: z.boolean(),
          eventOptIns: z.number(),
          photoOptIn: z.boolean(),
          eventsAttended: z.number(),
          eventsHeld: z.number(),
        }),
      ),
      // Account standings: for the whole troop (totalAccountFundsCents)
      // and per person — the funds designated specifically for them
      // (gifts added to their account, plus for scouts the round-ups
      // members designated to them), set against their own fees due and
      // paid. General troop-reserve money is not part of anyone's
      // standing; it stays in the totals above.
      standings: z.object({
        totalAccountFundsCents: z.number(),
        people: z.array(
          z.object({
            personType: z.string(),
            personId: z.number(),
            name: z.string(),
            detail: z.string(),
            adultIds: z.array(z.number()),
            accountFundsCents: z.number(),
            designatedRoundUpCents: z.number(),
            availableCents: z.number(),
            amountDueCents: z.number(),
            feesPaidCents: z.number(),
          }),
        ),
      }),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "report");
      const { allAdults, allScouts } = await nameMaps(db);
      const links = await db.select().from(schema.adultScouts);
      const allFees = await db.select().from(schema.fees);
      const allTasks = await db.select().from(schema.tasks);
      const orderRows = await db.select().from(schema.orderItems);
      const catalogRows = await db.select().from(schema.orderCatalog);
      const badgeRows = await db.select().from(schema.badges);
      const positionRows = await db.select().from(schema.positions);
      const optinRows = await db.select().from(schema.eventOptins);
      const calendarRows = await db.select().from(schema.calendarItems);
      const attendanceRows = await db.select().from(schema.attendance);
      const allocationRows = await db.select().from(schema.roundUpAllocations);
      const fundRows = await db.select().from(schema.accountFunds);
      const scoutNameById = (id: number | null) =>
        id != null ? (allScouts.find((s) => s.id === id)?.name ?? "") : "";
      // Events "held" = shared events dated today or earlier; attendance is
      // counted against those.
      const todayStr = new Date().toISOString().slice(0, 10);
      const heldEventIds = new Set(
        calendarRows
          .filter((i) => i.shared === 1 && i.eventDate !== "" && i.eventDate <= todayStr)
          .map((i) => i.id),
      );
      const priceFor = (itemName: string): number | null => {
        const cat = catalogRows.find((c) => c.name === itemName);
        if (cat) return cat.priceCents;
        const m = /^(.+) \((?:Daisy|Brownie|Junior|Cadette|Senior|Ambassador) badge\)$/.exec(itemName);
        const badge = m
          ? badgeRows.find((b) => b.name === m[1])
          : badgeRows.find((b) => b.name === itemName);
        return badge ? parseBadgePriceCents(badge.notes) : null;
      };
      const priced = orderRows.map((i) => {
        const priceCents = priceFor(i.itemName);
        return {
          row: i,
          priceCents,
          lineTotalCents: priceCents != null ? priceCents * parseQuantity(i.quantity) : null,
        };
      });
      const linkedScoutsOf = (adultId: number) =>
        links.filter((l) => l.adultId === adultId).map((l) => l.scoutId);
      const indicated = (s: string) => s.trim() !== "";
      const members = allAdults
        // The hidden test account isn't a troop member — no report row.
        .filter((a) => a.isTestAccount !== 1)
        .slice()
        .sort((x, y) => x.name.localeCompare(y.name))
        .map((a) => {
          const myScoutIds = linkedScoutsOf(a.id);
          const familyFees = allFees.filter(
            (f) => f.adultId === a.id || (f.scoutId != null && myScoutIds.includes(f.scoutId)),
          );
          const familyTasks = allTasks.filter(
            (t) =>
              (t.assigneeType === "adult" && t.adultId === a.id) ||
              (t.assigneeType === "role" && sameRole(a.role, t.assigneeRole)) ||
              (t.assigneeType === "scout" && t.scoutId != null && myScoutIds.includes(t.scoutId)),
          );
          const myItems = priced.filter((p) => p.row.requestedByAdultId === a.id);
          const summary = summarizeRoundUp(a, myItems, myItems.length);
          const split = splitRoundUpCents(
            summary.roundUpCents,
            effectiveAllocations(a, allocationRows),
            scoutNameById,
          );
          return {
            adultId: a.id,
            name: a.name,
            role: a.role,
            isAdmin: a.isAdmin === 1,
            photoOptIn: a.photoOptIn === 1,
            scoutNames: myScoutIds
              .map((id) => allScouts.find((s) => s.id === id)?.name ?? "")
              .filter(Boolean),
            amountDueCents: familyFees
              .filter((f) => f.status !== "paid")
              .reduce((n, f) => n + f.amountCents, 0),
            unpaidFeeCount: familyFees.filter((f) => f.status !== "paid").length,
            paidFeeCount: familyFees.filter((f) => f.status === "paid").length,
            tasksOpen: familyTasks.filter((t) => t.status !== "done").length,
            tasksDone: familyTasks.filter((t) => t.status === "done").length,
            orderRequested: myItems.filter((p) => p.row.status === "requested").length,
            orderOrdered: myItems.filter((p) => p.row.status === "ordered").length,
            orderReceived: myItems.filter((p) => p.row.status === "received").length,
            orderSubtotalCents: summary.subtotalCents,
            donatedCents: summary.roundUpCents,
            donatedDesignation:
              summary.roundUpCents > 0 ? designationLabel(split) : "",
            donatedAllocations: split,
            roundUpMode: a.roundUpMode,
            allergiesIndicated: indicated(a.allergies),
            dietaryIndicated: indicated(a.dietaryRestrictions),
            accommodationsIndicated: indicated(a.accommodations),
            workScheduleIndicated: indicated(a.workSchedule),
            extracurricularIndicated: indicated(a.extracurricularSchedule),
            eventOptIns: optinRows.filter(
              (o) => o.adultId === a.id || (o.scoutId != null && myScoutIds.includes(o.scoutId)),
            ).length,
            positionsHeld: a.role
              .split(",")
              .map((r) => r.trim())
              .filter(Boolean),
          };
        });
      const scouts = allScouts
        .slice()
        .sort((x, y) => x.name.localeCompare(y.name))
        .map((s) => {
          const adultIds = links.filter((l) => l.scoutId === s.id).map((l) => l.adultId);
          const scoutFees = allFees.filter((f) => f.scoutId === s.id);
          const scoutTasks = allTasks.filter(
            (t) => t.assigneeType === "scout" && t.scoutId === s.id,
          );
          const linkedAdults = allAdults.filter((a) => adultIds.includes(a.id));
          return {
            scoutId: s.id,
            name: s.name,
            level: s.level,
            adultIds,
            adultNames: linkedAdults.map((a) => a.name),
            amountDueCents: scoutFees
              .filter((f) => f.status !== "paid")
              .reduce((n, f) => n + f.amountCents, 0),
            unpaidFeeCount: scoutFees.filter((f) => f.status !== "paid").length,
            tasksOpen: scoutTasks.filter((t) => t.status !== "done").length,
            tasksDone: scoutTasks.filter((t) => t.status === "done").length,
            allergiesIndicated: indicated(s.allergies),
            dietaryIndicated: indicated(s.dietaryRestrictions),
            accommodationsIndicated: indicated(s.accommodations),
            extracurricularIndicated: indicated(s.extracurricularSchedule),
            eventOptIns: optinRows.filter((o) => o.scoutId === s.id).length,
            // A scout's photos are covered only when every linked adult has
            // opted in — one adult's opt-in covers their own linked scouts,
            // so anything short of all of them is reported as not covered.
            photoOptIn:
              linkedAdults.length > 0 && linkedAdults.every((a) => a.photoOptIn === 1),
            eventsAttended: attendanceRows.filter(
              (r) => r.scoutId === s.id && r.present === 1 && heldEventIds.has(r.calendarItemId),
            ).length,
            eventsHeld: heldEventIds.size,
          };
        });
      const LEVEL_ORDER = ["Daisy", "Brownie", "Junior", "Cadette", "Senior", "Ambassador"];
      const levels = LEVEL_ORDER.map((level) => ({
        level,
        scoutCount: allScouts.filter((s) => s.level === level).length,
      })).filter((l) => l.scoutCount > 0);
      const positionStats = positionRows.map((p) => {
        const holders = allAdults.filter((a) => sameRole(a.role, p.name)).length;
        return { filled: holders > 0, openSpots: Math.max(0, p.capacity - holders) };
      });
      return {
        levels,
        totals: {
          adultCount: allAdults.length,
          scoutCount: allScouts.length,
          amountDueCents: allFees
            .filter((f) => f.status !== "paid")
            .reduce((n, f) => n + f.amountCents, 0),
          feesPaidCents: allFees
            .filter((f) => f.status === "paid")
            .reduce((n, f) => n + f.amountCents, 0),
          orderRequested: orderRows.filter((i) => i.status === "requested").length,
          orderOrdered: orderRows.filter((i) => i.status === "ordered").length,
          orderReceived: orderRows.filter((i) => i.status === "received").length,
          reserveCents: members.reduce((n, m) => n + m.donatedCents, 0),
          reserveGeneralCents: members.reduce(
            (n, m) =>
              n +
              m.donatedAllocations
                .filter((p) => p.scoutId == null)
                .reduce((x, p) => x + p.cents, 0),
            0,
          ),
          reserveDesignated: allScouts
            .map((s) => ({
              scoutName: s.name,
              cents: members.reduce(
                (n, m) =>
                  n +
                  m.donatedAllocations
                    .filter((p) => p.scoutId === s.id)
                    .reduce((x, p) => x + p.cents, 0),
                0,
              ),
            }))
            .filter((d) => d.cents > 0),
          positionsTotal: positionRows.length,
          positionsFilled: positionStats.filter((p) => p.filled).length,
          openSpots: positionStats.reduce((n, p) => n + p.openSpots, 0),
          optionalEvents: calendarRows.filter((i) => i.shared === 1 && i.mandatory !== 1).length,
          totalOptIns: optinRows.length,
          photoOptedInFamilies: allAdults.filter((a) => a.photoOptIn === 1).length,
          attendanceEvents: heldEventIds.size,
          attendancePresent: attendanceRows.filter(
            (r) => r.present === 1 && heldEventIds.has(r.calendarItemId),
          ).length,
        },
        members,
        scouts,
        standings: {
          totalAccountFundsCents: fundRows.reduce((n, f) => n + f.amountCents, 0),
          people: [
            ...allScouts
              .slice()
              .sort((x, y) => x.name.localeCompare(y.name))
              .map((s) => {
                const gifts = fundRows
                  .filter((f) => f.subjectScoutId === s.id)
                  .reduce((n, f) => n + f.amountCents, 0);
                const designated = members.reduce(
                  (n, m) =>
                    n +
                    m.donatedAllocations
                      .filter((p) => p.scoutId === s.id)
                      .reduce((x, p) => x + p.cents, 0),
                  0,
                );
                const scoutFees = allFees.filter((f) => f.scoutId === s.id);
                return {
                  personType: "scout",
                  personId: s.id,
                  name: s.name,
                  detail: `Scout · ${s.level}`,
                  adultIds: links.filter((l) => l.scoutId === s.id).map((l) => l.adultId),
                  accountFundsCents: gifts,
                  designatedRoundUpCents: designated,
                  availableCents: gifts + designated,
                  amountDueCents: scoutFees
                    .filter((f) => f.status !== "paid")
                    .reduce((n, f) => n + f.amountCents, 0),
                  feesPaidCents: scoutFees
                    .filter((f) => f.status === "paid")
                    .reduce((n, f) => n + f.amountCents, 0),
                };
              }),
            ...allAdults
              .slice()
              .sort((x, y) => x.name.localeCompare(y.name))
              .map((a) => {
                const gifts = fundRows
                  .filter((f) => f.subjectAdultId === a.id)
                  .reduce((n, f) => n + f.amountCents, 0);
                const ownFees = allFees.filter((f) => f.adultId === a.id);
                return {
                  personType: "adult",
                  personId: a.id,
                  name: a.name,
                  detail: "Member",
                  adultIds: [a.id],
                  accountFundsCents: gifts,
                  designatedRoundUpCents: 0,
                  availableCents: gifts,
                  amountDueCents: ownFees
                    .filter((f) => f.status !== "paid")
                    .reduce((n, f) => n + f.amountCents, 0),
                  feesPaidCents: ownFees
                    .filter((f) => f.status === "paid")
                    .reduce((n, f) => n + f.amountCents, 0),
                };
              }),
          ],
        },
      };
    },
  }),

  getVisibilityGrants: defineAction({
    description: "Admin only: returns which roles the admin has granted access to each personal detail type (phone, email, address, birthdays, health/schedule details). Personal details are admin-only unless a member opted in to sharing or their viewer's role is granted here.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      grants: z.array(z.object({ detail: z.string(), roles: z.array(z.string()) })),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const grants = await loadVisibilityGrants(db);
      return {
        grants: VISIBILITY_DETAILS.map((detail) => ({ detail, roles: grants[detail] })),
      };
    },
  }),

  adminSetDetailVisibility: defineAction({
    description: "Admin only: sets which roles (besides the admin) may see a personal detail type — phone, email, address, birthdays, or health/schedule details. An empty role list returns the detail to admin-only (plus each member's own sharing opt-in).",
    request: z.object({
      ...tokenArg,
      detail: z.enum(VISIBILITY_DETAILS),
      roles: z.array(z.string().trim().min(1).max(120)).max(30),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const value = [...new Set(args.roles)].join(",");
      await db
        .insert(schema.settings)
        .values({ key: `vis_roles_${args.detail}`, value })
        .onConflictDoUpdate({
          target: schema.settings.key,
          set: { value },
        });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getRolePositions: defineAction({
    description: "Lists the troop's volunteer positions with their descriptions, how many adults each can hold (its capacity, set by the admin), who currently holds each one, and the logged-in adult's own state for each: already holding it, sign-up pending, or able to sign up. A position is open for sign-up only while its holders are below its capacity.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      positions: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          description: z.string(),
          capacity: z.number(),
          assignees: z.array(z.object({ id: z.number(), name: z.string() })),
          spotsLeft: z.number(),
          myStatus: z.enum(["holder", "pending", "none"]),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      // Positions and who holds them are troop-wide — inactive members
      // don't see them.
      if (inactiveCutoff(adult)) return { positions: [] };
      const positionRows = await db
        .select()
        .from(schema.positions)
        .orderBy(asc(schema.positions.sortOrder), asc(schema.positions.id));
      const { allAdults } = await nameMaps(db);
      const myPending = await db
        .select()
        .from(schema.roleSignups)
        .where(eq(schema.roleSignups.adultId, adult.id));
      const pendingIds = new Set(
        myPending.filter((s) => s.status === "pending").map((s) => s.positionId),
      );
      return {
        positions: positionRows.map((p) => {
          const assignees = allAdults
            .filter((a) => sameRole(a.role, p.name))
            .map((a) => ({ id: a.id, name: a.name }));
          return {
            id: p.id,
            name: p.name,
            description: p.description,
            capacity: p.capacity,
            assignees,
            spotsLeft: Math.max(0, p.capacity - assignees.length),
            myStatus: (sameRole(adult.role, p.name)
              ? "holder"
              : pendingIds.has(p.id)
                ? "pending"
                : "none") as "holder" | "pending" | "none",
          };
        }),
      };
    },
  }),

  requestRoles: defineAction({
    description: "Signs the logged-in adult up for one or more open volunteer positions. Signing up does NOT change the adult's role or access: each sign-up is recorded as pending and creates a task on the admin's page asking her to make the role change, and she is notified. Positions that are full, already held by the adult, or already requested are skipped with a reason.",
    request: z.object({
      ...tokenArg,
      positionIds: z.array(z.number().int().positive()).min(1).max(20),
    }),
    response: z.object({ requested: z.number(), skipped: z.array(z.string()) }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const positionRows = await db.select().from(schema.positions);
      const { allAdults } = await nameMaps(db);
      const admins = await db
        .select()
        .from(schema.adults)
        .where(eq(schema.adults.isAdmin, 1))
        .orderBy(asc(schema.adults.id));
      const admin = admins[0];
      const mySignups = await db
        .select()
        .from(schema.roleSignups)
        .where(eq(schema.roleSignups.adultId, adult.id));
      const pendingIds = new Set(
        mySignups.filter((s) => s.status === "pending").map((s) => s.positionId),
      );
      let requested = 0;
      const skipped: string[] = [];
      for (const positionId of [...new Set(args.positionIds)]) {
        const position = positionRows.find((p) => p.id === positionId);
        if (!position) {
          skipped.push("One of the positions picked isn't on the list anymore.");
          continue;
        }
        if (sameRole(adult.role, position.name)) {
          skipped.push(`You already hold the ${position.name} position.`);
          continue;
        }
        if (pendingIds.has(position.id)) {
          skipped.push(`You've already signed up for ${position.name} — it's waiting on the admin.`);
          continue;
        }
        const holders = allAdults.filter((a) => sameRole(a.role, position.name)).length;
        if (holders >= position.capacity) {
          skipped.push(`${position.name} is full right now (${holders} of ${position.capacity}).`);
          continue;
        }
        const signupResult = await db
          .insert(schema.roleSignups)
          .values({ adultId: adult.id, positionId: position.id })
          .returning({ id: schema.roleSignups.id });
        const signup = signupResult[0];
        if (!signup) {
          skipped.push(`Couldn't record your sign-up for ${position.name} — try again.`);
          continue;
        }
        if (admin) {
          const taskResult = await db
            .insert(schema.tasks)
            .values({
              title: `Role sign-up: ${adult.name} — ${position.name}`,
              notes:
                `${adult.name} signed up for the ${position.name} position on the Roles tab. ` +
                "Signing up doesn't change their role or access. If you approve, open Admin → Roles and tap Approve on their sign-up (that adds the role to their profile), or add " +
                `“${position.name}” to their role yourself in Admin → People and mark this task done. ` +
                "If you don't approve it, tap Decline on the sign-up instead.",
              assigneeType: "adult",
              adultId: admin.id,
              scoutId: null,
              createdByAdultId: adult.id,
            })
            .returning({ id: schema.tasks.id });
          const task = taskResult[0];
          if (task) {
            await db
              .update(schema.roleSignups)
              .set({ taskId: task.id })
              .where(eq(schema.roleSignups.id, signup.id));
          }
          if (admin.id !== adult.id) {
            await notifyAdults(
              db,
              [admin.id],
              "task",
              `New role sign-up: ${adult.name} wants the ${position.name} position`,
            );
          }
        }
        requested++;
      }
      ctx.invalidateQueries();
      return { requested, skipped };
    },
  }),

  adminGetRoleSignups: defineAction({
    description: "Admin only: lists every role sign-up (pending first, then most recent), with the adult's name and the position name, so the admin can approve or decline each one.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      signups: z.array(
        z.object({
          id: z.number(),
          adultId: z.number(),
          adultName: z.string(),
          positionId: z.number(),
          positionName: z.string(),
          status: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "roles");
      const rows = await db
        .select()
        .from(schema.roleSignups)
        .orderBy(desc(schema.roleSignups.id));
      const positionRows = await db.select().from(schema.positions);
      const { allAdults } = await nameMaps(db);
      const aMap = new Map(allAdults.map((a) => [a.id, a.name]));
      const pMap = new Map(positionRows.map((p) => [p.id, p.name]));
      const sorted = rows.slice().sort((x, y) => {
        const xp = x.status === "pending" ? 0 : 1;
        const yp = y.status === "pending" ? 0 : 1;
        return xp - yp || y.id - x.id;
      });
      return {
        signups: sorted.map((s) => ({
          id: s.id,
          adultId: s.adultId,
          adultName: aMap.get(s.adultId) ?? "",
          positionId: s.positionId,
          positionName: pMap.get(s.positionId) ?? "",
          status: s.status,
          createdAt: s.createdAt.toISOString(),
        })),
      };
    },
  }),

  adminResolveRoleSignup: defineAction({
    description: "Admin only: approves or declines a pending role sign-up. Approving adds the position to the adult's role (this is the moment their role and access actually change) and completes the sign-up task on the admin's page; declining just completes the task. Either way the adult is notified.",
    request: z.object({
      ...tokenArg,
      signupId: z.number().int().positive(),
      approve: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "roles");
      const rows = await db
        .select()
        .from(schema.roleSignups)
        .where(eq(schema.roleSignups.id, args.signupId))
        .limit(1);
      const signup = rows[0];
      if (!signup) throw new Error("That sign-up isn't there anymore.");
      if (signup.status !== "pending") throw new Error("That sign-up was already decided.");
      const positionRows = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.id, signup.positionId))
        .limit(1);
      const position = positionRows[0];
      const positionName = position?.name ?? "the position";
      if (args.approve) {
        const targetRows = await db
          .select()
          .from(schema.adults)
          .where(eq(schema.adults.id, signup.adultId))
          .limit(1);
        const target = targetRows[0];
        if (target && position && !sameRole(target.role, position.name)) {
          const newRole = target.role.trim()
            ? `${target.role.trim()}, ${position.name}`
            : position.name;
          await db
            .update(schema.adults)
            .set({ role: newRole })
            .where(eq(schema.adults.id, target.id));
        }
      }
      await db
        .update(schema.roleSignups)
        .set({ status: args.approve ? "approved" : "declined", resolvedAt: new Date() })
        .where(eq(schema.roleSignups.id, signup.id));
      if (signup.taskId != null) {
        await db
          .update(schema.tasks)
          .set({ status: "done", completedAt: new Date() })
          .where(eq(schema.tasks.id, signup.taskId));
      }
      if (signup.adultId !== adult.id) {
        await notifyAdults(
          db,
          [signup.adultId],
          "role",
          args.approve
            ? `Your sign-up for the ${positionName} position was approved — the role is now on your profile.`
            : `Your sign-up for the ${positionName} position wasn't approved this time.`,
        );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminSetAdultRoles: defineAction({
    description:
      "Admin only: assigns an adult's roles from the troop positions list. The admin ticks positions (and chooses which of the adult's pre-existing typed-in, non-position roles to keep); the adult's role field is rewritten from the position names plus any kept custom roles. Role names that aren't real troop positions are rejected — roles can no longer be typed into existence. Assigning a position the adult has a pending sign-up for approves that sign-up and completes its admin task. The adult is notified when their roles change.",
    request: z.object({
      ...tokenArg,
      adultId: z.number().int().positive(),
      roleNames: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
      keepCustomRoles: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const targetRows = await db
        .select()
        .from(schema.adults)
        .where(eq(schema.adults.id, args.adultId))
        .limit(1);
      const target = targetRows[0];
      if (!target) throw new Error("That member no longer exists.");
      const positionRows = await db
        .select()
        .from(schema.positions)
        .orderBy(asc(schema.positions.sortOrder), asc(schema.positions.id));
      const positionByLower = new Map(positionRows.map((p) => [p.name.toLowerCase(), p]));
      const positionsError = (name: string) =>
        new Error(
          `Roles can only be assigned from the troop positions list — “${name}” isn't one of the troop positions.`,
        );
      // Every assigned name must be a real position.
      const wantedLowers = new Set<string>();
      for (const name of args.roleNames) {
        const key = name.toLowerCase();
        if (!positionByLower.has(key)) throw positionsError(name);
        wantedLowers.add(key);
      }
      // The adult's current role parts that are NOT positions are their
      // typed-in custom roles; the admin may keep or remove those, but can't
      // invent new ones through this action either.
      const currentParts = target.role
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      const customParts = currentParts.filter((p) => !positionByLower.has(p.toLowerCase()));
      const customLowers = new Set(customParts.map((p) => p.toLowerCase()));
      const keepLowers = new Set<string>();
      for (const name of args.keepCustomRoles) {
        const key = name.toLowerCase();
        if (!customLowers.has(key)) throw positionsError(name);
        keepLowers.add(key);
      }
      const selectedPositions = positionRows.filter((p) => wantedLowers.has(p.name.toLowerCase()));
      const keptCustom = customParts.filter((p) => keepLowers.has(p.toLowerCase()));
      const newRole = [...selectedPositions.map((p) => p.name), ...keptCustom].join(", ");
      const changed = newRole !== target.role;
      if (changed) {
        await db
          .update(schema.adults)
          .set({ role: newRole })
          .where(eq(schema.adults.id, target.id));
      }
      // Assigning a position the adult already asked for approves that
      // pending sign-up and completes the task it created on the admin page.
      for (const position of selectedPositions) {
        if (sameRole(target.role, position.name)) continue;
        const pending = await db
          .select()
          .from(schema.roleSignups)
          .where(eq(schema.roleSignups.adultId, target.id));
        for (const signup of pending) {
          if (signup.positionId !== position.id || signup.status !== "pending") continue;
          await db
            .update(schema.roleSignups)
            .set({ status: "approved", resolvedAt: new Date() })
            .where(eq(schema.roleSignups.id, signup.id));
          if (signup.taskId != null) {
            await db
              .update(schema.tasks)
              .set({ status: "done", completedAt: new Date() })
              .where(eq(schema.tasks.id, signup.taskId));
          }
        }
      }
      if (changed && target.id !== adult.id) {
        await notifyAdults(
          db,
          [target.id],
          "role",
          newRole
            ? `Your troop roles were updated by the admin. You now hold: ${newRole}.`
            : "Your troop roles were updated by the admin. You don't hold any positions right now.",
        );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminUpsertPosition: defineAction({
    description: "Admin only (Roles section): adds a new volunteer position or updates a position's name, description, and capacity (how many adults can hold it at once — 1 for single-person roles, more for shared ones). Optionally also sets the position's ACCESS LEVELS: adminSections — which Admin sections its holders may open and use — and detailAccess — which personal detail types its holders may see (phone, email, address, birthdays, health; each one separate, saved into the same per-detail role grants the People visibility screen edits). Leaving either out leaves that access unchanged; passing an empty list clears it.",
    request: z.object({
      ...tokenArg,
      positionId: z.number().int().positive().nullable(),
      name: z.string().trim().min(1).max(120),
      description: z.string().trim().max(1000).default(""),
      capacity: z.number().int().min(1).max(50),
      adminSections: z.array(z.string().trim().min(1).max(30)).max(11).optional(),
      detailAccess: z.array(z.string().trim().min(1).max(30)).max(5).optional(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "roles");
      const existing = await db.select().from(schema.positions);
      const dupe = existing.find(
        (p) => p.id !== args.positionId && p.name.trim().toLowerCase() === args.name.toLowerCase(),
      );
      if (dupe) throw new Error(`There's already a position called “${args.name}”.`);
      const sectionsValue =
        args.adminSections === undefined
          ? undefined
          : [
              ...new Set(
                args.adminSections.filter((key) =>
                  (ADMIN_SECTIONS as readonly string[]).includes(key),
                ),
              ),
            ].join(",");
      let positionId: number;
      if (args.positionId != null) {
        await db
          .update(schema.positions)
          .set({
            name: args.name,
            description: args.description,
            capacity: args.capacity,
            ...(sectionsValue !== undefined ? { adminSections: sectionsValue } : {}),
          })
          .where(eq(schema.positions.id, args.positionId));
        positionId = args.positionId;
      } else {
        const maxSort = existing.reduce((m, p) => Math.max(m, p.sortOrder), 0);
        const result = await db
          .insert(schema.positions)
          .values({
            name: args.name,
            description: args.description,
            capacity: args.capacity,
            adminSections: sectionsValue ?? "",
            sortOrder: maxSort + 1,
          })
          .returning({ id: schema.positions.id });
        const inserted = result[0];
        if (!inserted) throw new Error("Could not save that position.");
        positionId = inserted.id;
      }
      // Personal-detail access lives in the per-detail role grants (the
      // settings rows adminSetDetailVisibility edits), keyed by role
      // name — sync this position's name into or out of each detail's
      // grant list to match detailAccess, one detail at a time so phone,
      // email, address, birthdays, and health stay separate choices.
      if (args.detailAccess !== undefined) {
        const wanted = new Set(
          args.detailAccess.filter((d) =>
            (VISIBILITY_DETAILS as readonly string[]).includes(d),
          ),
        );
        const nameKey = args.name.trim().toLowerCase();
        for (const detail of VISIBILITY_DETAILS) {
          const rows = await db
            .select()
            .from(schema.settings)
            .where(eq(schema.settings.key, `vis_roles_${detail}`));
          const current = rows[0] ? parseKeyList(rows[0].value) : [];
          const has = current.some((r) => r.trim().toLowerCase() === nameKey);
          let next = current;
          if (wanted.has(detail) && !has) next = [...current, args.name];
          if (!wanted.has(detail) && has) {
            next = current.filter((r) => r.trim().toLowerCase() !== nameKey);
          }
          if (next !== current) {
            const value = next.join(",");
            await db
              .insert(schema.settings)
              .values({ key: `vis_roles_${detail}`, value })
              .onConflictDoUpdate({
                target: schema.settings.key,
                set: { value },
              });
          }
        }
      }
      ctx.invalidateQueries();
      return { id: positionId };
    },
  }),

  adminDeletePosition: defineAction({
    description: "Admin only: removes a volunteer position from the sign-up list. Pending sign-ups for it are cleared and their admin tasks are marked done. Adults who already hold the role keep it on their profile — removing it there is a separate edit in Admin → People.",
    request: z.object({ ...tokenArg, positionId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "roles");
      const signups = await db
        .select()
        .from(schema.roleSignups)
        .where(eq(schema.roleSignups.positionId, args.positionId));
      for (const s of signups) {
        if (s.status === "pending" && s.taskId != null) {
          await db
            .update(schema.tasks)
            .set({ status: "done", completedAt: new Date() })
            .where(eq(schema.tasks.id, s.taskId));
        }
      }
      await db.delete(schema.roleSignups).where(eq(schema.roleSignups.positionId, args.positionId));
      await db.delete(schema.positions).where(eq(schema.positions.id, args.positionId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminGetRoleAccess: defineAction({
    description: "Admin only (Roles section): every position's access levels — the personal detail types its holders may see (detailAccess: phone, email, address, birthdays, health, each separate, read from the same per-detail role grants the People visibility screen edits) and the Admin sections its holders may open (adminSections). Change them by saving the position with adminUpsertPosition.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      positions: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          adminSections: z.array(z.string()),
          detailAccess: z.array(z.string()),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "roles");
      const rows = await db
        .select()
        .from(schema.positions)
        .orderBy(asc(schema.positions.sortOrder), asc(schema.positions.id));
      const grants = await loadVisibilityGrants(db);
      return {
        positions: rows.map((p) => ({
          id: p.id,
          name: p.name,
          adminSections: parseKeyList(p.adminSections).filter((key) =>
            (ADMIN_SECTIONS as readonly string[]).includes(key),
          ),
          detailAccess: VISIBILITY_DETAILS.filter((detail) =>
            grants[detail].some(
              (g) => g.trim().toLowerCase() === p.name.trim().toLowerCase(),
            ),
          ),
        })),
      };
    },
  }),

  deleteActivityIdea: defineAction({
    description: "Admin only: removes an activity idea from the admin's collection.",
    request: z.object({ ...tokenArg, ideaId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "troop");
      await db.delete(schema.activityIdeas).where(eq(schema.activityIdeas.id, args.ideaId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveEventNote: defineAction({
    description: "Saves the meeting/event notes write-up for a calendar event (one note per event; saving again replaces it). The event's creator or the admin can write it. Notes live on the calendar event and are collected on the Resources page by type, newest event first.",
    request: z.object({
      ...tokenArg,
      itemId: z.number().int().positive(),
      noteType: z.enum(["meeting", "event"]),
      body: z.string().trim().min(1).max(5000),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.calendarItems)
        .where(eq(schema.calendarItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That calendar item no longer exists.");
      if (adult.isAdmin !== 1 && item.createdByAdultId !== adult.id) {
        throw new Error("Only the person who added this event, or the admin, can write its notes.");
      }
      const existing = await db
        .select()
        .from(schema.eventNotes)
        .where(eq(schema.eventNotes.calendarItemId, args.itemId))
        .limit(1);
      const note = existing[0];
      if (note) {
        await db
          .update(schema.eventNotes)
          .set({ noteType: args.noteType, body: args.body, updatedByAdultId: adult.id, updatedAt: new Date() })
          .where(eq(schema.eventNotes.id, note.id));
      } else {
        await db.insert(schema.eventNotes).values({
          calendarItemId: args.itemId,
          noteType: args.noteType,
          body: args.body,
          createdByAdultId: adult.id,
          updatedByAdultId: adult.id,
        });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteEventNote: defineAction({
    description: "Deletes the notes write-up for a calendar event. Only the event's creator or the admin.",
    request: z.object({ ...tokenArg, itemId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.calendarItems)
        .where(eq(schema.calendarItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That calendar item no longer exists.");
      if (adult.isAdmin !== 1 && item.createdByAdultId !== adult.id) {
        throw new Error("Only the person who added this event, or the admin, can delete its notes.");
      }
      await db
        .delete(schema.eventNotes)
        .where(eq(schema.eventNotes.calendarItemId, args.itemId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getEventNotes: defineAction({
    description: "Returns every meeting/event note written for a shared troop event, grouped for the Resources page: each entry carries the event's title and date, the note type ('meeting' or 'event'), the note text, and who last wrote it. Sorted by event date, newest first. Personal (unshared) items' notes are not included.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      notes: z.array(
        z.object({
          itemId: z.number(),
          eventTitle: z.string(),
          eventDate: z.string(),
          eventTime: z.string(),
          noteType: z.string(),
          body: z.string(),
          updatedByName: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      // Event notes are troop-wide — inactive members don't see them.
      if (inactiveCutoff(adult)) return { notes: [] };
      const { adultName } = await nameMaps(db);
      const items = await db.select().from(schema.calendarItems);
      const itemById = new Map(items.map((i) => [i.id, i]));
      const noteRows = await db.select().from(schema.eventNotes);
      return {
        notes: noteRows
          .filter((n) => itemById.get(n.calendarItemId)?.shared === 1)
          .map((n) => {
            const item = itemById.get(n.calendarItemId);
            return {
              itemId: n.calendarItemId,
              eventTitle: item?.title ?? "",
              eventDate: item?.eventDate ?? "",
              eventTime: item?.eventTime ?? "",
              noteType: n.noteType,
              body: n.body,
              updatedByName: adultName(n.updatedByAdultId ?? n.createdByAdultId),
              updatedAt: n.updatedAt.toISOString(),
            };
          })
          .sort((x, y) => y.eventDate.localeCompare(x.eventDate) || y.itemId - x.itemId),
      };
    },
  }),

  getEventAttendance: defineAction({
    description: "Admin only: the attendance sheet for one shared calendar event — every scout and every adult, each marked present, absent, or not recorded yet — so the admin can report who was at the event/meeting.",
    request: z.object({ ...tokenArg, itemId: z.number().int().positive() }),
    response: z.object({
      scouts: z.array(
        z.object({ id: z.number(), name: z.string(), level: z.string(), status: z.string() }),
      ),
      adults: z.array(
        z.object({ id: z.number(), name: z.string(), role: z.string(), status: z.string() }),
      ),
      presentCount: z.number(),
      markedCount: z.number(),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "report");
      const { allAdults, allScouts } = await nameMaps(db);
      const rows = await db
        .select()
        .from(schema.attendance)
        .where(eq(schema.attendance.calendarItemId, args.itemId));
      const statusFor = (match: (r: (typeof rows)[number]) => boolean): string => {
        const row = rows.find(match);
        if (!row) return "unmarked";
        return row.present === 1 ? "present" : "absent";
      };
      const scouts = allScouts
        .slice()
        .sort((x, y) => x.name.localeCompare(y.name))
        .map((s) => ({
          id: s.id,
          name: s.name,
          level: s.level,
          status: statusFor((r) => r.scoutId === s.id),
        }));
      const adults = allAdults
        .slice()
        .sort((x, y) => x.name.localeCompare(y.name))
        .map((a) => ({
          id: a.id,
          name: a.name,
          role: a.role,
          status: statusFor((r) => r.adultId === a.id),
        }));
      return {
        scouts,
        adults,
        presentCount: rows.filter((r) => r.present === 1).length,
        markedCount: rows.length,
      };
    },
  }),

  setEventAttendance: defineAction({
    description: "Admin only: saves the attendance sheet for one shared calendar event. Each entry marks one scout or one adult present or absent; entries not listed are left as they were. Saving replaces that person's earlier mark for the event.",
    request: z.object({
      ...tokenArg,
      itemId: z.number().int().positive(),
      entries: z
        .array(
          z.object({
            scoutId: z.number().int().positive().nullable().default(null),
            adultId: z.number().int().positive().nullable().default(null),
            present: z.boolean(),
          }),
        )
        .min(1)
        .max(200),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "report");
      const items = await db
        .select()
        .from(schema.calendarItems)
        .where(eq(schema.calendarItems.id, args.itemId))
        .limit(1);
      const item = items[0];
      if (!item) throw new Error("That calendar item no longer exists.");
      if (item.shared !== 1) {
        throw new Error("Attendance is only taken for events on the shared troop calendar.");
      }
      const existing = await db
        .select()
        .from(schema.attendance)
        .where(eq(schema.attendance.calendarItemId, args.itemId));
      for (const entry of args.entries) {
        if ((entry.scoutId == null) === (entry.adultId == null)) {
          throw new Error("Each attendance mark needs exactly one person — a scout or an adult.");
        }
        const match = existing.find((r) =>
          entry.scoutId != null ? r.scoutId === entry.scoutId : r.adultId === entry.adultId,
        );
        if (match) {
          await db
            .update(schema.attendance)
            .set({ present: entry.present ? 1 : 0, recordedByAdultId: adult.id })
            .where(eq(schema.attendance.id, match.id));
        } else {
          await db.insert(schema.attendance).values({
            calendarItemId: args.itemId,
            scoutId: entry.scoutId,
            adultId: entry.adultId,
            present: entry.present ? 1 : 0,
            recordedByAdultId: adult.id,
          });
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getScoutContacts: defineAction({
    description: "Returns emergency contacts, authorized pickup people, and the not-allowed-around-this-scout restrictions for the scouts the viewer may see: the admin sees every scout; anyone else sees only their linked scouts — restrictions are never visible to other families. Pass a scoutId to limit it to one scout. Pickup photo URLs are always empty while photos are on hold (no image features until the troop has a bank account set up).",
    request: z.object({ ...tokenArg, scoutId: z.number().int().positive().nullable().default(null) }),
    response: z.object({
      scouts: z.array(
        z.object({
          scoutId: z.number(),
          scoutName: z.string(),
          level: z.string(),
          emergencyContacts: z.array(
            z.object({
              id: z.number(),
              name: z.string(),
              relationship: z.string(),
              phone: z.string(),
              notes: z.string(),
            }),
          ),
          pickupPeople: z.array(
            z.object({
              id: z.number(),
              name: z.string(),
              relationship: z.string(),
              phone: z.string(),
              notes: z.string(),
              hasPhoto: z.boolean(),
              photoUrl: z.string(),
            }),
          ),
          restrictions: z.array(
            z.object({
              id: z.number(),
              name: z.string(),
              relationship: z.string(),
              notes: z.string(),
            }),
          ),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const { allScouts } = await nameMaps(db);
      const myIds = adult.isAdmin === 1 ? null : await linkedScoutIds(db, adult.id);
      const visible = allScouts
        .filter((s) => (args.scoutId == null || s.id === args.scoutId))
        .filter((s) => myIds == null || myIds.includes(s.id))
        .sort((x, y) => x.name.localeCompare(y.name));
      const contactRows = await db
        .select()
        .from(schema.emergencyContacts)
        .orderBy(asc(schema.emergencyContacts.id));
      const pickupRows = await db
        .select()
        .from(schema.pickupPeople)
        .orderBy(asc(schema.pickupPeople.id));
      const restrictionRows = await db
        .select()
        .from(schema.scoutRestrictions)
        .orderBy(asc(schema.scoutRestrictions.id));
      type ContactOut = {
        id: number;
        name: string;
        relationship: string;
        phone: string;
        notes: string;
      };
      type PickupOut = ContactOut & { hasPhoto: boolean; photoUrl: string };
      type RestrictionOut = {
        id: number;
        name: string;
        relationship: string;
        notes: string;
      };
      type ScoutContactsOut = {
        scoutId: number;
        scoutName: string;
        level: string;
        emergencyContacts: ContactOut[];
        pickupPeople: PickupOut[];
        restrictions: RestrictionOut[];
      };
      const scouts: ScoutContactsOut[] = [];
      for (const s of visible) {
        const pickupPeople: PickupOut[] = [];
        for (const p of pickupRows.filter((r) => r.scoutId === s.id)) {
          pickupPeople.push({
            id: p.id,
            name: p.name,
            relationship: p.relationship,
            phone: p.phone,
            notes: p.notes,
            hasPhoto: p.photoBlobKey !== "",
            // Pickup photos are on hold (Kayla, 2026-11-30): no images are
            // served until the troop has a bank account set up, so this is
            // always empty for now even if a photo was stored earlier.
            photoUrl: "",
          });
        }
        scouts.push({
          scoutId: s.id,
          scoutName: s.name,
          level: s.level,
          emergencyContacts: contactRows
            .filter((r) => r.scoutId === s.id)
            .map((r) => ({
              id: r.id,
              name: r.name,
              relationship: r.relationship,
              phone: r.phone,
              notes: r.notes,
            })),
          pickupPeople,
          restrictions: restrictionRows
            .filter((r) => r.scoutId === s.id)
            .map((r) => ({
              id: r.id,
              name: r.name,
              relationship: r.relationship,
              notes: r.notes,
            })),
        });
      }
      return { scouts };
    },
  }),

  saveScoutRestriction: defineAction({
    description: "Adds or updates an individual a scout's adult has identified as NOT allowed to be around that scout (name, relationship, note) — kept in the scout's Settings behind the PIN gate, visible only to the scout's linked adult(s) and the admin so it can be honored at pickup and events. Only the scout's linked adult(s) or the admin; a linked adult must authorize with their current PIN.",
    request: z.object({
      ...tokenArg,
      restrictionId: z.number().int().positive().nullable().default(null),
      scoutId: z.number().int().positive(),
      name: z.string().trim().min(1).max(120),
      relationship: z.string().trim().max(80).default(""),
      notes: z.string().trim().max(500).default(""),
      pin: z.string().max(20).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      if (adult.isAdmin !== 1) {
        await requireCurrentPin(adult, args.pin);
        const ids = await linkedScoutIds(db, adult.id);
        if (!ids.includes(args.scoutId)) {
          throw new Error("You can only manage safety information for your own scout.");
        }
      }
      if (args.restrictionId != null) {
        const rows = await db
          .select()
          .from(schema.scoutRestrictions)
          .where(eq(schema.scoutRestrictions.id, args.restrictionId))
          .limit(1);
        const existing = rows[0];
        if (!existing || existing.scoutId !== args.scoutId) {
          throw new Error("That entry no longer exists.");
        }
        await db
          .update(schema.scoutRestrictions)
          .set({ name: args.name, relationship: args.relationship, notes: args.notes })
          .where(eq(schema.scoutRestrictions.id, args.restrictionId));
        ctx.invalidateQueries();
        return { id: args.restrictionId };
      }
      const result = await db
        .insert(schema.scoutRestrictions)
        .values({
          scoutId: args.scoutId,
          name: args.name,
          relationship: args.relationship,
          notes: args.notes,
          createdByAdultId: adult.id,
        })
        .returning({ id: schema.scoutRestrictions.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not save that entry.");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  deleteScoutRestriction: defineAction({
    description: "Removes an individual from a scout's not-allowed list. Only the scout's linked adult(s) (with their PIN) or the admin.",
    request: z.object({
      ...tokenArg,
      restrictionId: z.number().int().positive(),
      pin: z.string().max(20).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.scoutRestrictions)
        .where(eq(schema.scoutRestrictions.id, args.restrictionId))
        .limit(1);
      const existing = rows[0];
      if (!existing) throw new Error("That entry no longer exists.");
      if (adult.isAdmin !== 1) {
        await requireCurrentPin(adult, args.pin);
        const ids = await linkedScoutIds(db, adult.id);
        if (!ids.includes(existing.scoutId)) {
          throw new Error("You can only manage safety information for your own scout.");
        }
      }
      await db
        .delete(schema.scoutRestrictions)
        .where(eq(schema.scoutRestrictions.id, args.restrictionId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveEmergencyContact: defineAction({
    description: "Adds or updates an emergency contact for a scout. Only the scout's linked adult(s) or the admin; a linked adult must authorize with their current PIN (the Settings page collects it).",
    request: z.object({
      ...tokenArg,
      contactId: z.number().int().positive().nullable().default(null),
      scoutId: z.number().int().positive(),
      name: z.string().trim().min(1).max(120),
      relationship: z.string().trim().max(80).default(""),
      phone: z.string().trim().max(40).default(""),
      notes: z.string().trim().max(500).default(""),
      pin: z.string().max(20).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      if (adult.isAdmin !== 1) {
        await requireCurrentPin(adult, args.pin);
        const ids = await linkedScoutIds(db, adult.id);
        if (!ids.includes(args.scoutId)) {
          throw new Error("You can only manage emergency contacts for your own scout.");
        }
      }
      if (args.contactId != null) {
        const rows = await db
          .select()
          .from(schema.emergencyContacts)
          .where(eq(schema.emergencyContacts.id, args.contactId))
          .limit(1);
        const existing = rows[0];
        if (!existing || existing.scoutId !== args.scoutId) {
          throw new Error("That emergency contact no longer exists.");
        }
        await db
          .update(schema.emergencyContacts)
          .set({
            name: args.name,
            relationship: args.relationship,
            phone: args.phone,
            notes: args.notes,
          })
          .where(eq(schema.emergencyContacts.id, args.contactId));
        ctx.invalidateQueries();
        return { id: args.contactId };
      }
      const result = await db
        .insert(schema.emergencyContacts)
        .values({
          scoutId: args.scoutId,
          name: args.name,
          relationship: args.relationship,
          phone: args.phone,
          notes: args.notes,
          createdByAdultId: adult.id,
        })
        .returning({ id: schema.emergencyContacts.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not save that emergency contact.");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  deleteEmergencyContact: defineAction({
    description: "Removes an emergency contact from a scout. Only the scout's linked adult(s) (with their PIN) or the admin.",
    request: z.object({
      ...tokenArg,
      contactId: z.number().int().positive(),
      pin: z.string().max(20).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.emergencyContacts)
        .where(eq(schema.emergencyContacts.id, args.contactId))
        .limit(1);
      const existing = rows[0];
      if (!existing) throw new Error("That emergency contact no longer exists.");
      if (adult.isAdmin !== 1) {
        await requireCurrentPin(adult, args.pin);
        const ids = await linkedScoutIds(db, adult.id);
        if (!ids.includes(existing.scoutId)) {
          throw new Error("You can only manage emergency contacts for your own scout.");
        }
      }
      await db
        .delete(schema.emergencyContacts)
        .where(eq(schema.emergencyContacts.id, args.contactId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  savePickupPerson: defineAction({
    description: "Adds or updates a person authorized to pick a scout up. Pickup photos are ON HOLD (Kayla, 2026-11-30 — no image features until the troop has a bank account set up): sending a photo is refused with a hold message and nothing is stored; the pickup list itself (names, relationships, phones, notes) works as before, and removePhoto still clears a previously stored photo. Only the scout's linked adult(s) or the admin; a linked adult must authorize with their current PIN.",
    request: z.object({
      ...tokenArg,
      personId: z.number().int().positive().nullable().default(null),
      scoutId: z.number().int().positive(),
      name: z.string().trim().min(1).max(120),
      relationship: z.string().trim().max(80).default(""),
      phone: z.string().trim().max(40).default(""),
      notes: z.string().trim().max(500).default(""),
      photo: z
        .object({ dataBase64: z.string().min(1).max(4000000), mimeType: z.string().max(40) })
        .nullable()
        .default(null),
      removePhoto: z.boolean().default(false),
      pin: z.string().max(20).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      if (adult.isAdmin !== 1) {
        await requireCurrentPin(adult, args.pin);
        const ids = await linkedScoutIds(db, adult.id);
        if (!ids.includes(args.scoutId)) {
          throw new Error("You can only manage the pickup list for your own scout.");
        }
      }
      if (args.photo) {
        throw new Error(
          "Pickup photos are on hold for now — they'll be added once the troop's bank account is set up. Save the pickup person without a photo; their name and phone still work for pickup checks.",
        );
      }
      let personId = args.personId;
      let oldPhotoKey = "";
      if (personId != null) {
        const rows = await db
          .select()
          .from(schema.pickupPeople)
          .where(eq(schema.pickupPeople.id, personId))
          .limit(1);
        const existing = rows[0];
        if (!existing || existing.scoutId !== args.scoutId) {
          throw new Error("That pickup person no longer exists.");
        }
        oldPhotoKey = existing.photoBlobKey;
        await db
          .update(schema.pickupPeople)
          .set({
            name: args.name,
            relationship: args.relationship,
            phone: args.phone,
            notes: args.notes,
          })
          .where(eq(schema.pickupPeople.id, personId));
      } else {
        const result = await db
          .insert(schema.pickupPeople)
          .values({
            scoutId: args.scoutId,
            name: args.name,
            relationship: args.relationship,
            phone: args.phone,
            notes: args.notes,
            createdByAdultId: adult.id,
          })
          .returning({ id: schema.pickupPeople.id });
        const inserted = result[0];
        if (!inserted) throw new Error("Could not save that pickup person.");
        personId = inserted.id;
      }
      // (Photo storage lived here; it returns when the photo hold lifts —
      // uploads are refused above while the hold is on.)
      if (args.removePhoto && oldPhotoKey !== "") {
        await ctx.blobs.delete(oldPhotoKey);
        await db
          .update(schema.pickupPeople)
          .set({ photoBlobKey: "" })
          .where(eq(schema.pickupPeople.id, personId));
      }
      ctx.invalidateQueries();
      return { id: personId };
    },
  }),

  deletePickupPerson: defineAction({
    description: "Removes a person from a scout's authorized pickup list (and deletes their stored photo). Only the scout's linked adult(s) (with their PIN) or the admin.",
    request: z.object({
      ...tokenArg,
      personId: z.number().int().positive(),
      pin: z.string().max(20).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.pickupPeople)
        .where(eq(schema.pickupPeople.id, args.personId))
        .limit(1);
      const existing = rows[0];
      if (!existing) throw new Error("That pickup person no longer exists.");
      if (adult.isAdmin !== 1) {
        await requireCurrentPin(adult, args.pin);
        const ids = await linkedScoutIds(db, adult.id);
        if (!ids.includes(existing.scoutId)) {
          throw new Error("You can only manage the pickup list for your own scout.");
        }
      }
      if (existing.photoBlobKey !== "") await ctx.blobs.delete(existing.photoBlobKey);
      await db.delete(schema.pickupPeople).where(eq(schema.pickupPeople.id, args.personId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminCreatePermissionSlips: defineAction({
    description: "Admin only: assigns a permission slip for an activity to the chosen scouts — one slip per scout, optionally tied to a shared calendar event. Each assigned scout's linked adults are notified; the slips appear on their home pages for them to complete.",
    request: z.object({
      ...tokenArg,
      calendarItemId: z.number().int().positive().nullable().default(null),
      title: z.string().trim().min(1).max(200),
      details: z.string().trim().max(2000).default(""),
      scoutIds: z.array(z.number().int().positive()).min(1).max(100),
    }),
    response: z.object({ created: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "troop");
      if (args.calendarItemId != null) {
        const items = await db
          .select()
          .from(schema.calendarItems)
          .where(eq(schema.calendarItems.id, args.calendarItemId))
          .limit(1);
        if (!items[0]) throw new Error("That calendar event no longer exists.");
      }
      const { scoutName } = await nameMaps(db);
      const links = await db.select().from(schema.adultScouts);
      let created = 0;
      const notifyIds = new Set<number>();
      for (const scoutId of [...new Set(args.scoutIds)]) {
        const inserted = await db
          .insert(schema.permissionSlips)
          .values({
            calendarItemId: args.calendarItemId,
            title: args.title,
            details: args.details,
            scoutId,
            createdByAdultId: adult.id,
          })
          .returning({ id: schema.permissionSlips.id });
        if (!inserted[0]) continue;
        created++;
        for (const l of links.filter((x) => x.scoutId === scoutId)) {
          if (l.adultId !== adult.id) notifyIds.add(l.adultId);
        }
        if (notifyIds.size > 0) {
          await notifyAdults(
            db,
            [...notifyIds],
            "update",
            `New permission slip to complete: “${args.title}” for ${scoutName(scoutId)} — find it on your home page.`,
          );
          notifyIds.clear();
        }
      }
      ctx.invalidateQueries();
      return { created };
    },
  }),

  getMyPermissionSlips: defineAction({
    description: "The permission slips assigned to the logged-in adult's linked scouts (open ones first), with the activity/event each belongs to and its completion status. Inactive members see only slips assigned before their inactive date.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      slips: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          details: z.string(),
          scoutId: z.number(),
          scoutName: z.string(),
          eventTitle: z.string(),
          eventDate: z.string(),
          status: z.string(),
          completedByName: z.string(),
          completedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const cutoff = inactiveCutoff(adult);
      const ids = await linkedScoutIds(db, adult.id);
      const { adultName, scoutName } = await nameMaps(db);
      const items = await db.select().from(schema.calendarItems);
      const itemById = new Map(items.map((i) => [i.id, i]));
      const rows = await db
        .select()
        .from(schema.permissionSlips)
        .orderBy(desc(schema.permissionSlips.id));
      return {
        slips: rows
          .filter((s) => ids.includes(s.scoutId))
          .filter((s) => cutoff == null || s.createdAt < cutoff.instant)
          .sort((a, b) =>
            a.status === b.status ? b.id - a.id : a.status === "assigned" ? -1 : 1,
          )
          .map((s) => {
            const item = s.calendarItemId != null ? itemById.get(s.calendarItemId) : undefined;
            return {
              id: s.id,
              title: s.title,
              details: s.details,
              scoutId: s.scoutId,
              scoutName: scoutName(s.scoutId),
              eventTitle: item?.title ?? "",
              eventDate: item?.eventDate ?? "",
              status: s.status,
              completedByName:
                s.completedByAdultId != null ? adultName(s.completedByAdultId) : "",
              completedAt: s.completedAt ? s.completedAt.toISOString() : "",
            };
          }),
      };
    },
  }),

  completePermissionSlip: defineAction({
    description: "Marks a permission slip completed. Only an adult linked to the slip's scout, or the admin. Records who completed it and when; a completed slip stays completed (the admin can delete it if it was assigned by mistake).",
    request: z.object({ ...tokenArg, slipId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.permissionSlips)
        .where(eq(schema.permissionSlips.id, args.slipId))
        .limit(1);
      const slip = rows[0];
      if (!slip) throw new Error("That permission slip no longer exists.");
      if (adult.isAdmin !== 1) {
        const ids = await linkedScoutIds(db, adult.id);
        if (!ids.includes(slip.scoutId)) {
          throw new Error("You can only complete permission slips for your own scout.");
        }
      }
      if (slip.status !== "completed") {
        await db
          .update(schema.permissionSlips)
          .set({ status: "completed", completedByAdultId: adult.id, completedAt: new Date() })
          .where(eq(schema.permissionSlips.id, slip.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminGetPermissionSlips: defineAction({
    description: "Admin only: every permission slip ever assigned, newest first — activity, scout, status, and who completed it when — for the Admin → Troop permission-slips list.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      slips: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          details: z.string(),
          scoutName: z.string(),
          eventTitle: z.string(),
          eventDate: z.string(),
          status: z.string(),
          completedByName: z.string(),
          completedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "troop");
      const { adultName, scoutName } = await nameMaps(db);
      const items = await db.select().from(schema.calendarItems);
      const itemById = new Map(items.map((i) => [i.id, i]));
      const rows = await db
        .select()
        .from(schema.permissionSlips)
        .orderBy(desc(schema.permissionSlips.id));
      return {
        slips: rows.map((s) => {
          const item = s.calendarItemId != null ? itemById.get(s.calendarItemId) : undefined;
          return {
            id: s.id,
            title: s.title,
            details: s.details,
            scoutName: scoutName(s.scoutId),
            eventTitle: item?.title ?? "",
            eventDate: item?.eventDate ?? "",
            status: s.status,
            completedByName:
              s.completedByAdultId != null ? adultName(s.completedByAdultId) : "",
            completedAt: s.completedAt ? s.completedAt.toISOString() : "",
          };
        }),
      };
    },
  }),

  adminDeletePermissionSlip: defineAction({
    description: "Admin only: removes a permission slip (e.g. assigned by mistake). The scout's family no longer sees it.",
    request: z.object({ ...tokenArg, slipId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "troop");
      await db
        .delete(schema.permissionSlips)
        .where(eq(schema.permissionSlips.id, args.slipId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  requestSecondLogin: defineAction({
    description: "Requests a second login for one of the logged-in adult's scouts — for another parent, guardian, or family member. Submitted from the Settings page, so a non-admin adult must authorize with their current PIN. The adult gives the person's name, relationship to the scout, and contact details. The request does NOT create a login: it records a pending request, creates a task on the admin's page, and notifies the admin. If the admin approves, the new login is linked only to that scout, so the person sees just that scout.",
    request: z.object({
      ...tokenArg,
      scoutId: z.number().int().positive(),
      name: z.string().trim().min(1).max(120),
      relationship: z.string().trim().min(1).max(80),
      email: z.string().trim().max(200).default(""),
      phone: z.string().trim().max(40).default(""),
      notes: z.string().trim().max(500).default(""),
      pin: z.string().max(20).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      if (adult.isAdmin !== 1) {
        await requireCurrentPin(adult, args.pin);
      }
      const ids = await linkedScoutIds(db, adult.id);
      if (!ids.includes(args.scoutId) && adult.isAdmin !== 1) {
        throw new Error("You can only request a login for a scout linked to your account.");
      }
      const { scoutName } = await nameMaps(db);
      const result = await db
        .insert(schema.loginRequests)
        .values({
          requestedByAdultId: adult.id,
          scoutId: args.scoutId,
          name: args.name,
          relationship: args.relationship,
          email: args.email,
          phone: args.phone,
          notes: args.notes,
        })
        .returning({ id: schema.loginRequests.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not send that request.");
      const admin = await firstAdmin(db);
      if (admin) {
        const taskResult = await db
          .insert(schema.tasks)
          .values({
            title: `Second login request: ${args.name} for ${scoutName(args.scoutId)}`,
            notes:
              `${adult.name} asked for a login for ${args.name} (${args.relationship} of ${scoutName(args.scoutId)}). ` +
              "Approving creates a regular login with a temporary PIN the admin sets, linked ONLY to that scout — they will see just that scout. " +
              "Open Admin → People → Second login requests to approve or decline.",
            assigneeType: "adult",
            adultId: admin.id,
            createdByAdultId: adult.id,
          })
          .returning({ id: schema.tasks.id });
        const task = taskResult[0];
        if (task) {
          await db
            .update(schema.loginRequests)
            .set({ taskId: task.id })
            .where(eq(schema.loginRequests.id, inserted.id));
        }
        if (admin.id !== adult.id) {
          await notifyAdults(
            db,
            [admin.id],
            "task",
            `New second-login request: ${args.name} for ${scoutName(args.scoutId)}`,
          );
        }
      }
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  getMyLoginRequests: defineAction({
    description: "Lists the second-login requests the logged-in adult has submitted, newest first, with each request's status (pending / approved / declined).",
    request: z.object({ ...tokenArg }),
    response: z.object({
      requests: z.array(
        z.object({
          id: z.number(),
          scoutId: z.number(),
          scoutName: z.string(),
          name: z.string(),
          relationship: z.string(),
          status: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const { scoutName } = await nameMaps(db);
      const rows = await db
        .select()
        .from(schema.loginRequests)
        .where(eq(schema.loginRequests.requestedByAdultId, adult.id))
        .orderBy(desc(schema.loginRequests.id));
      // Inactive members see only their requests from before their
      // inactive date.
      const cutoff = inactiveCutoff(adult);
      const visible = cutoff ? rows.filter((r) => r.createdAt < cutoff.instant) : rows;
      return {
        requests: visible.map((r) => ({
          id: r.id,
          scoutId: r.scoutId,
          scoutName: scoutName(r.scoutId),
          name: r.name,
          relationship: r.relationship,
          status: r.status,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  }),

  sendMemberMessage: defineAction({
    description: "Sends a message from the logged-in adult to the admin: either a feature request for the website (kind 'feature') or a plain message (kind 'message'). The submission is saved to the Admin → Inbox, creates a task on the first admin's page, and notifies every admin (including the sender, when an admin submits or tests the form — this is the contact-the-admin channel, so a submission always lands in the admin notification feed). Inactive members can't send (their login is read-only).",
    request: z.object({
      ...tokenArg,
      kind: z.enum(["feature", "message"]),
      body: z.string().trim().min(1).max(2000),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const result = await db
        .insert(schema.memberMessages)
        .values({ adultId: adult.id, kind: args.kind, body: args.body })
        .returning({ id: schema.memberMessages.id });
      const inserted = result[0];
      if (!inserted) throw new Error("That couldn't be sent — try again.");
      const admins = await db
        .select()
        .from(schema.adults)
        .where(eq(schema.adults.isAdmin, 1))
        .orderBy(asc(schema.adults.id));
      const admin = admins[0] ?? null;
      if (admin) {
        const label = args.kind === "feature" ? "Feature request" : "Message";
        const taskResult = await db
          .insert(schema.tasks)
          .values({
            title: `${label} from ${adult.name}`,
            notes:
              `${adult.name} sent this from the website:\n\n${args.body}\n\n` +
              "All member messages and feature requests are listed in Admin → Inbox.",
            assigneeType: "adult",
            adultId: admin.id,
            createdByAdultId: adult.id,
          })
          .returning({ id: schema.tasks.id });
        const task = taskResult[0];
        if (task) {
          await db
            .update(schema.memberMessages)
            .set({ taskId: task.id })
            .where(eq(schema.memberMessages.id, inserted.id));
        }
        // Notify EVERY admin — and deliberately without excluding the
        // sender: this form is the "contact the admin" channel, so when
        // an admin submits or tests it herself, the submission still has
        // to land in the admin notification feed like any other. (The
        // old code notified only the first admin, and nobody at all
        // when that admin was the sender — Kayla's bug report,
        // 2026-11-30: "notifications not showing when feature requests
        // or admin message submitted.")
        const excerpt = args.body.length > 80 ? `${args.body.slice(0, 80)}…` : args.body;
        await notifyAdults(
          db,
          admins.map((a) => a.id),
          "task",
          `${label} from ${adult.name}: “${excerpt}”`,
        );
      }
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  adminGetMemberMessages: defineAction({
    description: "Admin only: every member message and feature request sent through the site, newest first, with the sender's name — the Admin → Inbox list.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      messages: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          body: z.string(),
          senderName: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "inbox");
      const { adultName } = await nameMaps(db);
      const rows = await db
        .select()
        .from(schema.memberMessages)
        .orderBy(desc(schema.memberMessages.createdAt), desc(schema.memberMessages.id));
      return {
        messages: rows.map((m) => ({
          id: m.id,
          kind: m.kind,
          body: m.body,
          senderName: adultName(m.adultId),
          createdAt: m.createdAt.toISOString(),
        })),
      };
    },
  }),

  adminDeleteMemberMessage: defineAction({
    description: "Admin only: removes a member message or feature request from the Admin → Inbox once the admin has handled it. The task it created on the admin's page is left as-is.",
    request: z.object({ ...tokenArg, messageId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "inbox");
      await db
        .delete(schema.memberMessages)
        .where(eq(schema.memberMessages.id, args.messageId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminGetLoginRequests: defineAction({
    description: "Admin only: lists every second-login request (pending first, then most recent) with who asked, which scout it's for, and the requested person's name, relationship, and contact details.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      requests: z.array(
        z.object({
          id: z.number(),
          requestedByName: z.string(),
          scoutId: z.number(),
          scoutName: z.string(),
          name: z.string(),
          relationship: z.string(),
          email: z.string(),
          phone: z.string(),
          notes: z.string(),
          status: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const { adultName, scoutName } = await nameMaps(db);
      const rows = await db
        .select()
        .from(schema.loginRequests)
        .orderBy(desc(schema.loginRequests.id));
      const sorted = rows.slice().sort((x, y) => {
        const xp = x.status === "pending" ? 0 : 1;
        const yp = y.status === "pending" ? 0 : 1;
        return xp - yp || y.id - x.id;
      });
      return {
        requests: sorted.map((r) => ({
          id: r.id,
          requestedByName: adultName(r.requestedByAdultId),
          scoutId: r.scoutId,
          scoutName: scoutName(r.scoutId),
          name: r.name,
          relationship: r.relationship,
          email: r.email,
          phone: r.phone,
          notes: r.notes,
          status: r.status,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  }),

  adminResolveLoginRequest: defineAction({
    description: "Admin only: approves or declines a pending second-login request. Approving creates a regular adult login for the requested person (temporary PIN the admin sets — 1234 when she leaves it as-is — must change it at first login) linked ONLY to the requested scout — their view is limited to that scout — and completes the request's task. Either way the requesting adult is notified.",
    request: z.object({
      ...tokenArg,
      requestId: z.number().int().positive(),
      approve: z.boolean(),
      tempPin: z.string().trim().min(4).max(32).default(TEMP_PIN),
    }),
    response: z.object({ ok: z.literal(true), createdAdultId: z.number().nullable() }),
    handler: async (
      ctx,
      args,
    ): Promise<{ ok: true; createdAdultId: number | null }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "people");
      const rows = await db
        .select()
        .from(schema.loginRequests)
        .where(eq(schema.loginRequests.id, args.requestId))
        .limit(1);
      const request = rows[0];
      if (!request) throw new Error("That request isn't there anymore.");
      if (request.status !== "pending") throw new Error("That request was already decided.");
      let createdAdultId: number | null = null;
      if (args.approve) {
        const salt = `salt-${crypto.randomUUID().slice(0, 8)}`;
        const result = await db
          .insert(schema.adults)
          .values({
            name: request.name,
            role: "",
            isAdmin: 0,
            email: request.email,
            phone: request.phone,
            pinSalt: salt,
            pinHash: await hashPin(salt, args.tempPin),
            pinText: args.tempPin,
            mustChangePin: 1,
          })
          .returning({ id: schema.adults.id });
        const inserted = result[0];
        if (!inserted) throw new Error("Could not create that login.");
        createdAdultId = inserted.id;
        await db.insert(schema.adultScouts).values({
          adultId: inserted.id,
          scoutId: request.scoutId,
        });
      }
      await db
        .update(schema.loginRequests)
        .set({
          status: args.approve ? "approved" : "declined",
          createdAdultId,
          resolvedAt: new Date(),
        })
        .where(eq(schema.loginRequests.id, request.id));
      if (request.taskId != null) {
        await db
          .update(schema.tasks)
          .set({ status: "done", completedAt: new Date() })
          .where(eq(schema.tasks.id, request.taskId));
      }
      const { scoutName } = await nameMaps(db);
      if (request.requestedByAdultId !== adult.id) {
        await notifyAdults(
          db,
          [request.requestedByAdultId],
          "login",
          args.approve
            ? `The login for ${request.name} was approved — they can log in with the temporary PIN ${args.tempPin} and will see only ${scoutName(request.scoutId)}.`
            : `The login request for ${request.name} wasn't approved this time.`,
        );
      }
      ctx.invalidateQueries();
      return { ok: true, createdAdultId };
    },
  }),

  adminGenerateReceipt: defineAction({
    description: "Admin only: generates an itemized receipt for one adult's troop order items and saves it to that adult's account (they can view it when their receipt preference includes ordered-item receipts) and to the shared Admin → Records area, where any admin can view it. Each item line shows its purchase price, its tax portion (the tax total is the subtotal times the tax rate the admin enters, allocated back across the items in proportion to their purchase prices), and its shipping portion (the order's total shipping, entered by the admin, split evenly across every item unit). The adult's round-up contribution toward the troop reserve is shown separately and added to the total — it isn't taxed or shipped. Items with no recorded price are left off and counted on the receipt.",
    request: z.object({
      ...tokenArg,
      adultId: z.number().int().positive(),
      taxRatePercent: z.number().min(0).max(40),
      shippingCents: z.number().int().min(0).max(1000000),
      title: z.string().trim().max(160).default(""),
      note: z.string().trim().max(500).default(""),
    }),
    response: z.object({ receipt: receiptOut }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "order");
      const { allAdults, adultName, scoutName } = await nameMaps(db);
      const target = allAdults.find((a) => a.id === args.adultId);
      if (!target) throw new Error("That adult no longer exists.");
      const catalogRows = await db.select().from(schema.orderCatalog);
      const badgeRows = await db.select().from(schema.badges);
      const rows = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.requestedByAdultId, args.adultId))
        .orderBy(asc(schema.orderItems.id));
      const priced = rows.map((i) => {
        const priceCents = priceForItemName(catalogRows, badgeRows, i.itemName);
        return {
          row: i,
          priceCents,
          lineTotalCents: priceCents != null ? priceCents * parseQuantity(i.quantity) : null,
        };
      });
      const pricedLines = priced.filter((p) => p.lineTotalCents != null && p.priceCents != null);
      if (pricedLines.length === 0) {
        throw new Error(
          `${target.name} has no order items with a recorded price — add prices in the order repository first, then generate the receipt.`,
        );
      }
      const subtotal = pricedLines.reduce((n, p) => n + (p.lineTotalCents ?? 0), 0);
      const taxTotal = Math.round((subtotal * args.taxRatePercent) / 100);
      const taxParts = allocateProportional(
        taxTotal,
        pricedLines.map((p) => p.lineTotalCents ?? 0),
      );
      const totalUnits = pricedLines.reduce((n, p) => n + parseQuantity(p.row.quantity), 0);
      const unitShipping = splitEvenly(args.shippingCents, totalUnits);
      let unitIndex = 0;
      const lines: ReceiptLine[] = pricedLines.map((p, idx) => {
        const qty = parseQuantity(p.row.quantity);
        let shipping = 0;
        for (let u = 0; u < qty; u++) {
          shipping += unitShipping[unitIndex] ?? 0;
          unitIndex++;
        }
        return {
          itemName: p.row.itemName,
          quantity: qty,
          size: p.row.size,
          level: p.row.level,
          unitPriceCents: p.priceCents ?? 0,
          lineTotalCents: p.lineTotalCents ?? 0,
          taxCents: taxParts[idx] ?? 0,
          shippingCents: shipping,
        };
      });
      const summary = summarizeRoundUp(target, priced, priced.length);
      const allocationRows = await db.select().from(schema.roundUpAllocations);
      const roundUpDesignation =
        summary.roundUpCents > 0
          ? designationLabel(
              splitRoundUpCents(
                summary.roundUpCents,
                effectiveAllocations(target, allocationRows),
                scoutName,
              ),
            )
          : "";
      const total = subtotal + taxTotal + args.shippingCents + summary.roundUpCents;
      const result = await db
        .insert(schema.receipts)
        .values({
          adultId: target.id,
          title: args.title,
          note: args.note,
          taxRatePercent: String(args.taxRatePercent),
          linesJson: JSON.stringify(lines),
          subtotalCents: subtotal,
          taxCents: taxTotal,
          shippingCents: args.shippingCents,
          roundUpCents: summary.roundUpCents,
          roundUpDesignation,
          totalCents: total,
          unpricedCount: priced.length - pricedLines.length,
          createdByAdultId: adult.id,
        })
        .returning({ id: schema.receipts.id });
      const inserted = result[0];
      if (!inserted) throw new Error("Could not save that receipt.");
      const saved = await db
        .select()
        .from(schema.receipts)
        .where(eq(schema.receipts.id, inserted.id))
        .limit(1);
      const receipt = saved[0];
      if (!receipt) throw new Error("Could not save that receipt.");
      await notifyAdults(
        db,
        [target.id],
        "order",
        `A receipt for your troop order is ready — view it on the Troop order page.`,
        adult.id,
      );
      ctx.invalidateQueries();
      return { receipt: toReceiptOut(receipt, adultName) };
    },
  }),

  getMyReceipts: defineAction({
    description: "Returns the logged-in adult's saved order receipts — but only when their receipt preference includes receipts for ordered items ('items' or 'both'), since they chose what paperwork they want. The preference itself is returned so the page can explain an empty list.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      preference: z.string(),
      receipts: z.array(receiptOut),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      const { adultName } = await nameMaps(db);
      const wants = adult.receiptPreference === "items" || adult.receiptPreference === "both";
      if (!wants) return { preference: adult.receiptPreference, receipts: [] };
      const rows = await db
        .select()
        .from(schema.receipts)
        .where(eq(schema.receipts.adultId, adult.id))
        .orderBy(desc(schema.receipts.id));
      // Inactive members see only their receipts from before their
      // inactive date.
      const cutoff = inactiveCutoff(adult);
      const visible = cutoff ? rows.filter((r) => r.createdAt < cutoff.instant) : rows;
      return {
        preference: adult.receiptPreference,
        receipts: visible.map((r) => toReceiptOut(r, adultName)),
      };
    },
  }),

  adminGetReceipts: defineAction({
    description: "Admin only: every generated receipt in the troop's records, newest first — the shared Records area, so any admin can view receipts another admin generated. Each receipt also stays attached to the account of the adult it was generated for.",
    request: z.object({ ...tokenArg }),
    response: z.object({ receipts: z.array(receiptOut) }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "records");
      const { adultName } = await nameMaps(db);
      const rows = await db
        .select()
        .from(schema.receipts)
        .orderBy(desc(schema.receipts.id));
      return { receipts: rows.map((r) => toReceiptOut(r, adultName)) };
    },
  }),

  adminDeleteReceipt: defineAction({
    description: "Admin only: removes a generated receipt from the records and from the adult's account.",
    request: z.object({ ...tokenArg, receiptId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "records");
      await db.delete(schema.receipts).where(eq(schema.receipts.id, args.receiptId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getMonthlyReport: defineAction({
    description: "Admin only: everything the site recorded in one calendar month, split into two separate parts so the monthly pull can be downloaded as two files (Kayla, 2026-11-30: all financial information is pulled separate, so nobody has to worry about feeling bad). 'general' — for the “Full Report - [month] [year]” — holds the month's shared events with attendance counts and whether notes were written, attendance per scout, tasks created and completed, notes written, and any new adults or scouts; it contains NO financial information. 'financial' — for the separate “Financial Report - [month] [year]” — holds fees due and paid that month, order items requested, funds added to accounts that month, and current account standings, amount due, and troop reserve as of today.",
    request: z.object({
      ...tokenArg,
      year: z.number().int().min(2020).max(2100),
      month: z.number().int().min(1).max(12),
    }),
    response: z.object({
      monthLabel: z.string(),
      general: z.object({
        events: z.array(
          z.object({
            title: z.string(),
            eventDate: z.string(),
            eventTime: z.string(),
            mandatory: z.boolean(),
            presentCount: z.number(),
            absentCount: z.number(),
            markedCount: z.number(),
            hasNotes: z.boolean(),
            noteType: z.string(),
          }),
        ),
        attendanceByScout: z.array(
          z.object({ name: z.string(), level: z.string(), attended: z.number(), held: z.number() }),
        ),
        tasksCreated: z.number(),
        tasksCompleted: z.number(),
        notesWritten: z.array(
          z.object({ eventTitle: z.string(), eventDate: z.string(), noteType: z.string() }),
        ),
        newAdults: z.array(z.string()),
        newScouts: z.array(z.string()),
      }),
      financial: z.object({
        feesDue: z.array(
          z.object({ label: z.string(), forName: z.string(), amountCents: z.number(), status: z.string() }),
        ),
        feesPaid: z.array(
          z.object({ label: z.string(), forName: z.string(), amountCents: z.number() }),
        ),
        feesDueTotalCents: z.number(),
        feesPaidTotalCents: z.number(),
        ordersAdded: z.array(
          z.object({
            itemName: z.string(),
            quantity: z.string(),
            size: z.string(),
            level: z.string(),
            requestedByName: z.string(),
            status: z.string(),
          }),
        ),
        fundsAdded: z.array(
          z.object({
            subjectName: z.string(),
            giverName: z.string(),
            amountCents: z.number(),
            note: z.string(),
          }),
        ),
        amountDueCents: z.number(),
        reserveCents: z.number(),
        standings: z.array(
          z.object({
            name: z.string(),
            detail: z.string(),
            availableCents: z.number(),
            amountDueCents: z.number(),
          }),
        ),
      }),
    }),
    async handler(ctx, args) {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "report");
      const { allAdults, allScouts, adultName, scoutName } = await nameMaps(db);
      const MONTHS = [
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December",
      ];
      const monthPrefix = `${args.year}-${String(args.month).padStart(2, "0")}`;
      const monthStart = new Date(Date.UTC(args.year, args.month - 1, 1));
      const monthEnd = new Date(Date.UTC(args.year, args.month, 1));
      const inMonth = (d: Date | null) => d != null && d >= monthStart && d < monthEnd;
      const calendarRows = await db.select().from(schema.calendarItems);
      const attendanceRows = await db.select().from(schema.attendance);
      const noteRows = await db.select().from(schema.eventNotes);
      const monthEvents = calendarRows
        .filter((i) => i.shared === 1 && i.eventDate.startsWith(monthPrefix))
        .sort((x, y) => x.eventDate.localeCompare(y.eventDate) || x.id - y.id);
      const noteByItem = new Map(noteRows.map((n) => [n.calendarItemId, n]));
      const events = monthEvents.map((i) => {
        const marks = attendanceRows.filter((r) => r.calendarItemId === i.id);
        const note = noteByItem.get(i.id);
        return {
          title: i.title,
          eventDate: i.eventDate,
          eventTime: i.eventTime,
          mandatory: i.mandatory === 1,
          presentCount: marks.filter((r) => r.present === 1).length,
          absentCount: marks.filter((r) => r.present !== 1).length,
          markedCount: marks.length,
          hasNotes: note != null,
          noteType: note?.noteType ?? "",
        };
      });
      const monthEventIds = new Set(monthEvents.map((i) => i.id));
      const attendanceByScout = allScouts
        .slice()
        .sort((x, y) => x.name.localeCompare(y.name))
        .map((s) => ({
          name: s.name,
          level: s.level,
          attended: attendanceRows.filter(
            (r) => r.scoutId === s.id && r.present === 1 && monthEventIds.has(r.calendarItemId),
          ).length,
          held: monthEvents.length,
        }));
      const allFees = await db.select().from(schema.fees);
      const feeFor = (f: typeof schema.fees.$inferSelect) =>
        f.scoutId != null ? scoutName(f.scoutId) : adultName(f.adultId);
      const feesDue = allFees
        .filter((f) => f.dueDate.startsWith(monthPrefix))
        .map((f) => ({ label: f.label, forName: feeFor(f), amountCents: f.amountCents, status: f.status }));
      const feesPaid = allFees
        .filter((f) => f.status === "paid" && inMonth(f.paidAt))
        .map((f) => ({ label: f.label, forName: feeFor(f), amountCents: f.amountCents }));
      const orderRows = await db.select().from(schema.orderItems);
      const ordersAdded = orderRows
        .filter((i) => inMonth(i.createdAt))
        .map((i) => ({
          itemName: i.itemName,
          quantity: i.quantity,
          size: i.size,
          level: i.level,
          requestedByName: adultName(i.requestedByAdultId),
          status: i.status,
        }));
      const allTasks = await db.select().from(schema.tasks);
      const catalogRows = await db.select().from(schema.orderCatalog);
      const badgeRows = await db.select().from(schema.badges);
      const reserveCents = allAdults.reduce((n, a) => {
        const mine = orderRows
          .filter((i) => i.requestedByAdultId === a.id)
          .map((i) => {
            const priceCents = priceForItemName(catalogRows, badgeRows, i.itemName);
            return {
              priceCents,
              lineTotalCents: priceCents != null ? priceCents * parseQuantity(i.quantity) : null,
            };
          });
        return n + summarizeRoundUp(a, mine, mine.length).roundUpCents;
      }, 0);
      // Financial extras: funds added to accounts during the month, and
      // current account standings (funds designated per person vs. their
      // amount due) as of today.
      const fundRows = await db.select().from(schema.accountFunds);
      const allocationRows = await db.select().from(schema.roundUpAllocations);
      const fundsAdded = fundRows
        .filter((f) => inMonth(f.createdAt))
        .map((f) => ({
          subjectName:
            f.subjectScoutId != null
              ? scoutName(f.subjectScoutId) || "Scout"
              : adultName(f.subjectAdultId) || "Member",
          giverName: adultName(f.givenByAdultId) || "A member",
          amountCents: f.amountCents,
          note: f.note,
        }));
      const designatedByScout = new Map<number, number>();
      for (const a of allAdults) {
        const mine = orderRows
          .filter((i) => i.requestedByAdultId === a.id)
          .map((i) => {
            const priceCents = priceForItemName(catalogRows, badgeRows, i.itemName);
            return {
              priceCents,
              lineTotalCents: priceCents != null ? priceCents * parseQuantity(i.quantity) : null,
            };
          });
        const ru = summarizeRoundUp(a, mine, mine.length).roundUpCents;
        if (ru <= 0) continue;
        for (const part of splitRoundUpCents(
          ru,
          effectiveAllocations(a, allocationRows),
          (id) => scoutName(id),
        )) {
          if (part.scoutId != null) {
            designatedByScout.set(
              part.scoutId,
              (designatedByScout.get(part.scoutId) ?? 0) + part.cents,
            );
          }
        }
      }
      const standings = [
        ...allScouts
          .slice()
          .sort((x, y) => x.name.localeCompare(y.name))
          .map((s) => ({
            name: s.name,
            detail: `Scout · ${s.level}`,
            availableCents:
              fundRows
                .filter((f) => f.subjectScoutId === s.id)
                .reduce((n, f) => n + f.amountCents, 0) +
              (designatedByScout.get(s.id) ?? 0),
            amountDueCents: allFees
              .filter((f) => f.scoutId === s.id && f.status !== "paid")
              .reduce((n, f) => n + f.amountCents, 0),
          })),
        ...allAdults
          .slice()
          .sort((x, y) => x.name.localeCompare(y.name))
          .map((a) => ({
            name: a.name,
            detail: "Member",
            availableCents: fundRows
              .filter((f) => f.subjectAdultId === a.id)
              .reduce((n, f) => n + f.amountCents, 0),
            amountDueCents: allFees
              .filter((f) => f.adultId === a.id && f.status !== "paid")
              .reduce((n, f) => n + f.amountCents, 0),
          })),
      ].filter((p) => p.availableCents > 0 || p.amountDueCents > 0);
      return {
        monthLabel: `${MONTHS[args.month - 1] ?? ""} ${args.year}`,
        general: {
          events,
          attendanceByScout,
          tasksCreated: allTasks.filter((t) => inMonth(t.createdAt)).length,
          tasksCompleted: allTasks.filter((t) => inMonth(t.completedAt)).length,
          notesWritten: noteRows
            .filter((n) => inMonth(n.updatedAt))
            .map((n) => {
              const item = calendarRows.find((i) => i.id === n.calendarItemId);
              return {
                eventTitle: item?.title ?? "",
                eventDate: item?.eventDate ?? "",
                noteType: n.noteType,
              };
            })
            .sort((x, y) => y.eventDate.localeCompare(x.eventDate)),
          newAdults: allAdults.filter((a) => inMonth(a.createdAt)).map((a) => a.name),
          newScouts: allScouts.filter((s) => inMonth(s.createdAt)).map((s) => s.name),
        },
        financial: {
          feesDue,
          feesPaid,
          feesDueTotalCents: feesDue.reduce((n, f) => n + f.amountCents, 0),
          feesPaidTotalCents: feesPaid.reduce((n, f) => n + f.amountCents, 0),
          ordersAdded,
          fundsAdded,
          amountDueCents: allFees
            .filter((f) => f.status !== "paid")
            .reduce((n, f) => n + f.amountCents, 0),
          reserveCents,
          standings,
        },
      };
    },
  }),

  confirmOrderItemReceived: defineAction({
    description: "Lets the adult who requested an order item confirm they received it, from their past-orders view. Only works once the admin has marked the item Received. The confirmation is locked once made: the family cannot undo or change it themselves — only an admin can (adminSetReceiptConfirmation), after the family talks to her.",
    request: z.object({ ...tokenArg, itemId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      assertCanAct(adult);
      const rows = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That order item no longer exists.");
      if (item.requestedByAdultId !== adult.id) {
        throw new Error("You can only confirm items on your own order.");
      }
      if (item.status !== "received") {
        throw new Error("This item hasn't been marked received yet — the admin marks it received when it comes in, then you can confirm you got it.");
      }
      if (item.receivedConfirmedAt) {
        throw new Error("You've already confirmed this one — it's locked. Talk to the admin if it needs changing.");
      }
      await db
        .update(schema.orderItems)
        .set({ receivedConfirmedAt: new Date(), receivedConfirmedBy: adult.id })
        .where(eq(schema.orderItems.id, args.itemId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminSetReceiptConfirmation: defineAction({
    description: "Admin only: sets or clears a family's receipt confirmation on an order item. This is the only way to change a confirmation once the family has made it — the family is expected to talk to the admin first.",
    request: z.object({
      ...tokenArg,
      itemId: z.number().int().positive(),
      confirmed: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "order");
      const rows = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, args.itemId))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("That order item no longer exists.");
      await db
        .update(schema.orderItems)
        .set({
          receivedConfirmedAt: args.confirmed ? new Date() : null,
          receivedConfirmedBy: args.confirmed ? adult.id : null,
        })
        .where(eq(schema.orderItems.id, args.itemId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminGetMigration: defineAction({
    description: "Admin only: the migration hub for moving this site to the GitHub repo and Cloudflare Worker Kayla created (both named girl-scouts-troop-website, already connected; the site is served from the Worker's workers.dev address). Returns the destination names, the migration checklist state (stored in settings), and live record counts so the admin can see what the data export will contain.",
    request: z.object({ ...tokenArg }),
    response: migrationOut,
    handler: async (ctx, args): Promise<MigrationOut> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "migration");
      return await loadMigration(db);
    },
  }),

  adminSetMigrationStep: defineAction({
    description: "Admin only: marks one step of the GitHub/Cloudflare migration checklist done or not done. Steps are the repo creation, the Worker creation, the repo connection, the data export, the code package, the first Cloudflare build, the backend port package, the backend port landing (ported logins running against D1 at the new address), the data import on the new host, and reissuing member logins.",
    request: z.object({
      ...tokenArg,
      stepKey: z.enum([
        "repo_created",
        "worker_created",
        "repo_connected",
        "data_exported",
        "code_ready",
        "cloudflare_build",
        "backend_port",
        "backend_landed",
        "data_imported",
        "logins_reissued",
      ]),
      done: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "migration");
      await setMigrationStep(db, args.stepKey, args.done);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  adminExportTroopData: defineAction({
    description: "Admin only: builds the portable troop data export for the migration — every troop record (people, scouts, links, tasks, fees, calendar, badges and interest, orders and catalog, updates, roles, contacts, receipts, funds, settings) as one JSON document the admin downloads. Credentials and sessions NEVER leave: PIN hashes and recorded PIN/codeword text, codeword hashes, sessions, trusted devices, login challenges, and the credential access log are excluded, and pickup photos are excluded (photo uploads are on hold) — members get fresh logins on the new host. Downloading marks the checklist's data-export step done.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      exportedAt: z.string(),
      counts: migrationCounts,
      dataJson: z.string(),
    }),
    handler: async (ctx, args) => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "migration");
      const [
        adultRows,
        scoutRows,
        linkRows,
        taskRows,
        feeRows,
        calendarRows,
        badgeRows,
        badgeStepRows,
        badgeInterestRows,
        updateRows,
        notificationRows,
        orderItemRows,
        catalogRows,
        ideaRows,
        positionRows,
        signupRows,
        optinRows,
        messageRows,
        fundRows,
        dismissalRows,
        favoriteRows,
        allocationRows,
        observanceRows,
        attendanceRows,
        noteRows,
        emergencyRows,
        pickupRows,
        restrictionRows,
        slipRows,
        loginRequestRows,
        receiptRows,
        settingRows,
      ] = await Promise.all([
        db.select().from(schema.adults),
        db.select().from(schema.scouts),
        db.select().from(schema.adultScouts),
        db.select().from(schema.tasks),
        db.select().from(schema.fees),
        db.select().from(schema.calendarItems),
        db.select().from(schema.badges),
        db.select().from(schema.badgeSteps),
        db.select().from(schema.badgeInterest),
        db.select().from(schema.updates),
        db.select().from(schema.notifications),
        db.select().from(schema.orderItems),
        db.select().from(schema.orderCatalog),
        db.select().from(schema.activityIdeas),
        db.select().from(schema.positions),
        db.select().from(schema.roleSignups),
        db.select().from(schema.eventOptins),
        db.select().from(schema.memberMessages),
        db.select().from(schema.accountFunds),
        db.select().from(schema.birthdayPromptDismissals),
        db.select().from(schema.favorites),
        db.select().from(schema.roundUpAllocations),
        db.select().from(schema.holidayObservances),
        db.select().from(schema.attendance),
        db.select().from(schema.eventNotes),
        db.select().from(schema.emergencyContacts),
        db.select().from(schema.pickupPeople),
        db.select().from(schema.scoutRestrictions),
        db.select().from(schema.permissionSlips),
        db.select().from(schema.loginRequests),
        db.select().from(schema.receipts),
        db.select().from(schema.settings),
      ]);
      // Strip every credential field from the adult records. What remains
      // is the member's profile and preferences — enough to recreate
      // their account on the new host, where they get a fresh login.
      const safeAdults = adultRows.map((a) => {
        const {
          pinSalt: _pinSalt,
          pinHash: _pinHash,
          codewordSalt: _codewordSalt,
          codewordHash: _codewordHash,
          pinText: _pinText,
          codewordText: _codewordText,
          ...rest
        } = a;
        void _pinSalt;
        void _pinHash;
        void _codewordSalt;
        void _codewordHash;
        void _pinText;
        void _codewordText;
        return rest;
      });
      // Pickup photos don't transfer (uploads are on hold and the photo
      // bytes live in this site's blob storage, not the database).
      const safePickups = pickupRows.map((p) => ({ ...p, photoBlobKey: "" }));
      const exportedAt = new Date().toISOString();
      const payload = {
        format: "girl-scouts-troop-website-export",
        version: 1,
        exportedAt,
        excluded:
          "Login credentials (PIN hashes, recorded PINs/codewords, codeword hashes), sessions, trusted devices, login challenges, credential access log, and pickup photo files are never exported. Members get fresh logins on the new host.",
        adults: safeAdults,
        scouts: scoutRows,
        adultScouts: linkRows,
        tasks: taskRows,
        fees: feeRows,
        calendarItems: calendarRows,
        badges: badgeRows,
        badgeSteps: badgeStepRows,
        badgeInterest: badgeInterestRows,
        updates: updateRows,
        notifications: notificationRows,
        orderItems: orderItemRows,
        orderCatalog: catalogRows,
        activityIdeas: ideaRows,
        positions: positionRows,
        roleSignups: signupRows,
        eventOptins: optinRows,
        memberMessages: messageRows,
        accountFunds: fundRows,
        birthdayPromptDismissals: dismissalRows,
        favorites: favoriteRows,
        roundUpAllocations: allocationRows,
        holidayObservances: observanceRows,
        attendance: attendanceRows,
        eventNotes: noteRows,
        emergencyContacts: emergencyRows,
        pickupPeople: safePickups,
        scoutRestrictions: restrictionRows,
        permissionSlips: slipRows,
        loginRequests: loginRequestRows,
        receipts: receiptRows,
        settings: settingRows,
      };
      await setMigrationStep(db, "data_exported", true);
      ctx.invalidateQueries();
      return {
        exportedAt,
        counts: {
          adults: adultRows.length,
          scouts: scoutRows.length,
          tasks: taskRows.length,
          fees: feeRows.length,
          calendarItems: calendarRows.length,
          badges: badgeRows.length,
          orderItems: orderItemRows.length,
          orderCatalog: catalogRows.length,
          updates: updateRows.length,
          receipts: receiptRows.length,
        },
        dataJson: JSON.stringify(payload, null, 2),
      };
    },
  }),

  adminBuildD1Import: defineAction({
    description: "Admin only: builds the D1 data import file for the backend port — one self-contained SQL file, generated from the live database, to load into the Cloudflare D1 database with `wrangler d1 execute --file`. The file first creates every table and index the site needs (IF NOT EXISTS, read from this database's own schema), so it loads into a brand-new D1 database with that single command — running the repo's drizzle migrations first is optional and harmless. It then clears each table (the migrations seed a few starter rows) children-first and inserts the real records parents-first. No usable credential transfers, matching the JSON data export: PIN/codeword salts, hashes, and recorded credential text are written blank, sessions/trusted devices/login challenges/the credential access log carry no data rows (their tables are created empty), and pickup photo keys are blanked. Members get fresh logins on the new host.",
    request: z.object({ ...tokenArg }),
    response: z.object({
      generatedAt: z.string(),
      totalRows: z.number(),
      tables: z.number(),
      sql: z.string(),
    }),
    handler: async (ctx, args) => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "migration");
      const generatedAt = new Date().toISOString();
      const schemaLines = await d1SchemaSql(db);
      const sections: string[] = [];
      let totalRows = 0;
      for (const spec of D1_IMPORT_TABLES) {
        const { lines, count } = await d1TableImportSql(db, spec);
        totalRows += count;
        sections.push(lines.join("\n"));
      }
      // The migrations seed a few starter rows; clear every table
      // (children first, the reverse of the insert order) so the real
      // records load without key conflicts.
      const clears = [...D1_IMPORT_TABLES]
        .reverse()
        .map((spec) => `DELETE FROM "${getTableName(spec.table)}";`);
      const sql = [
        "-- Girl Scouts Troop Website — D1 data import",
        `-- Generated ${generatedAt} from the current site (Admin → Migration).`,
        "-- This file is self-contained. It first creates every table and",
        "-- index the site needs, skipping any that already exist, then",
        "-- clears each table (children first — the repo's migrations seed",
        "-- a few starter rows) and inserts the real records parents-first",
        "-- so foreign keys resolve as the file runs.",
        "--",
        "-- Load it with this one command — it works on a brand-new D1",
        "-- database, no other step first:",
        "--   wrangler d1 execute girl-scouts-troop-website --remote --file=./d1-import.sql",
        "-- (Running the repo's drizzle migrations first is fine too; the",
        "-- creates below then simply find the tables already there.)",
        "--",
        "-- This file contains member records — keep it private, and never",
        "-- commit it to the repo. It contains NO usable login credentials:",
        "-- PIN and codeword salts, hashes, and recorded credential text are",
        "-- written blank (an empty hash matches no PIN), and sessions,",
        "-- trusted devices, login challenges, and the credential access log",
        "-- are created empty and never exported. Members get fresh logins",
        "-- on the new host.",
        "-- Pickup photo references are blanked (uploads on hold).",
        "",
        "-- Create the schema (every table and index the site needs;",
        "-- IF NOT EXISTS makes this a no-op wherever a table is already",
        "-- there, e.g. when the migrations were applied first)",
        ...schemaLines,
        "",
        "-- Clear the migration seed rows (children first)",
        ...clears,
        "",
        ...sections.flatMap((s) => [s, ""]),
      ].join("\n");
      return { generatedAt, totalRows, tables: D1_IMPORT_TABLES.length, sql };
    },
  }),

  adminGetSiteSource: defineAction({
    description: "Admin only: returns one part of the site's own source code (client, server, or root/drizzle), read fresh from the site's files on its host at call time, for the migration transfer package — the download whose files/client/, files/server/, and files/drizzle/ folders carry the real code into the GitHub repo. Portable action code has no file access, so the read itself runs through the readSourceFiles privileged contract (server/src/privileged.ts), which serves fixed file sets only: the client sources and build files, the server sources and tsconfig, the drizzle migrations with their journal, and the repo config files (tsconfig.base.json, bunfig.toml, bun.lock). If any required file can't be read, the action fails rather than letting a package with a hole in it download; the generated privileged-contract file and bun.lock are the only optional pieces and are reported in `missing` when absent.",
    request: z.object({ ...tokenArg, part: z.enum(["client", "server", "root"]) }),
    response: z.object({
      part: z.enum(["client", "server", "root"]),
      files: z.array(z.object({ path: z.string(), text: z.string() })),
      missing: z.array(z.string()),
    }),
    privileged: [privileged.readSourceFiles],
    handler: async (ctx, args) => {
      const { db, adult } = await requireAdult(ctx, args.token);
      await requireAdminSection(db, adult, "migration");
      const result = await ctx.executePrivileged(privileged.readSourceFiles, {
        root: ctx.spaceDir,
        part: args.part,
      });
      const optional = new Set(["server/.generated/privileged.contract.ts", "bun.lock"]);
      const blocking = result.missing.filter((p) => !optional.has(p));
      if (blocking.length > 0) {
        throw new Error(
          `The site's code couldn't be read completely — missing: ${blocking.join(", ")}. No package was built; try again in a moment.`,
        );
      }
      if (result.files.length === 0) {
        throw new Error(
          "The site's code couldn't be read — no files came back. No package was built; try again in a moment.",
        );
      }
      return { part: args.part, files: result.files, missing: result.missing };
    },
  }),
} satisfies ActionsModule;
