import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

type Dashboard = ApiResponse<typeof api, "getDashboard">;
type Task = Dashboard["myTasks"][number];
type Fee = Dashboard["myFees"][number];
type AdminData = ApiResponse<typeof api, "getAdminData">;
type Roster = ApiResponse<typeof api, "getRoster">;
type RolePositions = ApiResponse<typeof api, "getRolePositions">;
type RolePosition = RolePositions["positions"][number];
type RoleSignups = ApiResponse<typeof api, "adminGetRoleSignups">;
type RoleAccess = ApiResponse<typeof api, "adminGetRoleAccess">;
type RoleAccessEntry = RoleAccess["positions"][number];
type AdminReport = ApiResponse<typeof api, "getAdminReport">;
type EventNotesData = ApiResponse<typeof api, "getEventNotes">;
type ReceiptsData = ApiResponse<typeof api, "adminGetReceipts">;
type Receipt = ReceiptsData["receipts"][number];

// Downloads a text file the page generated (a receipt or the monthly full
// report) — the artifact builds the file in the browser from server data.
function downloadTextFile(filename: string, text: string) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  downloadBlobFile(filename, blob);
}

function downloadBlobFile(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function receiptText(r: Receipt, troopLabel: string): string {
  const lines: string[] = [
    troopLabel,
    r.title || "Troop order receipt",
    `For: ${r.adultName}`,
    `Date: ${new Date(r.createdAt).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })}`,
    `Tax rate: ${r.taxRatePercent}% · Shipping split evenly across all items · Tax based on each item's purchase price`,
    "",
    "Items:",
  ];
  for (const l of r.lines) {
    const detail = [l.level, l.size].filter(Boolean).join(", ");
    lines.push(
      `- ${l.itemName}${detail ? ` (${detail})` : ""} × ${l.quantity} — ${formatMoney(l.lineTotalCents)}` +
        ` (tax ${formatMoney(l.taxCents)} · shipping ${formatMoney(l.shippingCents)})`,
    );
  }
  if (r.unpricedCount > 0) {
    lines.push(
      `(${r.unpricedCount} item${r.unpricedCount === 1 ? "" : "s"} not on this receipt — no price recorded yet.)`,
    );
  }
  lines.push(
    "",
    `Subtotal: ${formatMoney(r.subtotalCents)}`,
    `Tax: ${formatMoney(r.taxCents)}`,
    `Shipping: ${formatMoney(r.shippingCents)}`,
  );
  if (r.roundUpCents > 0) {
    lines.push(
      `Round-up donation: ${formatMoney(r.roundUpCents)}` +
        (r.roundUpDesignation ? ` — designated for ${r.roundUpDesignation}` : ""),
    );
  }
  lines.push(`Total: ${formatMoney(r.totalCents)}`);
  if (r.note) lines.push("", `Note: ${r.note}`);
  lines.push("", `Receipt prepared by ${r.createdByName}.`);
  return lines.join("\n");
}

const LEVELS = ["Daisy", "Brownie", "Junior", "Cadette", "Senior", "Ambassador"] as const;
const SHIRT_SIZES = ["", "XS", "Small", "Medium", "Large", "XL", "2XL"];
const PAYMENT_METHODS = ["", "Cash", "Check", "Online payment (coming soon)", "Other"];

const TOKEN_KEY = "troop-site-token";
const DEVICE_KEY = "troop-site-device";

// Which device/browser this login comes from, for the new-device
// codeword check: a per-browser id kept in localStorage ("dev:…"). The
// server doesn't see the viewer's network address, and no third-party
// lookup is used — nothing about the viewer leaves for an outside
// service. The server trusts verified devices per member; a login from
// a browser it hasn't verified needs the member's codeword.
function getNetworkKey(): string {
  let dev = localStorage.getItem(DEVICE_KEY);
  if (!dev) {
    dev = crypto.randomUUID();
    localStorage.setItem(DEVICE_KEY, dev);
  }
  return `dev:${dev}`;
}

function formatDate(d: string): string {
  if (!d) return "";
  const date = new Date(`${d}T00:00:00`);
  if (Number.isNaN(date.getTime())) return d;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

// Whole days from today until a birthday's next occurrence (0 = today).
// Used to show the birthday gift prompt only when the birthday is
// actually coming up, not all year round.
function daysUntilBirthday(birthday: string): number {
  const today = todayLocalDate();
  const [ty = 1970, tm = 1, td = 1] = today.split("-").map(Number);
  const parts = birthday.slice(-5).split("-").map(Number);
  const [bm = 1, bd = 1] = parts;
  const start = Date.UTC(ty, tm - 1, td);
  let occ = Date.UTC(ty, bm - 1, bd);
  if (occ < start) occ = Date.UTC(ty + 1, bm - 1, bd);
  return Math.round((occ - start) / 86400000);
}

// Today in the viewer's own timezone, as "YYYY-MM-DD" — the date recorded
// when the admin marks a member inactive.
function todayLocalDate(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Troop-reserve round-up choices (Order tab). The extra an adult adds goes
// to the troop's financial reserve.
const ROUND_UP_OPTIONS = [
  { key: "none", label: "No round-up" },
  { key: "per_item", label: "Round up each item to the next $5" },
  { key: "per_order", label: "Round up my order total to the next $5" },
  { key: "fixed", label: "Add a set amount of my choice" },
] as const;

function roundUpLabel(mode: string, amountCents: number): string {
  switch (mode) {
    case "per_item":
      return "Rounds up each item to the next $5";
    case "per_order":
      return "Rounds up the order total to the next $5";
    case "fixed":
      return amountCents > 0 ? `Adds ${formatMoney(amountCents)}` : "Adds a set amount";
    default:
      return "No round-up";
  }
}

// Receipt choices: which receipts an adult wants the admin to send them.
const RECEIPT_OPTIONS = [
  { key: "items", label: "Receipts for my ordered items" },
  { key: "donations", label: "Receipts for my donations (round-up and other gifts to the troop)" },
  { key: "both", label: "Receipts for both" },
  { key: "none", label: "No receipts — I don't need them" },
] as const;

function receiptLabel(pref: string): string {
  switch (pref) {
    case "items":
      return "Receipts for ordered items";
    case "donations":
      return "Receipts for donations";
    case "both":
      return "Receipts for both items and donations";
    case "none":
      return "No receipts";
    default:
      return "Not chosen yet";
  }
}

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function parseBirthday(b: string): { month: number; day: number; year: number | null } | null {
  if (!b) return null;
  const withYear = /^(\d{4})-(\d{2})-(\d{2})$/.exec(b);
  if (withYear) {
    return { year: Number(withYear[1]), month: Number(withYear[2]), day: Number(withYear[3]) };
  }
  const noYear = /^(\d{2})-(\d{2})$/.exec(b);
  if (noYear) return { year: null, month: Number(noYear[1]), day: Number(noYear[2]) };
  return null;
}

function formatBirthday(b: string): string {
  const p = parseBirthday(b);
  if (!p) return "";
  const base = `${MONTH_NAMES[p.month - 1] ?? ""} ${p.day}`;
  return p.year ? `${base}, ${p.year}` : base;
}

function birthdaySortKey(b: string): number {
  const p = parseBirthday(b);
  return p ? p.month * 100 + p.day : 9999;
}

function levelStyle(level: string): string {
  switch (level) {
    case "Daisy":
      return "bg-[#dfe7f2] text-[#3d5470]";
    case "Brownie":
      return "bg-[#e8ddcb] text-[#6b5320]";
    case "Junior":
      return "bg-[#d9e6dc] text-[#3c5c46]";
    case "Cadette":
      return "bg-[#e6d9e2] text-[#5f4257]";
    case "Senior":
      return "bg-[#f0dcd2] text-[#71452f]";
    case "Ambassador":
      return "bg-[#dcd8ec] text-[#4c4470]";
    default:
      return "bg-[var(--accent-soft)] text-[var(--text)]";
  }
}

// Essentials PDFs, hosted in Kayla's Google Drive and attached to levels:
// a scout automatically gets the Essentials PDF for the level she's assigned,
// so the link follows the scout's current level — change the level and the
// PDF shown changes with it. Levels without an entry here (Cadette and up)
// have no Essentials PDF on file yet.
const ESSENTIALS_BY_LEVEL: Record<string, { name: string; url: string }> = {
  Daisy: {
    name: "Daisy Essentials (PDF)",
    url: "https://drive.google.com/file/d/1XE939uB5LyYNbJD8lErNGaKzjGe-eu73/view?usp=drivesdk",
  },
  Brownie: {
    name: "Brownie Essentials (PDF)",
    url: "https://drive.google.com/file/d/1-TlrgpwFbgD3qF-FxZEDkISG-76LNO9x/view?usp=drivesdk",
  },
  Junior: {
    name: "Juniors Essentials (PDF)",
    url: "https://drive.google.com/file/d/1EncjceIqiZ1QgIikRq9K5G4hVVjuzJXU/view?usp=drivesdk",
  },
};

// Every adult gets the Adult Essentials PDF.
const ADULT_ESSENTIALS = {
  name: "Adult Essentials (PDF)",
  url: "https://drive.google.com/file/d/1xbcfx7JqXi_4JrNHvOUaYUXNdNVZHBKT/view?usp=drivesdk",
};

function essentialsForLevel(level: string): { name: string; url: string } | null {
  return ESSENTIALS_BY_LEVEL[level] ?? null;
}

function EssentialsLink(props: { name: string; url: string }) {
  return (
    <a
      href={props.url}
      target="_blank"
      rel="noreferrer"
      className="font-medium text-[var(--accent)] underline"
    >
      {props.name} ↗
    </a>
  );
}

export function App() {
  const [token, setToken] = useState<string>(() => localStorage.getItem(TOKEN_KEY) ?? "");
  const [tab, setTab] = useState<"home" | "updates" | "calendar" | "badges" | "resources" | "order" | "roster" | "roles" | "settings" | "admin">("home");
  const queryClient = useQueryClient();

  const dashboard = useQuery({
    queryKey: ["dashboard", token],
    queryFn: () => api.getDashboard({ token }),
    enabled: token !== "",
    retry: false,
  });

  useEffect(() => {
    if (token !== "" && dashboard.isError) {
      localStorage.removeItem(TOKEN_KEY);
      setToken("");
    }
  }, [dashboard.isError, token]);

  const logout = useMutation({
    mutationFn: async () => await api.logout({ token }),
    onSettled: () => {
      localStorage.removeItem(TOKEN_KEY);
      setToken("");
      setTab("home");
      queryClient.clear();
    },
  });

  const notif = useQuery({
    queryKey: ["notifications", token],
    queryFn: () => api.getNotifications({ token }),
    enabled: token !== "",
    retry: false,
  });
  const markRead = useMutation({
    mutationFn: async () => await api.markNotificationsRead({ token }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["notifications"] }),
  });
  const unreadCount = notif.data?.unreadCount ?? 0;

  if (token === "" || !dashboard.data) {
    return (
      <div className="min-h-screen bg-[var(--bg)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <LoginScreen
          onLoggedIn={(t) => {
            localStorage.setItem(TOKEN_KEY, t);
            setTab("home");
            setToken(t);
          }}
        />
      </div>
    );
  }

  const data = dashboard.data;

  if (data.mustChangePin || !data.setupComplete) {
    return (
      <div className="min-h-screen bg-[var(--bg)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <SetupScreen token={token} data={data} onDone={() => dashboard.refetch()} />
      </div>
    );
  }

  const settings = data.settings;
  const troopTitle = settings.troopNumber.trim()
    ? `Troop ${settings.troopNumber.trim()}`
    : "Our Girl Scout Troop";

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <header className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] pt-safe">
        <div className="mx-auto max-w-3xl px-4 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-display text-lg leading-tight">{troopTitle}</p>
              <p className="text-xs text-[var(--dim)]">{settings.council}</p>
              {settings.troopEmail ? (
                <p className="text-xs">
                  <a href={`mailto:${settings.troopEmail}`} className="text-[var(--accent)] underline">
                    {settings.troopEmail}
                  </a>
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <ThemeToggle />
              <button
                type="button"
                onClick={() => {
                  setTab("updates");
                  if (unreadCount > 0) markRead.mutate();
                }}
                aria-label={unreadCount > 0 ? `Notifications — ${unreadCount} new` : "Notifications"}
                className="relative rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
              >
                🔔
                {unreadCount > 0 ? (
                  <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--danger)] px-1 text-[11px] font-bold text-white">
                    {unreadCount}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                onClick={() => logout.mutate()}
                className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
              >
                Log out
              </button>
            </div>
          </div>
          <p className="mt-1.5 text-sm">
            <span className="font-medium">{data.me.name}</span>
            {data.me.role ? <span className="text-[var(--dim)]"> · {data.me.role}</span> : null}
          </p>
        </div>
        <nav className="mx-auto flex max-w-3xl flex-wrap gap-1 px-4 pb-2" aria-label="Site sections">
          <TabButton active={tab === "home"} onClick={() => setTab("home")} label="My tasks" />
          {data.me.inactiveDate ? null : (
            <TabButton
              active={tab === "updates"}
              onClick={() => {
                setTab("updates");
                if (unreadCount > 0) markRead.mutate();
              }}
              label={unreadCount > 0 ? `Updates (${unreadCount})` : "Updates"}
            />
          )}
          {data.me.inactiveDate ? null : (
            <>
              <TabButton active={tab === "calendar"} onClick={() => setTab("calendar")} label="Calendar" />
              <TabButton active={tab === "badges"} onClick={() => setTab("badges")} label="Badges" />
              <TabButton active={tab === "resources"} onClick={() => setTab("resources")} label="Resources" />
              <TabButton active={tab === "order"} onClick={() => setTab("order")} label="Troop order" />
              <TabButton active={tab === "roster"} onClick={() => setTab("roster")} label="Roster" />
            </>
          )}
          {data.me.inactiveDate ? null : (
            <TabButton active={tab === "roles"} onClick={() => setTab("roles")} label="Roles" />
          )}
          <TabButton active={tab === "settings"} onClick={() => setTab("settings")} label="Settings" />
          {data.me.isAdmin || data.adminSections.length > 0 ? (
            <TabButton active={tab === "admin"} onClick={() => setTab("admin")} label="Admin" />
          ) : null}
        </nav>
      </header>

      <main className="mx-auto max-w-3xl px-4 pb-10 pt-4">
        {data.me.inactiveDate ? (
          <p className="mb-4 rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-sm">
            Your account is inactive as of {formatDate(data.me.inactiveDate)}. You can view
            past items for your scout from before that date, but troop-wide pages and other
            families' information are hidden, and you can't make changes. Talk to the admin
            if you think this is a mistake.
          </p>
        ) : null}
        {tab === "home" ? <HomeTab token={token} data={data} onOpenSettings={() => setTab("settings")} /> : null}
        {tab === "updates" ? <UpdatesTab token={token} isAdmin={data.me.isAdmin} /> : null}
        {tab === "calendar" && !data.me.inactiveDate ? <CalendarTab token={token} isAdmin={data.me.isAdmin} /> : null}
        {tab === "badges" && !data.me.inactiveDate ? <BadgesTab token={token} /> : null}
        {tab === "resources" && !data.me.inactiveDate ? <ResourcesTab token={token} isAdmin={data.me.isAdmin} data={data} /> : null}
        {tab === "order" && !data.me.inactiveDate ? (
          <OrderTab
            token={token}
            isAdmin={data.me.isAdmin}
            myLevels={[...new Set(data.myScouts.map(({ scout }) => scout.level))]}
            onOpenSettings={() => setTab("settings")}
          />
        ) : null}
        {tab === "settings" ? <SettingsTab token={token} data={data} /> : null}
        {tab === "roster" && !data.me.inactiveDate ? <RosterTab token={token} /> : null}
        {tab === "roles" ? <RolesTab token={token} /> : null}
        {tab === "admin" && (data.me.isAdmin || data.adminSections.length > 0) ? (
          <AdminTab
            token={token}
            allowedSections={
              data.me.isAdmin
                ? undefined
                : (data.adminSections as AdminSectionKey[])
            }
          />
        ) : null}
      </main>
    </div>
  );
}

function TabButton(props: { active: boolean; onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      aria-pressed={props.active}
      className={`rounded-full px-4 py-1.5 text-sm ${
        props.active
          ? "bg-[var(--accent)] text-white"
          : "bg-[var(--surface-alt)] text-[var(--text)]"
      }`}
    >
      {props.label}
    </button>
  );
}

// Light/dark choice: the site follows the device's setting until a
// member picks one here. The pick is remembered on this device
// (localStorage "troop-theme") and applied as data-theme on <html> —
// theme.css lets an explicit choice override the system preference, and
// index.html applies the saved choice before first paint.
function ThemeToggle() {
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const saved = document.documentElement.dataset.theme;
    if (saved === "dark" || saved === "light") return saved;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  const toggle = () => {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("troop-theme", next);
    } catch {
      // Storage unavailable (private mode) — the choice still applies
      // for this visit.
    }
    setTheme(next);
  };
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
      className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
    >
      {theme === "dark" ? "☀️ Light" : "🌙 Dark"}
    </button>
  );
}

function LoginScreen(props: { onLoggedIn: (token: string) => void }) {
  const loginList = useQuery({
    queryKey: ["login-adults"],
    queryFn: () => api.listLoginAdults({}),
  });
  const [adultId, setAdultId] = useState<number>(0);
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  // Login step two (only from a device/browser this member hasn't
  // verified before): "codeword" = waiting for their personal codeword,
  // "locked" = the codeword ran out of tries, "no_codeword" = they
  // haven't set one yet, so the admin issues them a temporary one.
  const [phase, setPhase] = useState<
    | { kind: "pin" }
    | { kind: "codeword"; attemptsLeft: number }
    | { kind: "locked" }
    | { kind: "no_codeword" }
  >({ kind: "pin" });
  const [networkKey, setNetworkKey] = useState("");
  const [codeword, setCodeword] = useState("");

  const handleResult = (res: ApiResponse<typeof api, "login">) => {
    switch (res.status) {
      case "ok":
        props.onLoggedIn(res.token);
        break;
      case "bad_pin":
        setError("That PIN doesn't match. Check with your troop leader if you need a reset.");
        break;
      case "codeword_required":
        setPhase({ kind: "codeword", attemptsLeft: res.attemptsLeft });
        setError("");
        break;
      case "locked_out":
        setPhase({ kind: "locked" });
        setError("");
        break;
      case "no_codeword":
        setPhase({ kind: "no_codeword" });
        setError("");
        break;
      case "wrong_code":
        setPhase((p) =>
          p.kind === "codeword" ? { ...p, attemptsLeft: res.attemptsLeft } : p,
        );
        setError(
          `That doesn't match — ${res.attemptsLeft} ${res.attemptsLeft === 1 ? "try" : "tries"} left before the codeword locks.`,
        );
        break;
    }
  };

  const login = useMutation({
    mutationFn: async () => {
      const key = getNetworkKey();
      setNetworkKey(key);
      return await api.login({ adultId, pin, networkKey: key });
    },
    onSuccess: handleResult,
    onError: (e) => setError(e instanceof Error ? e.message : "Login failed — try again."),
  });

  const verifyWord = useMutation({
    mutationFn: async () =>
      await api.verifyLoginCodeword({ adultId, networkKey, codeword: codeword.trim() }),
    onSuccess: handleResult,
    onError: (e) => setError(e instanceof Error ? e.message : "That codeword couldn't be checked — try again."),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError("");
    if (adultId === 0) {
      setError("Pick your name first.");
      return;
    }
    if (pin.trim().length < 4) {
      setError("Enter your PIN (at least 4 numbers).");
      return;
    }
    login.mutate();
  };

  const startOver = () => {
    setPhase({ kind: "pin" });
    setCodeword("");
    setError("");
  };

  const settings = loginList.data?.settings;

  return (
    <main className="mx-auto max-w-md px-4 pb-10 pt-10">
      <div className="mb-4 flex justify-end">
        <ThemeToggle />
      </div>
      <div className="text-center">
        <p className="font-display text-3xl leading-tight">
          {settings?.troopNumber ? `Troop ${settings.troopNumber}` : "Our Girl Scout Troop"}
        </p>
        <p className="mt-1 text-sm text-[var(--dim)]">
          {settings?.council ?? "Girl Scouts"}
        </p>
        {settings?.meeting ? (
          <p className="mt-3 text-sm">
            Meetings: {settings.meeting}
            {settings.meetingLocation ? ` · ${settings.meetingLocation}` : ""}
          </p>
        ) : null}
        {settings?.troopEmail ? (
          <p className="mt-2 text-sm">
            Troop email:{" "}
            <a href={`mailto:${settings.troopEmail}`} className="text-[var(--accent)] underline">
              {settings.troopEmail}
            </a>
          </p>
        ) : null}
      </div>

      {phase.kind === "pin" ? (
      <form
        onSubmit={submit}
        className="mt-8 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5"
      >
        <h1 className="text-xl">Adult login</h1>
        <p className="mt-1 text-sm text-[var(--dim)]">
          Each adult has their own login. Pick your name and enter your PIN to see your tasks and
          your scout's tasks.
        </p>

        <label htmlFor="login-adult" className="mt-5 block text-sm font-medium">
          Your name
        </label>
        <select
          id="login-adult"
          value={adultId}
          onChange={(e) => setAdultId(Number(e.target.value))}
          className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
        >
          <option value={0}>Choose your name…</option>
          {(loginList.data?.adults ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>

        <label htmlFor="login-pin" className="mt-4 block text-sm font-medium">
          PIN
        </label>
        <input
          id="login-pin"
          type="password"
          inputMode="numeric"
          autoComplete="current-password"
          {...FIELDS.login.pin}
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
          placeholder="Your PIN"
        />

        {error ? (
          <p role="alert" className="mt-3 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}

        <button
          type="submit"
          disabled={login.isPending}
          className="mt-5 w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 font-medium text-white disabled:opacity-60"
        >
          {login.isPending ? "Logging in…" : "Log in"}
        </button>
        <p className="mt-3 text-xs text-[var(--dim)]">
          First time? Your troop leader will give you a temporary PIN — you'll set your own PIN
          right after you log in. For security, you'll be logged out after 10 minutes without
          activity and can log back in anytime.
        </p>
      </form>
      ) : phase.kind === "codeword" ? (
        <div className="mt-8 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
          <h1 className="text-xl">One more step — codeword check</h1>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Your PIN is right. This device or browser is new to us, or it's been more than 12
            hours since you last entered your codeword here — either way, enter your personal
            codeword (the one you set in Settings) to finish logging in. Codewords are
            case-sensitive, so type yours exactly as you set it. After this, you won't need
            it again from this browser for the next 12 hours. You have {phase.attemptsLeft}{" "}
            {phase.attemptsLeft === 1 ? "try" : "tries"} before the codeword locks.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setError("");
              if (!codeword.trim()) {
                setError("Enter your codeword.");
                return;
              }
              verifyWord.mutate();
            }}
          >
            <label htmlFor="login-codeword" className="mt-5 block text-sm font-medium">
              Your codeword
            </label>
            <input
              id="login-codeword"
              type="password"
              autoComplete="off"
              {...FIELDS.verifyLoginCodeword.codeword}
              value={codeword}
              onChange={(e) => setCodeword(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
              placeholder="Your codeword"
            />
            {error ? (
              <p role="alert" className="mt-3 text-sm text-[var(--danger)]">
                {error}
              </p>
            ) : null}
            <button
              type="submit"
              disabled={verifyWord.isPending}
              className="mt-5 w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 font-medium text-white disabled:opacity-60"
            >
              {verifyWord.isPending ? "Checking…" : "Verify codeword & log in"}
            </button>
          </form>
          <p className="mt-4 text-xs text-[var(--dim)]">
            Forgot it, or never set one? Contact the admin — she can give you a temporary
            codeword to log in with, and you can set your own again in Settings.
          </p>
          <button
            type="button"
            onClick={startOver}
            className="mt-4 text-sm text-[var(--accent)] underline"
          >
            Start over
          </button>
        </div>
      ) : phase.kind === "locked" ? (
        <div className="mt-8 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
          <h1 className="text-xl">Codeword locked</h1>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Too many wrong tries — the codeword step is locked, and it can't be unlocked from
            here. Contact the admin and ask her for a temporary codeword; she'll give it to
            you directly, and you enter it here after your PIN. Once you're in, set your own
            codeword again in Settings.
          </p>
          <button
            type="button"
            onClick={startOver}
            className="mt-4 text-sm text-[var(--accent)] underline"
          >
            Back to login
          </button>
        </div>
      ) : (
        <div className="mt-8 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
          <h1 className="text-xl">No codeword set yet</h1>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Your PIN is right, but a codeword check is due (a new device or browser, or more
            than 12 hours since your last codeword entry) and you haven't set a personal
            codeword yet, so there's nothing to verify you with here. Contact the admin and
            ask her for a temporary codeword — she'll give it to you directly. Enter it here
            after your PIN, then set your own codeword in Settings so the next check is
            easy.
          </p>
          <button
            type="button"
            onClick={startOver}
            className="mt-4 text-sm text-[var(--accent)] underline"
          >
            Back to login
          </button>
        </div>
      )}
    </main>
  );
}

// Contact information form: email, phone, mailing address, and who may see
// them (the whole troop, or admin only — the admin always sees them).
// Email, phone, and address are required setup items. Saves require the
// adult's current PIN. Used in profile setup and on the Settings page.
function ContactInfoForm(props: {
  token: string;
  pin: string;
  idPrefix: string;
  initial: { email: string; phone: string; address: string; contactSharing: string };
}) {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState(props.initial.email);
  const [phone, setPhone] = useState(props.initial.phone);
  const [address, setAddress] = useState(props.initial.address);
  const [sharing, setSharing] = useState(props.initial.contactSharing || "admin");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: async () =>
      await api.updateContactInfo({
        token: props.token,
        email: email.trim(),
        phone: phone.trim(),
        address: address.trim(),
        contactSharing: sharing as "admin" | "troop",
        pin: props.pin,
      }),
    onSuccess: () => {
      setSaved(true);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Contact information couldn't save — try again."),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    if (!email.trim() || !phone.trim() || !address.trim()) {
      setError("Email, phone, and address are all required — fill in each one.");
      return;
    }
    save.mutate();
  };
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <form onSubmit={submit}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor={`${props.idPrefix}-email`} className="block text-sm font-medium">
            Email address (required)
          </label>
          <input
            id={`${props.idPrefix}-email`}
            type="email"
            value={email}
            disabled={!props.pin}
            onChange={(e) => {
              setEmail(e.target.value);
              setSaved(false);
            }}
            {...FIELDS.updateContactInfo.email}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor={`${props.idPrefix}-phone`} className="block text-sm font-medium">
            Phone number (required)
          </label>
          <input
            id={`${props.idPrefix}-phone`}
            type="tel"
            value={phone}
            disabled={!props.pin}
            onChange={(e) => {
              setPhone(e.target.value);
              setSaved(false);
            }}
            {...FIELDS.updateContactInfo.phone}
            className={inputCls}
          />
        </div>
      </div>
      <div className="mt-3">
        <label htmlFor={`${props.idPrefix}-address`} className="block text-sm font-medium">
          Mailing address (required)
        </label>
        <textarea
          id={`${props.idPrefix}-address`}
          value={address}
          disabled={!props.pin}
          onChange={(e) => {
            setAddress(e.target.value);
            setSaved(false);
          }}
          {...FIELDS.updateContactInfo.address}
          rows={2}
          className={inputCls}
        />
      </div>
      <div role="radiogroup" aria-label="Who can see your contact information?" className="mt-3">
        <p className="text-sm font-medium">Who can see your email, phone, and address?</p>
        <label className="flex cursor-pointer items-start gap-2 py-1.5 text-sm">
          <input
            type="radio"
            name={`${props.idPrefix}-sharing`}
            value="admin"
            checked={sharing === "admin"}
            disabled={!props.pin}
            onChange={() => {
              setSharing("admin");
              setSaved(false);
            }}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[#4a6b57]"
          />
          <span>Admin only — just the admin (the admin can always see everyone's)</span>
        </label>
        <label className="flex cursor-pointer items-start gap-2 py-1.5 text-sm">
          <input
            type="radio"
            name={`${props.idPrefix}-sharing`}
            value="troop"
            checked={sharing === "troop"}
            disabled={!props.pin}
            onChange={() => {
              setSharing("troop");
              setSaved(false);
            }}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[#4a6b57]"
          />
          <span>Share with the troop — other families see them on the Roster</span>
        </label>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={save.isPending || !props.pin}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {save.isPending ? "Saving…" : "Save contact information"}
        </button>
        {saved ? <span className="text-sm text-[var(--dim)]">Saved ✓</span> : null}
      </div>
    </form>
  );
}

// Change-PIN form (current PIN verified by the server). Used in profile
// setup and on the Settings page.
function ChangePinForm(props: { token: string; idPrefix: string; onChanged?: () => void }) {
  const queryClient = useQueryClient();
  const [currentPin, setCurrentPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const change = useMutation({
    mutationFn: async () => await api.changePin({ token: props.token, currentPin, newPin }),
    onSuccess: (res) => {
      if (res.ok) {
        setDone(true);
        setError("");
        setCurrentPin("");
        setNewPin("");
        setConfirmPin("");
        queryClient.invalidateQueries();
        props.onChanged?.();
      } else {
        setError(res.message);
      }
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not update your PIN."),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setDone(false);
    if (newPin.length < 6) {
      setError("Your new PIN needs at least 6 numbers.");
      return;
    }
    if (newPin !== confirmPin) {
      setError("The new PIN and its confirmation don't match.");
      return;
    }
    change.mutate();
  };
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <form onSubmit={submit}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <label htmlFor={`${props.idPrefix}-cur-pin`} className="block text-sm font-medium">
            Current PIN
          </label>
          <input
            id={`${props.idPrefix}-cur-pin`}
            type="password"
            inputMode="numeric"
            {...FIELDS.changePin.currentPin}
            value={currentPin}
            onChange={(e) => setCurrentPin(e.target.value)}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor={`${props.idPrefix}-new-pin`} className="block text-sm font-medium">
            New PIN
          </label>
          <input
            id={`${props.idPrefix}-new-pin`}
            type="password"
            inputMode="numeric"
            {...FIELDS.changePin.newPin}
            value={newPin}
            onChange={(e) => setNewPin(e.target.value)}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor={`${props.idPrefix}-confirm-pin`} className="block text-sm font-medium">
            New PIN again
          </label>
          <input
            id={`${props.idPrefix}-confirm-pin`}
            type="password"
            inputMode="numeric"
            {...FIELDS.changePin.newPin}
            value={confirmPin}
            onChange={(e) => setConfirmPin(e.target.value)}
            className={inputCls}
          />
        </div>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={change.isPending}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {change.isPending ? "Saving…" : "Change my PIN"}
        </button>
        {done ? <span className="text-sm text-[var(--dim)]">PIN changed ✓</span> : null}
      </div>
    </form>
  );
}

// First-login profile setup. Every item is required: setup isn't complete
// until each one has a real answer, an active choice, or an explicit N/A
// tick. A single PIN field authorizes every save on this screen (the
// temporary PIN until it's changed, then the new one). After setup, all of
// this lives on the Settings page instead.
function SetupScreen(props: { token: string; data: Dashboard; onDone: () => void }) {
  const { token, data } = props;
  const [pin, setPin] = useState("");
  const missing = data.setupMissing;
  const cardCls = "mt-5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5";
  return (
    <main className="mx-auto max-w-xl px-4 pb-10 pt-10">
      <h1 className="font-display text-2xl leading-tight">
        Welcome, {data.me.name.split(" ")[0]} — let's set up your profile
      </h1>
      <p className="mt-1 text-sm text-[var(--dim)]">
        A few required items before you head in. Anything that doesn't apply to you or your
        scout has an “N/A — doesn't apply” checkbox, so you never have to type a filler
        answer. After setup, all of this lives on your Settings page — you won't see these
        forms on the home page.
      </p>

      <div className={cardCls}>
        <h2 className="text-lg">Your PIN authorizes your setup</h2>
        <p className="mt-1 text-sm text-[var(--dim)]">
          Type your current PIN here — every Save on this page needs it, so nothing about
          your profile can be changed without it. It's the temporary PIN until you set your
          own below; after that, use your new PIN here.
        </p>
        <label htmlFor="setup-pin" className="mt-3 block text-sm font-medium">
          Current PIN
        </label>
        <input
          id="setup-pin"
          type="password"
          inputMode="numeric"
          {...FIELDS.verifyCurrentPin.pin}
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          placeholder="Your PIN"
          className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
        />
        {missing.length > 0 ? (
          <>
            <p className="mt-3 text-sm font-medium">Still needed:</p>
            <ul className="mt-1 list-inside list-disc text-sm text-[var(--dim)]">
              {missing.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </>
        ) : (
          <p className="mt-3 rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-sm">
            Everything's answered — you're all set.
          </p>
        )}
      </div>

      {data.mustChangePin ? (
        <div className={cardCls}>
          <h2 className="text-lg">Set your own PIN</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            You're using a temporary PIN. Choose a personal one — this keeps your login yours.
          </p>
          <div className="mt-3">
            <ChangePinForm token={token} idPrefix="setup" onChanged={() => setPin("")} />
          </div>
        </div>
      ) : null}

      <div className={cardCls}>
        <h2 className="text-lg">Contact information</h2>
        <p className="mt-1 text-sm text-[var(--dim)]">
          The admin always sees your email, phone, and address. You choose whether the rest of
          the troop sees them too, or whether they stay admin-only.
        </p>
        <div className="mt-3">
          <ContactInfoForm
            token={token}
            pin={pin}
            idPrefix="setup-contact"
            initial={{
              email: data.me.email,
              phone: data.me.phone,
              address: data.me.address,
              contactSharing: data.me.contactSharing,
            }}
          />
        </div>
      </div>

      <div className={cardCls}>
        <h2 className="text-lg">Your receipts</h2>
        <p className="mt-1 text-sm text-[var(--dim)]">
          When you order through the troop — or give a little extra, like rounding up an
          order for the troop reserve — which receipts would you like the admin to send you?
        </p>
        <ReceiptPreferencePicker
          token={token}
          value={data.me.receiptPreference}
          idPrefix="setup"
          pin={pin}
        />
      </div>

      <div className={cardCls}>
        <h2 className="text-lg">Photos</h2>
        <p className="mt-1 text-sm text-[var(--dim)]">
          Troop life comes with a lot of photos. Opt in if photos of you and your scout(s)
          may be shared within our troop website and our troop group chat — or leave it off;
          either way, picking one counts as your answer.
        </p>
        <div className="mt-3">
          <PhotoOptInToggle token={token} value={data.me.photoOptIn} pin={pin} />
        </div>
        <p className="mt-2 text-xs text-[var(--dim)]">
          Tip: flipping the switch either way records your choice. If it's already where you
          want it, flip it off and back (or on and back) once so your answer is saved.
        </p>
      </div>

      <div className={cardCls}>
        <h2 className="text-lg">About you — allergies, diet, accommodations & schedule</h2>
        <p className="mt-1 text-sm text-[var(--dim)]">
          The admin plans around these. Answer each one, or tick N/A where it doesn't apply.
        </p>
        <div className="mt-3">
          <HealthScheduleForm
            key={`setup-me-${data.me.id}`}
            token={token}
            pin={pin}
            kind="adult"
            idPrefix="setup-profile"
            initial={{
              allergies: data.me.allergies,
              dietaryRestrictions: data.me.dietaryRestrictions,
              accommodations: data.me.accommodations,
              workSchedule: data.me.workSchedule,
              extracurricularSchedule: data.me.extracurricularSchedule,
            }}
            naInitial={data.me.naFields}
          />
        </div>
      </div>

      {data.myScouts.map(({ scout }) => (
        <div key={scout.id} className={cardCls}>
          <h2 className="text-lg">About {scout.name} — allergies, diet, accommodations & schedule</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            The same details for your scout, so the admin can plan snacks, activities, and times
            around her.
          </p>
          <div className="mt-3">
            <HealthScheduleForm
              key={`setup-scout-${scout.id}`}
              token={token}
              pin={pin}
              kind="scout"
              scoutId={scout.id}
              idPrefix={`setup-scout-${scout.id}`}
              initial={{
                allergies: scout.allergies,
                dietaryRestrictions: scout.dietaryRestrictions,
                accommodations: scout.accommodations,
                workSchedule: "",
                extracurricularSchedule: scout.extracurricularSchedule,
              }}
              naInitial={scout.naFields}
            />
          </div>
        </div>
      ))}

      <button
        type="button"
        disabled={!data.setupComplete}
        onClick={props.onDone}
        className="mt-6 w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 font-medium text-white disabled:opacity-60"
      >
        {data.setupComplete ? "Finish setup — head to the site" : "Finish the items above to continue"}
      </button>
    </main>
  );
}

// Renders text with any http(s) link as a tappable link, so a PDF or page a
// task points to can be opened straight from the task.
function renderWithLinks(text: string) {
  const parts = text.split(/(https?:\/\/[^\s]+)/g);
  return parts.map((part, i) =>
    /^https?:\/\//.test(part) ? (
      <a
        key={i}
        href={part}
        target="_blank"
        rel="noreferrer"
        className="break-all text-[var(--accent)] underline"
      >
        {part}
      </a>
    ) : (
      <span key={i}>{part}</span>
    ),
  );
}

// Who's looking at a task list, for the edit permission (Kayla,
// 2026-11-30): the admin can edit any task for anyone; a member can
// edit only private tasks they created — ones for themself or their own
// scouts. allAdults/allScouts/roles are present only in the admin
// context, where the "For" picker can reassign a task to anyone.
type TaskEditContext = {
  meId: number;
  isAdmin: boolean;
  myScouts: Array<{ id: number; name: string }>;
  allAdults?: Array<{ id: number; name: string }>;
  allScouts?: Array<{ id: number; name: string }>;
  roles?: string[];
};

function TaskRow(props: {
  token: string;
  task: Task;
  showAssignee?: boolean;
  editFor?: TaskEditContext;
}) {
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: async (done: boolean) =>
      await api.setTaskStatus({ token: props.token, taskId: props.task.id, done }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const del = useMutation({
    mutationFn: async () => await api.deleteTask({ token: props.token, taskId: props.task.id }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const t = props.task;
  const done = t.status === "done";
  const ef = props.editFor;
  const canEdit =
    !!ef &&
    (ef.isAdmin ||
      (t.createdByAdultId === ef.meId &&
        ((t.assigneeType === "adult" && t.adultId === ef.meId) ||
          (t.assigneeType === "scout" &&
            t.scoutId != null &&
            ef.myScouts.some((s) => s.id === t.scoutId)))));
  const [editing, setEditing] = useState(false);
  const [eTitle, setETitle] = useState("");
  const [eNotes, setENotes] = useState("");
  const [eDue, setEDue] = useState("");
  const [eTarget, setETarget] = useState("troop");
  const [eError, setEError] = useState("");
  const targetFor = (task: Task): string =>
    task.assigneeType === "adult"
      ? task.adultId === ef?.meId
        ? "me"
        : `adult-${task.adultId}`
      : task.assigneeType === "scout"
        ? `scout-${task.scoutId}`
        : task.assigneeType === "role"
          ? `role:${task.assigneeRole}`
          : "troop";
  const startEdit = () => {
    setETitle(t.title);
    setENotes(t.notes);
    setEDue(t.dueDate);
    setETarget(targetFor(t));
    setEError("");
    setEditing(true);
  };
  const save = useMutation({
    mutationFn: async () => {
      let assigneeType: "adult" | "scout" | "troop" | "role" = "troop";
      let assigneeId: number | null = null;
      let assigneeRole = "";
      if (eTarget === "me") {
        assigneeType = "adult";
        assigneeId = ef?.meId ?? null;
      } else if (eTarget === "troop") {
        assigneeType = "troop";
      } else if (eTarget.startsWith("scout-")) {
        assigneeType = "scout";
        assigneeId = Number(eTarget.slice(6));
      } else if (eTarget.startsWith("adult-")) {
        assigneeType = "adult";
        assigneeId = Number(eTarget.slice(6));
      } else if (eTarget.startsWith("role:")) {
        assigneeType = "role";
        assigneeRole = eTarget.slice(5);
      }
      return await api.updateTask({
        token: props.token,
        taskId: t.id,
        title: eTitle.trim(),
        notes: eNotes.trim(),
        dueDate: eDue,
        assigneeType,
        assigneeId,
        assigneeRole,
      });
    },
    onSuccess: () => {
      setEditing(false);
      setEError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setEError(e instanceof Error ? e.message : "That task couldn't be saved."),
  });
  const submitEdit = (e: FormEvent) => {
    e.preventDefault();
    if (!eTitle.trim()) {
      setEError("Give the task a title first.");
      return;
    }
    save.mutate();
  };
  // "For" options for the edit form: with the full people lists (the
  // admin's Tasks section) the task can move to anyone; a member editing
  // their own private task can only move it between themself and their
  // own scouts.
  const targetOptions: Array<{ value: string; label: string }> = [];
  if (ef?.isAdmin && ef.allAdults && ef.allScouts) {
    for (const a of ef.allAdults) targetOptions.push({ value: `adult-${a.id}`, label: a.name });
    for (const s of ef.allScouts)
      targetOptions.push({ value: `scout-${s.id}`, label: `${s.name} (scout)` });
    targetOptions.push({ value: "troop", label: "Whole troop" });
    for (const r of ef.roles ?? []) targetOptions.push({ value: `role:${r}`, label: `Role: ${r}` });
  } else if (ef) {
    targetOptions.push({ value: "me", label: "Me" });
    for (const s of ef.myScouts)
      targetOptions.push({ value: `scout-${s.id}`, label: `${s.name} (my scout)` });
  }
  if (editing && !targetOptions.some((o) => o.value === eTarget)) {
    targetOptions.push({ value: eTarget, label: `${t.assigneeName} (current)` });
  }
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <li className="py-2.5">
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          checked={done}
          onChange={(e) => toggle.mutate(e.target.checked)}
          aria-label={`Mark "${t.title}" ${done ? "not done" : "done"}`}
          className="mt-1 h-5 w-5 shrink-0 accent-[#4a6b57]"
        />
        <div className="min-w-0 flex-1">
          <p className={`text-base leading-snug ${done ? "text-[var(--dim)] line-through" : ""}`}>
            {t.title}
          </p>
          {props.showAssignee ? (
            <p className="text-xs text-[var(--dim)]">For: {t.assigneeName}</p>
          ) : null}
          {t.notes ? (
            <p className="mt-0.5 text-sm text-[var(--dim)]">{renderWithLinks(t.notes)}</p>
          ) : null}
          {t.dueDate ? (
            <p className="mt-0.5 text-xs text-[var(--dim)]">Due {formatDate(t.dueDate)}</p>
          ) : null}
        </div>
        <div className="flex shrink-0 gap-1">
          {canEdit ? (
            <button
              type="button"
              onClick={() => (editing ? setEditing(false) : startEdit())}
              aria-label={`Edit task "${t.title}"`}
              aria-expanded={editing}
              className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-sm"
            >
              {editing ? "Close" : "Edit"}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => del.mutate()}
            aria-label={`Delete task "${t.title}"`}
            className="rounded-lg px-2 py-1 text-sm text-[var(--dim)]"
          >
            ✕
          </button>
        </div>
      </div>
      {editing ? (
        <form onSubmit={submitEdit} className="mt-2 rounded-xl bg-[var(--surface-alt)] p-3">
          <div>
            <label htmlFor={`task-edit-title-${t.id}`} className="block text-sm font-medium">
              Task
            </label>
            <input
              id={`task-edit-title-${t.id}`}
              value={eTitle}
              onChange={(e) => setETitle(e.target.value)}
              {...FIELDS.updateTask.title}
              className={inputCls}
            />
          </div>
          <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor={`task-edit-for-${t.id}`} className="block text-sm font-medium">
                For
              </label>
              <select
                id={`task-edit-for-${t.id}`}
                value={eTarget}
                onChange={(e) => setETarget(e.target.value)}
                className={inputCls}
              >
                {targetOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={`task-edit-due-${t.id}`} className="block text-sm font-medium">
                Due date (optional)
              </label>
              <input
                id={`task-edit-due-${t.id}`}
                type="date"
                value={eDue}
                onChange={(e) => setEDue(e.target.value)}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor={`task-edit-notes-${t.id}`} className="block text-sm font-medium">
                Notes (optional)
              </label>
              <input
                id={`task-edit-notes-${t.id}`}
                value={eNotes}
                onChange={(e) => setENotes(e.target.value)}
                {...FIELDS.updateTask.notes}
                className={inputCls}
              />
            </div>
          </div>
          {eError ? (
            <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
              {eError}
            </p>
          ) : null}
          <div className="mt-3 flex items-center gap-2">
            <button
              type="submit"
              disabled={save.isPending}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
            >
              {save.isPending ? "Saving…" : "Save changes"}
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}
    </li>
  );
}

function TaskList(props: {
  token: string;
  tasks: Task[];
  emptyText: string;
  showAssignee?: boolean;
  editFor?: TaskEditContext;
}) {
  if (props.tasks.length === 0) {
    return <p className="py-2 text-sm text-[var(--dim)]">{props.emptyText}</p>;
  }
  const open = props.tasks.filter((t) => t.status !== "done");
  const done = props.tasks.filter((t) => t.status === "done");
  return (
    <ul className="divide-y divide-[var(--border)]">
      {[...open, ...done].map((t) => (
        <TaskRow
          key={t.id}
          token={props.token}
          task={t}
          showAssignee={props.showAssignee}
          editFor={props.editFor}
        />
      ))}
    </ul>
  );
}

function FeeRow(props: { fee: Fee }) {
  const f = props.fee;
  const paid = f.status === "paid";
  return (
    <li className="flex items-start justify-between gap-3 py-2.5">
      <div className="min-w-0">
        <p className="text-base leading-snug">{f.label}</p>
        {f.notes ? <p className="mt-0.5 text-sm text-[var(--dim)]">{f.notes}</p> : null}
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          {f.dueDate ? `Due ${formatDate(f.dueDate)} · ` : ""}
          {paid ? "Paid" : "Not paid yet"}
          {f.paymentMethod ? ` · ${f.paymentMethod}` : ""}
        </p>
      </div>
      <p className="shrink-0 font-display text-lg">{formatMoney(f.amountCents)}</p>
    </li>
  );
}

function FeeList(props: { fees: Fee[]; emptyText: string }) {
  if (props.fees.length === 0) {
    return <p className="py-2 text-sm text-[var(--dim)]">{props.emptyText}</p>;
  }
  return (
    <ul className="divide-y divide-[var(--border)]">
      {props.fees.map((f) => (
        <FeeRow key={f.id} fee={f} />
      ))}
    </ul>
  );
}

function Section(props: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <h2 className="text-lg">{props.title}</h2>
      <div className="mt-1">{props.children}</div>
    </section>
  );
}

// Photo opt-in toggle: whether photos of this adult and their linked
// scout(s) may be used within the troop website and the troop group chat.
// Off until the adult turns it on; saves as soon as they flip it. Used in
// profile setup (first-login PIN screen) and on the home tab.
function PhotoOptInToggle(props: { token: string; value: boolean; pin: string }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async (optedIn: boolean) =>
      await api.setPhotoOptIn({ token: props.token, optedIn, pin: props.pin }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That choice couldn't save — try again."),
  });
  return (
    <div>
      <label className="flex cursor-pointer items-start gap-2.5 rounded-xl bg-[var(--surface-alt)] p-3">
        <input
          type="checkbox"
          checked={props.value}
          disabled={save.isPending || !props.pin}
          onChange={(e) => save.mutate(e.target.checked)}
          aria-label="Opt in to photos of me and my scout being used on the troop website and in the troop group chat"
          className="mt-0.5 h-5 w-5 shrink-0 accent-[#4a6b57]"
        />
        <span>
          <span className="block text-sm font-medium">
            Yes — photos of me and my scout(s) can be used on our troop website and in our
            troop group chat
          </span>
          <span className="block text-xs text-[var(--dim)]">
            Only within the troop's own site and group chat. Leave this off and the admin won't
            use photos of your family there. You can change this anytime.
          </span>
        </span>
      </label>
      {error ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Radio picker for an adult's receipt preference — which receipts the admin
// should send them. Saves as soon as they pick; used in profile setup
// (first-login PIN screen), on the home tab, and on the Troop Order tab.
function ReceiptPreferencePicker(props: { token: string; value: string; idPrefix: string; pin: string }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async (preference: "items" | "donations" | "both" | "none") =>
      await api.setReceiptPreference({ token: props.token, preference, pin: props.pin }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That choice couldn't save — try again."),
  });
  return (
    <div>
      <div role="radiogroup" aria-label="Which receipts would you like?" className="mt-1">
        {RECEIPT_OPTIONS.map((o) => (
          <label key={o.key} className="flex cursor-pointer items-start gap-2 py-1.5 text-sm">
            <input
              type="radio"
              name={`${props.idPrefix}-receipt`}
              value={o.key}
              checked={props.value === o.key}
              disabled={save.isPending || !props.pin}
              onChange={() => save.mutate(o.key)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[#4a6b57]"
            />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
      {props.value === "" ? (
        <p className="mt-1 text-xs text-[var(--dim)]">
          You haven't picked yet — the admin can see your choice here, so the admin knows what to send you.
        </p>
      ) : (
        <p className="mt-1 text-xs text-[var(--dim)]">Saved — you can change this any time.</p>
      )}
      {error ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// The round-up choice form on the Troop Order tab. Mounted with a key from
// the saved values so it re-initializes whenever the saved choice changes.
function RoundUpForm(props: {
  token: string;
  pin: string;
  mode: string;
  fixedAmountCents: number;
  subtotalCents: number;
  roundUpCents: number;
  totalCents: number;
  unpricedCount: number;
  // The family's scouts the extra funds can be split between, and the
  // current split: one entry per destination (a scout, or null for the
  // general troop reserves) with its percent of the extra funds.
  scouts: Array<{ id: number; name: string }>;
  allocations: Array<{ scoutId: number | null; percent: number }>;
}) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState(props.mode);
  const [amount, setAmount] = useState(
    props.fixedAmountCents > 0 ? String(props.fixedAmountCents / 100) : "",
  );
  // Percent inputs keyed by destination: "reserves" or "scout-<id>".
  // Blank means 0. Initialized from the saved split.
  const [percents, setPercents] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const a of props.allocations) {
      init[a.scoutId == null ? "reserves" : `scout-${a.scoutId}`] = String(a.percent);
    }
    return init;
  });
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const splitTotal = Object.values(percents).reduce(
    (n, v) => n + (Number(v) || 0),
    0,
  );
  const buildAllocations = () =>
    Object.entries(percents)
      .map(([key, v]) => ({
        scoutId: key === "reserves" ? null : Number(key.replace("scout-", "")),
        percent: Math.round(Number(v) || 0),
      }))
      .filter((a) => a.percent > 0);
  const save = useMutation({
    mutationFn: async () =>
      await api.setRoundUpPreference({
        token: props.token,
        mode: mode as "none" | "per_item" | "per_order" | "fixed",
        amountCents: Math.round((Number(amount) || 0) * 100),
        allocations: buildAllocations(),
        pin: props.pin,
      }),
    onSuccess: () => {
      setSaved(true);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That choice couldn't save — try again."),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    if (mode === "fixed" && (!amount.trim() || Number.isNaN(Number(amount)) || Number(amount) <= 0)) {
      setError("Enter the amount you'd like to add, like 5 for $5.");
      return;
    }
    if (mode !== "none" && splitTotal !== 0 && splitTotal !== 100) {
      setError(
        `The split percentages add up to ${splitTotal}% — they need to add up to 100%, or leave them all blank to send everything to the troop reserves.`,
      );
      return;
    }
    save.mutate();
  };
  return (
    <form onSubmit={submit}>
      <div role="radiogroup" aria-label="Your round-up choice" className="mt-1">
        {ROUND_UP_OPTIONS.map((o) => (
          <label key={o.key} className="flex cursor-pointer items-start gap-2 py-1.5 text-sm">
            <input
              type="radio"
              name="round-up-mode"
              value={o.key}
              checked={mode === o.key}
              disabled={!props.pin}
              onChange={() => {
                setMode(o.key);
                setSaved(false);
              }}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[#4a6b57]"
            />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
      {mode === "fixed" ? (
        <div className="mt-1 max-w-44">
          <label htmlFor="round-up-amount" className="block text-sm font-medium">
            Amount to add ($)
          </label>
          <input
            id="round-up-amount"
            value={amount}
            disabled={!props.pin}
            onChange={(e) => {
              setAmount(e.target.value);
              setSaved(false);
            }}
            {...FIELDS.setRoundUpPreference.amountCents}
            type="number"
            inputMode="decimal"
            placeholder="5"
            className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
          />
        </div>
      ) : null}
      {mode !== "none" ? (
        <div className="mt-3 max-w-md">
          <p className="text-sm font-medium">Where should the extra go?</p>
          <p className="mt-1 text-xs text-[var(--dim)]">
            Split the extra between your scouts and the troop reserves by percentage — handy
            if you have more than one scout. The percentages need to add up to 100%, or leave
            them all blank to send everything to the troop reserves. The admin's records show
            the split per scout.
          </p>
          <div className="mt-2 space-y-2">
            {props.scouts.map((s) => (
              <div key={s.id} className="flex items-center justify-between gap-3">
                <label htmlFor={`round-up-split-scout-${s.id}`} className="text-sm">
                  For {s.name}
                </label>
                <span className="flex items-center gap-1">
                  <input
                    id={`round-up-split-scout-${s.id}`}
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={100}
                    value={percents[`scout-${s.id}`] ?? ""}
                    disabled={!props.pin}
                    onChange={(e) => {
                      setPercents((p) => ({ ...p, [`scout-${s.id}`]: e.target.value }));
                      setSaved(false);
                    }}
                    className="w-20 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-right"
                  />
                  <span className="text-sm text-[var(--dim)]">%</span>
                </span>
              </div>
            ))}
            <div className="flex items-center justify-between gap-3">
              <label htmlFor="round-up-split-reserves" className="text-sm">
                Troop reserves (general)
              </label>
              <span className="flex items-center gap-1">
                <input
                  id="round-up-split-reserves"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={100}
                  value={percents.reserves ?? ""}
                  disabled={!props.pin}
                  onChange={(e) => {
                    setPercents((p) => ({ ...p, reserves: e.target.value }));
                    setSaved(false);
                  }}
                  className="w-20 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-right"
                />
                <span className="text-sm text-[var(--dim)]">%</span>
              </span>
            </div>
          </div>
          <p className="mt-1 text-xs text-[var(--dim)]">
            Total so far: {splitTotal}%{splitTotal === 100 ? " ✓" : ""}
          </p>
        </div>
      ) : null}
      {props.subtotalCents > 0 || props.roundUpCents > 0 ? (
        <p className="mt-2 text-sm">
          On this order so far: your items total{" "}
          <span className="font-medium">{formatMoney(props.subtotalCents)}</span>
          {props.roundUpCents > 0 ? (
            <>
              {" "}· your round-up adds{" "}
              <span className="font-medium">{formatMoney(props.roundUpCents)}</span> for the
              troop reserve · you'd pay{" "}
              <span className="font-medium">{formatMoney(props.totalCents)}</span>
            </>
          ) : (
            <> · no round-up added</>
          )}
        </p>
      ) : (
        <p className="mt-2 text-sm text-[var(--dim)]">
          Nothing priced on your part of this order yet — your round-up applies as soon as
          items with prices are on it.
        </p>
      )}
      {props.unpricedCount > 0 ? (
        <p className="mt-1 text-xs text-[var(--dim)]">
          {props.unpricedCount} of your item{props.unpricedCount === 1 ? "" : "s"} don't have a
          price recorded yet, so {props.unpricedCount === 1 ? "it isn't" : "they aren't"}{" "}
          counted in these totals.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <div className="mt-3 flex items-center gap-3">
        <button
          type="submit"
          disabled={save.isPending || !props.pin}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {save.isPending ? "Saving…" : "Save my round-up choice"}
        </button>
        {saved ? <span className="text-sm text-[var(--dim)]">Saved ✓</span> : null}
      </div>
    </form>
  );
}

function BirthdayVisibilityToggle(props: {
  token: string;
  pin: string;
  personType: "scout" | "adult";
  personId: number;
  name: string;
  birthday: string;
  showBirthday: boolean;
}) {
  const queryClient = useQueryClient();
  const [justSaved, setJustSaved] = useState(false);
  const setVis = useMutation({
    mutationFn: async (show: boolean) =>
      await api.setBirthdayVisibility({
        token: props.token,
        personType: props.personType,
        personId: props.personId,
        show,
        pin: props.pin,
      }),
    onSuccess: () => {
      setJustSaved(true);
      queryClient.invalidateQueries();
    },
  });
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-base font-medium">{props.name}</p>
        <p className="flex items-center gap-2 text-sm text-[var(--dim)]">
          {props.birthday ? formatBirthday(props.birthday) : "No birthday recorded yet"}
          {props.birthday ? (
            <span className="rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-xs font-medium text-[var(--text)]">
              {props.showBirthday
                ? "Saved: shown on the troop calendar"
                : "Saved: hidden from other families"}
            </span>
          ) : null}
        </p>
      </div>
      <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={props.showBirthday}
          disabled={!props.birthday || setVis.isPending || !props.pin}
          onChange={(e) => {
            setJustSaved(false);
            setVis.mutate(e.target.checked);
          }}
          aria-label={`Show ${props.name}'s birthday on the troop calendar`}
          className="h-5 w-5 accent-[#4a6b57]"
        />
        Show this birthday on the troop calendar
        {justSaved && !setVis.isPending ? (
          <span className="text-xs text-[var(--dim)]">Saved ✓</span>
        ) : null}
      </label>
      <p className="mt-0.5 text-xs text-[var(--dim)]">
        {!props.birthday
          ? "Once a birthday is recorded, you can choose whether it appears on the calendar other families see."
          : props.showBirthday
            ? "Other families in the troop can see this birthday on the calendar."
            : "Hidden — only you and the troop leaders can see this birthday."}
      </p>
      {setVis.isError ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          That change couldn't save — try again.
        </p>
      ) : null}
    </li>
  );
}

function BirthdaySharing(props: {
  token: string;
  data: Dashboard;
  pin: string;
  // When set, the section shows only this scout's toggle (the scout's own
  // Settings view); without it, only the adult's own toggle (the Me view).
  scout?: Dashboard["myScouts"][number]["scout"];
}) {
  const { token, data } = props;
  if (props.scout) {
    const scout = props.scout;
    return (
      <Section title="Birthdays on the troop calendar">
        <p className="py-1 text-sm text-[var(--dim)]">
          You decide whether {scout.name}'s birthday shows on the troop birthday calendar
          that other families see. Leaders can always see birthdays to plan cards and
          celebrations. The badge shows the choice that's currently saved.
        </p>
        <ul className="divide-y divide-[var(--border)]">
          <BirthdayVisibilityToggle
            token={token}
            pin={props.pin}
            personType="scout"
            personId={scout.id}
            name={scout.name}
            birthday={scout.birthday}
            showBirthday={scout.showBirthday}
          />
        </ul>
      </Section>
    );
  }
  return (
    <Section title="Birthdays on the troop calendar">
      <p className="py-1 text-sm text-[var(--dim)]">
        You decide whether your birthday shows on the troop birthday calendar that other
        families see (in the Roster tab). Leaders can always see birthdays to plan cards and
        celebrations. The badge next to your birthday shows the choice that's currently
        saved.
        {data.myScouts.length > 0
          ? " Use the “Settings for” switcher above to set each scout's birthday sharing in their own view."
          : ""}
      </p>
      {data.me.isAdmin ? (
        <p className="py-1 text-sm text-[var(--dim)]">
          Note for you as admin: you always see every birthday yourself — on the Calendar
          tab, in Admin → People, everywhere — even ones a family keeps hidden, so leaders
          can plan around them. Turning your own birthday off here really does hide it from
          other families; you'll still see it because you're the admin.
        </p>
      ) : null}
      <ul className="divide-y divide-[var(--border)]">
        <BirthdayVisibilityToggle
          token={token}
          pin={props.pin}
          personType="adult"
          personId={data.me.id}
          name={`${data.me.name} (you)`}
          birthday={data.me.birthday}
          showBirthday={data.me.showBirthday}
        />
      </ul>
    </Section>
  );
}

type ProfileValues = {
  allergies: string;
  dietaryRestrictions: string;
  accommodations: string;
  workSchedule: string;
  extracurricularSchedule: string;
};

// Read-only display of the profile details a person (or their family) has
// filled in — used in the admin People lists so the admin can see everyone's
// allergies, dietary restrictions, accommodations, and schedules in one
// place when planning. Renders nothing when every field is blank.
function ProfileDetailsList(props: {
  values: {
    allergies: string;
    dietaryRestrictions: string;
    accommodations: string;
    workSchedule?: string;
    extracurricularSchedule: string;
  };
  naFields?: string[];
}) {
  const v = props.values;
  const na = props.naFields ?? [];
  const rows: Array<{ label: string; text: string }> = [
    { label: "Allergies", text: v.allergies || (na.includes("allergies") ? "N/A" : "") },
    {
      label: "Dietary restrictions",
      text: v.dietaryRestrictions || (na.includes("dietaryRestrictions") ? "N/A" : ""),
    },
    {
      label: "Accommodations",
      text: v.accommodations || (na.includes("accommodations") ? "N/A" : ""),
    },
    ...(v.workSchedule !== undefined
      ? [
          {
            label: "Work schedule",
            text: v.workSchedule || (na.includes("workSchedule") ? "N/A" : ""),
          },
        ]
      : []),
    {
      label: "Extracurricular schedule",
      text: v.extracurricularSchedule || (na.includes("extracurricularSchedule") ? "N/A" : ""),
    },
  ].filter((r) => r.text.trim() !== "");
  if (rows.length === 0) return null;
  return (
    <dl className="mt-1.5 space-y-0.5 text-xs">
      {rows.map((r) => (
        <div key={r.label} className="flex flex-wrap gap-x-1.5">
          <dt className="font-medium text-[var(--dim)]">{r.label}:</dt>
          <dd>{r.text}</dd>
        </div>
      ))}
    </dl>
  );
}

// Editable profile details: allergies, dietary restrictions, accommodation
// requests, and schedules. Adults fill in their own (with a work schedule
// field); a scout's linked adult fills in the scout's (no work schedule).
// Every field is required during setup: either a real answer or the "N/A —
// doesn't apply" checkbox, so nobody has to type a filler response. Saves
// require the adult's current PIN. The admin sees everything in
// Admin → People so she can schedule around it.
function HealthScheduleForm(props: {
  token: string;
  pin: string;
  kind: "adult" | "scout";
  scoutId?: number;
  idPrefix: string;
  initial: ProfileValues;
  naInitial: string[];
}) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<ProfileValues>(props.initial);
  const [na, setNa] = useState<Set<string>>(new Set(props.naInitial));
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: async (payload: { v: ProfileValues; naFields: string[] }) =>
      props.kind === "adult"
        ? await api.updateMyProfile({
            token: props.token,
            ...payload.v,
            naFields: payload.naFields as Array<
              "allergies" | "dietaryRestrictions" | "accommodations" | "workSchedule" | "extracurricularSchedule"
            >,
            pin: props.pin,
          })
        : await api.updateScoutProfile({
            token: props.token,
            scoutId: props.scoutId ?? 0,
            allergies: payload.v.allergies,
            dietaryRestrictions: payload.v.dietaryRestrictions,
            accommodations: payload.v.accommodations,
            extracurricularSchedule: payload.v.extracurricularSchedule,
            naFields: payload.naFields as Array<
              "allergies" | "dietaryRestrictions" | "accommodations" | "extracurricularSchedule"
            >,
            pin: props.pin,
          }),
    onSuccess: () => {
      setSaved(true);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Those details couldn't save — try again."),
  });
  const set = (key: keyof ProfileValues) => (e: { target: { value: string } }) => {
    setSaved(false);
    setValues((prev) => ({ ...prev, [key]: e.target.value }));
  };
  const toggleNa = (key: string, checked: boolean) => {
    setSaved(false);
    setNa((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const fields: Array<{
    key: keyof ProfileValues;
    label: string;
    hint: string;
    spread: Record<string, unknown>;
  }> = [
    {
      key: "allergies",
      label: "Allergies",
      hint: "Food, medicine, insect stings — anything the troop should know about.",
      spread:
        props.kind === "adult" ? FIELDS.updateMyProfile.allergies : FIELDS.updateScoutProfile.allergies,
    },
    {
      key: "dietaryRestrictions",
      label: "Dietary restrictions",
      hint: "Vegetarian, gluten-free, no pork — anything that affects snacks and meals.",
      spread:
        props.kind === "adult"
          ? FIELDS.updateMyProfile.dietaryRestrictions
          : FIELDS.updateScoutProfile.dietaryRestrictions,
    },
    {
      key: "accommodations",
      label: "Accommodation requests",
      hint: "Anything that helps you take part fully — seating, breaks, sensory needs, mobility.",
      spread:
        props.kind === "adult"
          ? FIELDS.updateMyProfile.accommodations
          : FIELDS.updateScoutProfile.accommodations,
    },
    ...(props.kind === "adult"
      ? [
          {
            key: "workSchedule" as const,
            label: "Work schedule",
            hint: "Your usual work days and hours, so troop events can be planned around them.",
            spread: FIELDS.updateMyProfile.workSchedule,
          },
        ]
      : []),
    {
      key: "extracurricularSchedule",
      label:
        props.kind === "adult"
          ? "Extracurricular schedule & availability"
          : "Extracurricular schedule",
      hint:
        props.kind === "adult"
          ? "Other regular commitments, and times you're generally free or busy."
          : "Sports, lessons, and other regular activities, so troop events can be planned around them.",
      spread:
        props.kind === "adult"
          ? FIELDS.updateMyProfile.extracurricularSchedule
          : FIELDS.updateScoutProfile.extracurricularSchedule,
    },
  ];
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const trimmed: ProfileValues = {
          allergies: na.has("allergies") ? "" : values.allergies.trim(),
          dietaryRestrictions: na.has("dietaryRestrictions") ? "" : values.dietaryRestrictions.trim(),
          accommodations: na.has("accommodations") ? "" : values.accommodations.trim(),
          workSchedule: na.has("workSchedule") ? "" : values.workSchedule.trim(),
          extracurricularSchedule: na.has("extracurricularSchedule")
            ? ""
            : values.extracurricularSchedule.trim(),
        };
        const unanswered = fields.filter(
          (f) => trimmed[f.key] === "" && !na.has(f.key),
        );
        if (unanswered.length > 0) {
          setError(
            `Every item needs an answer or an N/A tick — still missing: ${unanswered.map((f) => f.label).join(", ")}.`,
          );
          return;
        }
        save.mutate({ v: trimmed, naFields: [...na].filter((k) => trimmed[k as keyof ProfileValues] === "") });
      }}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {fields.map((f) => (
          <div key={f.key}>
            <label htmlFor={`${props.idPrefix}-${f.key}`} className="block text-sm font-medium">
              {f.label}
            </label>
            <textarea
              id={`${props.idPrefix}-${f.key}`}
              value={na.has(f.key) ? "" : values[f.key]}
              onChange={set(f.key)}
              disabled={na.has(f.key) || !props.pin}
              placeholder={na.has(f.key) ? "Marked N/A" : undefined}
              {...f.spread}
              rows={2}
              className={inputCls}
            />
            <p className="mt-0.5 text-xs text-[var(--dim)]">{f.hint}</p>
            <label className="mt-1 flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={na.has(f.key)}
                disabled={!props.pin}
                onChange={(e) => toggleNa(f.key, e.target.checked)}
                aria-label={`${f.label} doesn't apply — mark N/A`}
                className="h-4 w-4 shrink-0 accent-[#4a6b57]"
              />
              N/A — doesn't apply
            </label>
          </div>
        ))}
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={save.isPending || !props.pin}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {save.isPending ? "Saving…" : "Save details"}
        </button>
        {saved ? <span className="text-sm text-[var(--dim)]">Saved — the admin can see these in Admin.</span> : null}
      </div>
    </form>
  );
}

// The Settings page: everything about an adult's own profile and
// preferences lives here after setup — PIN, contact information and who
// can see it, receipts, round-up, photo opt-in, birthday sharing, and the
// allergy/diet/accommodation/schedule details for them and their scouts.
// Nothing here saves without the adult's current PIN: the page starts
// locked, the PIN is verified with the server to unlock, and every save
// sends it along to be checked again.
// Emergency contacts and the authorized pickup list for one scout, with an
// optional photo of each pickup adult so leaders can verify them at
// pickup. Used on the Settings page (the scout's family, PIN-gated) and in
// Admin → People (the admin, no PIN). Only the scout's family and the
// admin can see any of this — the server enforces it.
function ScoutContactsEditor(props: {
  token: string;
  pin: string;
  scoutId: number;
  scoutName: string;
  adminView?: boolean;
}) {
  const queryClient = useQueryClient();
  const contacts = useQuery({
    queryKey: ["scout-contacts", props.token, props.scoutId],
    queryFn: () => api.getScoutContacts({ token: props.token, scoutId: props.scoutId }),
  });
  const mine = contacts.data?.scouts[0];
  const locked = !props.adminView && !props.pin;
  const [error, setError] = useState("");
  // Emergency-contact form state.
  const [ecId, setEcId] = useState<number | null>(null);
  const [ecName, setEcName] = useState("");
  const [ecRel, setEcRel] = useState("");
  const [ecPhone, setEcPhone] = useState("");
  const [ecNotes, setEcNotes] = useState("");
  // Pickup-person form state.
  const [ppId, setPpId] = useState<number | null>(null);
  const [ppName, setPpName] = useState("");
  const [ppRel, setPpRel] = useState("");
  const [ppPhone, setPpPhone] = useState("");
  const [ppNotes, setPpNotes] = useState("");
  const [ppRemovePhoto, setPpRemovePhoto] = useState(false);
  const [ppHasPhoto, setPpHasPhoto] = useState(false);
  // Not-allowed (restriction) form state.
  const [srId, setSrId] = useState<number | null>(null);
  const [srName, setSrName] = useState("");
  const [srRel, setSrRel] = useState("");
  const [srNotes, setSrNotes] = useState("");
  const onError = (e: unknown) =>
    setError(e instanceof Error ? e.message : "That couldn't save — try again.");
  const saveEc = useMutation({
    mutationFn: async () =>
      await api.saveEmergencyContact({
        token: props.token,
        contactId: ecId,
        scoutId: props.scoutId,
        name: ecName.trim(),
        relationship: ecRel.trim(),
        phone: ecPhone.trim(),
        notes: ecNotes.trim(),
        pin: props.pin,
      }),
    onSuccess: () => {
      setEcId(null);
      setEcName("");
      setEcRel("");
      setEcPhone("");
      setEcNotes("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError,
  });
  const delEc = useMutation({
    mutationFn: async (contactId: number) =>
      await api.deleteEmergencyContact({ token: props.token, contactId, pin: props.pin }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError,
  });
  const savePp = useMutation({
    mutationFn: async () =>
      await api.savePickupPerson({
        token: props.token,
        personId: ppId,
        scoutId: props.scoutId,
        name: ppName.trim(),
        relationship: ppRel.trim(),
        phone: ppPhone.trim(),
        notes: ppNotes.trim(),
        photo: null,
        removePhoto: ppRemovePhoto,
        pin: props.pin,
      }),
    onSuccess: () => {
      setPpId(null);
      setPpName("");
      setPpRel("");
      setPpPhone("");
      setPpNotes("");
      setPpRemovePhoto(false);
      setPpHasPhoto(false);
      setError("");
      queryClient.invalidateQueries();
    },
    onError,
  });
  const delPp = useMutation({
    mutationFn: async (personId: number) =>
      await api.deletePickupPerson({ token: props.token, personId, pin: props.pin }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError,
  });
  const saveSr = useMutation({
    mutationFn: async () =>
      await api.saveScoutRestriction({
        token: props.token,
        restrictionId: srId,
        scoutId: props.scoutId,
        name: srName.trim(),
        relationship: srRel.trim(),
        notes: srNotes.trim(),
        pin: props.pin,
      }),
    onSuccess: () => {
      setSrId(null);
      setSrName("");
      setSrRel("");
      setSrNotes("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError,
  });
  const delSr = useMutation({
    mutationFn: async (restrictionId: number) =>
      await api.deleteScoutRestriction({ token: props.token, restrictionId, pin: props.pin }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError,
  });
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  if (contacts.isPending) return <p className="py-2 text-sm text-[var(--dim)]">Loading contacts…</p>;
  if (contacts.isError || !mine) {
    return <p className="py-2 text-sm text-[var(--danger)]">Contacts couldn't load — try again in a moment.</p>;
  }
  return (
    <div>
      <p className="text-sm font-medium">Emergency contacts</p>
      {mine.emergencyContacts.length === 0 ? (
        <p className="py-1 text-sm text-[var(--dim)]">
          No emergency contacts yet — add at least one below.
        </p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {mine.emergencyContacts.map((c) => (
            <li key={c.id} className="flex flex-wrap items-start justify-between gap-2 py-2">
              <div>
                <p className="text-sm font-medium">
                  {c.name}
                  {c.relationship ? <span className="font-normal text-[var(--dim)]"> · {c.relationship}</span> : null}
                </p>
                {c.phone ? <p className="text-sm">{c.phone}</p> : null}
                {c.notes ? <p className="text-sm text-[var(--dim)]">{c.notes}</p> : null}
              </div>
              <span className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEcId(c.id);
                    setEcName(c.name);
                    setEcRel(c.relationship);
                    setEcPhone(c.phone);
                    setEcNotes(c.notes);
                  }}
                  aria-label={`Edit emergency contact ${c.name}`}
                  className="rounded-lg bg-[var(--surface-alt)] px-3 py-1 text-sm"
                >
                  Edit
                </button>
                <button
                  type="button"
                  disabled={delEc.isPending}
                  onClick={() => delEc.mutate(c.id)}
                  aria-label={`Remove emergency contact ${c.name}`}
                  className="rounded-lg px-2 py-1 text-sm text-[var(--danger)]"
                >
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!ecName.trim()) {
            setError("Add the emergency contact's name first.");
            return;
          }
          saveEc.mutate();
        }}
        className="mt-2 rounded-xl bg-[var(--surface-alt)] p-3"
      >
        <p className="text-sm font-medium">{ecId ? "Edit emergency contact" : "Add an emergency contact"}</p>
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={`ec-name-${props.scoutId}`} className="block text-sm font-medium">Name</label>
            <input id={`ec-name-${props.scoutId}`} value={ecName} onChange={(e) => setEcName(e.target.value)} {...FIELDS.saveEmergencyContact.name} className={inputCls} />
          </div>
          <div>
            <label htmlFor={`ec-rel-${props.scoutId}`} className="block text-sm font-medium">Relationship</label>
            <input id={`ec-rel-${props.scoutId}`} value={ecRel} onChange={(e) => setEcRel(e.target.value)} {...FIELDS.saveEmergencyContact.relationship} placeholder="e.g. Grandmother" className={inputCls} />
          </div>
          <div>
            <label htmlFor={`ec-phone-${props.scoutId}`} className="block text-sm font-medium">Phone</label>
            <input id={`ec-phone-${props.scoutId}`} value={ecPhone} onChange={(e) => setEcPhone(e.target.value)} {...FIELDS.saveEmergencyContact.phone} className={inputCls} />
          </div>
          <div>
            <label htmlFor={`ec-notes-${props.scoutId}`} className="block text-sm font-medium">Notes (optional)</label>
            <input id={`ec-notes-${props.scoutId}`} value={ecNotes} onChange={(e) => setEcNotes(e.target.value)} {...FIELDS.saveEmergencyContact.notes} className={inputCls} />
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3">
          <button type="submit" disabled={saveEc.isPending || locked} className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white disabled:opacity-60">
            {saveEc.isPending ? "Saving…" : ecId ? "Save contact" : "Add contact"}
          </button>
          {ecId ? (
            <button type="button" onClick={() => { setEcId(null); setEcName(""); setEcRel(""); setEcPhone(""); setEcNotes(""); }} className="rounded-lg bg-[var(--surface)] px-3 py-2 text-sm">
              Cancel edit
            </button>
          ) : null}
        </div>
      </form>

      <p className="mt-5 text-sm font-medium">Authorized pickup list</p>
      <p className="text-sm text-[var(--dim)]">
        Only these people may pick {props.scoutName} up. Photos of pickup adults are on hold
        for now — they'll be added once the troop's bank account is set up; until then leaders
        verify by name and phone.
      </p>
      {mine.pickupPeople.length === 0 ? (
        <p className="py-1 text-sm text-[var(--dim)]">Nobody is on the pickup list yet.</p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {mine.pickupPeople.map((p) => (
            <li key={p.id} className="flex flex-wrap items-start gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">
                  {p.name}
                  {p.relationship ? <span className="font-normal text-[var(--dim)]"> · {p.relationship}</span> : null}
                </p>
                {p.phone ? <p className="text-sm">{p.phone}</p> : null}
                {p.notes ? <p className="text-sm text-[var(--dim)]">{p.notes}</p> : null}
              </div>
              <span className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPpId(p.id);
                    setPpName(p.name);
                    setPpRel(p.relationship);
                    setPpPhone(p.phone);
                    setPpNotes(p.notes);
                    setPpRemovePhoto(false);
                    setPpHasPhoto(p.hasPhoto);
                  }}
                  aria-label={`Edit pickup person ${p.name}`}
                  className="rounded-lg bg-[var(--surface-alt)] px-3 py-1 text-sm"
                >
                  Edit
                </button>
                <button
                  type="button"
                  disabled={delPp.isPending}
                  onClick={() => delPp.mutate(p.id)}
                  aria-label={`Remove ${p.name} from the pickup list`}
                  className="rounded-lg px-2 py-1 text-sm text-[var(--danger)]"
                >
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!ppName.trim()) {
            setError("Add the pickup person's name first.");
            return;
          }
          savePp.mutate();
        }}
        className="mt-2 rounded-xl bg-[var(--surface-alt)] p-3"
      >
        <p className="text-sm font-medium">{ppId ? "Edit pickup person" : "Add to the pickup list"}</p>
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={`pp-name-${props.scoutId}`} className="block text-sm font-medium">Name</label>
            <input id={`pp-name-${props.scoutId}`} value={ppName} onChange={(e) => setPpName(e.target.value)} {...FIELDS.savePickupPerson.name} className={inputCls} />
          </div>
          <div>
            <label htmlFor={`pp-rel-${props.scoutId}`} className="block text-sm font-medium">Relationship</label>
            <input id={`pp-rel-${props.scoutId}`} value={ppRel} onChange={(e) => setPpRel(e.target.value)} {...FIELDS.savePickupPerson.relationship} placeholder="e.g. Dad, Aunt" className={inputCls} />
          </div>
          <div>
            <label htmlFor={`pp-phone-${props.scoutId}`} className="block text-sm font-medium">Phone (optional)</label>
            <input id={`pp-phone-${props.scoutId}`} value={ppPhone} onChange={(e) => setPpPhone(e.target.value)} {...FIELDS.savePickupPerson.phone} className={inputCls} />
          </div>
          <div>
            <label htmlFor={`pp-notes-${props.scoutId}`} className="block text-sm font-medium">Notes (optional)</label>
            <input id={`pp-notes-${props.scoutId}`} value={ppNotes} onChange={(e) => setPpNotes(e.target.value)} {...FIELDS.savePickupPerson.notes} className={inputCls} />
          </div>
        </div>
        <div className="mt-3">
          <p className="text-sm text-[var(--dim)]">
            Photos for pickup verification are on hold — they'll be added once the troop's
            bank account is set up.
          </p>
          {ppHasPhoto ? (
            <label className="mt-2 flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={ppRemovePhoto}
                onChange={(e) => setPpRemovePhoto(e.target.checked)}
                aria-label="Remove the saved photo"
                className="h-4 w-4 accent-[#4a6b57]"
              />
              Remove the photo saved earlier
            </label>
          ) : null}
        </div>
        <div className="mt-3 flex items-center gap-3">
          <button type="submit" disabled={savePp.isPending || locked} className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white disabled:opacity-60">
            {savePp.isPending ? "Saving…" : ppId ? "Save pickup person" : "Add to pickup list"}
          </button>
          {ppId ? (
            <button type="button" onClick={() => { setPpId(null); setPpName(""); setPpRel(""); setPpPhone(""); setPpNotes(""); setPpRemovePhoto(false); setPpHasPhoto(false); }} className="rounded-lg bg-[var(--surface)] px-3 py-2 text-sm">
              Cancel edit
            </button>
          ) : null}
        </div>
      </form>

      <p className="mt-5 text-sm font-medium">Not allowed around {props.scoutName}</p>
      <p className="text-sm text-[var(--dim)]">
        Anyone who must NOT be around {props.scoutName} — at pickup, meetings, or events.
        Only you and the admin can see this list; other families never do.
      </p>
      {mine.restrictions.length === 0 ? (
        <p className="py-1 text-sm text-[var(--dim)]">Nobody is on this list.</p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {mine.restrictions.map((r) => (
            <li key={r.id} className="flex flex-wrap items-start gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">
                  {r.name}
                  {r.relationship ? <span className="font-normal text-[var(--dim)]"> · {r.relationship}</span> : null}
                </p>
                {r.notes ? <p className="text-sm text-[var(--dim)]">{r.notes}</p> : null}
              </div>
              <span className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setSrId(r.id);
                    setSrName(r.name);
                    setSrRel(r.relationship);
                    setSrNotes(r.notes);
                  }}
                  aria-label={`Edit not-allowed entry ${r.name}`}
                  className="rounded-lg bg-[var(--surface-alt)] px-3 py-1 text-sm"
                >
                  Edit
                </button>
                <button
                  type="button"
                  disabled={delSr.isPending}
                  onClick={() => delSr.mutate(r.id)}
                  aria-label={`Remove ${r.name} from the not-allowed list`}
                  className="rounded-lg px-2 py-1 text-sm text-[var(--danger)]"
                >
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!srName.trim()) {
            setError("Add the person's name first.");
            return;
          }
          saveSr.mutate();
        }}
        className="mt-2 rounded-xl bg-[var(--surface-alt)] p-3"
      >
        <p className="text-sm font-medium">{srId ? "Edit not-allowed entry" : "Add someone who is not allowed"}</p>
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={`sr-name-${props.scoutId}`} className="block text-sm font-medium">Name</label>
            <input id={`sr-name-${props.scoutId}`} value={srName} onChange={(e) => setSrName(e.target.value)} {...FIELDS.saveScoutRestriction.name} className={inputCls} />
          </div>
          <div>
            <label htmlFor={`sr-rel-${props.scoutId}`} className="block text-sm font-medium">Relationship (optional)</label>
            <input id={`sr-rel-${props.scoutId}`} value={srRel} onChange={(e) => setSrRel(e.target.value)} {...FIELDS.saveScoutRestriction.relationship} placeholder="e.g. Non-custodial parent, former neighbor" className={inputCls} />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor={`sr-notes-${props.scoutId}`} className="block text-sm font-medium">Note for the admin (optional)</label>
            <input id={`sr-notes-${props.scoutId}`} value={srNotes} onChange={(e) => setSrNotes(e.target.value)} {...FIELDS.saveScoutRestriction.notes} placeholder="e.g. Court order in place; call the admin if seen at an event" className={inputCls} />
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3">
          <button type="submit" disabled={saveSr.isPending || locked} className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white disabled:opacity-60">
            {saveSr.isPending ? "Saving…" : srId ? "Save entry" : "Add to the list"}
          </button>
          {srId ? (
            <button type="button" onClick={() => { setSrId(null); setSrName(""); setSrRel(""); setSrNotes(""); }} className="rounded-lg bg-[var(--surface)] px-3 py-2 text-sm">
              Cancel edit
            </button>
          ) : null}
        </div>
      </form>
      {locked ? (
        <p className="mt-2 text-sm text-[var(--dim)]">Unlock Settings with your PIN (top of this page) to make changes here.</p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Set/change the member's personal login codeword (Settings page, and the
// save re-checks the current PIN server-side like every Settings save).
function CodewordForm(props: { token: string; pin: string; hasCodeword: boolean }) {
  const queryClient = useQueryClient();
  const [codeword, setCodeword] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: async () => await api.setCodeword({ token: props.token, pin: props.pin, codeword: codeword.trim() }),
    onSuccess: () => {
      setSaved(true);
      setError("");
      setCodeword("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not save your codeword."),
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setError("");
        setSaved(false);
        if (codeword.trim().length < 4) {
          setError("Your codeword needs at least 4 characters.");
          return;
        }
        save.mutate();
      }}
    >
      <p className="text-sm">
        {props.hasCodeword ? (
          <>You have a codeword set. Enter a new one here to replace it.</>
        ) : (
          <>You haven't set a codeword yet.</>
        )}
      </p>
      <div className="mt-2 flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="settings-codeword" className="block text-sm font-medium">
            {props.hasCodeword ? "New codeword" : "Codeword"}
          </label>
          <input
            id="settings-codeword"
            type="text"
            autoComplete="off"
            {...FIELDS.setCodeword.codeword}
            value={codeword}
            onChange={(e) => setCodeword(e.target.value)}
            className="mt-1 w-64 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
            placeholder="e.g. a favorite word or phrase"
          />
        </div>
        <button
          type="submit"
          disabled={save.isPending || !props.pin}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {save.isPending ? "Saving…" : "Save codeword"}
        </button>
        {saved ? <span className="text-sm text-[var(--dim)]">Saved ✓</span> : null}
      </div>
      {!props.pin ? (
        <p className="mt-2 text-xs text-[var(--dim)]">
          Unlock your settings with your PIN above before saving.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </form>
  );
}

// Background-check / driving-record indications (Settings page; the save
// re-checks the current PIN server-side like every Settings save).
function ComplianceForm(props: {
  token: string;
  pin: string;
  backgroundCheck: string;
  drivingRecord: string;
}) {
  const queryClient = useQueryClient();
  const [backgroundCheck, setBackgroundCheck] = useState(props.backgroundCheck);
  const [drivingRecord, setDrivingRecord] = useState(props.drivingRecord);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: async () =>
      await api.updateMyCompliance({
        token: props.token,
        pin: props.pin,
        backgroundCheck: backgroundCheck === "no" ? "no" : "yes",
        drivingRecord: drivingRecord === "no" ? "no" : "yes",
      }),
    onSuccess: () => {
      setSaved(true);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not save those indications."),
  });
  const selectCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setError("");
        setSaved(false);
        if (backgroundCheck !== "yes" && backgroundCheck !== "no") {
          setError("Choose yes or no for the background check.");
          return;
        }
        if (drivingRecord !== "yes" && drivingRecord !== "no") {
          setError("Choose yes or no for the driving record.");
          return;
        }
        save.mutate();
      }}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="settings-bg-check" className="block text-sm font-medium">
            Background check on file with GS corporate
          </label>
          <select
            id="settings-bg-check"
            value={backgroundCheck}
            onChange={(e) => setBackgroundCheck(e.target.value)}
            className={selectCls}
          >
            <option value="">Not indicated yet</option>
            <option value="yes">Yes — on file</option>
            <option value="no">No — not on file</option>
          </select>
        </div>
        <div>
          <label htmlFor="settings-driving" className="block text-sm font-medium">
            Driving record on file with GS corporate
          </label>
          <select
            id="settings-driving"
            value={drivingRecord}
            onChange={(e) => setDrivingRecord(e.target.value)}
            className={selectCls}
          >
            <option value="">Not indicated yet</option>
            <option value="yes">Yes — on file</option>
            <option value="no">No — not on file</option>
          </select>
        </div>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={save.isPending || !props.pin}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {save.isPending ? "Saving…" : "Save"}
        </button>
        {saved ? <span className="text-sm text-[var(--dim)]">Saved ✓</span> : null}
        {!props.pin ? (
          <span className="text-xs text-[var(--dim)]">
            Unlock your settings with your PIN above before saving.
          </span>
        ) : null}
      </div>
    </form>
  );
}

// The adult's own clothing sizes (Settings → Me): shirt, bottoms, and
// shoe size, saved on their profile so adult apparel orders can
// auto-fill. Saving sends only the sizes — health/schedule details are
// never touched.
function MySizesForm(props: {
  token: string;
  pin: string;
  initial: { shirtSize: string; bottomsSize: string; shoeSize: string };
}) {
  const queryClient = useQueryClient();
  const [shirtSize, setShirtSize] = useState(props.initial.shirtSize);
  const [bottomsSize, setBottomsSize] = useState(props.initial.bottomsSize);
  const [shoeSize, setShoeSize] = useState(props.initial.shoeSize);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: async () =>
      await api.updateMyProfile({
        token: props.token,
        shirtSize: shirtSize.trim(),
        bottomsSize: bottomsSize.trim(),
        shoeSize: shoeSize.trim(),
        pin: props.pin,
      }),
    onSuccess: () => {
      setSaved(true);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Those sizes couldn't save — try again."),
  });
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(false);
        save.mutate();
      }}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <label htmlFor="my-shirt-size" className="block text-sm font-medium">
            Shirt size
          </label>
          <input
            id="my-shirt-size"
            value={shirtSize}
            disabled={!props.pin}
            onChange={(e) => {
              setShirtSize(e.target.value);
              setSaved(false);
            }}
            {...FIELDS.updateMyProfile.shirtSize}
            placeholder="e.g. Medium"
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="my-bottoms-size" className="block text-sm font-medium">
            Bottoms size
          </label>
          <input
            id="my-bottoms-size"
            value={bottomsSize}
            disabled={!props.pin}
            onChange={(e) => {
              setBottomsSize(e.target.value);
              setSaved(false);
            }}
            {...FIELDS.updateMyProfile.bottomsSize}
            placeholder="e.g. 10"
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="my-shoe-size" className="block text-sm font-medium">
            Shoe size
          </label>
          <input
            id="my-shoe-size"
            value={shoeSize}
            disabled={!props.pin}
            onChange={(e) => {
              setShoeSize(e.target.value);
              setSaved(false);
            }}
            {...FIELDS.updateMyProfile.shoeSize}
            placeholder="e.g. 8"
            className={inputCls}
          />
        </div>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <div className="mt-3 flex items-center gap-3">
        <button
          type="submit"
          disabled={save.isPending || !props.pin}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {save.isPending ? "Saving…" : "Save my sizes"}
        </button>
        {saved ? <span className="text-sm text-[var(--dim)]">Saved ✓</span> : null}
      </div>
    </form>
  );
}

// A scout's clothing sizes (Settings → the scout's view): shirt, bottoms,
// and shoe size, saved on the scout's profile so troop orders for her
// auto-fill the right size for the item. Saving sends only the sizes —
// health/schedule details are never touched.
function ScoutSizesForm(props: {
  token: string;
  pin: string;
  scout: { id: number; shirtSize: string; bottomsSize: string; shoeSize: string };
}) {
  const queryClient = useQueryClient();
  const [shirtSize, setShirtSize] = useState(props.scout.shirtSize);
  const [bottomsSize, setBottomsSize] = useState(props.scout.bottomsSize);
  const [shoeSize, setShoeSize] = useState(props.scout.shoeSize);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: async () =>
      await api.updateScoutProfile({
        token: props.token,
        scoutId: props.scout.id,
        shirtSize: shirtSize.trim(),
        bottomsSize: bottomsSize.trim(),
        shoeSize: shoeSize.trim(),
        pin: props.pin,
      }),
    onSuccess: () => {
      setSaved(true);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Those sizes couldn't save — try again."),
  });
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  const idBase = `scout-sizes-${props.scout.id}`;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(false);
        save.mutate();
      }}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <label htmlFor={`${idBase}-shirt`} className="block text-sm font-medium">
            Shirt size
          </label>
          <input
            id={`${idBase}-shirt`}
            value={shirtSize}
            disabled={!props.pin}
            onChange={(e) => {
              setShirtSize(e.target.value);
              setSaved(false);
            }}
            {...FIELDS.updateScoutProfile.shirtSize}
            placeholder="e.g. Small"
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor={`${idBase}-bottoms`} className="block text-sm font-medium">
            Bottoms size
          </label>
          <input
            id={`${idBase}-bottoms`}
            value={bottomsSize}
            disabled={!props.pin}
            onChange={(e) => {
              setBottomsSize(e.target.value);
              setSaved(false);
            }}
            {...FIELDS.updateScoutProfile.bottomsSize}
            placeholder="e.g. Kids 10"
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor={`${idBase}-shoe`} className="block text-sm font-medium">
            Shoe size
          </label>
          <input
            id={`${idBase}-shoe`}
            value={shoeSize}
            disabled={!props.pin}
            onChange={(e) => {
              setShoeSize(e.target.value);
              setSaved(false);
            }}
            {...FIELDS.updateScoutProfile.shoeSize}
            placeholder="e.g. 3"
            className={inputCls}
          />
        </div>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <div className="mt-3 flex items-center gap-3">
        <button
          type="submit"
          disabled={save.isPending || !props.pin}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {save.isPending ? "Saving…" : "Save sizes"}
        </button>
        {saved ? <span className="text-sm text-[var(--dim)]">Saved ✓</span> : null}
      </div>
    </form>
  );
}

// A small pill toggle button, matching the repository filter chips.
function ChipButton(props: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={props.active}
      onClick={props.onClick}
      className={`rounded-full px-3.5 py-1.5 text-sm ${
        props.active
          ? "bg-[var(--accent)] text-white"
          : "bg-[var(--surface-alt)] text-[var(--text)]"
      }`}
    >
      {props.label}
    </button>
  );
}

// One person's favorite order items (Settings): saved per member and
// per scout, used for quick ordering and — when the person's birthday
// is shared with the troop — as birthday gift ideas. PIN-gated like the
// rest of Settings (the server checks the PIN on every change).
function FavoritesSection(props: {
  token: string;
  pin: string;
  subjectType: "adult" | "scout";
  subjectId: number;
  subjectName: string;
}) {
  const queryClient = useQueryClient();
  const favorites = useQuery({
    queryKey: ["my-favorites", props.token],
    queryFn: () => api.getMyFavorites({ token: props.token }),
  });
  const catalog = useQuery({
    queryKey: ["order-catalog", props.token],
    queryFn: () => api.getOrderCatalog({ token: props.token }),
  });
  const [itemName, setItemName] = useState("");
  const [error, setError] = useState("");
  const mine = (favorites.data?.favorites ?? []).filter(
    (f) => f.subjectType === props.subjectType && f.subjectId === props.subjectId,
  );
  // Badges aren't favorites — they're assigned by the admin when earned
  // or applied for, so only catalog items are offered here. (Members'
  // catalog only carries items that have a shop link.)
  const options = (catalog.data?.catalog ?? [])
    .map((c) => c.name)
    .filter((name) => !mine.some((f) => f.itemName === name));
  const add = useMutation({
    mutationFn: async () =>
      await api.addFavorite({
        token: props.token,
        subjectType: props.subjectType,
        subjectId: props.subjectId,
        itemName,
        pin: props.pin,
      }),
    onSuccess: () => {
      setItemName("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (err) =>
      setError(err instanceof Error ? err.message : "That favorite couldn't be saved."),
  });
  const remove = useMutation({
    mutationFn: async (favoriteId: number) =>
      await api.removeFavorite({ token: props.token, favoriteId, pin: props.pin }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (err) =>
      setError(err instanceof Error ? err.message : "That favorite couldn't be removed."),
  });
  const locked = !props.pin;
  return (
    <Section title={`Favorite items — ${props.subjectName}`}>
      <p className="py-1 text-sm text-[var(--dim)]">
        {`${props.subjectName}'s favorite order items, for quick ordering. You can also save them right on the Troop Order page — tap "☆ Favorite" on any item there. When ${props.subjectName}'s birthday is shared with the troop, these also show up as birthday gift ideas.`}
      </p>
      {mine.length === 0 ? (
        <p className="py-1 text-sm text-[var(--dim)]">No favorites saved yet.</p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {mine.map((f) => (
            <li key={f.id} className="flex items-center justify-between gap-2 py-2">
              <span className="text-sm">{f.itemName}</span>
              <button
                type="button"
                disabled={locked || remove.isPending}
                onClick={() => remove.mutate(f.id)}
                aria-label={`Remove ${f.itemName} from ${props.subjectName}'s favorites`}
                className="rounded-lg px-3 py-1.5 text-sm text-[var(--danger)] underline disabled:opacity-60"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <div className="min-w-52 flex-1">
          <label
            htmlFor={`fav-add-${props.subjectType}-${props.subjectId}`}
            className="block text-sm font-medium"
          >
            Add a favorite item
          </label>
          <select
            id={`fav-add-${props.subjectType}-${props.subjectId}`}
            value={itemName}
            onChange={(ev) => setItemName(ev.target.value)}
            disabled={locked || catalog.isPending}
            className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
          >
            <option value="">
              {catalog.isPending ? "Loading items…" : "Choose an item…"}
            </option>
            {options.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          disabled={locked || !itemName || add.isPending}
          onClick={() => {
            if (!itemName) {
              setError("Choose an item first.");
              return;
            }
            add.mutate();
          }}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
        >
          {add.isPending ? "Saving…" : "Save favorite"}
        </button>
      </div>
      {locked ? (
        <p className="mt-1 text-xs text-[var(--dim)]">
          Unlock settings with your PIN above to change favorites.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

// The funds designated specifically for one person (Settings): gifts
// added to their account, plus — for a scout — the round-up amounts
// members designated to that scout from their troop orders. General
// troop-reserve funds and other people's funds are never counted here.
function AccountFundsSection(props: {
  token: string;
  subjectType: "adult" | "scout";
  subjectId: number;
  subjectName: string;
}) {
  const funds = useQuery({
    queryKey: ["account-funds", props.token],
    queryFn: () => api.getAccountFunds({ token: props.token }),
  });
  const mine = (funds.data?.funds ?? []).filter(
    (f) => f.subjectType === props.subjectType && f.subjectId === props.subjectId,
  );
  const giftsTotal = mine.reduce((n, f) => n + f.amountCents, 0);
  const designatedRoundUp =
    props.subjectType === "scout"
      ? (funds.data?.designatedRoundUps ?? []).find((d) => d.scoutId === props.subjectId)
          ?.cents ?? 0
      : 0;
  const available = giftsTotal + designatedRoundUp;
  return (
    <Section title={`Available funds — ${props.subjectName}`}>
      <p className="py-1 text-sm text-[var(--dim)]">
        {`Funds designated specifically for ${props.subjectName} — not troop-wide funds and not anyone else's.`}
      </p>
      {funds.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading funds…</p>
      ) : (
        <>
          <p className="py-1 text-lg font-medium">{formatMoney(available)}</p>
          {designatedRoundUp > 0 ? (
            <p className="text-sm text-[var(--dim)]">
              {`That is ${formatMoney(giftsTotal)} added to the account as gifts, plus ${formatMoney(designatedRoundUp)} designated from members' order round-ups.`}
            </p>
          ) : null}
          {mine.length === 0 ? (
            <p className="py-1 text-sm text-[var(--dim)]">
              {`No funds have been added to ${props.subjectName}'s account yet.`}
            </p>
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {mine.map((f) => (
                <li key={f.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                  <div>
                    <p className="text-sm font-medium">{formatMoney(f.amountCents)}</p>
                    <p className="text-xs text-[var(--dim)]">
                      {`From ${f.giverName}${f.note ? ` — ${f.note}` : ""}`}
                    </p>
                  </div>
                  <p className="text-xs text-[var(--dim)]">
                    {formatDate(f.createdAt.slice(0, 10))}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Section>
  );
}

// Optional holiday designations + religious affiliation (Settings →
// Me). Clearly optional and NOT part of the required profile setup: it
// exists for information purposes only, to help the troop keep an
// inclusive environment suited for all scouts, and only the admin can
// see it — like the other private profile details.
function HolidayPreferencesForm(props: { token: string; pin: string }) {
  const prefs = useQuery({
    queryKey: ["my-holiday-preferences", props.token],
    queryFn: () => api.getMyHolidayPreferences({ token: props.token }),
  });
  if (prefs.isPending) {
    return <p className="py-2 text-sm text-[var(--dim)]">Loading…</p>;
  }
  if (prefs.isError || !prefs.data) {
    return (
      <p className="py-2 text-sm text-[var(--danger)]">
        These preferences couldn't load — try again in a moment.
      </p>
    );
  }
  return (
    <HolidayPreferencesInner
      key={`${prefs.data.religiousAffiliation}|${prefs.data.observances
        .map((o) => `${o.holidayKey}:${o.observes ? 1 : 0}`)
        .join(",")}`}
      token={props.token}
      pin={props.pin}
      holidays={prefs.data.holidays}
      initialAffiliation={prefs.data.religiousAffiliation}
      initialObservances={prefs.data.observances}
    />
  );
}

function HolidayPreferencesInner(props: {
  token: string;
  pin: string;
  holidays: Array<{ key: string; name: string }>;
  initialAffiliation: string;
  initialObservances: Array<{ holidayKey: string; observes: boolean }>;
}) {
  const queryClient = useQueryClient();
  const [affiliation, setAffiliation] = useState(props.initialAffiliation);
  const [choices, setChoices] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const o of props.initialObservances) out[o.holidayKey] = o.observes ? "observe" : "not";
    return out;
  });
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: async () =>
      await api.setHolidayPreferences({
        token: props.token,
        pin: props.pin,
        religiousAffiliation: affiliation.trim(),
        observances: Object.entries(choices)
          .filter(([, v]) => v !== "")
          .map(([holidayKey, v]) => ({ holidayKey, observes: v === "observe" })),
      }),
    onSuccess: () => {
      setError("");
      setSaved(true);
      queryClient.invalidateQueries();
    },
    onError: (err) =>
      setError(err instanceof Error ? err.message : "Those preferences couldn't be saved."),
  });
  const locked = !props.pin;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(false);
        save.mutate();
      }}
    >
      <div>
        <label htmlFor="holiday-affiliation" className="block text-sm font-medium">
          Religious affiliation (optional)
        </label>
        <input
          id="holiday-affiliation"
          type="text"
          {...FIELDS.setHolidayPreferences.religiousAffiliation}
          value={affiliation}
          onChange={(e) => setAffiliation(e.target.value)}
          disabled={locked}
          placeholder="Only if you'd like to share it"
          className="mt-1 w-full max-w-md rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 disabled:opacity-60"
        />
      </div>
      <ul className="mt-3 divide-y divide-[var(--border)]">
        {props.holidays.map((h) => (
          <li key={h.key} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="text-sm">{h.name}</span>
            <select
              aria-label={`Do you observe ${h.name}?`}
              value={choices[h.key] ?? ""}
              disabled={locked}
              onChange={(e) =>
                setChoices((prev) => ({ ...prev, [h.key]: e.target.value }))
              }
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm disabled:opacity-60"
            >
              <option value="">No answer</option>
              <option value="observe">I observe it</option>
              <option value="not">I don't observe it</option>
            </select>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={locked || save.isPending}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
        >
          {save.isPending ? "Saving…" : "Save holiday preferences"}
        </button>
        {saved ? <span className="text-sm">Saved ✓</span> : null}
        {locked ? (
          <span className="text-xs text-[var(--dim)]">
            Unlock settings with your PIN above to change these.
          </span>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function SettingsTab(props: { token: string; data: Dashboard }) {
  const { token, data } = props;
  const [pin, setPin] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [unlockError, setUnlockError] = useState("");
  const verify = useMutation({
    mutationFn: async () => await api.verifyCurrentPin({ token, pin }),
    onSuccess: () => {
      setUnlocked(true);
      setUnlockError("");
    },
    onError: (e) =>
      setUnlockError(e instanceof Error ? e.message : "That PIN didn't match — settings stay locked."),
  });
  const order = useQuery({
    queryKey: ["order-items", token],
    queryFn: () => api.getOrderItems({ token }),
  });
  const effectivePin = unlocked ? pin : "";
  const lock = () => {
    setUnlocked(false);
    setPin("");
  };
  // Settings shows one person at a time: "Me" (the adult's own settings)
  // or one of their scouts, picked with the "Settings for" switcher, so
  // the page isn't one long scroll of everybody's forms.
  const [person, setPerson] = useState<"me" | number>("me");
  const selectedScout =
    person !== "me"
      ? data.myScouts.find(({ scout }) => scout.id === person)?.scout
      : undefined;
  return (
    <div>
      <Section title="Unlock your settings">
        <p className="py-1 text-sm text-[var(--dim)]">
          Your profile and preferences are protected by your PIN. Enter your current PIN to
          unlock this page — changes can't be saved without it. Lock the page again when
          you're done, especially on a shared device.
        </p>
        {unlocked ? (
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <p className="rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-sm">
              Unlocked — you can edit everything below.
            </p>
            <button
              type="button"
              onClick={lock}
              className="rounded-lg bg-[var(--surface-alt)] px-4 py-2 text-sm font-medium"
            >
              Lock settings
            </button>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!pin) {
                setUnlockError("Enter your current PIN first.");
                return;
              }
              verify.mutate();
            }}
            className="mt-2 flex flex-wrap items-end gap-3"
          >
            <div>
              <label htmlFor="settings-pin" className="block text-sm font-medium">
                Current PIN
              </label>
              <input
                id="settings-pin"
                type="password"
                inputMode="numeric"
                {...FIELDS.verifyCurrentPin.pin}
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                className="mt-1 w-44 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
              />
            </div>
            <button
              type="submit"
              disabled={verify.isPending}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
            >
              {verify.isPending ? "Checking…" : "Unlock"}
            </button>
          </form>
        )}
        {unlockError ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {unlockError}
          </p>
        ) : null}
        {!data.me.email || !data.me.phone || !data.me.address ? (
          <p className="mt-2 text-sm text-[var(--danger)]">
            Your contact information is incomplete — email, phone, and address are all
            required. Add them under Contact information below.
          </p>
        ) : null}
      </Section>

      {data.myScouts.length > 0 ? (
        <div
          className="mt-5 flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Whose settings to show"
        >
          <span className="text-sm font-medium">Settings for:</span>
          <ChipButton label="Me" active={!selectedScout} onClick={() => setPerson("me")} />
          {data.myScouts.map(({ scout }) => (
            <ChipButton
              key={scout.id}
              label={scout.name}
              active={selectedScout?.id === scout.id}
              onClick={() => setPerson(scout.id)}
            />
          ))}
        </div>
      ) : null}

      {!selectedScout ? (
        <>
      <Section title="Your PIN">
        <p className="py-1 text-sm text-[var(--dim)]">
          Change the PIN you log in with. You'll need your current one — and after a change,
          this page locks again so you can unlock with the new PIN.
        </p>
        <div className="mt-2">
          <ChangePinForm token={token} idPrefix="settings" onChanged={lock} />
        </div>
      </Section>

      <Section title="Your login codeword">
        <p className="py-1 text-sm text-[var(--dim)]">
          Your second factor for logging in. You'll enter this codeword after your PIN when
          you log in from a new device or browser, or when it's been more than 12 hours
          since you last entered it on that device — the site doesn't send login emails or
          codes, so this word is what proves it's you. Pick a word or short
          phrase you'll remember but others won't guess, and remember it's case-sensitive:
          you'll type it exactly as you set it. You get 5 tries at login before it locks; if
          it locks or you forget it, the admin can give you a temporary codeword directly.
          The admin can also look your codeword up for you, and every time an admin views
          PINs and codewords the site records who looked and whose record it was.
        </p>
        <div className="mt-2">
          <CodewordForm token={token} pin={effectivePin} hasCodeword={data.me.hasCodeword} />
        </div>
      </Section>

      <Section title="Background check & driving record">
        <p className="py-1 text-sm text-[var(--dim)]">
          Whether you have a background check and a driving record on file with Girl Scouts
          corporate. The admin sees these so she knows who is cleared to volunteer and drive.
        </p>
        <div className="mt-2">
          <ComplianceForm
            token={token}
            pin={effectivePin}
            backgroundCheck={data.me.backgroundCheck}
            drivingRecord={data.me.drivingRecord}
          />
        </div>
      </Section>

      <Section title="Contact information">
        <p className="py-1 text-sm text-[var(--dim)]">
          The admin always sees your email, phone, and address. You choose whether the rest of
          the troop sees them on the Roster or whether they stay admin-only.
        </p>
        <div className="mt-2">
          <ContactInfoForm
            token={token}
            pin={effectivePin}
            idPrefix="settings-contact"
            initial={{
              email: data.me.email,
              phone: data.me.phone,
              address: data.me.address,
              contactSharing: data.me.contactSharing,
            }}
          />
        </div>
      </Section>

      <Section title="Your receipts">
        <p className="py-1 text-sm text-[var(--dim)]">
          Which receipts you'd like the admin to send you — for the items you order through the
          troop, for donations you make (including round-up contributions), for both, or none.
        </p>
        <ReceiptPreferencePicker
          token={token}
          value={data.me.receiptPreference}
          idPrefix="settings"
          pin={effectivePin}
        />
      </Section>

      <Section title="Round up for the troop reserve">
        <p className="py-1 text-sm text-[var(--dim)]">
          Round up what you owe on troop orders — each item or your total up to the next $5,
          or a set amount — and the extra builds the troop's financial reserve.
        </p>
        {order.data ? (
          <RoundUpForm
            key={`${order.data.myRoundUp.mode}-${order.data.myRoundUp.fixedAmountCents}-${order.data.myRoundUp.allocations.map((a) => `${a.scoutId ?? "reserves"}:${a.percent}`).join(",")}`}
            token={token}
            pin={effectivePin}
            mode={order.data.myRoundUp.mode}
            fixedAmountCents={order.data.myRoundUp.fixedAmountCents}
            subtotalCents={order.data.myRoundUp.subtotalCents}
            roundUpCents={order.data.myRoundUp.roundUpCents}
            totalCents={order.data.myRoundUp.totalCents}
            unpricedCount={order.data.myRoundUp.unpricedCount}
            scouts={data.myScouts.map(({ scout }) => ({ id: scout.id, name: scout.name }))}
            allocations={order.data.myRoundUp.allocations.map((a) => ({
              scoutId: a.scoutId,
              percent: a.percent,
            }))}
          />
        ) : (
          <p className="py-2 text-sm text-[var(--dim)]">Loading your round-up choice…</p>
        )}
      </Section>

      <Section title="Photos">
        <p className="py-1 text-sm text-[var(--dim)]">
          Whether photos of you and your scout(s) may be used within the troop website and
          the troop group chat.
        </p>
        <div className="mt-2">
          <PhotoOptInToggle token={token} value={data.me.photoOptIn} pin={effectivePin} />
        </div>
      </Section>

      <BirthdaySharing token={token} data={data} pin={effectivePin} />

      <Section title="My profile — allergies, diet, accommodations & schedule">
        <p className="py-1 text-sm text-[var(--dim)]">
          Anything the admin should plan around. Every item needs an answer or an N/A tick.
        </p>
        <div className="mt-2">
          <HealthScheduleForm
            key={`settings-me-${data.me.id}`}
            token={token}
            pin={effectivePin}
            kind="adult"
            idPrefix="settings-profile"
            initial={{
              allergies: data.me.allergies,
              dietaryRestrictions: data.me.dietaryRestrictions,
              accommodations: data.me.accommodations,
              workSchedule: data.me.workSchedule,
              extracurricularSchedule: data.me.extracurricularSchedule,
            }}
            naInitial={data.me.naFields}
          />
        </div>
      </Section>

      <Section title="My clothing sizes">
        <p className="py-1 text-sm text-[var(--dim)]">
          Your shirt, bottoms, and shoe sizes. When you order adult apparel for yourself,
          the size on record for that kind of item fills in automatically — you can still
          change it for a specific item without changing these.
        </p>
        <div className="mt-2">
          <MySizesForm
            key={`my-sizes-${data.me.shirtSize}-${data.me.bottomsSize}-${data.me.shoeSize}`}
            token={token}
            pin={effectivePin}
            initial={{
              shirtSize: data.me.shirtSize,
              bottomsSize: data.me.bottomsSize,
              shoeSize: data.me.shoeSize,
            }}
          />
        </div>
      </Section>

      <FavoritesSection
        token={token}
        pin={effectivePin}
        subjectType="adult"
        subjectId={data.me.id}
        subjectName={data.me.name}
      />

      <AccountFundsSection
        token={token}
        subjectType="adult"
        subjectId={data.me.id}
        subjectName={data.me.name}
      />

      <Section title="Holidays & religious affiliation (optional)">
        <p className="py-1 text-sm text-[var(--dim)]">
          Completely optional — this is not part of the required profile setup, and leaving
          every answer blank is fine. If you'd like, you can note a religious affiliation
          and which of the holidays on the troop calendar you do or don't observe. It's for
          information purposes only: it helps the troop plan an inclusive environment that's
          suited for all of our scouts. Only the admin can see what you share here.
        </p>
        <div className="mt-2">
          <HolidayPreferencesForm token={token} pin={effectivePin} />
        </div>
      </Section>

      <SecondLoginSection token={token} data={data} pin={effectivePin} />
        </>
      ) : null}

      {selectedScout ? (
        <>
          <BirthdaySharing token={token} data={data} pin={effectivePin} scout={selectedScout} />

          <Section title={`${selectedScout.name} — clothing sizes`}>
            <p className="py-1 text-sm text-[var(--dim)]">
              {selectedScout.name}'s shirt, bottoms, and shoe sizes. When you order clothing
              for her, the size on record for that kind of item fills in automatically — you
              can still change it for a specific item without changing these.
            </p>
            <div className="mt-2">
              <ScoutSizesForm
                key={`sizes-${selectedScout.id}-${selectedScout.shirtSize}-${selectedScout.bottomsSize}-${selectedScout.shoeSize}`}
                token={token}
                pin={effectivePin}
                scout={selectedScout}
              />
            </div>
          </Section>

          <Section title={`${selectedScout.name} — allergies, diet, accommodations & schedule`}>
            <p className="py-1 text-sm text-[var(--dim)]">
              Your scout's details, so the admin can plan snacks, activities, and event times
              around her.
            </p>
            <div className="mt-2">
              <HealthScheduleForm
                key={`settings-scout-${selectedScout.id}`}
                token={token}
                pin={effectivePin}
                kind="scout"
                scoutId={selectedScout.id}
                idPrefix={`settings-scout-${selectedScout.id}`}
                initial={{
                  allergies: selectedScout.allergies,
                  dietaryRestrictions: selectedScout.dietaryRestrictions,
                  accommodations: selectedScout.accommodations,
                  workSchedule: "",
                  extracurricularSchedule: selectedScout.extracurricularSchedule,
                }}
                naInitial={selectedScout.naFields}
              />
            </div>
          </Section>

          <FavoritesSection
            token={token}
            pin={effectivePin}
            subjectType="scout"
            subjectId={selectedScout.id}
            subjectName={selectedScout.name}
          />

          <AccountFundsSection
            token={token}
            subjectType="scout"
            subjectId={selectedScout.id}
            subjectName={selectedScout.name}
          />

          <Section title={`${selectedScout.name} — emergency contacts & pickup`}>
            <p className="py-1 text-sm text-[var(--dim)]">
              Who the admin should call in an emergency, who is allowed to pick{" "}
              {selectedScout.name} up, and anyone who is not allowed to be around{" "}
              {selectedScout.name}. Only your family and the admin can see these lists.
            </p>
            <div className="mt-2">
              <ScoutContactsEditor
                token={token}
                pin={effectivePin}
                scoutId={selectedScout.id}
                scoutName={selectedScout.name}
              />
            </div>
          </Section>
        </>
      ) : null}
    </div>
  );
}

// Request a login for another adult in the scout's life (the other parent,
// a grandparent, a guardian). Lives on the Settings page, so sending the
// request needs the page unlocked with the adult's PIN (the server checks
// it). The request goes to the admin as a task; if the admin approves it,
// the new login is linked ONLY to that scout, so that person sees just
// their scout — nothing else in the troop.
function SecondLoginSection(props: { token: string; data: Dashboard; pin: string }) {
  const queryClient = useQueryClient();
  const requests = useQuery({
    queryKey: ["my-login-requests", props.token],
    queryFn: () => api.getMyLoginRequests({ token: props.token }),
  });
  const [scoutId, setScoutId] = useState(props.data.myScouts[0]?.scout.id ?? 0);
  const [name, setName] = useState("");
  const [relationship, setRelationship] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const send = useMutation({
    mutationFn: async () =>
      await api.requestSecondLogin({
        token: props.token,
        scoutId,
        name: name.trim(),
        relationship: relationship.trim(),
        email: email.trim(),
        phone: phone.trim(),
        notes: notes.trim(),
        pin: props.pin,
      }),
    onSuccess: () => {
      setName("");
      setRelationship("");
      setEmail("");
      setPhone("");
      setNotes("");
      setError("");
      setSent(true);
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That request couldn't be sent."),
  });
  if (props.data.myScouts.length === 0) return null;
  const locked = !props.pin;
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  const statusLabel = (s: string) =>
    s === "approved" ? "Approved — they can log in now" : s === "declined" ? "Not approved" : "Waiting on the admin";
  return (
    <Section title="A login for another adult">
      <p className="py-1 text-sm text-[var(--dim)]">
        Need a second login for your scout — for the other parent, a grandparent, or another
        guardian? Send the admin their details and the admin will set it up. Their login will
        be linked only to that scout, so they'll see just their scout.
      </p>
      {requests.data && requests.data.requests.length > 0 ? (
        <ul className="divide-y divide-[var(--border)]">
          {requests.data.requests.map((r) => (
            <li key={r.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
              <p className="text-sm">
                <span className="font-medium">{r.name}</span>
                <span className="text-[var(--dim)]">
                  {" "}· {r.relationship} · for {r.scoutName}
                </span>
              </p>
              <p className="text-sm text-[var(--dim)]">{statusLabel(r.status)}</p>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) {
            setError("Add their name first.");
            return;
          }
          if (!relationship.trim()) {
            setError("Add their relationship to your scout, like “Dad” or “Grandma”.");
            return;
          }
          if (!scoutId) {
            setError("Pick which scout this login is for.");
            return;
          }
          setSent(false);
          send.mutate();
        }}
        className="mt-2"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="second-login-scout" className="block text-sm font-medium">For which scout?</label>
            <select
              id="second-login-scout"
              value={scoutId}
              onChange={(e) => setScoutId(Number(e.target.value))}
              className={inputCls}
            >
              {props.data.myScouts.map(({ scout }) => (
                <option key={scout.id} value={scout.id}>
                  {scout.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="second-login-name" className="block text-sm font-medium">Their full name</label>
            <input id="second-login-name" value={name} onChange={(e) => setName(e.target.value)} {...FIELDS.requestSecondLogin.name} className={inputCls} />
          </div>
          <div>
            <label htmlFor="second-login-rel" className="block text-sm font-medium">Relationship to the scout</label>
            <input id="second-login-rel" value={relationship} onChange={(e) => setRelationship(e.target.value)} {...FIELDS.requestSecondLogin.relationship} placeholder="e.g. Dad, Grandma, Guardian" className={inputCls} />
          </div>
          <div>
            <label htmlFor="second-login-email" className="block text-sm font-medium">Their email (optional)</label>
            <input id="second-login-email" value={email} onChange={(e) => setEmail(e.target.value)} {...FIELDS.requestSecondLogin.email} className={inputCls} />
          </div>
          <div>
            <label htmlFor="second-login-phone" className="block text-sm font-medium">Their phone (optional)</label>
            <input id="second-login-phone" value={phone} onChange={(e) => setPhone(e.target.value)} {...FIELDS.requestSecondLogin.phone} className={inputCls} />
          </div>
          <div>
            <label htmlFor="second-login-notes" className="block text-sm font-medium">Anything the admin should know (optional)</label>
            <input id="second-login-notes" value={notes} onChange={(e) => setNotes(e.target.value)} {...FIELDS.requestSecondLogin.notes} className={inputCls} />
          </div>
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        {sent ? <p className="mt-2 text-sm">Request sent — the admin will review it.</p> : null}
        <button
          type="submit"
          disabled={send.isPending || locked}
          className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {send.isPending ? "Sending…" : "Send the request to the admin"}
        </button>
        {locked ? (
          <p className="mt-2 text-sm text-[var(--dim)]">Unlock Settings with your PIN (top of this page) to send a request.</p>
        ) : null}
      </form>
    </Section>
  );
}

// Message the admin / request a feature: a member writes to the admin
// from the home page. The submission lands in the Admin → Inbox, puts a
// task on the admin's page, and notifies the admin.
function MemberContactSection(props: { token: string }) {
  const [kind, setKind] = useState<"message" | "feature">("message");
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const send = useMutation({
    mutationFn: async () =>
      await api.sendMemberMessage({ token: props.token, kind, body: body.trim() }),
    onSuccess: () => {
      setBody("");
      setError("");
      setSent(true);
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That couldn't be sent — try again."),
  });
  return (
    <Section title="Message the admin & feature requests">
      <p className="py-1 text-sm text-[var(--dim)]">
        Need to reach the admin, or have an idea for this website? Write it here — it goes
        straight to the admin's inbox on this site.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!body.trim()) {
            setError(
              kind === "feature"
                ? "Describe the feature you'd like first."
                : "Write your message first.",
            );
            return;
          }
          setSent(false);
          send.mutate();
        }}
        className="mt-2"
      >
        <div role="radiogroup" aria-label="What are you sending?" className="flex flex-wrap gap-4">
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="radio"
              name="member-contact-kind"
              value="message"
              checked={kind === "message"}
              onChange={() => setKind("message")}
              className="h-4 w-4 accent-[#4a6b57]"
            />
            Message for the admin
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="radio"
              name="member-contact-kind"
              value="feature"
              checked={kind === "feature"}
              onChange={() => setKind("feature")}
              className="h-4 w-4 accent-[#4a6b57]"
            />
            Feature request for this website
          </label>
        </div>
        <div className="mt-3">
          <label htmlFor="member-contact-body" className="block text-sm font-medium">
            {kind === "feature" ? "What would you like the website to do?" : "Your message"}
          </label>
          <textarea
            id="member-contact-body"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            {...FIELDS.sendMemberMessage.body}
            rows={4}
            className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
          />
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        {sent ? (
          <p className="mt-2 text-sm">
            Sent — the admin will see it in their inbox on this site.
          </p>
        ) : null}
        <button
          type="submit"
          disabled={send.isPending}
          className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {send.isPending ? "Sending…" : kind === "feature" ? "Send feature request" : "Send message"}
        </button>
      </form>
    </Section>
  );
}

// Permission slips assigned to this family's scouts: open ones with a
// "Mark completed" button, then the completed ones. Renders nothing when
// no slips have ever been assigned to the family.
function PermissionSlipsSection(props: { token: string }) {
  const queryClient = useQueryClient();
  const slips = useQuery({
    queryKey: ["my-permission-slips", props.token],
    queryFn: () => api.getMyPermissionSlips({ token: props.token }),
  });
  const [error, setError] = useState("");
  const complete = useMutation({
    mutationFn: async (slipId: number) =>
      await api.completePermissionSlip({ token: props.token, slipId }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That slip couldn't be marked completed."),
  });
  const list = slips.data?.slips ?? [];
  if (!slips.isPending && list.length === 0) return null;
  const open = list.filter((s) => s.status !== "completed");
  const done = list.filter((s) => s.status === "completed");
  return (
    <Section title="Permission slips">
      <p className="py-1 text-sm text-[var(--dim)]">
        Slips the admin assigned for troop activities. Mark each one completed once you've
        filled it out and turned it in.
      </p>
      {slips.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading…</p>
      ) : (
        <>
          {open.length === 0 ? (
            <p className="py-1 text-sm text-[var(--dim)]">Nothing waiting — every slip is completed.</p>
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {open.map((s) => (
                <li key={s.id} className="py-2.5">
                  <p className="text-sm font-medium">{s.title}</p>
                  <p className="text-sm text-[var(--dim)]">
                    For {s.scoutName}
                    {s.eventTitle ? ` · ${s.eventTitle}${s.eventDate ? ` (${formatDate(s.eventDate)})` : ""}` : ""}
                  </p>
                  {s.details ? <p className="mt-0.5 text-sm">{s.details}</p> : null}
                  <button
                    type="button"
                    disabled={complete.isPending}
                    onClick={() => complete.mutate(s.id)}
                    className="mt-2 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
                  >
                    Mark completed
                  </button>
                </li>
              ))}
            </ul>
          )}
          {done.length > 0 ? (
            <ul className="mt-2 divide-y divide-[var(--border)] border-t border-[var(--border)]">
              {done.map((s) => (
                <li key={s.id} className="py-2 text-sm text-[var(--dim)]">
                  ✓ {s.title} — {s.scoutName}
                  {s.completedByName ? ` · completed by ${s.completedByName}` : ""}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

function HomeTab(props: { token: string; data: Dashboard; onOpenSettings: () => void }) {
  const { token, data } = props;
  const settings = data.settings;
  const taskEdit: TaskEditContext = {
    meId: data.me.id,
    isAdmin: data.me.isAdmin,
    myScouts: data.myScouts.map(({ scout }) => ({ id: scout.id, name: scout.name })),
  };
  const openMine = data.myTasks.filter((t) => t.status !== "done").length;
  const openRole = data.roleTasks.filter((t) => t.status !== "done").length;
  const openScout = data.myScouts.reduce(
    (n, s) => n + s.tasks.filter((t) => t.status !== "done").length,
    0,
  );
  const unpaidFees =
    data.myFees.filter((f) => f.status !== "paid").reduce((n, f) => n + f.amountCents, 0) +
    data.myScouts.reduce(
      (n, s) =>
        n + s.fees.filter((f) => f.status !== "paid").reduce((m, f) => m + f.amountCents, 0),
      0,
    );

  return (
    <div>
      <div className="rounded-2xl bg-[var(--surface-alt)] p-4">
        <p className="font-display text-xl leading-snug">
          Welcome, {data.me.name.split(" ")[0]}.
        </p>
        <p className="mt-1 text-sm text-[var(--dim)]">
          {openMine + openRole + openScout === 0
            ? "Everything on your list is done. Nice work!"
            : `${openMine + openRole} task${openMine + openRole === 1 ? "" : "s"} for you and ${openScout} for your scout${data.myScouts.length === 1 ? "" : "s"} still open.`}
          {unpaidFees > 0 ? ` ${formatMoney(unpaidFees)} in fees still open.` : ""}
        </p>
        {settings.meeting ? (
          <p className="mt-2 text-sm">
            <span className="font-medium">Meetings:</span> {settings.meeting}
            {settings.meetingLocation ? ` · ${settings.meetingLocation}` : ""}
          </p>
        ) : null}
        {settings.troopEmail ? (
          <p className="mt-1 text-sm">
            <span className="font-medium">Troop email:</span>{" "}
            <a href={`mailto:${settings.troopEmail}`} className="text-[var(--accent)] underline">
              {settings.troopEmail}
            </a>
          </p>
        ) : null}
      </div>

      <Section title="Your settings">
        <p className="py-1 text-sm text-[var(--dim)]">
          Your contact information, receipt and round-up choices, photo opt-in, birthday
          sharing, and your allergy, diet, accommodation, and schedule details — for you and
          your scout — all live on the Settings page, protected by your PIN. That's also
          where you request a login for another adult in your scout's life.
        </p>
        <button
          type="button"
          onClick={props.onOpenSettings}
          className="mt-2 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white"
        >
          Go to Settings
        </button>
      </Section>

      {data.me.inactiveDate ? null : <PermissionSlipsSection token={token} />}

      <Section title="Essentials — for you and your scout">
        <p className="py-1 text-sm text-[var(--dim)]">
          The Essentials guide for your role, and one for each of your scouts matched to the
          level she's in. If a scout's level changes, her Essentials PDF changes with it.
        </p>
        <ul className="divide-y divide-[var(--border)]">
          <li className="py-2.5">
            <EssentialsLink name={ADULT_ESSENTIALS.name} url={ADULT_ESSENTIALS.url} />
            <p className="mt-0.5 text-sm text-[var(--dim)]">
              For every troop adult — that's you.
            </p>
          </li>
          {data.myScouts.map(({ scout }) => {
            const ess = essentialsForLevel(scout.level);
            return (
              <li key={scout.id} className="py-2.5">
                {ess ? (
                  <>
                    <EssentialsLink name={ess.name} url={ess.url} />
                    <p className="mt-0.5 text-sm text-[var(--dim)]">
                      For {scout.name} — {scout.level} level.
                    </p>
                  </>
                ) : (
                  <p className="text-sm text-[var(--dim)]">
                    No Essentials PDF on file for {scout.name}'s level ({scout.level}) yet.
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </Section>

      <Section title="My tasks">
        <TaskList token={token} tasks={data.myTasks} emptyText="No tasks assigned to you right now." editFor={taskEdit} />
      </Section>

      {data.me.role ? (
        <Section title={`Tasks for your role — ${data.me.role}`}>
          <p className="py-1 text-sm text-[var(--dim)]">
            These are assigned to everyone with your role. Anyone with the role can check a
            task off when it's done.
          </p>
          <TaskList
            token={token}
            tasks={data.roleTasks}
            emptyText={`No tasks assigned to the ${data.me.role} role right now.`}
            editFor={taskEdit}
          />
        </Section>
      ) : null}

      {data.myFees.length > 0 ? (
        <Section title="My fees">
          <FeeList fees={data.myFees} emptyText="" />
        </Section>
      ) : null}

      {data.myScouts.length === 0 ? (
        <Section title="My scout">
          <p className="py-2 text-sm text-[var(--dim)]">
            No scout is linked to your login yet. Once your troop leader links your scout to your
            account, their tasks and fees will show up here.
          </p>
        </Section>
      ) : (
        data.myScouts.map(({ scout, tasks, fees }) => (
          <Section key={scout.id} title={`${scout.name} — ${scout.level}`}>
            <p className="text-xs text-[var(--dim)]">
              Shirt size: {scout.shirtSize || "—"}
              {scout.birthday
                ? ` · Birthday: ${formatBirthday(scout.birthday)}${scout.showBirthday ? " · Shown on troop calendar" : " · Hidden from troop calendar"}`
                : ""}
            </p>
            {(() => {
              const ess = essentialsForLevel(scout.level);
              return ess ? (
                <p className="mt-1.5 text-sm">
                  <EssentialsLink name={ess.name} url={ess.url} />
                  <span className="text-[var(--dim)]"> — the guide for her {scout.level} level.</span>
                </p>
              ) : null;
            })()}
            <p className="mt-2 text-xs text-[var(--dim)]">
              {scout.name}'s allergy, diet, accommodation, and schedule details live in
              Settings.
            </p>
            <h3 className="mt-3 text-base font-medium">Tasks</h3>
            <TaskList token={token} tasks={tasks} emptyText="No tasks for this scout right now." editFor={taskEdit} />
            {fees.length > 0 ? (
              <>
                <h3 className="mt-3 text-base font-medium">Fees</h3>
                <FeeList fees={fees} emptyText="" />
              </>
            ) : null}
          </Section>
        ))
      )}

      <Section title="Troop tasks — everyone">
        <TaskList token={token} tasks={data.troopTasks} emptyText="No troop-wide tasks right now." editFor={taskEdit} />
      </Section>

      <AddTaskForm token={token} data={data} />
    </div>
  );
}

function AddTaskForm(props: { token: string; data: Dashboard }) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [target, setTarget] = useState("me");
  const [error, setError] = useState("");
  const isAdmin = props.data.me.isAdmin;

  const adminData = useQuery({
    queryKey: ["admin-data", props.token],
    queryFn: () => api.getAdminData({ token: props.token }),
    enabled: isAdmin,
  });

  // An adult's role field can list several roles separated by commas; the
  // picker offers each individual role.
  const roleOptions = adminData.data
    ? [
        ...new Set(
          adminData.data.adults.flatMap((a) =>
            a.role
              .split(",")
              .map((r) => r.trim())
              .filter(Boolean),
          ),
        ),
      ].sort((x, y) => x.localeCompare(y))
    : [];

  const add = useMutation({
    mutationFn: async () => {
      if (target === "all-scouts") {
        return await api.addTaskToAllScouts({
          token: props.token,
          title: title.trim(),
          notes: notes.trim(),
          dueDate,
        });
      }
      let assigneeType: "adult" | "scout" | "troop" | "role" = "troop";
      let assigneeId: number | null = null;
      let assigneeRole = "";
      if (target === "me") {
        assigneeType = "adult";
        assigneeId = props.data.me.id;
      } else if (target === "troop") {
        assigneeType = "troop";
      } else if (target.startsWith("scout-")) {
        assigneeType = "scout";
        assigneeId = Number(target.slice(6));
      } else if (target.startsWith("adult-")) {
        assigneeType = "adult";
        assigneeId = Number(target.slice(6));
      } else if (target.startsWith("role:")) {
        assigneeType = "role";
        assigneeRole = target.slice(5);
      }
      return await api.addTask({
        token: props.token,
        title: title.trim(),
        notes: notes.trim(),
        dueDate,
        assigneeType,
        assigneeId,
        assigneeRole,
      });
    },
    onSuccess: () => {
      setTitle("");
      setNotes("");
      setDueDate("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not add that task."),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError("Give the task a title first.");
      return;
    }
    add.mutate();
  };

  return (
    <section className="mt-5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <h2 className="text-lg">Add a task</h2>
      <form onSubmit={submit} className="mt-2">
        <label htmlFor="task-title" className="block text-sm font-medium">
          Task
        </label>
        <input
          id="task-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          {...FIELDS.addTask.title}
          className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
          placeholder="What needs doing?"
        />
        <label htmlFor="task-for" className="mt-3 block text-sm font-medium">
          For
        </label>
        <select
          id="task-for"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
        >
          <option value="me">Me</option>
          {props.data.myScouts.map(({ scout }) => (
            <option key={scout.id} value={`scout-${scout.id}`}>
              {scout.name} (my scout)
            </option>
          ))}
          <option value="troop">Whole troop</option>
          {isAdmin && adminData.data
            ? [
                <optgroup key="adults" label="Any adult (admin)">
                  {adminData.data.adults
                    .filter((a) => a.id !== props.data.me.id)
                    .map((a) => (
                      <option key={a.id} value={`adult-${a.id}`}>
                        {a.name}
                      </option>
                    ))}
                </optgroup>,
                <optgroup key="scouts" label="Any scout (admin)">
                  {adminData.data.scouts
                    .filter((s) => !props.data.myScouts.some((ms) => ms.scout.id === s.id))
                    .map((s) => (
                      <option key={s.id} value={`scout-${s.id}`}>
                        {s.name}
                      </option>
                    ))}
                </optgroup>,
                <optgroup key="all-scouts" label="All scouts (admin)">
                  <option value="all-scouts">Every scout — one task each</option>
                </optgroup>,
                ...(roleOptions.length > 0
                  ? [
                      <optgroup key="roles" label="Everyone with a role (admin)">
                        {roleOptions.map((r) => (
                          <option key={r} value={`role:${r}`}>
                            Role: {r}
                          </option>
                        ))}
                      </optgroup>,
                    ]
                  : []),
              ]
            : null}
        </select>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="task-due" className="block text-sm font-medium">
              Due date (optional)
            </label>
            <input
              id="task-due"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
            />
          </div>
          <div>
            <label htmlFor="task-notes" className="block text-sm font-medium">
              Notes (optional)
            </label>
            <input
              id="task-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              {...FIELDS.addTask.notes}
              className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
            />
          </div>
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={add.isPending}
          className="mt-4 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {add.isPending ? "Adding…" : "Add task"}
        </button>
      </form>
    </section>
  );
}

interface ResourceLink {
  name: string;
  url: string;
  blurb: string;
  note: string | null;
}

// To add a resource the admin sends, append one entry to either list — the page
// renders straight from these arrays.
const LOGIN_RESOURCES: ResourceLink[] = [
  {
    name: "MyGS — member login",
    url: "https://mygs.girlscouts.org",
    blurb:
      "Your Girl Scouts member account: membership, troop roster tools, and the gateway to everything else.",
    note: null,
  },
  {
    name: "gsLearn — training login",
    url: "https://mygs.girlscouts.org",
    blurb: "Online training courses for volunteers, including cookie training.",
    note: "Log in at MyGS, then choose “gsLearn” from the left-hand menu — gsLearn doesn't have its own separate login page.",
  },
  {
    name: "Digital Cookie — browser login",
    url: "https://digitalcookie.girlscouts.org/login",
    blurb:
      "The browser sign-in for Digital Cookie, for setting up your scout's cookie site and checking sales.",
    note: null,
  },
];

const COUNCIL_RESOURCES: ResourceLink[] = [
  {
    name: "The Girl Scout Uniform Handbook (PDF)",
    url: "https://www.girlscoutsnca.org/content/dam/girlscoutsnca-redesign/The%20Girl%20Scout%20Uniform%20Handbook%20(3).pdf",
    blurb:
      "Our council's uniform guide — what goes where on the vest and sash, for every level.",
    note: null,
  },
  {
    name: "Council Locations and Addresses",
    url: "https://www.girlscoutsnca.org/en/discover/council-locations-and-addresses.html",
    blurb:
      "Girl Scouts of North-Central Alabama council offices and locations, with addresses.",
    note: null,
  },
  {
    name: "2027 Cookie Season Calendar (PDF)",
    url: "https://www.girlscoutsnca.org/content/dam/girlscoutsnca-redesign/2027%20Cookie%20Season%20Calendar.pdf",
    blurb: "Our council's calendar for the 2027 cookie season — the key dates in one page.",
    note: null,
  },
  {
    name: "Cookies — council cookie program page",
    url: "https://www.girlscoutsnca.org/en/cookies.html",
    blurb:
      "Our council's cookie program page — season info, cookie lineup, and resources for families and volunteers.",
    note: null,
  },
  {
    name: "2027 Family Guide (PDF)",
    url: "https://www.girlscoutsnca.org/content/dam/girlscoutsnca-redesign/2027%20Family%20Guide.pdf",
    blurb: "Our council's family guide for 2027 — programs, dates, and what families need to know.",
    note: null,
  },
  {
    name: "2027 Goal Getter Order Card (PDF)",
    url: "https://www.girlscoutsnca.org/content/dam/girlscoutsnca-redesign/2027%20Goal%20Getter%20Order%20Card.pdf",
    blurb: "Our council's Goal Getter order card for the 2027 cookie season.",
    note: null,
  },
  {
    name: "Cookie Rally Guide (PDF)",
    url: "https://www.girlscoutsnca.org/content/dam/girlscoutsnca-redesign/Cookie%20Rally%20Guide.pdf",
    blurb: "Our council's guide for planning and running a cookie rally.",
    note: null,
  },
  {
    name: "Site Registration (PDF)",
    url: "https://www.girlscoutsnca.org/content/dam/girlscoutsnca-redesign/documents/Site%20Registration.pdf",
    blurb: "Our council's site registration form — for registering a cookie booth or program site.",
    note: null,
  },
];

function ResourceList(props: { links: ResourceLink[] }) {
  return (
    <ul className="divide-y divide-[var(--border)]">
      {props.links.map((l) => (
        <li key={l.name} className="py-3">
          <a
            href={l.url}
            target="_blank"
            rel="noreferrer"
            className="text-base font-medium text-[var(--accent)] underline"
          >
            {l.name} ↗
          </a>
          <p className="mt-0.5 text-sm text-[var(--dim)]">{l.blurb}</p>
          {l.note ? <p className="mt-0.5 text-sm">{l.note}</p> : null}
          <p className="mt-0.5 break-all text-xs text-[var(--dim)]">{l.url}</p>
        </li>
      ))}
    </ul>
  );
}

const GSUSA_RESOURCES: ResourceLink[] = [
  {
    name: "Cookie Badges and Pins",
    url: "https://www.girlscouts.org/en/members/for-girl-scouts/for-cookie-sellers/cookie-badges-and-pins.html",
    blurb:
      "GSUSA's guide to the cookie badges and pins girls can earn during cookie season, by level.",
    note: "Admin note: still to determine who needs these badges/pins and which ones apply to our troop.",
  },
];

// Admin-only links: rendered only when the site admin is logged in.
// Kayla's note for the cookie portal: "this is only for me for now, not sure
// who needs this one" — keep it hidden from the other adults until she says
// otherwise.
const ADMIN_RESOURCES: ResourceLink[] = [
  {
    name: "Little Brownie Cookie Portal — login",
    url: "https://cookieportal.littlebrownie.com/users/sign_in",
    blurb: "The baker's cookie portal for troop cookie management.",
    note: "Only you see this section for now — it isn't shown to the other adults.",
  },
  {
    name: "Little Brownie Bakers — Photography",
    url: "https://www.littlebrowniebakers.com/Photography",
    blurb: "Little Brownie Bakers' photography resources for cookie season.",
    note: "Marked “also for me” — admin-only, like the portal link above.",
  },
];

// Meeting and event notes, collected from the calendar events and grouped
// by type — meeting notes first, then event notes — each group sorted by
// event date, newest first (the server returns them in that order).
function EventNotesSection(props: { token: string }) {
  const notes = useQuery({
    queryKey: ["event-notes", props.token],
    queryFn: () => api.getEventNotes({ token: props.token }),
  });
  const data: EventNotesData | undefined = notes.data;
  const groups: Array<{ key: string; title: string }> = [
    { key: "meeting", title: "Meeting notes" },
    { key: "event", title: "Event notes" },
  ];
  return (
    <>
      {groups.map((g) => {
        const entries = (data?.notes ?? []).filter((n) => n.noteType === g.key);
        return (
          <Section key={g.key} title={g.title}>
            {notes.isPending ? (
              <p className="py-2 text-sm text-[var(--dim)]">Loading notes…</p>
            ) : entries.length === 0 ? (
              <p className="py-2 text-sm text-[var(--dim)]">
                No {g.key} notes yet — notes written on a calendar {g.key} show up here.
              </p>
            ) : (
              <ul className="divide-y divide-[var(--border)]">
                {entries.map((n) => (
                  <li key={n.itemId} className="py-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="text-base font-medium">{n.eventTitle}</p>
                      <p className="text-sm text-[var(--dim)]">
                        {formatDate(n.eventDate)}
                        {n.eventTime ? ` · ${n.eventTime}` : ""}
                      </p>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-sm">{n.body}</p>
                    <p className="mt-1 text-xs text-[var(--dim)]">Written by {n.updatedByName}</p>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        );
      })}
    </>
  );
}

function ResourcesTab(props: { token: string; isAdmin: boolean; data: Dashboard }) {
  return (
    <div>
      {props.data.me.inactiveDate ? null : <MemberContactSection token={props.token} />}
      <EventNotesSection token={props.token} />
      <Section title="Essentials — matched to your family">
        <p className="py-1 text-sm text-[var(--dim)]">
          Each scout's Essentials PDF follows the level she's assigned — if her level changes,
          the PDF here changes with it. Every adult also gets the Adult Essentials.
        </p>
        <ul className="divide-y divide-[var(--border)]">
          <li className="py-3">
            <EssentialsLink name={ADULT_ESSENTIALS.name} url={ADULT_ESSENTIALS.url} />
            <p className="mt-0.5 text-sm text-[var(--dim)]">
              The Essentials guide for troop adults — that's you.
            </p>
            <p className="mt-0.5 break-all text-xs text-[var(--dim)]">{ADULT_ESSENTIALS.url}</p>
          </li>
          {props.data.myScouts.map(({ scout }) => {
            const ess = essentialsForLevel(scout.level);
            return (
              <li key={scout.id} className="py-3">
                {ess ? (
                  <>
                    <EssentialsLink name={ess.name} url={ess.url} />
                    <p className="mt-0.5 text-sm text-[var(--dim)]">
                      For {scout.name} — {scout.level} level.
                    </p>
                    <p className="mt-0.5 break-all text-xs text-[var(--dim)]">{ess.url}</p>
                  </>
                ) : (
                  <p className="text-sm text-[var(--dim)]">
                    No Essentials PDF on file for {scout.name}'s level ({scout.level}) yet.
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </Section>
      <Section title="Resources — Girl Scouts logins">
        <p className="py-1 text-sm text-[var(--dim)]">
          The official Girl Scouts pages our troop uses. Each link opens in a new tab; you'll
          sign in there with your own Girl Scouts account.
        </p>
        <ResourceList links={LOGIN_RESOURCES} />
      </Section>
      <Section title="Resources — our council (North-Central Alabama)">
        <p className="py-1 text-sm text-[var(--dim)]">
          From the Girl Scouts of North-Central Alabama council site.
        </p>
        <ResourceList links={COUNCIL_RESOURCES} />
      </Section>
      <Section title="Resources — Girl Scouts guides & GSUSA">
        <p className="py-1 text-sm text-[var(--dim)]">
          National Girl Scouts pages and guidelines documents.
        </p>
        <ResourceList links={GSUSA_RESOURCES} />
      </Section>
      {props.isAdmin ? (
        <Section title="For the admin only — leader tools">
          <p className="py-1 text-sm text-[var(--dim)]">
            This section shows only on your admin login.
          </p>
          <ResourceList links={ADMIN_RESOURCES} />
        </Section>
      ) : null}
      {props.isAdmin ? (
        <Section title="For the admin only — about this website">
          <p className="py-1 text-sm text-[var(--dim)]">
            The essentials for whoever runs this site. This section shows only on your
            admin login.
          </p>
          <dl className="mt-1 space-y-2 text-sm">
            <div>
              <dt className="font-medium">Site address</dt>
              <dd className="text-[var(--dim)]">
                <a
                  href="https://girl-scouts-troop-website.site-connect.workers.dev"
                  target="_blank"
                  rel="noreferrer"
                  className="break-all text-[var(--accent)] underline"
                >
                  girl-scouts-troop-website.site-connect.workers.dev
                </a>{" "}
                — this is the link members use. Logins are name + PIN; you reset a
                member's temporary PIN in Admin → People.
              </dd>
            </div>
            <div>
              <dt className="font-medium">Code</dt>
              <dd className="text-[var(--dim)]">
                <a
                  href="https://github.com/KayThorn/girl-scouts-troop-website"
                  target="_blank"
                  rel="noreferrer"
                  className="break-all text-[var(--accent)] underline"
                >
                  github.com/KayThorn/girl-scouts-troop-website
                </a>{" "}
                — a public repo holding code only. Member data is never in the repo.
              </dd>
            </div>
            <div>
              <dt className="font-medium">Hosting & deploys</dt>
              <dd className="text-[var(--dim)]">
                Cloudflare Workers, on the free tier ($0/month at troop scale). Pushing
                to the repo's main branch builds and deploys the site automatically —
                but only while this repo is in the Cloudflare GitHub App's
                selected-repositories list (GitHub → Settings → Applications →
                Cloudflare). A new repo has to be added there, or its pushes never
                trigger a build.
              </dd>
            </div>
            <div>
              <dt className="font-medium">Database</dt>
              <dd className="text-[var(--dim)]">
                Cloudflare D1 database "girl-scouts-troop-website" — all member data
                lives here, not in the repo. Photo files (when image features are
                turned on) live in the R2 bucket of the same name. Database changes
                are SQL: the repo's drizzle/ folder holds them in order, and each one
                is applied with a wrangler d1 execute command against the remote
                database.
              </dd>
            </div>
            <div>
              <dt className="font-medium">Checking the site</dt>
              <dd className="text-[var(--dim)]">
                Traffic and errors: Cloudflare dashboard → Workers & Pages →
                girl-scouts-troop-website → Metrics (live detail under Observability →
                Logs). Who can reach the Cloudflare account: Manage Account → Members.
              </dd>
            </div>
          </dl>
        </Section>
      ) : null}
    </div>
  );
}

type UpdatesData = ApiResponse<typeof api, "getUpdates">;
type NotifData = ApiResponse<typeof api, "getNotifications">;

function UpdatesTab(props: { token: string; isAdmin: boolean }) {
  const queryClient = useQueryClient();
  const updates = useQuery({
    queryKey: ["updates", props.token],
    queryFn: () => api.getUpdates({ token: props.token }),
  });
  const notif = useQuery({
    queryKey: ["notifications", props.token],
    queryFn: () => api.getNotifications({ token: props.token }),
  });
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [pinned, setPinned] = useState(false);
  const [error, setError] = useState("");
  const add = useMutation({
    mutationFn: async () =>
      await api.addUpdate({ token: props.token, title: title.trim(), body: body.trim(), pinned }),
    onSuccess: () => {
      setTitle("");
      setBody("");
      setPinned(false);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not post that update."),
  });
  const del = useMutation({
    mutationFn: async (updateId: number) => await api.deleteUpdate({ token: props.token, updateId }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const [clearError, setClearError] = useState("");
  const clear = useMutation({
    mutationFn: async () => await api.clearNotifications({ token: props.token }),
    onSuccess: () => {
      setClearError("");
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setClearError(e instanceof Error ? e.message : "That list couldn't be cleared — try again."),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError("Give the update a title first.");
      return;
    }
    add.mutate();
  };
  const data: UpdatesData | undefined = updates.data;
  const nData: NotifData | undefined = notif.data;
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <div>
      <Section title="What's new for you">
        {notif.isPending ? (
          <p className="py-2 text-sm text-[var(--dim)]">Loading your notifications…</p>
        ) : nData && nData.notifications.length > 0 ? (
          <>
          <div className="flex items-center justify-between gap-2 py-1">
            <p className="text-xs text-[var(--dim)]">
              Only clears your own list — everyone else keeps theirs.
            </p>
            <button
              type="button"
              onClick={() => clear.mutate()}
              disabled={clear.isPending}
              className="shrink-0 rounded-lg px-2 py-0.5 text-sm text-[var(--dim)] underline disabled:opacity-50"
            >
              {clear.isPending ? "Clearing…" : "Clear all"}
            </button>
          </div>
          {clearError ? (
            <p className="py-1 text-sm text-[var(--danger)]">{clearError}</p>
          ) : null}
          <ul className="divide-y divide-[var(--border)]">
            {nData.notifications.map((n) => (
              <li key={n.id} className="flex items-start gap-2.5 py-2.5">
                <span aria-hidden="true" className="mt-0.5">
                  {n.kind === "update" ? "📣" : n.kind === "task" ? "✓" : n.kind === "calendar" ? "📅" : n.kind === "order" ? "🛒" : "🔔"}
                </span>
                <div className="min-w-0">
                  <p className={`text-sm leading-snug ${n.read ? "text-[var(--dim)]" : ""}`}>
                    {n.text}
                    {!n.read ? <span className="ml-2 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs">New</span> : null}
                  </p>
                  <p className="text-xs text-[var(--dim)]">
                    {new Date(n.createdAt).toLocaleString(undefined, {
                      month: "short",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </p>
                </div>
              </li>
            ))}
          </ul>
          </>
        ) : (
          <p className="py-2 text-sm text-[var(--dim)]">
            Nothing new yet. You'll get a notification here — and a count on the bell — whenever
            a new update is posted, a task is assigned to you or your scout, or something is
            added to the shared troop calendar.
          </p>
        )}
      </Section>

      <Section title="Important Updates">
        {updates.isPending ? (
          <p className="py-2 text-sm text-[var(--dim)]">Loading updates…</p>
        ) : updates.isError || !data ? (
          <p className="py-2 text-sm text-[var(--danger)]">Updates couldn't load — try again in a moment.</p>
        ) : data.updates.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">
            No updates posted yet. Troop leadership posts announcements for the whole troop here.
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {data.updates.map((u) => (
              <li key={u.id} className="py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-base font-medium">
                    {u.pinned ? "📌 " : ""}
                    {u.title}
                  </p>
                  <p className="text-xs text-[var(--dim)]">
                    {new Date(u.createdAt).toLocaleDateString(undefined, {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                    })}
                  </p>
                </div>
                {u.body ? <p className="mt-1 whitespace-pre-wrap text-sm">{u.body}</p> : null}
                <p className="mt-1 text-xs text-[var(--dim)]">
                  Posted by {u.authorName || "Troop leadership"}
                  {u.isMine || props.isAdmin ? (
                    <button
                      type="button"
                      onClick={() => del.mutate(u.id)}
                      aria-label={`Delete update "${u.title}"`}
                      className="ml-3 rounded-lg px-2 py-0.5 text-[var(--dim)] underline"
                    >
                      Delete
                    </button>
                  ) : null}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {data?.canPost ? (
        <section className="mt-5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4">
          <h2 className="text-lg">Post an update</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Posting notifies every other adult in the troop.
          </p>
          <form onSubmit={submit} className="mt-2">
            <label htmlFor="upd-title" className="block text-sm font-medium">
              Title
            </label>
            <input
              id="upd-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              {...FIELDS.addUpdate.title}
              placeholder="e.g. Cookie booth sign-ups are open"
              className={inputCls}
            />
            <label htmlFor="upd-body" className="mt-3 block text-sm font-medium">
              Details (optional)
            </label>
            <textarea
              id="upd-body"
              value={body}
              onChange={(e) => setBody(e.target.value)}
              {...FIELDS.addUpdate.body}
              rows={4}
              className={inputCls}
            />
            <label className="mt-3 flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                aria-label="Pin this update to the top"
                className="h-4 w-4 accent-[#4a6b57]"
              />
              Pin to the top
            </label>
            {error ? (
              <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
                {error}
              </p>
            ) : null}
            <button
              type="submit"
              disabled={add.isPending}
              className="mt-4 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
            >
              {add.isPending ? "Posting…" : "Post update"}
            </button>
          </form>
        </section>
      ) : (
        <p className="mt-4 text-sm text-[var(--dim)]">
          Troop leadership posts updates here — every adult in the troop can read them.
        </p>
      )}
    </div>
  );
}

type BadgesData = ApiResponse<typeof api, "getBadges">;
type Badge = BadgesData["badges"][number];

function shopUrl(notes: string): string | null {
  const m = /https?:\/\/\S+/.exec(notes);
  return m ? m[0].replace(/[).,]+$/, "") : null;
}

const INTEREST_LEVELS: Array<{ key: "high" | "medium" | "low"; label: string }> = [
  { key: "high", label: "High" },
  { key: "medium", label: "Medium" },
  { key: "low", label: "Low" },
];

// One High/Medium/Low segmented pick; tapping the current pick clears it.
function InterestControl(props: {
  badgeName: string;
  whoLabel: string;
  value: string;
  disabled: boolean;
  onPick: (interest: "high" | "medium" | "low" | "none") => void;
}) {
  return (
    <div
      className="flex overflow-hidden rounded-lg border border-[var(--border)]"
      role="group"
      aria-label={`${props.whoLabel} interest in ${props.badgeName}`}
    >
      {INTEREST_LEVELS.map((l) => (
        <button
          key={l.key}
          type="button"
          aria-pressed={props.value === l.key}
          disabled={props.disabled}
          onClick={() => props.onPick(props.value === l.key ? "none" : l.key)}
          className={`px-3 py-1.5 text-sm ${
            props.value === l.key
              ? "bg-[var(--accent)] font-medium text-white"
              : "bg-[var(--surface)] text-[var(--text)]"
          }`}
        >
          {l.label}
        </button>
      ))}
    </div>
  );
}

function BadgeCard(props: { token: string; badge: Badge }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const b = props.badge;
  const setInterest = useMutation({
    mutationFn: async (v: { interest: "high" | "medium" | "low" | "none"; scoutId: number | null }) =>
      await api.setBadgeInterest({
        token: props.token,
        badgeId: b.id,
        interest: v.interest,
        scoutId: v.scoutId,
      }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const url = shopUrl(b.notes);
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 text-base font-medium">{b.name}</p>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${levelStyle(b.level)}`}>
          {b.level}
        </span>
      </div>
      {b.category ? <p className="text-xs text-[var(--dim)]">{b.category}</p> : null}
      {b.notes ? (
        <p className="mt-1 text-sm text-[var(--dim)]">
          {b.notes}
          {url ? (
            <>
              {" "}
              <a href={url} target="_blank" rel="noreferrer" className="text-[var(--accent)] underline">
                View in the Girl Scout Shop ↗
              </a>
            </>
          ) : null}
        </p>
      ) : null}
      {b.mandatory ? (
        <p className="mt-2 rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-sm">
          Mandatory for all Daisies — the petal set is part of every Daisy's program, so
          there's no interest level to set. For Daisy families it's already under My Badges
          → In Progress, with the earning steps for each petal.
        </p>
      ) : (
        <>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <span className="text-sm text-[var(--dim)]">My interest:</span>
        <InterestControl
          badgeName={b.name}
          whoLabel="Your"
          value={b.myInterest}
          disabled={setInterest.isPending}
          onPick={(interest) => setInterest.mutate({ interest, scoutId: null })}
        />
        {b.myInterest ? (
          <span className="text-xs text-[var(--dim)]">Tap your pick again to clear it.</span>
        ) : null}
      </div>
      {b.scoutInterests.map((s) => (
        <div key={s.scoutId} className="mt-1.5 flex flex-wrap items-center gap-2">
          <span className="text-sm text-[var(--dim)]">For {s.scoutName}:</span>
          <InterestControl
            badgeName={b.name}
            whoLabel={s.scoutName}
            value={s.interest}
            disabled={setInterest.isPending}
            onPick={(interest) => setInterest.mutate({ interest, scoutId: s.scoutId })}
          />
          {s.interest ? (
            <span className="text-xs text-[var(--dim)]">Tap the pick again to clear it.</span>
          ) : null}
        </div>
      ))}
      <p className="mt-1.5 text-xs text-[var(--dim)]">
        Troop interest: {b.highCount} high · {b.mediumCount} medium · {b.lowCount} low
        {b.picks.length > 0
          ? ` — ${b.picks
              .map((p) =>
                p.scoutName
                  ? `${p.scoutName} (${p.interest})`
                  : `${p.adultName.split(" ")[0]} (${p.interest})`,
              )
              .join(", ")}`
          : ""}
      </p>
        </>
      )}
      {b.steps.length > 0 ? (
        <div className="mt-1.5">
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            className="rounded-lg px-2 py-1 text-sm text-[var(--accent)] underline"
          >
            {open ? "Hide" : "Show"} the {b.steps.length} earning steps
          </button>
          {open ? (
            <ol className="mt-1 list-decimal space-y-1 pl-6 text-sm">
              {b.steps.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : (
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          Earning steps for this one live inside its requirements pamphlet — see the note above.
        </p>
      )}
      {setInterest.isError ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          Your interest couldn't save — try again.
        </p>
      ) : null}
    </li>
  );
}

type MyBadge = BadgesData["myBadges"][number];

// One in-progress badge in My Badges: a badge the admin assigned to the
// scout (or the mandatory Daisy petal set), with its earning steps —
// the how-to's travel with the assignment (Kayla, 2026-11-30).
function InProgressBadge(props: { entry: MyBadge }) {
  const [open, setOpen] = useState(false);
  const e = props.entry;
  const hasSteps = e.steps.length > 0 || e.parts.length > 0;
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 text-base font-medium">{e.badgeName}</p>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${levelStyle(e.level)}`}>
          {e.level}
        </span>
      </div>
      <p className="mt-0.5 text-xs text-[var(--dim)]">
        {e.mandatory ? "Mandatory for all Daisies" : "Assigned by the admin"}
        {e.paymentRequired ? " · Payment required — see the Troop Order page" : ""}
      </p>
      {hasSteps ? (
        <div className="mt-1.5">
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            className="rounded-lg px-2 py-1 text-sm text-[var(--accent)] underline"
          >
            {open ? "Hide" : "Show"} how to earn it
          </button>
          {open ? (
            <div className="mt-1">
              {e.steps.length > 0 ? (
                <ol className="list-decimal space-y-1 pl-6 text-sm">
                  {e.steps.map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ol>
              ) : null}
              {e.parts.map((p) => (
                <div key={p.name} className="mt-2">
                  <p className="text-sm font-medium">{p.name}</p>
                  <ol className="mt-0.5 list-decimal space-y-1 pl-6 text-sm">
                    {p.steps.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ol>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          Earning steps for this one live inside its requirements pamphlet.
        </p>
      )}
    </li>
  );
}

function BadgesTab(props: { token: string }) {
  const queryClient = useQueryClient();
  const badges = useQuery({
    queryKey: ["badges", props.token],
    queryFn: () => api.getBadges({ token: props.token }),
  });
  const seed = useMutation({
    mutationFn: async () => await api.seedBadges({}),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  // The member badge view (Kayla, 2026-11-30): My Badges first — In
  // Progress and My Interests — and the full catalog only through
  // search, never as an always-visible list.
  const [view, setView] = useState<"mine" | "search">("mine");
  const [mineView, setMineView] = useState<"progress" | "interests">("progress");
  const [level, setLevel] = useState("All");
  const [search, setSearch] = useState("");
  const data: BadgesData | undefined = badges.data;
  const isEmpty = data !== undefined && data.badges.length === 0;
  useEffect(() => {
    if (isEmpty && !seed.isPending && !seed.isSuccess) seed.mutate();
  }, [isEmpty, seed]);
  if (badges.isPending || (isEmpty && !seed.isError)) {
    return (
      <p className="py-6 text-sm text-[var(--dim)]">
        Loading the badge catalog — Daisy, Brownie, and Junior badges with their earning steps…
      </p>
    );
  }
  if (badges.isError || !data) {
    return <p className="py-6 text-sm text-[var(--danger)]">The badge catalog couldn't load — try again in a moment.</p>;
  }
  const q = search.trim().toLowerCase();
  const results =
    q === ""
      ? []
      : data.badges.filter(
          (b) =>
            !b.assignedToMyScout &&
            (level === "All" || b.level === level) &&
            (b.name.toLowerCase().includes(q) || b.category.toLowerCase().includes(q)),
        );
  const interestBadges = data.badges.filter(
    (b) =>
      !b.mandatory &&
      !b.assignedToMyScout &&
      (b.myInterest !== "" || b.scoutInterests.some((s) => s.interest !== "")),
  );
  const progressScouts: Array<{ scoutId: number; scoutName: string; entries: MyBadge[] }> = [];
  for (const e of data.myBadges) {
    let g = progressScouts.find((x) => x.scoutId === e.scoutId);
    if (!g) {
      g = { scoutId: e.scoutId, scoutName: e.scoutName, entries: [] };
      progressScouts.push(g);
    }
    g.entries.push(e);
  }
  const chipCls = (active: boolean) =>
    `rounded-full px-3.5 py-1.5 text-sm ${
      active ? "bg-[var(--accent)] text-white" : "bg-[var(--surface-alt)] text-[var(--text)]"
    }`;
  return (
    <div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Badge views">
        <button
          type="button"
          aria-pressed={view === "mine"}
          onClick={() => setView("mine")}
          className={chipCls(view === "mine")}
        >
          My Badges
        </button>
        <button
          type="button"
          aria-pressed={view === "search"}
          onClick={() => setView("search")}
          className={chipCls(view === "search")}
        >
          Search badges
        </button>
      </div>

      {view === "mine" ? (
        <Section title="My badges">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="My badges views">
            <button
              type="button"
              aria-pressed={mineView === "progress"}
              onClick={() => setMineView("progress")}
              className={chipCls(mineView === "progress")}
            >
              In Progress
            </button>
            <button
              type="button"
              aria-pressed={mineView === "interests"}
              onClick={() => setMineView("interests")}
              className={chipCls(mineView === "interests")}
            >
              My Interests{interestBadges.length > 0 ? ` (${interestBadges.length})` : ""}
            </button>
          </div>
          {mineView === "progress" ? (
            progressScouts.length === 0 ? (
              <p className="py-3 text-sm text-[var(--dim)]">
                Nothing in progress yet. When the admin assigns a badge to one of your
                scouts — because she applied for it or earned it at an event — it shows up
                here with its earning steps. (Daisy families: the petal set is always in
                progress for a Daisy.)
              </p>
            ) : (
              progressScouts.map((g) => (
                <div key={g.scoutId} className="mt-2">
                  <h3 className="text-base font-medium">{g.scoutName}</h3>
                  <ul className="divide-y divide-[var(--border)]">
                    {g.entries.map((e) => (
                      <InProgressBadge key={e.badgeId} entry={e} />
                    ))}
                  </ul>
                </div>
              ))
            )
          ) : interestBadges.length === 0 ? (
            <p className="py-3 text-sm text-[var(--dim)]">
              You haven't marked interest in any badges yet. Switch to Search badges to
              find one and set a level — it'll be saved here.
            </p>
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {interestBadges.map((b) => (
                <BadgeCard key={b.id} token={props.token} badge={b} />
              ))}
            </ul>
          )}
        </Section>
      ) : (
        <Section title="Search badges, pins & awards">
          <p className="py-1 text-sm text-[var(--dim)]">
            Search the whole Daisy, Brownie, and Junior catalog and set an interest level
            on what you find — your picks are saved under My Badges → My Interests so the
            troop can see what's popular, and if you have more than one scout you can set
            each child's interest separately on the "For …" lines. Badges already assigned
            to your scouts aren't here; they're under My Badges → In Progress, with their
            earning steps.
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Filter search by level">
            {(["All", "Daisy", "Brownie", "Junior"] as const).map((l) => (
              <button
                key={l}
                type="button"
                aria-pressed={level === l}
                onClick={() => setLevel(l)}
                className={chipCls(level === l)}
              >
                {l}
              </button>
            ))}
          </div>
          <label htmlFor="badge-search" className="mt-3 block text-sm font-medium">
            Search badges
          </label>
          <input
            id="badge-search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="e.g. cookie, coding, outdoors, petal"
            className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
          />
          {q === "" ? (
            <p className="py-3 text-sm text-[var(--dim)]">
              Start typing to search — the full list isn't shown here, so your own badges
              stay front and center under My Badges.
            </p>
          ) : level === "Daisy" && data.badges.filter((b) => b.level === "Daisy").length === 0 ? (
            <p className="py-3 text-sm text-[var(--dim)]">
              The Daisy catalog is still being copied over from the troop's records — check back shortly.
            </p>
          ) : results.length === 0 ? (
            <p className="py-3 text-sm text-[var(--dim)]">No badges match that search.</p>
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {results.map((b) => (
                <BadgeCard key={b.id} token={props.token} badge={b} />
              ))}
            </ul>
          )}
        </Section>
      )}
    </div>
  );
}

type OrderData = ApiResponse<typeof api, "getOrderItems">;
type OrderCatalogData = ApiResponse<typeof api, "getOrderCatalog">;

const ORDER_STATUSES = [
  { key: "requested", label: "Requested" },
  { key: "ordered", label: "Ordered" },
  { key: "received", label: "Received" },
] as const;

function orderStatusStyle(status: string): string {
  switch (status) {
    case "ordered":
      return "bg-[#e8ddcb] text-[#6b5320]";
    case "received":
      return "bg-[#d9e6dc] text-[#3c5c46]";
    default:
      return "bg-[var(--accent-soft)] text-[var(--text)]";
  }
}

// Which of a person's recorded sizes applies to a catalog item, from its
// name/category: bottoms words (pants, shorts, skorts, leggings…) → the
// bottoms size; footwear words → the shoe size; everything else (tops,
// vests, dresses, hoodies…) → the shirt size.
function sizeKindFor(name: string, category: string): "shirt" | "bottoms" | "shoe" {
  const t = `${name} ${category}`.toLowerCase();
  if (/(bottom|pant|short|skort|legging|skirt|trouser|jean|capri|sweatpant|jogger)/.test(t)) {
    return "bottoms";
  }
  if (/(shoe|boot|sneaker|footwear|sandal|slipper)/.test(t)) {
    return "shoe";
  }
  return "shirt";
}

// Recorded sizes are free text ("Medium", "Youth M", "Adult Large"),
// while each catalog item lists its own size labels ("M", "Adult M") —
// an exact string match between the two almost never happens, which is
// why the pre-fill silently failed. Match by a normalized key instead:
// case, an audience prefix (Adult/Youth/Girls…), spelled-out size words,
// and X-size spellings all fold to the same key, and the item's own
// label for that key is what gets filled in.
function sizeMatchKey(raw: string): string {
  let t = raw.trim().toLowerCase().replace(/[\s_]+/g, " ");
  t = t.replace(/^(adult|youth|girls|girl|boys|boy|kids|kid|child|children|toddler)\s+/, "");
  const wordMap: Record<string, string> = {
    "extra small": "xs",
    "x small": "xs",
    "x-small": "xs",
    "extra large": "xl",
    "x large": "xl",
    "x-large": "xl",
    small: "s",
    medium: "m",
    large: "l",
    xxl: "2x",
    xxxl: "3x",
  };
  return wordMap[t] ?? t;
}

// The item's size option that a recorded size refers to, or "" when the
// item offers nothing like it.
function matchRecordedSize(recorded: string, sizes: string[]): string {
  if (!recorded.trim()) return "";
  if (sizes.includes(recorded)) return recorded;
  const key = sizeMatchKey(recorded);
  if (!key) return "";
  const exact = sizes.find((s) => sizeMatchKey(s) === key);
  if (exact) return exact;
  // "Plus PM" on record vs a plain "PM" option (and the reverse).
  const bare = key.replace(/^plus\s+/, "");
  return (
    sizes.find((s) => sizeMatchKey(s).replace(/^plus\s+/, "") === bare) ?? ""
  );
}

// Someone a favorite can be saved for from the order page: the viewer
// themself, or one of their linked scouts.
type FavPerson = { subjectType: "adult" | "scout"; subjectId: number; label: string };

function CatalogAddRow(props: {
  token: string;
  name: string;
  sub: string;
  notesForOrder: string;
  isClothing: boolean;
  sizes: string[];
  // Which recorded size auto-fills when a person is picked for this item.
  sizeKind: "shirt" | "bottoms" | "shoe";
  // True for required items whose color/design depends on the scout's level:
  // a level must be picked before the item can be added.
  levelSpecific: boolean;
  // The catalog entry's own level (Essentials-guide clothing), recorded on
  // the order item automatically. "" for level-neutral entries.
  catalogLevel: string;
  scouts: OrderCatalogData["scouts"];
  // The logged-in adult's own name, so the "who is this for" picker can
  // offer the adult themself (adult apparel and adult items), and their
  // own recorded sizes, so picking themself auto-fills the size too.
  meName: string;
  meSizes: { shirtSize: string; bottomsSize: string; shoeSize: string };
  // Link to view this item on the shop website, when one is on record
  // (badges carry their Girl Scout Shop link) — shown in place of an
  // item image until images arrive.
  shopUrl?: string;
  // Whether a shop link is on record. Items without one are hidden from
  // members (the server only sends them to admins), so the flag line
  // below only ever renders for the admin.
  hasShopLink: boolean;
  isAdmin: boolean;
  // Favorite saving, right where items are browsed: the people this
  // viewer may save favorites for, their current favorites, and the
  // Settings PIN shared across the page (favorites ask for it, like
  // every Settings save — entered once here, it covers every row).
  favPeople: FavPerson[];
  favorites: Array<{ id: number; subjectType: string; subjectId: number; itemName: string }>;
  favPin: string;
  onFavPinChange: (pin: string) => void;
}) {
  const queryClient = useQueryClient();
  const [qty, setQty] = useState("1");
  const [scoutId, setScoutId] = useState("");
  // No size is shown or set until someone is picked in "Who is this
  // for?" — then it auto-fills from that person's recorded sizes.
  const [size, setSize] = useState("");
  const [level, setLevel] = useState("");
  const [levelError, setLevelError] = useState("");
  const [added, setAdded] = useState(false);
  const [favOpen, setFavOpen] = useState(false);
  const [favError, setFavError] = useState("");
  // Item names contain spaces, which can't go in an element id (the
  // label association breaks) — one slug per row for every field id.
  const rowSlug = props.name.replace(/[^a-z0-9]+/gi, "-");
  const favPinId = `favpin-${rowSlug}`;
  const favFor = (p: FavPerson) =>
    props.favorites.find(
      (f) =>
        f.itemName === props.name &&
        f.subjectType === p.subjectType &&
        f.subjectId === p.subjectId,
    );
  const favCount = props.favPeople.filter((p) => favFor(p)).length;
  const favAdd = useMutation({
    mutationFn: async (p: FavPerson) =>
      await api.addFavorite({
        token: props.token,
        subjectType: p.subjectType,
        subjectId: p.subjectId,
        itemName: props.name,
        pin: props.favPin,
      }),
    onSuccess: () => {
      setFavError("");
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setFavError(e instanceof Error ? e.message : "That favorite couldn't be saved."),
  });
  const favRemove = useMutation({
    mutationFn: async (favoriteId: number) =>
      await api.removeFavorite({ token: props.token, favoriteId, pin: props.favPin }),
    onSuccess: () => {
      setFavError("");
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setFavError(e instanceof Error ? e.message : "That favorite couldn't be removed."),
  });
  const toggleFav = (p: FavPerson) => {
    if (!props.favPin) {
      setFavError(
        "Enter your PIN in the box below first — favorites are kept with your Settings, so they ask for the same PIN that unlocks Settings.",
      );
      return;
    }
    setFavError("");
    const existing = favFor(p);
    if (existing) favRemove.mutate(existing.id);
    else favAdd.mutate(p);
  };
  const add = useMutation({
    mutationFn: async () => {
      const scout = props.scouts.find((s) => s.id === Number(scoutId));
      return await api.addOrderItem({
        token: props.token,
        itemName: props.name,
        quantity: qty.trim() || "1",
        size: props.isClothing ? size : "",
        level: props.levelSpecific ? level : props.catalogLevel,
        // "self" designates the adult themself (adult apparel / items);
        // the "(adult)" tag keeps it clear on the order and the admin's
        // task that this one isn't for a scout.
        forScout:
          scoutId === "self"
            ? `${props.meName} (adult)`
            : scout
              ? scout.name
              : "",
        notes: props.notesForOrder,
      });
    },
    onSuccess: () => {
      setAdded(true);
      queryClient.invalidateQueries();
    },
  });
  const pickScout = (id: string) => {
    setScoutId(id);
    // Any previously shown size belonged to the previous pick — clear
    // it; the auto-fill below sets the new person's size when they have
    // one on record for this kind of item.
    setSize("");
    if (id === "self") {
      // The adult's own recorded size for this kind of item, matched to
      // one of the item's size options.
      const mine =
        props.sizeKind === "bottoms"
          ? props.meSizes.bottomsSize
          : props.sizeKind === "shoe"
            ? props.meSizes.shoeSize
            : props.meSizes.shirtSize;
      const matchedSelf = matchRecordedSize(mine, props.sizes);
      if (matchedSelf) {
        setSize(matchedSelf);
      }
      return;
    }
    const scout = props.scouts.find((s) => s.id === Number(id));
    if (!scout) return;
    // Auto-fill this item's size from the size the scout has on record
    // for this kind of item (shirt for tops, bottoms for bottoms, shoe
    // for footwear), matched to one of the item's size options. The
    // size select stays editable, so it can be changed for this item
    // only; her profile isn't touched.
    const recorded =
      props.sizeKind === "bottoms"
        ? scout.bottomsSize
        : props.sizeKind === "shoe"
          ? scout.shoeSize
          : scout.shirtSize;
    const matched = matchRecordedSize(recorded, props.sizes);
    if (matched) {
      setSize(matched);
    }
    if (props.levelSpecific && scout.level) {
      setLevel(scout.level);
      setLevelError("");
    }
  };
  const tryAdd = () => {
    setAdded(false);
    if (props.levelSpecific && !level) {
      setLevelError(
        "Choose the scout level first — this item's color/design depends on the level.",
      );
      return;
    }
    setLevelError("");
    add.mutate();
  };
  // The "who is this for" picker shows for clothing and level-specific
  // items, and for Adult-level catalog items (adult apparel and items can
  // be designated for the adult themself).
  const showScoutPicker =
    props.isClothing || props.levelSpecific || props.catalogLevel === "Adult";
  const selectCls =
    "rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm";
  return (
    <li className="py-3">
      <p className="text-base font-medium">{props.name}</p>
      {props.sub ? <p className="text-xs text-[var(--dim)]">{props.sub}</p> : null}
      {props.shopUrl ? (
        <p className="mt-0.5 text-sm">
          <a
            href={props.shopUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[var(--accent)] underline"
          >
            View this item on the shop website ↗
          </a>
        </p>
      ) : null}
      {props.isAdmin && !props.hasShopLink ? (
        <p className="mt-1">
          <span className="rounded-full border border-[var(--gold)] px-2 py-0.5 text-xs font-medium text-[var(--gold)]">
            No shop link — hidden from members
          </span>
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <div>
          <label htmlFor={`qty-${rowSlug}`} className="block text-xs font-medium text-[var(--dim)]">
            Qty
          </label>
          <input
            id={`qty-${rowSlug}`}
            value={qty}
            onChange={(e) => setQty(e.target.value)}
            {...FIELDS.addOrderItem.quantity}
            inputMode="numeric"
            className="w-16 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
          />
        </div>
        {showScoutPicker ? (
          <div>
            <label htmlFor={`for-${rowSlug}`} className="block text-xs font-medium text-[var(--dim)]">
              Who is this for? (optional)
            </label>
            <select
              id={`for-${rowSlug}`}
              value={scoutId}
              onChange={(e) => pickScout(e.target.value)}
              className={selectCls}
            >
              <option value="">No specific person</option>
              {props.meName ? (
                <option value="self">{props.meName} (me — adult)</option>
              ) : null}
              {props.scouts.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.level ? ` — ${s.level}` : ""}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {props.levelSpecific ? (
          <div>
            <label htmlFor={`level-${rowSlug}`} className="block text-xs font-medium text-[var(--dim)]">
              Scout level (required)
            </label>
            <select
              id={`level-${rowSlug}`}
              value={level}
              onChange={(e) => {
                setLevel(e.target.value);
                setLevelError("");
              }}
              className={selectCls}
            >
              <option value="">Choose a level…</option>
              {LEVELS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {props.isClothing && props.sizes.length > 0 && scoutId !== "" ? (
          <div>
            <label htmlFor={`size-${rowSlug}`} className="block text-xs font-medium text-[var(--dim)]">
              Size
            </label>
            <select
              id={`size-${rowSlug}`}
              value={size}
              onChange={(e) => setSize(e.target.value)}
              className={selectCls}
            >
              <option value="">Choose a size…</option>
              {props.sizes.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <button
          type="button"
          onClick={() => setFavOpen((o) => !o)}
          aria-expanded={favOpen}
          aria-label={`Save ${props.name} as a favorite, or remove it from favorites`}
          className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
        >
          {favCount > 0 ? `★ Favorite (${favCount})` : "☆ Favorite"}
        </button>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            disabled={add.isPending}
            onClick={tryAdd}
            className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
          >
            {add.isPending ? "Adding…" : "Add to order"}
          </button>
          {added ? <span className="text-sm text-[var(--dim)]">Added ✓</span> : null}
        </div>
      </div>
      {props.isClothing && props.sizes.length > 0 && scoutId === "" ? (
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          Pick who this is for, and the size choices will appear — filled in from their
          recorded size when they have one.
        </p>
      ) : null}
      {favOpen ? (
        <div className="mt-2 rounded-xl bg-[var(--surface-alt)] p-3">
          <p className="text-sm font-medium">Favorite for:</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {props.favPeople.map((p) => {
              const existing = favFor(p);
              return (
                <button
                  key={`${p.subjectType}-${p.subjectId}`}
                  type="button"
                  aria-pressed={!!existing}
                  disabled={favAdd.isPending || favRemove.isPending}
                  onClick={() => toggleFav(p)}
                  className={`rounded-full px-3.5 py-1.5 text-sm ${
                    existing
                      ? "bg-[var(--accent)] font-medium text-white"
                      : "bg-[var(--surface)] text-[var(--text)]"
                  }`}
                >
                  {existing ? "★" : "☆"} {p.label}
                </button>
              );
            })}
          </div>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <div>
              <label htmlFor={favPinId} className="block text-xs font-medium text-[var(--dim)]">
                Your PIN (the one that unlocks Settings)
              </label>
              <input
                id={favPinId}
                type="password"
                inputMode="numeric"
                value={props.favPin}
                onChange={(e) => props.onFavPinChange(e.target.value)}
                {...FIELDS.addFavorite.pin}
                className="mt-1 w-36 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              />
            </div>
            <p className="pb-1 text-xs text-[var(--dim)]">
              Favorites are kept with your Settings, so they ask for that PIN — enter it
              once and it covers every item on this page. Tap a name to save this item as
              their favorite; tap again to remove it.
            </p>
          </div>
          {favError ? (
            <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
              {favError}
            </p>
          ) : null}
        </div>
      ) : null}
      {levelError ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {levelError}
        </p>
      ) : null}
      {props.levelSpecific ? (
        <p className="mt-1 text-xs text-[var(--dim)]">
          This item comes in a different color/design for each level — pick the scout's level
          (or pick the scout and it fills in) so the right one gets ordered.
        </p>
      ) : props.isClothing && props.sizes.length > 0 ? (
        <p className="mt-1 text-xs text-[var(--dim)]">
          Clothing needs a size — picking who it's for fills in the size on record for this
          kind of item (shirt, bottoms, or shoe size) when it's for you or one of your own
          scouts. For anyone else, their sizes stay private: pick the size if you know it —
          the admin can see sizes on her side to verify. You can always change the size
          before adding; that changes it for this item only, not their profile.
        </p>
      ) : null}
      {add.isError ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {add.error instanceof Error ? add.error.message : "That item couldn't be added — try again."}
        </p>
      ) : null}
    </li>
  );
}

type OrderItemRow = OrderData["items"][number];

// The family's own orders: what's still in progress on the current order,
// and their past orders (items the admin marked received). Once the admin
// marks an item Received, the family confirms here that they actually got
// it — and that confirmation is locked: only the admin can change it
// afterwards.
function MyOrdersSection(props: { token: string; items: OrderItemRow[] }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const confirm = useMutation({
    mutationFn: async (itemId: number) =>
      await api.confirmOrderItemReceived({ token: props.token, itemId }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That confirmation couldn't save."),
  });
  const current = props.items.filter((i) => !i.receivedConfirmedAt);
  const past = props.items.filter((i) => i.receivedConfirmedAt);
  const row = (i: OrderItemRow, showConfirm: boolean) => (
    <li key={i.id} className="py-2.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="text-sm font-medium">
          {i.itemName} <span className="font-normal text-[var(--dim)]">× {i.quantity}</span>
          {i.level ? <span className="font-normal text-[var(--dim)]"> · {i.level}</span> : null}
          {i.size ? <span className="font-normal text-[var(--dim)]"> · Size {i.size}</span> : null}
        </p>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${orderStatusStyle(i.status)}`}>
          {ORDER_STATUSES.find((s) => s.key === i.status)?.label ?? i.status}
        </span>
      </div>
      {i.lineTotalCents != null ? (
        <p className="text-sm text-[var(--dim)]">{formatMoney(i.lineTotalCents)}</p>
      ) : null}
      {i.receivedConfirmedAt ? (
        <p className="mt-0.5 text-sm">
          ✓ You confirmed receipt on{" "}
          {new Date(i.receivedConfirmedAt).toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
            year: "numeric",
          })}
          . This is locked — if it needs changing, talk to the admin.
        </p>
      ) : showConfirm && i.status === "received" ? (
        <button
          type="button"
          disabled={confirm.isPending}
          onClick={() => confirm.mutate(i.id)}
          aria-label={`Confirm you received ${i.itemName}`}
          className="mt-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
        >
          Confirm I received this
        </button>
      ) : null}
    </li>
  );
  return (
    <Section title="My orders">
      <p className="py-1 text-sm text-[var(--dim)]">
        Your items and where they stand. When the admin marks an item Received, confirm here
        that you actually got it — once you confirm, it's locked, and only the admin can
        change it.
      </p>
      {props.items.length === 0 ? (
        <p className="py-2 text-sm text-[var(--dim)]">You haven't added anything to an order yet.</p>
      ) : (
        <>
          {current.length > 0 ? (
            <>
              <p className="mt-1 text-sm font-medium">Current order</p>
              <ul className="divide-y divide-[var(--border)]">{current.map((i) => row(i, true))}</ul>
            </>
          ) : null}
          {past.length > 0 ? (
            <>
              <p className="mt-3 text-sm font-medium">Past orders — received & confirmed</p>
              <ul className="divide-y divide-[var(--border)]">{past.map((i) => row(i, false))}</ul>
            </>
          ) : null}
        </>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

// The adult's saved receipts. The server only returns them when the
// adult's receipt preference includes ordered-item receipts.
function MyReceiptsSection(props: { token: string }) {
  const receipts = useQuery({
    queryKey: ["my-receipts", props.token],
    queryFn: () => api.getMyReceipts({ token: props.token }),
  });
  const dashboard = useQuery({
    queryKey: ["dashboard", props.token],
    queryFn: () => api.getDashboard({ token: props.token }),
  });
  const troopLabel = dashboard.data?.settings.troopNumber
    ? `Girl Scout Troop ${dashboard.data.settings.troopNumber}`
    : "Girl Scout Troop";
  return (
    <Section title="My receipts">
      {receipts.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading receipts…</p>
      ) : receipts.isError || !receipts.data ? (
        <p className="py-2 text-sm text-[var(--danger)]">Receipts couldn't load — try again in a moment.</p>
      ) : receipts.data.receipts.length === 0 ? (
        <p className="py-2 text-sm text-[var(--dim)]">
          {receipts.data.preference === "donations" || receipts.data.preference === "none"
            ? "Your receipt preference doesn't include receipts for ordered items, so order receipts aren't shown here. You can change that in Settings."
            : "No receipts yet — when the admin generates a receipt for your order, it will be saved here."}
        </p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {receipts.data.receipts.map((r) => (
            <li key={r.id} className="py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-base font-medium">{r.title || "Troop order receipt"}</p>
                <p className="text-sm text-[var(--dim)]">
                  {new Date(r.createdAt).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}
                </p>
              </div>
              <p className="mt-0.5 text-sm">
                Total <span className="font-medium">{formatMoney(r.totalCents)}</span>
                <span className="text-[var(--dim)]">
                  {" "}— items {formatMoney(r.subtotalCents)} · tax {formatMoney(r.taxCents)} ·
                  shipping {formatMoney(r.shippingCents)}
                  {r.roundUpCents > 0
                    ? ` · round-up ${formatMoney(r.roundUpCents)}${r.roundUpDesignation ? ` (for ${r.roundUpDesignation})` : ""}`
                    : ""}
                </span>
              </p>
              <button
                type="button"
                onClick={() =>
                  downloadTextFile(
                    `Receipt - ${r.adultName} - ${new Date(r.createdAt).toISOString().slice(0, 10)}.txt`,
                    receiptText(r, troopLabel),
                  )
                }
                className="mt-1.5 rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-medium"
              >
                Download receipt
              </button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function OrderTab(props: { token: string; isAdmin: boolean; myLevels: string[]; onOpenSettings: () => void }) {
  const queryClient = useQueryClient();
  const order = useQuery({
    queryKey: ["order-items", props.token],
    queryFn: () => api.getOrderItems({ token: props.token }),
  });
  const catalog = useQuery({
    queryKey: ["order-catalog", props.token],
    queryFn: () => api.getOrderCatalog({ token: props.token }),
  });
  const favorites = useQuery({
    queryKey: ["my-favorites", props.token],
    queryFn: () => api.getMyFavorites({ token: props.token }),
  });
  const favoriteNames = new Set((favorites.data?.favorites ?? []).map((f) => f.itemName));
  // The Settings PIN for favorite saving on this page (entered once in
  // any item's favorite panel; shared by every row).
  const [favPin, setFavPin] = useState("");
  // Admin badge assignment (badges enter orders only this way).
  const [assignBadgeId, setAssignBadgeId] = useState("");
  const [assignScoutId, setAssignScoutId] = useState("");
  const [assignPays, setAssignPays] = useState(false);
  const [assignMsg, setAssignMsg] = useState("");
  const [assignError, setAssignError] = useState("");
  const [ackError, setAckError] = useState("");
  const assignBadge = useMutation({
    mutationFn: async () =>
      await api.adminAssignBadge({
        token: props.token,
        badgeId: Number(assignBadgeId),
        scoutId: Number(assignScoutId),
        memberPays: assignPays,
      }),
    onSuccess: () => {
      setAssignError("");
      setAssignMsg("Badge assigned — it's on the order below, and the family has been notified.");
      setAssignBadgeId("");
      setAssignScoutId("");
      setAssignPays(false);
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setAssignError(e instanceof Error ? e.message : "That badge couldn't be assigned."),
  });
  const submitAssign = () => {
    if (!assignBadgeId) {
      setAssignError("Choose the badge first.");
      return;
    }
    if (!assignScoutId) {
      setAssignError("Choose the scout the badge is for.");
      return;
    }
    setAssignMsg("");
    setAssignError("");
    assignBadge.mutate();
  };
  const ackPayment = useMutation({
    mutationFn: async (itemId: number) =>
      await api.acknowledgeOrderItemPayment({ token: props.token, itemId }),
    onSuccess: () => {
      setAckError("");
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setAckError(e instanceof Error ? e.message : "That acknowledgment couldn't be saved."),
  });
  const [search, setSearch] = useState("");
  // The repository opens on "For my scouts" so the page isn't cluttered with
  // other levels' items; "All" (or a level/category chip) browses everything.
  const [filter, setFilter] = useState("For my scouts");
  const [itemName, setItemName] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [size, setSize] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const setStatus = useMutation({
    mutationFn: async (args: { itemId: number; status: "requested" | "ordered" | "received" }) =>
      await api.adminSetOrderStatus({ token: props.token, ...args }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const setConfirmation = useMutation({
    mutationFn: async (args: { itemId: number; confirmed: boolean }) =>
      await api.adminSetReceiptConfirmation({ token: props.token, ...args }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const delItem = useMutation({
    mutationFn: async (itemId: number) => await api.deleteOrderItem({ token: props.token, itemId }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const addManual = useMutation({
    mutationFn: async () =>
      await api.addOrderItem({
        token: props.token,
        itemName: itemName.trim(),
        quantity: quantity.trim() || "1",
        size: size.trim(),
        level: "",
        forScout: "",
        notes: notes.trim(),
      }),
    onSuccess: () => {
      setItemName("");
      setQuantity("1");
      setSize("");
      setNotes("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not add that item."),
  });
  const submitManual = (e: FormEvent) => {
    e.preventDefault();
    if (!itemName.trim()) {
      setError("Name the item first.");
      return;
    }
    addManual.mutate();
  };
  const data: OrderData | undefined = order.data;
  const cat: OrderCatalogData | undefined = catalog.data;
  const favPeople: FavPerson[] = cat
    ? [
        { subjectType: "adult", subjectId: cat.meId, label: `${cat.meName} (me)` },
        ...cat.myScouts.map(
          (s): FavPerson => ({ subjectType: "scout", subjectId: s.id, label: s.name }),
        ),
      ]
    : [];
  const catalogCategories = cat ? [...new Set(cat.catalog.map((c) => c.category).filter(Boolean))] : [];
  const CATALOG_LEVELS = ["Daisy", "Brownie", "Junior", "Adult"];
  const filters = [
    "For my scouts",
    "All",
    "Favorites",
    ...catalogCategories,
    ...CATALOG_LEVELS,
  ];
  // Default scope: the items that come in every level (level "" — the
  // multi-level required pieces), the items for this adult's own scouts'
  // levels, and the adult items. Other levels' items stay hidden until the
  // adult picks "All" or that level's chip.
  const inMyScope = (level: string) =>
    level === "" || level === "Adult" || props.myLevels.includes(level);
  const q = search.trim().toLowerCase();
  const matches = (name: string, extra: string) =>
    q === "" || name.toLowerCase().includes(q) || extra.toLowerCase().includes(q);
  const shownCatalog = (cat?.catalog ?? []).filter((c) => {
    const filterOk =
      filter === "All" ||
      (filter === "Favorites" && favoriteNames.has(c.name)) ||
      (filter === "For my scouts" && inMyScope(c.level)) ||
      (filter === c.category && inMyScope(c.level)) ||
      (CATALOG_LEVELS.includes(filter) && c.level === filter);
    return filterOk && matches(c.name, `${c.category} ${c.level} ${c.productCode} ${c.notes}`);
  });
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <div>
      <Section title="Next troop order">
        <p className="py-1 text-sm text-[var(--dim)]">
          Everything families have asked for in the next order. Adding an item automatically
          puts a task on the admin's page; the admin updates each item's status as it's
          ordered and received, and you'll see the status here.
        </p>
        {order.isPending ? (
          <p className="py-2 text-sm text-[var(--dim)]">Loading the order…</p>
        ) : order.isError || !data ? (
          <p className="py-2 text-sm text-[var(--danger)]">The order couldn't load — try again in a moment.</p>
        ) : data.items.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">
            Nothing on the order yet — add something from the repository below, or type an item
            in the form.
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {data.items.map((i) => (
              <li key={i.id} className="py-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <p className="text-base font-medium">
                    {i.itemName} <span className="font-normal text-[var(--dim)]">× {i.quantity}</span>
                    {i.level ? <span className="font-normal text-[var(--dim)]"> · {i.level}</span> : null}
                    {i.size ? <span className="font-normal text-[var(--dim)]"> · Size {i.size}</span> : null}
                  </p>
                  <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${orderStatusStyle(i.status)}`}>
                    {ORDER_STATUSES.find((s) => s.key === i.status)?.label ?? i.status}
                  </span>
                </div>
                {i.notes ? <p className="mt-0.5 text-sm text-[var(--dim)]">{i.notes}</p> : null}
                {i.shopUrl ? (
                  <p className="mt-0.5 text-sm">
                    <a
                      href={i.shopUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[var(--accent)] underline"
                    >
                      View this item on the shop website ↗
                    </a>
                  </p>
                ) : null}
                {i.forScoutName ? (
                  <p className="mt-0.5 text-sm text-[var(--dim)]">For {i.forScoutName}</p>
                ) : null}
                {i.paymentRequired ? (
                  <div className="mt-1.5 rounded-lg bg-[var(--surface-alt)] px-3 py-2">
                    <p className="text-sm">
                      Payment required before the next order date — this badge is issued
                      once it's paid.
                    </p>
                    {i.payAckAt ? (
                      <p className="mt-0.5 text-sm text-[var(--dim)]">
                        ✓ Acknowledged by {i.payAckByName} on{" "}
                        {new Date(i.payAckAt).toLocaleDateString(undefined, {
                          month: "short",
                          day: "numeric",
                          year: "numeric",
                        })}
                      </p>
                    ) : i.canAcknowledge ? (
                      <>
                        <button
                          type="button"
                          disabled={ackPayment.isPending}
                          onClick={() => ackPayment.mutate(i.id)}
                          className="mt-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
                        >
                          I understand — I need to pay for this before the next order date
                        </button>
                        {ackError ? (
                          <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
                            {ackError}
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <p className="mt-0.5 text-sm text-[var(--dim)]">
                        Waiting for {i.forScoutName || "the family"}'s family to acknowledge.
                      </p>
                    )}
                  </div>
                ) : null}
                {i.priceCents != null && i.lineTotalCents != null ? (
                  <p className="mt-0.5 text-sm text-[var(--dim)]">
                    {formatMoney(i.priceCents)} × {i.quantity} = {formatMoney(i.lineTotalCents)}
                  </p>
                ) : null}
                <p className="mt-0.5 text-xs text-[var(--dim)]">
                  Requested by {i.requestedByName || "—"} ·{" "}
                  {new Date(i.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                </p>
                {i.receivedConfirmedAt ? (
                  <p className="mt-0.5 text-xs">
                    ✓ Receipt confirmed by {i.receivedConfirmedByName || "the family"} on{" "}
                    {new Date(i.receivedConfirmedAt).toLocaleDateString(undefined, {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                    })}{" "}
                    — locked; only an admin can change it.
                    {props.isAdmin ? (
                      <button
                        type="button"
                        disabled={setConfirmation.isPending}
                        onClick={() => setConfirmation.mutate({ itemId: i.id, confirmed: false })}
                        aria-label={`Clear the receipt confirmation for ${i.itemName}`}
                        className="ml-2 underline"
                      >
                        Clear confirmation
                      </button>
                    ) : null}
                  </p>
                ) : null}
                <div className="mt-1.5 flex flex-wrap items-center justify-end gap-3">
                  {props.isAdmin ? (
                    <label className="flex items-center gap-2 text-sm">
                      Status
                      <select
                        value={i.status}
                        disabled={setStatus.isPending}
                        onChange={(e) =>
                          setStatus.mutate({
                            itemId: i.id,
                            status: e.target.value as "requested" | "ordered" | "received",
                          })
                        }
                        aria-label={`Set status for ${i.itemName}`}
                        className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
                      >
                        {ORDER_STATUSES.map((s) => (
                          <option key={s.key} value={s.key}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  {i.isMine || props.isAdmin ? (
                    <button
                      type="button"
                      onClick={() => delItem.mutate(i.id)}
                      aria-label={`Remove ${i.itemName} from the order`}
                      className="rounded-lg px-2 py-1 text-sm text-[var(--dim)] underline"
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
        {data && (data.myRoundUp.subtotalCents > 0 || data.myRoundUp.roundUpCents > 0) ? (
          <div className="mt-3 border-t border-[var(--border)] pt-3 text-sm">
            <p>
              <span className="font-medium">Your part of this order:</span>{" "}
              {formatMoney(data.myRoundUp.subtotalCents)} in items
              {data.myRoundUp.roundUpCents > 0 ? (
                <>
                  {" "}· {formatMoney(data.myRoundUp.roundUpCents)} round-up designated:{" "}
                  {data.myRoundUp.designatedScoutName}
                </>
              ) : null}
              {data.myRoundUp.unpricedCount > 0 ? (
                <span className="text-[var(--dim)]">
                  {" "}({data.myRoundUp.unpricedCount} of your items have no price recorded yet
                  and aren't counted.)
                </span>
              ) : null}
            </p>
            <dl className="mt-2 max-w-sm space-y-0.5">
              <div className="flex justify-between gap-4">
                <dt className="text-[var(--dim)]">Items</dt>
                <dd>{formatMoney(data.myRoundUp.subtotalCents)}</dd>
              </div>
              {data.myRoundUp.roundUpCents > 0 ? (
                <div className="flex justify-between gap-4">
                  <dt className="text-[var(--dim)]">
                    Round-up{data.myRoundUp.designatedScoutName ? ` (${data.myRoundUp.designatedScoutName})` : ""}
                  </dt>
                  <dd>{formatMoney(data.myRoundUp.roundUpCents)}</dd>
                </div>
              ) : null}
              {data.myRoundUp.roundUpCents > 0 && data.myRoundUp.allocations.length > 1
                ? data.myRoundUp.allocations.map((p) => (
                    <div
                      key={p.scoutId ?? "reserves"}
                      className="flex justify-between gap-4"
                    >
                      <dt className="pl-3 text-[var(--dim)]">
                        · {p.scoutName} ({p.percent}%)
                      </dt>
                      <dd>{formatMoney(p.cents)}</dd>
                    </div>
                  ))
                : null}
              <div className="flex justify-between gap-4">
                <dt className="text-[var(--dim)]">
                  Estimated tax{data.myEstimate.taxRatePercent ? ` (${data.myEstimate.taxRatePercent}%)` : ""}
                </dt>
                <dd>{formatMoney(data.myEstimate.estTaxCents)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-[var(--dim)]">Estimated shipping</dt>
                <dd>{formatMoney(data.myEstimate.estShippingCents)}</dd>
              </div>
              <div className="flex justify-between gap-4 border-t border-[var(--border)] pt-1 font-medium">
                <dt>Estimated total</dt>
                <dd>{formatMoney(data.myEstimate.estimatedTotalCents)}</dd>
              </div>
            </dl>
            <p className="mt-1 text-xs text-[var(--dim)]">
              Tax and shipping are estimates so you can see the full picture before you
              submit — the actual amounts are set when the admin places the order and appear
              on your receipt.
            </p>
          </div>
        ) : null}
      </Section>

      {data ? (
        <MyOrdersSection token={props.token} items={data.items.filter((i) => i.isMine)} />
      ) : null}
      <MyReceiptsSection token={props.token} />

      <Section title="Round up for the troop reserve">
        <p className="py-1 text-sm text-[var(--dim)]">
          Want to help build a financial reserve for our troop? You can round up what you
          owe on troop orders — each item up to the next $5, your order total up to the
          next $5, or a set amount you choose. The extra goes straight into the troop
          reserve. Your round-up and receipt choices live on the Settings page now.
        </p>
        {data ? (
          <div className="py-1 text-sm">
            <p>
              <span className="font-medium">Your round-up:</span>{" "}
              {roundUpLabel(data.myRoundUp.mode, data.myRoundUp.fixedAmountCents)}
              {data.myRoundUp.roundUpCents > 0
                ? ` — adds ${formatMoney(data.myRoundUp.roundUpCents)} on this order`
                : ""}
            </p>
            <p className="mt-1">
              <span className="font-medium">Your receipts:</span>{" "}
              {receiptLabel(data.myReceiptPreference)}
            </p>
            <button
              type="button"
              onClick={props.onOpenSettings}
              className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white"
            >
              Change these in Settings
            </button>
          </div>
        ) : (
          <p className="py-2 text-sm text-[var(--dim)]">Loading your choices…</p>
        )}
        {props.isAdmin && data ? (
          <div className="mt-4 border-t border-[var(--border)] pt-3">
            <h3 className="text-base font-medium">Troop reserve from this order (admin)</h3>
            {data.roundUps.length === 0 ? (
              <p className="py-1 text-sm text-[var(--dim)]">
                No priced items on this order yet.
              </p>
            ) : (
              <ul className="divide-y divide-[var(--border)]">
                {data.roundUps.map((r) => (
                  <li key={r.adultId} className="py-2.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="text-base font-medium">{r.adultName}</p>
                      <p className="text-sm">
                        {r.roundUpCents > 0 ? (
                          <>
                            <span className="font-medium">{formatMoney(r.roundUpCents)}</span>{" "}
                            to the reserve
                          </>
                        ) : (
                          <span className="text-[var(--dim)]">No round-up</span>
                        )}
                      </p>
                    </div>
                    <p className="text-xs text-[var(--dim)]">
                      {roundUpLabel(r.mode, r.fixedAmountCents)} · Items{" "}
                      {formatMoney(r.subtotalCents)} · Total {formatMoney(r.totalCents)} ·
                      Receipts: {receiptLabel(r.receiptPreference)}
                      {r.roundUpCents > 0 ? (
                        <>
                          {" "}· Designated:{" "}
                          {r.designatedScoutName}
                        </>
                      ) : null}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-sm">
              Total heading to the troop reserve from this order:{" "}
              <span className="font-medium">{formatMoney(data.reserveTotalCents)}</span>
            </p>
            {data.reserveTotalCents > 0 ? (
              <p className="text-sm text-[var(--dim)]">
                {(() => {
                  const perScout = new Map<string, number>();
                  let general = 0;
                  for (const r of data.roundUps) {
                    for (const p of r.allocations) {
                      if (p.scoutId == null) general += p.cents;
                      else perScout.set(p.scoutName, (perScout.get(p.scoutName) ?? 0) + p.cents);
                    }
                  }
                  const designated = [...perScout.entries()]
                    .filter(([, c]) => c > 0)
                    .map(([n, c]) => `${n} ${formatMoney(c)}`)
                    .join(" · ");
                  return (
                    <>
                      Designated for a scout: {designated || "none"} · General troop
                      reserves: {formatMoney(general)}
                    </>
                  );
                })()}
              </p>
            ) : null}
          </div>
        ) : null}
      </Section>

      {props.isAdmin && cat ? (
        <Section title="Assign a badge (admin)">
          <p className="py-1 text-sm text-[var(--dim)]">
            Badges enter the order only here — pick the badge and the scout it's for, when
            she has applied for it or earned it through an event. If troop reserves can't
            cover it, tick "member pays": the badge joins her next order with a payment
            requirement the family acknowledges on this page, and it isn't issued until
            it's paid.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <div className="min-w-52 flex-1">
              <label htmlFor="assign-badge" className="block text-sm font-medium">
                Badge
              </label>
              <select
                id="assign-badge"
                value={assignBadgeId}
                onChange={(e) => setAssignBadgeId(e.target.value)}
                className={inputCls}
              >
                <option value="">Choose a badge…</option>
                {cat.badges.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.level} badge)
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-44 flex-1">
              <label htmlFor="assign-scout" className="block text-sm font-medium">
                Scout
              </label>
              <select
                id="assign-scout"
                value={assignScoutId}
                onChange={(e) => setAssignScoutId(e.target.value)}
                className={inputCls}
              >
                <option value="">Choose a scout…</option>
                {cat.scouts.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.level ? ` — ${s.level}` : ""}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <label className="mt-3 flex cursor-pointer items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={assignPays}
              onChange={(e) => setAssignPays(e.target.checked)}
              aria-label="The member pays for this badge"
              className="mt-0.5 h-4 w-4 accent-[#4a6b57]"
            />
            The member pays for this badge (reserves can't cover it right now)
          </label>
          {assignError ? (
            <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
              {assignError}
            </p>
          ) : null}
          {assignMsg ? <p className="mt-2 text-sm">{assignMsg}</p> : null}
          <button
            type="button"
            disabled={assignBadge.isPending}
            onClick={submitAssign}
            className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
          >
            {assignBadge.isPending ? "Assigning…" : "Assign badge"}
          </button>
        </Section>
      ) : null}

      <Section title="Repository — tap to add">
        <p className="py-1 text-sm text-[var(--dim)]">
          The troop's reusable item list — uniform pieces and the clothing and uniform items
          from the Essentials guides — so you don't have to type items in fresh each time.
          Filter by level or category, search by name or product code, set the quantity
          (and size for clothing), and add. Badges aren't ordered from here: the admin
          assigns a badge to a scout when she applies for it or earns it, and it shows up
          on the order above. Items appear here once the admin has added their shop link.
        </p>
        <p className="py-1 text-sm text-[var(--dim)]">
          To keep this list short, it opens on just the items for your own scouts
          {props.myLevels.length > 0 ? (
            <>
              {" "}({props.myLevels.join(" and ")})
            </>
          ) : null}
          , the items that come in every level, and the adult items — no other levels' items
          mixed in. Tap "All" or a level above to browse the rest of the repository.
        </p>
        <p className="py-1 text-sm text-[var(--dim)]">
          Most required uniform pieces come in a different color/design for each level, so
          those ask you to pick the scout's level before they're added. Only the flag patch and
          the World Trefoil pin are the same at every level.
        </p>
        <p className="py-1 text-sm text-[var(--dim)]">
          Looking for a specific item in the Girl Scout Shop that isn't listed here? You can
          still add it — use the "Add something else" form below and include the item's shop
          link or product number, along with the size and the scout's level if it needs one.
        </p>
        <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Filter the repository">
          {filters.map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
              className={`rounded-full px-3.5 py-1.5 text-sm ${
                filter === f ? "bg-[var(--accent)] text-white" : "bg-[var(--surface-alt)] text-[var(--text)]"
              }`}
            >
              {f}
            </button>
          ))}
        </div>
        <label htmlFor="repo-search" className="mt-3 block text-sm font-medium">
          Search the repository
        </label>
        <input
          id="repo-search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="e.g. vest, 0368, crest, cookie"
          className={inputCls}
        />
        {catalog.isPending ? (
          <p className="py-3 text-sm text-[var(--dim)]">Loading the repository…</p>
        ) : shownCatalog.length === 0 ? (
          <p className="py-3 text-sm text-[var(--dim)]">
            Nothing in the repository matches that.
            {filter === "For my scouts" ? (
              <> You're only seeing your scouts' levels — tap "All" to search everything.</>
            ) : null}
            {filter === "Favorites" ? (
              <>
                {" "}
                No favorites saved yet — tap "☆ Favorite" on any item here to save it for
                yourself or your scouts, and it'll show up under this filter for quick
                ordering.
              </>
            ) : null}
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {shownCatalog.map((c) => (
              <CatalogAddRow
                key={`cat-${c.id}`}
                token={props.token}
                name={c.name}
                sub={[
                  c.level,
                  c.category,
                  c.productCode ? `Code ${c.productCode}` : "",
                  c.notes,
                  c.priceCents != null ? formatMoney(c.priceCents) : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
                notesForOrder={[
                  c.category,
                  c.level,
                  c.productCode ? `Code ${c.productCode}` : "",
                  c.notes,
                  c.priceCents != null ? formatMoney(c.priceCents) : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
                isClothing={c.isClothing}
                sizes={c.sizes}
                sizeKind={sizeKindFor(c.name, c.category)}
                levelSpecific={c.levelSpecific}
                catalogLevel={c.level}
                scouts={cat?.scouts ?? []}
                meName={cat?.meName ?? ""}
                meSizes={cat?.meSizes ?? { shirtSize: "", bottomsSize: "", shoeSize: "" }}
                shopUrl={c.shopUrl || undefined}
                hasShopLink={c.hasShopLink}
                isAdmin={props.isAdmin}
                favPeople={favPeople}
                favorites={favorites.data?.favorites ?? []}
                favPin={favPin}
                onFavPinChange={setFavPin}
              />
            ))}
          </ul>
        )}
      </Section>

      <section className="mt-5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="text-lg">Add something else</h2>
        <p className="py-1 text-sm text-[var(--dim)]">
          If there's a specific item in the Girl Scout Shop that isn't listed on this page,
          add it here — put the shop link or the product number in the notes, and include the
          size and the scout's level if the item needs them.
        </p>
        <form onSubmit={submitManual} className="mt-2">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-1">
              <label htmlFor="ord-name" className="block text-sm font-medium">
                Item
              </label>
              <input
                id="ord-name"
                value={itemName}
                onChange={(e) => setItemName(e.target.value)}
                {...FIELDS.addOrderItem.itemName}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="ord-qty" className="block text-sm font-medium">
                Quantity
              </label>
              <input
                id="ord-qty"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                {...FIELDS.addOrderItem.quantity}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="ord-size" className="block text-sm font-medium">
                Size (if clothing)
              </label>
              <select id="ord-size" value={size} onChange={(e) => setSize(e.target.value)} className={inputCls}>
                <option value="">No size</option>
                {SHIRT_SIZES.filter(Boolean).map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <label htmlFor="ord-notes" className="mt-3 block text-sm font-medium">
            Notes (optional) — shop link or product number goes here
          </label>
          <input
            id="ord-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            {...FIELDS.addOrderItem.notes}
            className={inputCls}
          />
          {error ? (
            <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
              {error}
            </p>
          ) : null}
          <button
            type="submit"
            disabled={addManual.isPending}
            className="mt-4 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
          >
            {addManual.isPending ? "Adding…" : "Add to the order"}
          </button>
        </form>
      </section>
    </div>
  );
}

type ActivityIdeasData = ApiResponse<typeof api, "getActivityIdeas">;

function AdminActivityIdeas(props: { token: string }) {
  const queryClient = useQueryClient();
  const ideas = useQuery({
    queryKey: ["activity-ideas", props.token],
    queryFn: () => api.getActivityIdeas({ token: props.token }),
  });
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [link, setLink] = useState("");
  const [error, setError] = useState("");
  const add = useMutation({
    mutationFn: async () =>
      await api.addActivityIdea({
        token: props.token,
        title: title.trim(),
        notes: notes.trim(),
        link: link.trim(),
      }),
    onSuccess: () => {
      setTitle("");
      setNotes("");
      setLink("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not save that idea."),
  });
  const del = useMutation({
    mutationFn: async (ideaId: number) => await api.deleteActivityIdea({ token: props.token, ideaId }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError("Give the idea a title first.");
      return;
    }
    add.mutate();
  };
  const data: ActivityIdeasData | undefined = ideas.data;
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <Section title="Activities ideas — just for you">
      <p className="py-1 text-sm text-[var(--dim)]">
        Your private collection of activity ideas for the troop — only your admin login sees
        this section.
      </p>
      <div className="rounded-xl bg-[var(--surface-alt)] p-3">
        <a
          href="https://www.girlscoutsccc.org/content/dam/girlscoutsccc-redesign/documents/pageForms/GSCCC_Social_Media_and_Website_Guidelines.pdf"
          target="_blank"
          rel="noreferrer"
          className="text-sm font-medium text-[var(--accent)] underline"
        >
          Social Media and Website Guidelines (PDF) ↗
        </a>
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          The GSCCC guidelines — the do's and don'ts for troop pages, posts, and photos online.
          Kept here with your planning materials, not on the public Resources list.
        </p>
      </div>
      {ideas.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading your ideas…</p>
      ) : data && data.ideas.length > 0 ? (
        <ul className="divide-y divide-[var(--border)]">
          {data.ideas.map((idea) => (
            <li key={idea.id} className="py-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <p className="text-base font-medium">{idea.title}</p>
                <button
                  type="button"
                  onClick={() => del.mutate(idea.id)}
                  aria-label={`Delete activity idea "${idea.title}"`}
                  className="rounded-lg px-2 py-1 text-sm text-[var(--dim)]"
                >
                  ✕
                </button>
              </div>
              {idea.notes ? <p className="mt-0.5 whitespace-pre-wrap text-sm text-[var(--dim)]">{idea.notes}</p> : null}
              {idea.link ? (
                <p className="mt-0.5 text-sm">
                  <a href={idea.link} target="_blank" rel="noreferrer" className="break-all text-[var(--accent)] underline">
                    {idea.link} ↗
                  </a>
                </p>
              ) : null}
              <p className="text-xs text-[var(--dim)]">
                Saved{" "}
                {new Date(idea.createdAt).toLocaleDateString(undefined, {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })}
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="py-2 text-sm text-[var(--dim)]">
          No ideas saved yet — jot the first one below.
        </p>
      )}
      <form onSubmit={submit} className="mt-3 border-t border-[var(--border)] pt-3">
        <h3 className="text-base font-medium">Add an activity idea</h3>
        <label htmlFor="idea-title" className="mt-2 block text-sm font-medium">
          Idea
        </label>
        <input
          id="idea-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          {...FIELDS.addActivityIdea.title}
          placeholder="e.g. Nature scavenger hunt at the park"
          className={inputCls}
        />
        <label htmlFor="idea-notes" className="mt-3 block text-sm font-medium">
          Notes (optional)
        </label>
        <textarea
          id="idea-notes"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          {...FIELDS.addActivityIdea.notes}
          rows={3}
          className={inputCls}
        />
        <label htmlFor="idea-link" className="mt-3 block text-sm font-medium">
          Link (optional)
        </label>
        <input
          id="idea-link"
          value={link}
          onChange={(e) => setLink(e.target.value)}
          {...FIELDS.addActivityIdea.link}
          placeholder="https://…"
          className={inputCls}
        />
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={add.isPending}
          className="mt-4 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {add.isPending ? "Saving…" : "Save idea"}
        </button>
      </form>
    </Section>
  );
}

function AdminOrderCatalog(props: { token: string }) {
  const queryClient = useQueryClient();
  const catalog = useQuery({
    queryKey: ["order-catalog", props.token],
    queryFn: () => api.getOrderCatalog({ token: props.token }),
  });
  const [editingId, setEditingId] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [price, setPrice] = useState("");
  const [notes, setNotes] = useState("");
  const [isClothing, setIsClothing] = useState(false);
  const [sizes, setSizes] = useState("");
  const [level, setLevel] = useState("");
  const [productCode, setProductCode] = useState("");
  const [levelSpecific, setLevelSpecific] = useState(false);
  const [shopLink, setShopLink] = useState("");
  const [error, setError] = useState("");
  // Admin list filters: by level, by category (field), and down to just
  // the items that still have no shop link (the ones hidden from
  // members until a link is added).
  const [levelFilter, setLevelFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [noLinkOnly, setNoLinkOnly] = useState(false);
  const resetForm = () => {
    setEditingId(null);
    setName("");
    setCategory("");
    setPrice("");
    setNotes("");
    setIsClothing(false);
    setSizes("");
    setLevel("");
    setProductCode("");
    setLevelSpecific(false);
    setShopLink("");
    setError("");
  };
  const startEdit = (c: OrderCatalogData["catalog"][number]) => {
    setEditingId(c.id);
    setName(c.name);
    setCategory(c.category);
    setPrice(c.priceCents != null ? (c.priceCents / 100).toFixed(2) : "");
    setNotes(c.notes);
    setIsClothing(c.isClothing);
    setSizes(c.sizes.join(","));
    setLevel(c.level);
    setProductCode(c.productCode);
    setLevelSpecific(c.levelSpecific);
    setShopLink(c.shopUrl);
    setError("");
  };
  const upsert = useMutation({
    mutationFn: async () =>
      await api.adminUpsertCatalogItem({
        token: props.token,
        itemId: editingId,
        name: name.trim(),
        category: category.trim(),
        notes: notes.trim(),
        priceCents: price.trim() === "" ? null : Math.round(Number(price) * 100),
        isClothing,
        sizes: isClothing ? sizes.trim() || "XS,Small,Medium,Large,XL,2XL" : "",
        level: level.trim(),
        productCode: productCode.trim(),
        levelSpecific,
        shopUrl: shopLink.trim(),
      }),
    onSuccess: () => {
      resetForm();
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not save that item."),
  });
  const del = useMutation({
    mutationFn: async (itemId: number) => await api.adminDeleteCatalogItem({ token: props.token, itemId }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const data: OrderCatalogData | undefined = catalog.data;
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError("Give the item a name first.");
      return;
    }
    if (price.trim() !== "" && Number.isNaN(Number(price))) {
      setError("Price should be a number like 3.50, or left blank.");
      return;
    }
    upsert.mutate();
  };
  const categories = [
    ...new Set((data?.catalog ?? []).map((c) => c.category).filter(Boolean)),
  ].sort();
  const shownCatalog = (data?.catalog ?? []).filter(
    (c) =>
      (levelFilter === "" ||
        (levelFilter === "none" ? c.level === "" : c.level === levelFilter)) &&
      (categoryFilter === "" || c.category === categoryFilter) &&
      (!noLinkOnly || !c.hasShopLink),
  );
  const renderCatalogForm = (idSuffix: string) => (
    <form
      onSubmit={submit}
      className={
        idSuffix === ""
          ? "mt-3 rounded-xl border border-[var(--border)] p-3"
          : "mt-2 rounded-xl bg-[var(--surface-alt)] p-3"
      }
    >
      <h3 className="text-base font-medium">
        {editingId != null ? "Edit repository item" : "Add a repository item"}
      </h3>
      <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor={`cat-name${idSuffix}`} className="block text-sm font-medium">
            Name
          </label>
          <input id={`cat-name${idSuffix}`} value={name} onChange={(e) => setName(e.target.value)} {...FIELDS.adminUpsertCatalogItem.name} className={inputCls} />
        </div>
        <div>
          <label htmlFor={`cat-category${idSuffix}`} className="block text-sm font-medium">
            Category
          </label>
          <input id={`cat-category${idSuffix}`} value={category} onChange={(e) => setCategory(e.target.value)} {...FIELDS.adminUpsertCatalogItem.category} placeholder="e.g. Uniform, Supplies" className={inputCls} />
        </div>
        <div>
          <label htmlFor={`cat-price${idSuffix}`} className="block text-sm font-medium">
            Price ($) — if known
          </label>
          <input id={`cat-price${idSuffix}`} value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" placeholder="Leave blank if unknown" className={inputCls} />
        </div>
        <div>
          <label htmlFor={`cat-notes${idSuffix}`} className="block text-sm font-medium">
            Notes (optional)
          </label>
          <input id={`cat-notes${idSuffix}`} value={notes} onChange={(e) => setNotes(e.target.value)} {...FIELDS.adminUpsertCatalogItem.notes} className={inputCls} />
        </div>
        <div>
          <label htmlFor={`cat-level${idSuffix}`} className="block text-sm font-medium">
            Level (for level filtering)
          </label>
          <select id={`cat-level${idSuffix}`} value={level} onChange={(e) => setLevel(e.target.value)} className={inputCls}>
            <option value="">No specific level</option>
            {["Daisy", "Brownie", "Junior", "Adult"].map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={`cat-code${idSuffix}`} className="block text-sm font-medium">
            Product code (optional)
          </label>
          <input id={`cat-code${idSuffix}`} value={productCode} onChange={(e) => setProductCode(e.target.value)} {...FIELDS.adminUpsertCatalogItem.productCode} placeholder="e.g. 0368" className={inputCls} />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor={`cat-link${idSuffix}`} className="block text-sm font-medium">
            Shop link (URL)
          </label>
          <input id={`cat-link${idSuffix}`} value={shopLink} onChange={(e) => setShopLink(e.target.value)} {...FIELDS.adminUpsertCatalogItem.shopUrl} inputMode="url" placeholder="https://www.girlscoutshop.com/…" className={inputCls} />
          <p className="mt-1 text-xs text-[var(--dim)]">
            Members only see items that have a shop link — an item without one stays hidden
            from them until a link is added here.
          </p>
        </div>
      </div>
      <label className="mt-3 flex cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={isClothing}
          onChange={(e) => setIsClothing(e.target.checked)}
          aria-label="This is a clothing item with size options"
          className="h-4 w-4 accent-[#4a6b57]"
        />
        Clothing item — needs size options
      </label>
      <label className="mt-2 flex cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={levelSpecific}
          onChange={(e) => setLevelSpecific(e.target.checked)}
          aria-label="Color or design depends on the scout level, so a level must be picked when ordering"
          className="h-4 w-4 accent-[#4a6b57]"
        />
        Color/design depends on the scout's level — a level must be picked when it's added to
        the order
      </label>
      {isClothing ? (
        <div className="mt-2">
          <label htmlFor={`cat-sizes${idSuffix}`} className="block text-sm font-medium">
            Size options (comma-separated)
          </label>
          <input
            id={`cat-sizes${idSuffix}`}
            value={sizes}
            onChange={(e) => setSizes(e.target.value)}
            {...FIELDS.adminUpsertCatalogItem.sizes}
            placeholder="XS,Small,Medium,Large,XL,2XL"
            className={inputCls}
          />
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <div className="mt-3 flex items-center gap-2">
        <button
          type="submit"
          disabled={upsert.isPending}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {upsert.isPending ? "Saving…" : editingId != null ? "Save changes" : "Add item"}
        </button>
        {editingId != null ? (
          <button
            type="button"
            onClick={resetForm}
            className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm"
          >
            Cancel edit
          </button>
        ) : null}
      </div>
    </form>
  );
  return (
    <Section title="Order repository — manage items">
      <p className="py-1 text-sm text-[var(--dim)]">
        The reusable catalog adults pick from on the Troop Order page. (Badges aren't listed
        here or in the member repository — they're assigned to a scout from the Troop Order
        page when she applies for one or earns one.) Seeded with the uniform list and the
        clothing/uniform items from the Essentials guides, each with its level and product
        code. Mark an item as clothing to give it size options, and mark required pieces
        whose color/design varies by level so a scout level has to be picked when they're
        ordered.
      </p>
      <p className="py-1 text-sm text-[var(--dim)]">
        Items without a shop link are flagged below and stay hidden from members until a
        link is added. Edit opens the form right in the item's row.
      </p>
      {editingId == null ? renderCatalogForm("") : null}
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <div>
          <label htmlFor="cat-filter-level" className="block text-xs font-medium text-[var(--dim)]">
            Level
          </label>
          <select
            id="cat-filter-level"
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value)}
            className="mt-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
          >
            <option value="">All levels</option>
            {["Daisy", "Brownie", "Junior", "Adult"].map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
            <option value="none">No specific level</option>
          </select>
        </div>
        <div>
          <label htmlFor="cat-filter-category" className="block text-xs font-medium text-[var(--dim)]">
            Category
          </label>
          <select
            id="cat-filter-category"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="mt-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
          >
            <option value="">All categories</option>
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          aria-pressed={noLinkOnly}
          onClick={() => setNoLinkOnly((v) => !v)}
          className={`rounded-full px-3.5 py-1.5 text-sm ${
            noLinkOnly
              ? "bg-[var(--accent)] text-white"
              : "bg-[var(--surface-alt)] text-[var(--text)]"
          }`}
        >
          No shop link only
        </button>
        <span className="pb-1.5 text-xs text-[var(--dim)]">
          Showing {shownCatalog.length} of {(data?.catalog ?? []).length} items
        </span>
      </div>
      {catalog.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading repository…</p>
      ) : shownCatalog.length === 0 ? (
        <p className="py-2 text-sm text-[var(--dim)]">No items match those filters.</p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {shownCatalog.map((c) => (
            <li key={c.id} className="py-2.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-base leading-snug">{c.name}</p>
                  <p className="text-xs text-[var(--dim)]">
                    {[
                      c.level,
                      c.category,
                      c.productCode ? `Code ${c.productCode}` : "",
                      c.notes,
                      c.priceCents != null ? formatMoney(c.priceCents) : "",
                      c.isClothing ? `Clothing · sizes: ${c.sizes.join(", ")}` : "",
                      c.levelSpecific ? "Scout level picked when ordering" : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  {!c.hasShopLink ? (
                    <p className="mt-1">
                      <span className="rounded-full border border-[var(--gold)] px-2 py-0.5 text-xs font-medium text-[var(--gold)]">
                        No shop link — hidden from members
                      </span>
                    </p>
                  ) : null}
                </div>
                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    onClick={() => (editingId === c.id ? resetForm() : startEdit(c))}
                    aria-label={`Edit catalog item ${c.name}`}
                    aria-expanded={editingId === c.id}
                    className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-sm"
                  >
                    {editingId === c.id ? "Close" : "Edit"}
                  </button>
                  <button
                    type="button"
                    onClick={() => del.mutate(c.id)}
                    aria-label={`Remove catalog item ${c.name}`}
                    className="rounded-lg px-2 py-1 text-sm text-[var(--dim)]"
                  >
                    ✕
                  </button>
                </div>
              </div>
              {editingId === c.id ? renderCatalogForm(`-${c.id}`) : null}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

type CalendarData = ApiResponse<typeof api, "getCalendar">;
type CalendarItem = CalendarData["sharedItems"][number];

type CalendarFamily = {
  meId: number;
  meName: string;
  scouts: Array<{ id: number; name: string }>;
};

// The meeting/event write-up on a calendar event. Everyone who can see the
// event reads the notes; the person who added the event (or the admin)
// writes and edits them. The same notes are collected on the Resources
// page by type, newest event first.
function EventNoteBlock(props: { token: string; item: CalendarItem; canManage: boolean }) {
  const queryClient = useQueryClient();
  const note = props.item.note;
  const [editing, setEditing] = useState(false);
  const [noteType, setNoteType] = useState(note?.noteType ?? "event");
  const [body, setBody] = useState(note?.body ?? "");
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async () =>
      await api.saveEventNote({
        token: props.token,
        itemId: props.item.id,
        noteType: noteType === "meeting" ? "meeting" : "event",
        body: body.trim(),
      }),
    onSuccess: () => {
      setEditing(false);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Those notes couldn't save."),
  });
  const del = useMutation({
    mutationFn: async () => await api.deleteEventNote({ token: props.token, itemId: props.item.id }),
    onSuccess: () => {
      setEditing(false);
      setBody("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Those notes couldn't be deleted."),
  });
  if (!note && !props.canManage) return null;
  return (
    <div className="mt-2 rounded-xl bg-[var(--surface-alt)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">
          {note ? `${note.noteType === "meeting" ? "Meeting" : "Event"} notes` : "Notes"}
        </p>
        {props.canManage && !editing ? (
          <button
            type="button"
            onClick={() => {
              setNoteType(note?.noteType ?? "event");
              setBody(note?.body ?? "");
              setEditing(true);
            }}
            className="rounded-lg bg-[var(--surface)] px-3 py-1 text-sm"
          >
            {note ? "Edit notes" : "Add notes"}
          </button>
        ) : null}
      </div>
      {note && !editing ? (
        <>
          <p className="mt-1 whitespace-pre-wrap text-sm">{note.body}</p>
          <p className="mt-1 text-xs text-[var(--dim)]">
            Written by {note.updatedByName} ·{" "}
            {new Date(note.updatedAt).toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
              year: "numeric",
            })}
          </p>
        </>
      ) : null}
      {!note && !editing ? (
        <p className="mt-1 text-sm text-[var(--dim)]">No notes written for this one yet.</p>
      ) : null}
      {editing ? (
        <div className="mt-1">
          <label htmlFor={`note-type-${props.item.id}`} className="block text-sm font-medium">
            Note type
          </label>
          <select
            id={`note-type-${props.item.id}`}
            value={noteType}
            onChange={(e) => setNoteType(e.target.value)}
            className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
          >
            <option value="meeting">Meeting notes</option>
            <option value="event">Event notes</option>
          </select>
          <label htmlFor={`note-body-${props.item.id}`} className="mt-3 block text-sm font-medium">
            Notes
          </label>
          <textarea
            id={`note-body-${props.item.id}`}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            {...FIELDS.saveEventNote.body}
            rows={5}
            placeholder="What happened, what was decided, what's next…"
            className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
          />
          {error ? (
            <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
              {error}
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={save.isPending}
              onClick={() => {
                if (!body.trim()) {
                  setError("Write the notes first — or delete them if they're not needed.");
                  return;
                }
                save.mutate();
              }}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
            >
              {save.isPending ? "Saving…" : "Save notes"}
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded-lg bg-[var(--surface)] px-4 py-2 text-sm"
            >
              Cancel
            </button>
            {note ? (
              <button
                type="button"
                disabled={del.isPending}
                onClick={() => del.mutate()}
                className="rounded-lg px-3 py-2 text-sm text-[var(--danger)]"
              >
                Delete notes
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// Admin-only attendance sheet on a shared event: every scout and adult
// with a Present checkbox. Saved marks feed the admin reports.
function AttendancePanel(props: { token: string; itemId: number; title: string }) {
  const queryClient = useQueryClient();
  const sheet = useQuery({
    queryKey: ["event-attendance", props.token, props.itemId],
    queryFn: () => api.getEventAttendance({ token: props.token, itemId: props.itemId }),
  });
  const [marks, setMarks] = useState<Record<string, boolean>>({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (sheet.data && !loaded) {
      const next: Record<string, boolean> = {};
      for (const s of sheet.data.scouts) if (s.status !== "unmarked") next[`s-${s.id}`] = s.status === "present";
      for (const a of sheet.data.adults) if (a.status !== "unmarked") next[`a-${a.id}`] = a.status === "present";
      setMarks(next);
      setLoaded(true);
    }
  }, [sheet.data, loaded]);
  const save = useMutation({
    mutationFn: async () =>
      await api.setEventAttendance({
        token: props.token,
        itemId: props.itemId,
        entries: Object.entries(marks).map(([key, present]) => ({
          scoutId: key.startsWith("s-") ? Number(key.slice(2)) : null,
          adultId: key.startsWith("a-") ? Number(key.slice(2)) : null,
          present,
        })),
      }),
    onSuccess: () => {
      setSaved(true);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Attendance couldn't save."),
  });
  if (sheet.isPending) return <p className="py-2 text-sm text-[var(--dim)]">Loading attendance…</p>;
  if (sheet.isError || !sheet.data) {
    return <p className="py-2 text-sm text-[var(--danger)]">Attendance couldn't load — try again in a moment.</p>;
  }
  const data = sheet.data;
  const toggle = (key: string, present: boolean) => {
    setSaved(false);
    setMarks((prev) => ({ ...prev, [key]: present }));
  };
  const personRow = (key: string, name: string, detail: string) => (
    <li key={key} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
      <p className="text-sm">
        {name}
        {detail ? <span className="text-[var(--dim)]"> · {detail}</span> : null}
        {!(key in marks) ? (
          <span className="text-[var(--dim)]"> · not recorded</span>
        ) : marks[key] === false ? (
          <span className="text-[var(--dim)]"> · absent</span>
        ) : null}
      </p>
      <span className="flex items-center gap-3">
        {!(key in marks) ? (
          <button
            type="button"
            onClick={() => toggle(key, false)}
            aria-label={`Mark ${name} absent at "${props.title}"`}
            className="rounded-lg px-2 py-1 text-sm text-[var(--dim)]"
          >
            Mark absent
          </button>
        ) : null}
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={marks[key] ?? false}
            onChange={(e) => toggle(key, e.target.checked)}
            aria-label={`Mark ${name} present at "${props.title}"`}
            className="h-4 w-4 accent-[#4a6b57]"
          />
          Present
        </label>
      </span>
    </li>
  );
  return (
    <div className="mt-2 rounded-xl bg-[var(--surface-alt)] p-3">
      <p className="text-sm text-[var(--dim)]">
        {data.markedCount > 0
          ? `${data.presentCount} marked present so far. Check everyone who was here, then save — anyone left unchecked with a mark already saved counts as absent.`
          : "Check everyone who was here, then save. Anyone you don't check stays unrecorded until you mark them."}
      </p>
      <p className="mt-2 text-sm font-medium">Scouts</p>
      <ul className="divide-y divide-[var(--border)]">
        {data.scouts.map((s) => personRow(`s-${s.id}`, s.name, s.level))}
      </ul>
      <p className="mt-2 text-sm font-medium">Adults</p>
      <ul className="divide-y divide-[var(--border)]">
        {data.adults.map((a) => personRow(`a-${a.id}`, a.name, a.role))}
      </ul>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      {saved ? <p className="mt-2 text-sm">Attendance saved.</p> : null}
      <button
        type="button"
        disabled={save.isPending || Object.keys(marks).length === 0}
        onClick={() => save.mutate()}
        className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
      >
        {save.isPending ? "Saving…" : "Save attendance"}
      </button>
    </div>
  );
}

function CalendarItemRow(props: {
  token: string;
  item: CalendarItem;
  isAdmin: boolean;
  inSharedList: boolean;
  family?: CalendarFamily;
  categories?: Array<{ id: number; name: string; color: string }>;
}) {
  const queryClient = useQueryClient();
  const setShared = useMutation({
    mutationFn: async (shared: boolean) =>
      await api.setCalendarItemShared({ token: props.token, itemId: props.item.id, shared }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const setMandatory = useMutation({
    mutationFn: async (mandatory: boolean) =>
      await api.setEventMandatory({ token: props.token, itemId: props.item.id, mandatory }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const setOptIn = useMutation({
    mutationFn: async (args: { scoutId: number | null; optedIn: boolean }) =>
      await api.setEventOptIn({ token: props.token, itemId: props.item.id, ...args }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const del = useMutation({
    mutationFn: async () => await api.deleteCalendarItem({ token: props.token, itemId: props.item.id }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const item = props.item;
  const canManage = item.isMine || props.isAdmin;
  const [showAttendance, setShowAttendance] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(item.title);
  const [editDate, setEditDate] = useState(item.eventDate);
  const [editTime, setEditTime] = useState(timeTextToInput(item.eventTime));
  const [editLocation, setEditLocation] = useState(item.location);
  const [editCategoryId, setEditCategoryId] = useState(
    item.categoryId != null ? String(item.categoryId) : "",
  );
  const [editNotes, setEditNotes] = useState(item.notes);
  const [editError, setEditError] = useState("");
  const updateItem = useMutation({
    mutationFn: async () =>
      await api.updateCalendarItem({
        token: props.token,
        itemId: item.id,
        title: editTitle.trim(),
        notes: editNotes.trim(),
        eventDate: editDate,
        eventTime: editTime ? timeInputToText(editTime) : item.eventTime,
        location: editLocation.trim(),
        categoryId: editCategoryId ? Number(editCategoryId) : null,
      }),
    onSuccess: () => {
      setEditing(false);
      setEditError("");
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setEditError(e instanceof Error ? e.message : "That edit couldn't save."),
  });
  const family = props.family;
  const myOptedIn = family ? item.optIns.some((o) => o.adultId === family.meId) : false;
  const scoutOptedIn = (scoutId: number) => item.optIns.some((o) => o.scoutId === scoutId);
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-base font-medium">
          {item.title}
          {item.categoryName ? (
            <span className="ml-2 inline-flex items-center gap-1.5 rounded-full bg-[var(--surface-alt)] px-2 py-0.5 align-middle text-xs font-medium">
              <span
                aria-hidden
                className="inline-block h-2.5 w-2.5 rounded-full"
                style={{ backgroundColor: item.categoryColor || "var(--dim)" }}
              />
              {item.categoryName}
            </span>
          ) : null}
          {props.inSharedList && item.mandatory ? (
            <span className="ml-2 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs font-medium">
              Mandatory
            </span>
          ) : null}
        </p>
        <p className="text-sm text-[var(--dim)]">
          {formatDate(item.eventDate)}
          {item.eventTime ? ` · ${item.eventTime}` : ""}
          {item.location ? ` · ${item.location}` : ""}
        </p>
      </div>
      {item.notes ? <p className="mt-0.5 text-sm text-[var(--dim)]">{item.notes}</p> : null}
      <p className="mt-0.5 text-xs text-[var(--dim)]">
        {item.isMine ? "Added by you" : `Added by ${item.createdByName}`}
        {props.inSharedList ? " · On everyone's calendar" : " · Personal — only you see this"}
      </p>
      {props.inSharedList && item.mandatory ? (
        <p className="mt-1 text-sm text-[var(--dim)]">
          Mandatory event — everyone is expected, so there's no opt-in.
        </p>
      ) : null}
      {props.inSharedList && !item.mandatory ? (
        <div className="mt-1.5">
          <p className="text-sm">
            <span className="font-medium">Going:</span>{" "}
            {item.optIns.length > 0 ? (
              item.optIns.map((o) => o.name).join(", ")
            ) : (
              <span className="text-[var(--dim)]">nobody has opted in yet</span>
            )}
          </p>
          {family ? (
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={myOptedIn}
                  disabled={setOptIn.isPending}
                  onChange={(e) => setOptIn.mutate({ scoutId: null, optedIn: e.target.checked })}
                  aria-label={`Opt myself in to "${item.title}"`}
                  className="h-4 w-4 accent-[#4a6b57]"
                />
                I'm going
              </label>
              {family.scouts.map((s) => (
                <label key={s.id} className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={scoutOptedIn(s.id)}
                    disabled={setOptIn.isPending}
                    onChange={(e) => setOptIn.mutate({ scoutId: s.id, optedIn: e.target.checked })}
                    aria-label={`Opt ${s.name} in to "${item.title}"`}
                    className="h-4 w-4 accent-[#4a6b57]"
                  />
                  {s.name} is going
                </label>
              ))}
            </div>
          ) : null}
          {setOptIn.isError ? (
            <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
              That opt-in couldn't save — try again.
            </p>
          ) : null}
        </div>
      ) : null}
      <EventNoteBlock token={props.token} item={item} canManage={canManage} />
      {props.inSharedList && props.isAdmin ? (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setShowAttendance((v) => !v)}
            aria-expanded={showAttendance}
            className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-medium"
          >
            {showAttendance ? "Hide attendance" : "Take attendance"}
          </button>
          {showAttendance ? (
            <AttendancePanel token={props.token} itemId={item.id} title={item.title} />
          ) : null}
        </div>
      ) : null}
      {canManage ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={item.shared}
              disabled={setShared.isPending}
              onChange={(e) => setShared.mutate(e.target.checked)}
              aria-label={`Add "${item.title}" to everyone's calendar`}
              className="h-4 w-4 accent-[#4a6b57]"
            />
            Add to everyone's calendar
          </label>
          {item.shared ? (
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={item.mandatory}
                disabled={setMandatory.isPending}
                onChange={(e) => setMandatory.mutate(e.target.checked)}
                aria-label={`Make "${item.title}" mandatory`}
                className="h-4 w-4 accent-[#4a6b57]"
              />
              Mandatory event
            </label>
          ) : null}
          <button
            type="button"
            onClick={() => setEditing((v) => !v)}
            aria-expanded={editing}
            className="rounded-lg px-2 py-1 text-sm text-[var(--dim)]"
          >
            {editing ? "Close edit" : "Edit"}
          </button>
          <button
            type="button"
            onClick={() => del.mutate()}
            aria-label={`Delete calendar item "${item.title}"`}
            className="rounded-lg px-2 py-1 text-sm text-[var(--dim)]"
          >
            ✕ Delete
          </button>
        </div>
      ) : null}
      {canManage && editing ? (
        <form
          className="mt-2 rounded-xl bg-[var(--surface-alt)] p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!editTitle.trim()) {
              setEditError("Give the item a title first.");
              return;
            }
            if (!editDate) {
              setEditError("Pick a date for the item.");
              return;
            }
            updateItem.mutate();
          }}
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor={`edit-title-${item.id}`} className="block text-sm font-medium">
                Title
              </label>
              <input
                id={`edit-title-${item.id}`}
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
              />
            </div>
            <div>
              <label htmlFor={`edit-date-${item.id}`} className="block text-sm font-medium">
                Date
              </label>
              <input
                id={`edit-date-${item.id}`}
                type="date"
                value={editDate}
                onChange={(e) => setEditDate(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
              />
            </div>
            <div>
              <label htmlFor={`edit-time-${item.id}`} className="block text-sm font-medium">
                Time
              </label>
              <input
                id={`edit-time-${item.id}`}
                type="time"
                value={editTime}
                onChange={(e) => setEditTime(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
              />
              {!editTime && item.eventTime ? (
                <p className="mt-1 text-xs text-[var(--dim)]">
                  Current time note: “{item.eventTime}” — pick a time to replace it.
                </p>
              ) : null}
            </div>
            <div>
              <label htmlFor={`edit-location-${item.id}`} className="block text-sm font-medium">
                Location
              </label>
              <input
                id={`edit-location-${item.id}`}
                value={editLocation}
                onChange={(e) => setEditLocation(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
              />
            </div>
            <div>
              <label htmlFor={`edit-category-${item.id}`} className="block text-sm font-medium">
                Category
              </label>
              <select
                id={`edit-category-${item.id}`}
                value={editCategoryId}
                onChange={(e) => setEditCategoryId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
              >
                <option value="">No category</option>
                {(props.categories ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={`edit-notes-${item.id}`} className="block text-sm font-medium">
                Notes
              </label>
              <input
                id={`edit-notes-${item.id}`}
                value={editNotes}
                onChange={(e) => setEditNotes(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
              />
            </div>
          </div>
          {editError ? (
            <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
              {editError}
            </p>
          ) : null}
          <div className="mt-3 flex gap-2">
            <button
              type="submit"
              disabled={updateItem.isPending}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
            >
              Save changes
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded-lg px-3 py-2 text-sm text-[var(--dim)]"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}
      {setShared.isError || setMandatory.isError || del.isError ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          That change couldn't save — try again.
        </p>
      ) : null}
    </li>
  );
}

function AddCalendarItemForm(props: {
  token: string;
  categories: Array<{ id: number; name: string; color: string }>;
}) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [eventDate, setEventDate] = useState("");
  const [eventTime, setEventTime] = useState("");
  const [location, setLocation] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [notes, setNotes] = useState("");
  const [shared, setShared] = useState(false);
  const [mandatory, setMandatory] = useState(false);
  const [error, setError] = useState("");
  const add = useMutation({
    mutationFn: async () =>
      await api.addCalendarItem({
        token: props.token,
        title: title.trim(),
        notes: notes.trim(),
        eventDate,
        eventTime: timeInputToText(eventTime),
        location: location.trim(),
        categoryId: categoryId ? Number(categoryId) : null,
        shared,
        mandatory,
      }),
    onSuccess: () => {
      setTitle("");
      setEventDate("");
      setEventTime("");
      setLocation("");
      setCategoryId("");
      setNotes("");
      setShared(false);
      setMandatory(false);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not add that item."),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError("Give the item a title first.");
      return;
    }
    if (!eventDate) {
      setError("Pick a date for the item.");
      return;
    }
    add.mutate();
  };
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <section className="mt-5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <h2 className="text-lg">Add a calendar item</h2>
      <form onSubmit={submit} className="mt-2">
        <label htmlFor="cal-title" className="block text-sm font-medium">
          What is it?
        </label>
        <input
          id="cal-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          {...FIELDS.addCalendarItem.title}
          placeholder="e.g. Troop meeting, cookie booth, field trip"
          className={inputCls}
        />
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="cal-date" className="block text-sm font-medium">
              Date
            </label>
            <input
              id="cal-date"
              type="date"
              value={eventDate}
              onChange={(e) => setEventDate(e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="cal-time" className="block text-sm font-medium">
              Time (optional)
            </label>
            <input
              id="cal-time"
              type="time"
              value={eventTime}
              onChange={(e) => setEventTime(e.target.value)}
              className={inputCls}
            />
          </div>
        </div>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="cal-location" className="block text-sm font-medium">
              Location (optional)
            </label>
            <input
              id="cal-location"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder="e.g. Florence Public Library"
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="cal-category" className="block text-sm font-medium">
              Category (optional)
            </label>
            <select
              id="cal-category"
              value={categoryId}
              onChange={(e) => setCategoryId(e.target.value)}
              className={inputCls}
            >
              <option value="">No category</option>
              {props.categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <label htmlFor="cal-notes" className="mt-3 block text-sm font-medium">
          Notes (optional)
        </label>
        <input
          id="cal-notes"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          {...FIELDS.addCalendarItem.notes}
          className={inputCls}
        />
        <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-xl bg-[var(--surface-alt)] p-3">
          <input
            type="checkbox"
            checked={shared}
            onChange={(e) => setShared(e.target.checked)}
            aria-label="Add to everyone's calendar"
            className="mt-0.5 h-5 w-5 shrink-0 accent-[#4a6b57]"
          />
          <span>
            <span className="block text-sm font-medium">Add to everyone's calendar</span>
            <span className="block text-xs text-[var(--dim)]">
              Check this box to put the item on the shared troop calendar for every family.
              Leave it unchecked and the item stays personal — only you will see it.
            </span>
          </span>
        </label>
        <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-xl bg-[var(--surface-alt)] p-3">
          <input
            type="checkbox"
            checked={mandatory}
            onChange={(e) => setMandatory(e.target.checked)}
            aria-label="Mandatory event"
            className="mt-0.5 h-5 w-5 shrink-0 accent-[#4a6b57]"
          />
          <span>
            <span className="block text-sm font-medium">Mandatory event</span>
            <span className="block text-xs text-[var(--dim)]">
              Check this if everyone is expected at this event — it shows as Mandatory and
              nobody needs to opt in. Leave it unchecked and families opt in for themselves
              and their scouts, so the admin can see who's coming.
            </span>
          </span>
        </label>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={add.isPending}
          className="mt-4 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {add.isPending ? "Adding…" : "Add item"}
        </button>
      </form>
    </section>
  );
}

// A real month-grid view of the calendar: shared events, the viewer's
// own personal items, and troop birthdays placed on their dates.
// Tapping a day filters the shared-event list below to that day; tapping
// it again clears the filter.
// Calendar times are stored as display text ("5:00 PM"); the forms use a
// real time input ("17:00") and convert both ways. Unparseable text (e.g.
// "All day") has no input value and is preserved as-is when untouched.
function timeTextToInput(text: string): string {
  const t = text.trim();
  const m24 = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(t);
  if (m24) return `${(m24[1] ?? "0").padStart(2, "0")}:${m24[2] ?? "00"}`;
  const m12 = /^(\d{1,2}):([0-5]\d)\s*([AaPp])[Mm]$/.exec(t);
  if (m12) {
    let h = Number(m12[1] ?? "0") % 12;
    if ((m12[3] ?? "A").toUpperCase() === "P") h += 12;
    return `${String(h).padStart(2, "0")}:${m12[2] ?? "00"}`;
  }
  return "";
}

function timeInputToText(v: string): string {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  if (!m) return "";
  let h = Number(m[1] ?? "0");
  const suffix = h >= 12 ? "PM" : "AM";
  h = h % 12 === 0 ? 12 : h % 12;
  return `${h}:${m[2] ?? "00"} ${suffix}`;
}

function CalendarMonthGrid(props: {
  sharedItems: CalendarData["sharedItems"];
  personalItems: CalendarData["myPersonalItems"];
  birthdays: BirthdayCalendar | undefined;
  holidays: CalendarData["holidays"];
  selectedDate: string;
  onSelectDate: (date: string) => void;
}) {
  const today = todayLocalDate();
  const [cursor, setCursor] = useState(() => {
    const [y = 1970, m = 1] = today.split("-").map(Number);
    return { year: y, month: m - 1 };
  });
  const { year, month } = cursor;
  const firstWeekday = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const dateStr = (d: number) =>
    `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const eventsOn = (ds: string) => [
    ...props.sharedItems
      .filter((i) => i.eventDate === ds)
      .map((i) => ({ key: `s-${i.id}`, title: i.title, personal: false, color: i.categoryColor })),
    ...props.personalItems
      .filter((i) => i.eventDate === ds)
      .map((i) => ({ key: `p-${i.id}`, title: i.title, personal: true, color: i.categoryColor })),
  ];
  const birthdaysOn = (ds: string) =>
    (props.birthdays?.entries ?? []).filter((e) => e.birthday.slice(-5) === ds.slice(5));
  const holidaysOn = (ds: string) => props.holidays.filter((h) => h.date === ds);
  const monthName = new Date(year, month, 1).toLocaleDateString(undefined, {
    month: "long",
  });
  const monthLabel = `${monthName} ${year}`;
  const move = (delta: number) =>
    setCursor((c) => {
      const d = new Date(c.year, c.month + delta, 1);
      return { year: d.getFullYear(), month: d.getMonth() };
    });
  const cells: Array<number | null> = [
    ...Array.from({ length: firstWeekday }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
  ];
  return (
    <div className="py-2">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => move(-1)}
          aria-label="Previous month"
          className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
        >
          ← Prev
        </button>
        <p className="font-display text-lg">{monthLabel}</p>
        <button
          type="button"
          onClick={() => move(1)}
          aria-label="Next month"
          className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
        >
          Next →
        </button>
      </div>
      <div className="mt-2 grid grid-cols-7 gap-1 text-center text-xs text-[var(--dim)]">
        {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => (
          <div key={d} className="py-1 font-medium">
            {d}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {cells.map((day, idx) => {
          if (day == null) return <div key={`blank-${idx}`} />;
          const ds = dateStr(day);
          const events = eventsOn(ds);
          const bdays = birthdaysOn(ds);
          const hols = holidaysOn(ds);
          const total = events.length + bdays.length + hols.length;
          const isToday = ds === today;
          const isSelected = ds === props.selectedDate;
          return (
            <button
              key={ds}
              type="button"
              aria-pressed={isSelected}
              aria-label={`${monthName} ${day}${total > 0 ? `: ${total} item${total === 1 ? "" : "s"}` : ""}`}
              onClick={() => props.onSelectDate(isSelected ? "" : ds)}
              className={`min-h-16 rounded-lg border p-1 text-left align-top sm:min-h-24 ${
                isSelected
                  ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                  : "border-[var(--border)] bg-[var(--surface)]"
              }`}
            >
              <span
                className={`text-xs font-medium ${
                  isToday
                    ? "rounded-full bg-[var(--accent)] px-1.5 py-0.5 text-white"
                    : ""
                }`}
              >
                {day}
              </span>
              <span className="mt-0.5 block space-y-0.5">
                {events.slice(0, 3).map((e) => (
                  <span
                    key={e.key}
                    style={
                      e.color
                        ? { backgroundColor: `${e.color}2e`, borderLeft: `3px solid ${e.color}` }
                        : undefined
                    }
                    className={`block truncate rounded px-1 text-[10px] leading-4 ${
                      e.color
                        ? ""
                        : e.personal
                          ? "bg-[var(--surface-alt)] text-[var(--dim)]"
                          : "bg-[var(--accent-soft)]"
                    }`}
                  >
                    {e.title}
                  </span>
                ))}
                {bdays.slice(0, Math.max(0, 3 - events.length)).map((b) => (
                  <span
                    key={`b-${b.personType}-${b.name}`}
                    className="block truncate px-1 text-[10px] leading-4 text-[var(--gold)]"
                  >
                    Birthday · {b.name}
                  </span>
                ))}
                {hols.slice(0, Math.max(0, 3 - events.length - bdays.length)).map((h) => (
                  <span
                    key={`h-${h.key}`}
                    className="block truncate px-1 text-[10px] italic leading-4 text-[var(--dim)]"
                  >
                    {h.name}
                  </span>
                ))}
                {total > 3 ? (
                  <span className="block px-1 text-[10px] text-[var(--dim)]">
                    +{total - 3} more
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
      <p className="mt-1 text-xs text-[var(--dim)]">
        Tap a day to see just that day's events in the list below; tap it again to see
        everything. Gray items are your personal items, which only you see. Italic dates
        are holidays.
      </p>
    </div>
  );
}

// The birthday gift prompt shown on a shared birthday: the person's
// favorite order items as gift ideas — or, when they have no favorites
// (or the giver would rather give funds), an option to add funds to
// their account instead. Dismissing hides the prompt for this birthday
// occurrence only, so nobody is asked over and over (Kayla, 2026-11-30:
// dismissing must stick "so that nobody feels pressured"). Adding funds
// records the gift in the site's records — no payment is processed —
// and also ends the prompt for this occurrence.
function BirthdayGiftPrompt(props: {
  token: string;
  entry: BirthdayCalendar["entries"][number];
  onThanked: () => void;
}) {
  const queryClient = useQueryClient();
  const e = props.entry;
  const personType = e.personType === "scout" ? ("scout" as const) : ("adult" as const);
  const firstName = e.name.split(" ")[0] ?? e.name;
  const [showForm, setShowForm] = useState(false);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const dismiss = useMutation({
    mutationFn: async () =>
      await api.dismissBirthdayGiftPrompt({
        token: props.token,
        personType,
        personId: e.personId,
      }),
    onSuccess: () => queryClient.invalidateQueries(),
    onError: (err) =>
      setError(err instanceof Error ? err.message : "That didn't save — try again."),
  });
  const add = useMutation({
    mutationFn: async () =>
      await api.addAccountFunds({
        token: props.token,
        subjectType: personType,
        subjectId: e.personId,
        amountCents: Math.round(Number(amount) * 100),
        note: note.trim(),
      }),
    onSuccess: () => {
      props.onThanked();
      dismiss.mutate();
    },
    onError: (err) =>
      setError(err instanceof Error ? err.message : "Those funds couldn't be added — try again."),
  });
  const submitFunds = () => {
    const cents = Math.round(Number(amount) * 100);
    if (!Number.isFinite(cents) || cents < 1) {
      setError("Enter an amount of at least $0.01.");
      return;
    }
    if (cents > 1000000) {
      setError("That amount is more than the site can record — check the amount.");
      return;
    }
    setError("");
    add.mutate();
  };
  const inputCls =
    "mt-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <div className="mt-2 rounded-lg bg-[var(--surface-alt)] px-3 py-2">
      {e.favorites.length > 0 ? (
        <p className="text-sm">
          {`Birthday gift ideas — ${firstName}'s favorites: ${e.favorites.join(" · ")}`}
        </p>
      ) : (
        <p className="text-sm">
          {`${firstName} hasn't saved any favorite items — you could add funds to their account as a birthday gift instead.`}
        </p>
      )}
      {showForm ? (
        <div className="mt-2">
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <label htmlFor={`funds-amount-${personType}-${e.personId}`} className="block text-xs font-medium">
                Amount ($)
              </label>
              <input
                id={`funds-amount-${personType}-${e.personId}`}
                type="text"
                inputMode="decimal"
                value={amount}
                onChange={(ev) => setAmount(ev.target.value)}
                className={`${inputCls} w-28`}
              />
            </div>
            <div className="min-w-40 flex-1">
              <label htmlFor={`funds-note-${personType}-${e.personId}`} className="block text-xs font-medium">
                Note (optional)
              </label>
              <input
                id={`funds-note-${personType}-${e.personId}`}
                type="text"
                {...FIELDS.addAccountFunds.note}
                value={note}
                onChange={(ev) => setNote(ev.target.value)}
                className={`${inputCls} w-full`}
              />
            </div>
            <button
              type="button"
              onClick={submitFunds}
              disabled={add.isPending}
              className="rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
            >
              {add.isPending ? "Adding…" : "Add funds"}
            </button>
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="rounded-lg px-3 py-2 text-sm"
            >
              Cancel
            </button>
          </div>
          <p className="mt-1 text-xs text-[var(--dim)]">
            This records the gift on their account in the site's records — the site doesn't
            process payments, so give the money to the admin the usual way.
          </p>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setShowForm(true)}
            className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white"
          >
            {`Add funds to ${firstName}'s account${e.favorites.length > 0 ? " instead" : ""}`}
          </button>
          <button
            type="button"
            onClick={() => dismiss.mutate()}
            disabled={dismiss.isPending}
            className="rounded-lg px-3 py-1.5 text-sm text-[var(--dim)] underline disabled:opacity-60"
          >
            Dismiss — don't show this again for this birthday
          </button>
        </div>
      )}
      {error ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function CalendarTab(props: { token: string; isAdmin: boolean }) {
  const calendar = useQuery({
    queryKey: ["calendar", props.token],
    queryFn: () => api.getCalendar({ token: props.token }),
  });
  const dashboard = useQuery({
    queryKey: ["dashboard", props.token],
    queryFn: () => api.getDashboard({ token: props.token }),
  });
  const birthdays = useQuery({
    queryKey: ["birthday-calendar", props.token],
    queryFn: () => api.getBirthdayCalendar({ token: props.token }),
  });
  const [selectedDate, setSelectedDate] = useState("");
  // People this viewer just added birthday funds for, so a thank-you can
  // stay on screen after the prompt itself is dismissed for the
  // occurrence.
  const [thanked, setThanked] = useState<ReadonlySet<string>>(new Set());
  if (calendar.isPending) return <p className="py-6 text-sm text-[var(--dim)]">Loading calendar…</p>;
  if (calendar.isError || !calendar.data) {
    return <p className="py-6 text-sm text-[var(--danger)]">The calendar couldn't load — try again in a moment.</p>;
  }
  const data: CalendarData = calendar.data;
  const bdays: BirthdayCalendar | undefined = birthdays.data;
  const family: CalendarFamily | undefined = dashboard.data
    ? {
        meId: dashboard.data.me.id,
        meName: dashboard.data.me.name,
        scouts: dashboard.data.myScouts.map(({ scout }) => ({ id: scout.id, name: scout.name })),
      }
    : undefined;
  return (
    <div>
      <Section title="Troop calendar — shared with everyone">
        <p className="py-1 text-sm text-[var(--dim)]">
          Only items an adult chose to share — by checking “Add to everyone's calendar” — show
          up here, so every family sees the same calendar. Events marked Mandatory are for
          everyone, no sign-up needed. For any other event, check the boxes to opt in yourself
          and your scout — the admin sees the “Going” list on each event.
        </p>
        <CalendarMonthGrid
          sharedItems={data.sharedItems}
          personalItems={data.myPersonalItems}
          birthdays={bdays}
          holidays={data.holidays}
          selectedDate={selectedDate}
          onSelectDate={setSelectedDate}
        />
        {data.sharedItems.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">
            Nothing is on the shared calendar yet. Add an item below and check “Add to
            everyone's calendar” to share it.
          </p>
        ) : (
          <>
            {selectedDate ? (
              <p className="py-1 text-sm">
                Showing {formatDate(selectedDate)} only.{" "}
                <button
                  type="button"
                  onClick={() => setSelectedDate("")}
                  className="text-[var(--accent)] underline"
                >
                  Show all dates
                </button>
              </p>
            ) : null}
            {selectedDate
              ? data.holidays
                  .filter((h) => h.date === selectedDate)
                  .map((h) => (
                    <p key={h.key} className="py-0.5 text-sm italic text-[var(--dim)]">
                      Holiday: {h.name}
                    </p>
                  ))
              : null}
            <ul className="divide-y divide-[var(--border)]">
              {data.sharedItems
                .filter((item) => !selectedDate || item.eventDate === selectedDate)
                .map((item) => (
                  <CalendarItemRow
                    key={item.id}
                    token={props.token}
                    item={item}
                    isAdmin={props.isAdmin}
                    inSharedList
                    family={family}
                    categories={data.categories}
                  />
                ))}
            </ul>
            {selectedDate &&
            data.sharedItems.every((item) => item.eventDate !== selectedDate) ? (
              <p className="py-2 text-sm text-[var(--dim)]">
                Nothing on the shared calendar that day.
              </p>
            ) : null}
          </>
        )}
      </Section>

      <Section title="Birthdays on the troop calendar">
        {props.isAdmin ? (
          <p className="py-1 text-sm text-[var(--dim)]">
            As admin you see every birthday here — including ones a family keeps off the
            shared calendar. Those are marked “Hidden from other families”, so you can tell
            what the rest of the troop actually sees.
          </p>
        ) : null}
        {birthdays.isPending ? (
          <p className="py-2 text-sm text-[var(--dim)]">Loading birthdays…</p>
        ) : bdays && bdays.entries.length > 0 ? (
          <ul className="divide-y divide-[var(--border)]">
            {bdays.entries.map((e) => (
              <li key={`bday-${e.personType}-${e.personId}-${e.birthday}`} className="py-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <p className="text-base font-medium">{e.name}</p>
                    <p className="text-xs text-[var(--dim)]">{e.detail}</p>
                    {props.isAdmin && !e.shared ? (
                      <span className="mt-0.5 inline-block rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-xs font-medium">
                        Hidden from other families — leaders only
                      </span>
                    ) : null}
                  </div>
                  <p className="text-sm">{formatBirthday(e.birthday)}</p>
                </div>
                {e.shared && !e.giftPromptDismissed && daysUntilBirthday(e.birthday) <= 45 ? (
                  <BirthdayGiftPrompt
                    token={props.token}
                    entry={e}
                    onThanked={() =>
                      setThanked((prev) =>
                        new Set(prev).add(`${e.personType}-${e.personId}`),
                      )
                    }
                  />
                ) : e.shared &&
                  e.giftPromptDismissed &&
                  thanked.has(`${e.personType}-${e.personId}`) ? (
                  <p className="mt-1 text-xs text-[var(--dim)]">
                    You added funds for this birthday — thank you! You won't be prompted
                    again for this occurrence.
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="py-2 text-sm text-[var(--dim)]">
            No shared birthdays yet — each family chooses whether their birthdays appear here.
          </p>
        )}
      </Section>

      <Section title="My personal items — only I see these">
        <p className="py-1 text-sm text-[var(--dim)]">
          Items you added without checking “Add to everyone's calendar” stay personal. Check
          the box on an item anytime to share it with the whole troop.
        </p>
        {data.myPersonalItems.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">You don't have any personal calendar items.</p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {data.myPersonalItems.map((item) => (
              <CalendarItemRow
                key={item.id}
                token={props.token}
                item={item}
                isAdmin={props.isAdmin}
                inSharedList={false}
                categories={data.categories}
              />
            ))}
          </ul>
        )}
      </Section>

      <AddCalendarItemForm token={props.token} categories={data.categories} />
    </div>
  );
}

type BirthdayCalendar = ApiResponse<typeof api, "getBirthdayCalendar">;

// Troop volunteer positions. Every position shows its description, how many
// adults can hold it, and who holds it now. Checking an open position and
// sending the request does NOT change the adult's role or access — it sends
// the admin a task, and the role only changes if the admin approves it.
function RolesTab(props: { token: string }) {
  const queryClient = useQueryClient();
  const positions = useQuery({
    queryKey: ["role-positions", props.token],
    queryFn: () => api.getRolePositions({ token: props.token }),
  });
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const request = useMutation({
    mutationFn: async (ids: number[]) =>
      await api.requestRoles({ token: props.token, positionIds: ids }),
    onSuccess: (res) => {
      setSelected(new Set());
      if (res.requested > 0) {
        setNotice(
          `Sign-up sent for ${res.requested} position${res.requested === 1 ? "" : "s"}. ` +
            "The admin gets a task to review it — your role and access don't change unless the admin approves it.",
        );
      } else {
        setNotice("");
      }
      if (res.skipped.length > 0) {
        setError(res.skipped.join(" "));
      } else {
        setError("");
      }
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That sign-up couldn't be sent — try again."),
  });
  if (positions.isPending) return <p className="py-6 text-sm text-[var(--dim)]">Loading positions…</p>;
  if (positions.isError || !positions.data) {
    return (
      <p className="py-6 text-sm text-[var(--danger)]">
        The positions couldn't load — try again in a moment.
      </p>
    );
  }
  const data: RolePositions = positions.data;
  const toggle = (id: number, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const available = data.positions.filter((p) => p.spotsLeft > 0);
  const filled = data.positions.filter((p) => p.spotsLeft <= 0);
  return (
    <div>
      <Section title="Available positions — sign up to help">
        <p className="py-1 text-sm text-[var(--dim)]">
          These are the positions with open spots right now. Check the box next to one
          you'd like to take on, then send your sign-up. Signing up doesn't change your
          role or access right away — it sends the admin a task, and the role only changes
          if the admin approves it. Filled positions are in the directory below, so
          everyone can see who's doing what.
        </p>
        {available.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">
            {data.positions.length === 0
              ? "No positions are listed yet."
              : "Every position is filled right now — the directory below shows who holds each one."}
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {available.map((p) => (
              <PositionRow
                key={p.id}
                position={p}
                checked={selected.has(p.id)}
                onToggle={(checked) => toggle(p.id, checked)}
              />
            ))}
          </ul>
        )}
        {notice ? (
          <p className="mt-3 rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-sm">{notice}</p>
        ) : null}
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        <button
          type="button"
          disabled={selected.size === 0 || request.isPending}
          onClick={() => {
            setError("");
            setNotice("");
            request.mutate([...selected]);
          }}
          className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {selected.size === 0
            ? "Sign up for a position"
            : `Send sign-up for ${selected.size} position${selected.size === 1 ? "" : "s"}`}
        </button>
      </Section>
      {filled.length > 0 ? (
        <Section title="Filled positions — who's doing what">
          <ul className="divide-y divide-[var(--border)]">
            {filled.flatMap((p) =>
              p.assignees.length > 0
                ? p.assignees.map((a) => (
                    <li key={`${p.id}-${a.id}`} className="py-2 text-sm">
                      <span className="font-medium">{p.name}</span>
                      {" — "}
                      {a.name}
                    </li>
                  ))
                : [
                    <li key={p.id} className="py-2 text-sm">
                      <span className="font-medium">{p.name}</span>
                      {" — "}
                      <span className="text-[var(--dim)]">no holder recorded</span>
                    </li>,
                  ],
            )}
          </ul>
        </Section>
      ) : null}
    </div>
  );
}

function PositionRow(props: {
  position: RolePosition;
  checked: boolean;
  onToggle: (checked: boolean) => void;
}) {
  const p = props.position;
  const full = p.spotsLeft <= 0;
  const canSignUp = !full && p.myStatus === "none";
  return (
    <li className="flex items-start gap-3 py-3">
      {canSignUp ? (
        <input
          type="checkbox"
          checked={props.checked}
          onChange={(e) => props.onToggle(e.target.checked)}
          aria-label={`Sign up for ${p.name}`}
          className="mt-1 h-5 w-5 shrink-0 accent-[#4a6b57]"
        />
      ) : (
        <span className="mt-1 h-5 w-5 shrink-0" aria-hidden="true" />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-base font-medium leading-snug">
          {p.name}
          {p.myStatus === "holder" ? (
            <span className="ml-2 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs font-medium">
              You hold this role
            </span>
          ) : p.myStatus === "pending" ? (
            <span className="ml-2 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs font-medium">
              Sign-up sent — waiting for the admin
            </span>
          ) : full ? (
            <span className="ml-2 rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-xs font-medium text-[var(--dim)]">
              Full
            </span>
          ) : null}
        </p>
        {p.description ? (
          <p className="mt-0.5 text-sm text-[var(--dim)]">{p.description}</p>
        ) : null}
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          {p.assignees.length > 0
            ? `Held by: ${p.assignees.map((a) => a.name).join(", ")}`
            : "Nobody in this position yet"}
          {" · "}
          {p.capacity === 1
            ? full
              ? "1 spot, filled"
              : "1 spot, open"
            : `${p.assignees.length} of ${p.capacity} spots filled${full ? "" : ` — ${p.spotsLeft} open`}`}
        </p>
      </div>
    </li>
  );
}

function RosterTab(props: { token: string }) {
  const roster = useQuery({
    queryKey: ["roster", props.token],
    queryFn: () => api.getRoster({ token: props.token }),
  });
  const calendar = useQuery({
    queryKey: ["birthday-calendar", props.token],
    queryFn: () => api.getBirthdayCalendar({ token: props.token }),
  });
  if (roster.isPending) return <p className="py-6 text-sm text-[var(--dim)]">Loading roster…</p>;
  if (roster.isError || !roster.data) {
    return <p className="py-6 text-sm text-[var(--danger)]">The roster couldn't load — try again in a moment.</p>;
  }
  const data: Roster = roster.data;
  const cal: BirthdayCalendar | undefined = calendar.data;
  return (
    <div>
      <Section title="Troop birthday calendar">
        <p className="py-1 text-sm text-[var(--dim)]">
          Birthdays families chose to share, in calendar order. Each family decides for their
          own birthdays — you can change yours anytime under “Birthdays on the troop calendar”
          in Settings.
        </p>
        {calendar.isPending ? (
          <p className="py-2 text-sm text-[var(--dim)]">Loading birthdays…</p>
        ) : cal && cal.entries.length > 0 ? (
          <ul className="divide-y divide-[var(--border)]">
            {cal.entries.map((e) => (
              <li
                key={`${e.personType}-${e.name}-${e.birthday}`}
                className="flex flex-wrap items-baseline justify-between gap-2 py-2.5"
              >
                <div>
                  <p className="text-base font-medium">{e.name}</p>
                  <p className="text-xs text-[var(--dim)]">{e.detail}</p>
                </div>
                <p className="text-sm">{formatBirthday(e.birthday)}</p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="py-2 text-sm text-[var(--dim)]">
            No shared birthdays yet — birthdays appear here once they're recorded and a family
            chooses to show them.
          </p>
        )}
      </Section>
      <Section title="Scouts">
        <ul className="divide-y divide-[var(--border)]">
          {data.scouts.map(({ scout, adultNames }) => (
            <li key={scout.id} className="flex items-start justify-between gap-3 py-3">
              <div>
                <p className="text-base font-medium">{scout.name}</p>
                <p className="text-xs text-[var(--dim)]">
                  Shirt: {scout.shirtSize || "—"}
                  {scout.birthday ? ` · Birthday: ${formatBirthday(scout.birthday)}` : ""}
                  {adultNames.length > 0 ? ` · Family: ${adultNames.join(", ")}` : " · Family not linked yet"}
                </p>
                {(() => {
                  const ess = essentialsForLevel(scout.level);
                  return ess ? (
                    <p className="mt-1 text-sm">
                      <EssentialsLink name={ess.name} url={ess.url} />
                    </p>
                  ) : null;
                })()}
              </div>
              <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${levelStyle(scout.level)}`}>
                {scout.level}
              </span>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Adults">
        <p className="py-1 text-sm">
          <EssentialsLink name={ADULT_ESSENTIALS.name} url={ADULT_ESSENTIALS.url} />
          <span className="text-[var(--dim)]"> — the Essentials guide for every troop adult.</span>
        </p>
        <ul className="divide-y divide-[var(--border)]">
          {data.adults.map((a) => (
            <li key={a.id} className="py-3">
              <p className="text-base font-medium">
                {a.name}
                {a.isAdmin ? <span className="ml-2 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs">Site admin</span> : null}
              </p>
              <p className="text-xs text-[var(--dim)]">
                {a.role || "Troop adult"}
                {a.birthday ? ` · Birthday: ${formatBirthday(a.birthday)}` : ""}
                {a.scoutNames.length > 0 ? ` · Scout: ${a.scoutNames.join(", ")}` : ""}
              </p>
              {a.email || a.phone || a.address ? (
                <p className="mt-0.5 text-xs text-[var(--dim)]">
                  {a.email ? (
                    <>
                      Email:{" "}
                      <a href={`mailto:${a.email}`} className="text-[var(--accent)] underline">
                        {a.email}
                      </a>
                    </>
                  ) : null}
                  {a.email && a.phone ? " · " : null}
                  {a.phone ? (
                    <>
                      Phone:{" "}
                      <a href={`tel:${a.phone}`} className="text-[var(--accent)] underline">
                        {a.phone}
                      </a>
                    </>
                  ) : null}
                  {a.address ? <span className="block">Address: {a.address}</span> : null}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

// Admin editor for personal-detail visibility. Personal details (phone,
// email, address, birthdays, health/schedule details) are admin-only by
// default; a member sees another member's detail only when that member
// opted in to sharing it, or when the admin grants the viewer's role
// access to that detail type here.
function AdminVisibility(props: { token: string; data: AdminData }) {
  const queryClient = useQueryClient();
  const grantsQuery = useQuery({
    queryKey: ["visibility-grants", props.token],
    queryFn: () => api.getVisibilityGrants({ token: props.token }),
  });
  const positionsQuery = useQuery({
    queryKey: ["role-positions", props.token],
    queryFn: () => api.getRolePositions({ token: props.token }),
  });
  const [error, setError] = useState("");
  const setVisibility = useMutation({
    mutationFn: async (args: {
      detail: "phone" | "email" | "address" | "birthdays" | "health";
      roles: string[];
    }) => await api.adminSetDetailVisibility({ token: props.token, ...args }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That change couldn't save."),
  });
  const roleUniverse = new Set<string>();
  for (const p of positionsQuery.data?.positions ?? []) roleUniverse.add(p.name);
  for (const a of props.data.adults) {
    for (const part of a.role.split(",").map((r) => r.trim()).filter(Boolean)) {
      roleUniverse.add(part);
    }
  }
  const roles = [...roleUniverse].sort((x, y) => x.localeCompare(y));
  const DETAIL_LABELS: Array<{ key: "phone" | "email" | "address" | "birthdays" | "health"; label: string }> = [
    { key: "phone", label: "Phone numbers" },
    { key: "email", label: "Email addresses" },
    { key: "address", label: "Mailing addresses" },
    { key: "birthdays", label: "Birthdays" },
    { key: "health", label: "Allergies, diet, accommodations & schedules" },
  ];
  const grants = grantsQuery.data?.grants ?? [];
  const grantedRoles = (detail: string) => grants.find((g) => g.detail === detail)?.roles ?? [];
  return (
    <Section title="Who can see personal details">
      <p className="py-1 text-sm text-[var(--dim)]">
        Phone numbers, emails, addresses, birthdays, and health/schedule details are
        admin-only by default. A member can also see a detail when its owner opted in to
        sharing it (contact sharing or birthday sharing). Here you can additionally let a
        whole role see a detail — for example, letting the First Aider role see allergies,
        or Troop Leader see phone numbers.
      </p>
      {grantsQuery.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading visibility settings…</p>
      ) : grantsQuery.isError || !grantsQuery.data ? (
        <p className="py-2 text-sm text-[var(--danger)]">
          Visibility settings couldn't load — try again in a moment.
        </p>
      ) : roles.length === 0 ? (
        <p className="py-2 text-sm text-[var(--dim)]">
          No roles exist yet to grant access to.
        </p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {DETAIL_LABELS.map((d) => {
            const current = grantedRoles(d.key);
            return (
              <li key={d.key} className="py-3">
                <p className="text-base font-medium">{d.label}</p>
                <p className="text-xs text-[var(--dim)]">
                  {current.length > 0
                    ? `Also visible to: ${current.join(", ")}`
                    : "Admin only (plus each owner's own sharing opt-in)"}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
                  {roles.map((r) => (
                    <label key={r} className="flex cursor-pointer items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={current.includes(r)}
                        disabled={setVisibility.isPending}
                        onChange={(e) =>
                          setVisibility.mutate({
                            detail: d.key,
                            roles: e.target.checked
                              ? [...current, r]
                              : current.filter((x) => x !== r),
                          })
                        }
                        aria-label={`Let the ${r} role see ${d.label.toLowerCase()}`}
                        className="h-4 w-4 accent-[#4a6b57]"
                      />
                      {r}
                    </label>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

// Admin report dashboard: troop totals plus per-member and per-scout
// metrics, with a member picker so the admin can run it for everyone or just
// some families. Attendance isn't tracked anywhere in the site, so event
// opt-ins stand in for it; "donated" is each family's round-up contribution
// toward the troop reserve on the current order, the only donations the
// site records.
function AdminReport(props: { token: string }) {
  const report = useQuery({
    queryKey: ["admin-report", props.token],
    queryFn: () => api.getAdminReport({ token: props.token }),
  });
  // null = all members selected.
  const [selected, setSelected] = useState<Set<number> | null>(null);
  const data: AdminReport | undefined = report.data;
  if (report.isPending) return <p className="py-6 text-sm text-[var(--dim)]">Loading report…</p>;
  if (report.isError || !data) {
    return (
      <p className="py-6 text-sm text-[var(--danger)]">
        The report couldn't load — try again in a moment.
      </p>
    );
  }
  const t = data.totals;
  const isSelected = (id: number) => selected === null || selected.has(id);
  const toggleMember = (id: number, checked: boolean) => {
    setSelected((prev) => {
      const base = prev ?? new Set(data.members.map((m) => m.adultId));
      const next = new Set(base);
      if (checked) next.add(id);
      else next.delete(id);
      return next.size === data.members.length ? null : next;
    });
  };
  const shownMembers = data.members.filter((m) => isSelected(m.adultId));
  const shownScouts = data.scouts.filter(
    (s) => selected === null || s.adultIds.some((id) => selected.has(id)),
  );
  const shownStandings = data.standings.people.filter(
    (p) => selected === null || p.adultIds.some((id) => selected.has(id)),
  );
  const yesNo = (b: boolean) => (b ? "Yes" : "Not indicated");
  const stats: Array<{ label: string; value: string }> = [
    { label: "Adults", value: String(t.adultCount) },
    { label: "Scouts", value: String(t.scoutCount) },
    { label: "Amount due (all fees)", value: formatMoney(t.amountDueCents) },
    { label: "Fees paid so far", value: formatMoney(t.feesPaidCents) },
    {
      label: "Troop order",
      value: `${t.orderRequested} requested · ${t.orderOrdered} ordered · ${t.orderReceived} received`,
    },
    { label: "Troop reserve (round-ups)", value: formatMoney(t.reserveCents) },
    {
      label: "Reserve — designated for a scout",
      value:
        t.reserveDesignated.length > 0
          ? t.reserveDesignated.map((d) => `${d.scoutName} ${formatMoney(d.cents)}`).join(" · ")
          : "None",
    },
    { label: "Reserve — general troop reserves", value: formatMoney(t.reserveGeneralCents) },
    {
      label: "Attendance",
      value: `${t.attendancePresent} present marks across ${t.attendanceEvents} events held`,
    },
    {
      label: "Positions",
      value: `${t.positionsFilled} of ${t.positionsTotal} filled · ${t.openSpots} spots open`,
    },
    {
      label: "Event opt-ins",
      value: `${t.totalOptIns} across ${t.optionalEvents} optional events`,
    },
    {
      label: "Photo opt-in",
      value: `${t.photoOptedInFamilies} of ${t.adultCount} families opted in`,
    },
  ];
  return (
    <>
      <MonthlyReportExport token={props.token} />
      <Section title="Troop at a glance">
        <p className="py-1 text-sm text-[var(--dim)]">
          Totals across the whole troop. Attendance comes from the attendance taken on each
          calendar event; donations are round-up contributions to the troop reserve on the
          current order, split by each family's designation — a specific scout or the general
          troop reserves.
        </p>
        <p className="py-1 text-sm text-[var(--dim)]">
          This report is read-only — every figure is computed straight from the troop's
          records, and nothing here can be edited, not even by an admin. To change a number,
          correct the record it came from (a fee, an order status, an attendance mark) and the
          report updates itself.
        </p>
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {stats.map((s) => (
            <div key={s.label} className="rounded-xl bg-[var(--surface-alt)] px-3 py-2.5">
              <p className="text-xs font-medium text-[var(--dim)]">{s.label}</p>
              <p className="mt-0.5 text-sm font-medium leading-snug">{s.value}</p>
            </div>
          ))}
        </div>
        {data.levels.length > 0 ? (
          <p className="mt-3 text-sm">
            <span className="font-medium">Scouts by level:</span>{" "}
            {data.levels.map((l) => `${l.level} ${l.scoutCount}`).join(" · ")}
          </p>
        ) : null}
      </Section>

      <Section title="Account standings">
        <p className="py-1 text-sm text-[var(--dim)]">
          Where everyone stands: the funds designated specifically for each person — gifts
          added to their account, plus, for a scout, the round-ups members designated to
          them — against their own amount due and fees paid. General troop-reserve money
          belongs to no one person and isn't counted in anyone's standing. The people shown
          follow the member picker below. Across the whole troop,{" "}
          {formatMoney(data.standings.totalAccountFundsCents)} has been added to accounts as
          gifts.
        </p>
        {shownStandings.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">No standings for the selected members.</p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {shownStandings.map((p) => (
              <li
                key={`standing-${p.personType}-${p.personId}`}
                className="flex flex-wrap items-baseline justify-between gap-2 py-2.5"
              >
                <div>
                  <p className="text-base font-medium">{p.name}</p>
                  <p className="text-xs text-[var(--dim)]">{p.detail}</p>
                </div>
                <dl className="text-right text-sm">
                  <p>
                    <span className="font-medium">{formatMoney(p.availableCents)}</span>{" "}
                    designated for them
                  </p>
                  <p className="text-xs text-[var(--dim)]">
                    {formatMoney(p.amountDueCents)} due · {formatMoney(p.feesPaidCents)} paid
                  </p>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Member report — pick who to include">
        <div className="flex flex-wrap items-center gap-2 py-1">
          <p className="text-sm text-[var(--dim)]">
            {selected === null
              ? "Showing every member."
              : `Showing ${shownMembers.length} of ${data.members.length} members.`}
          </p>
          <button
            type="button"
            onClick={() => setSelected(null)}
            className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm"
          >
            Select all
          </button>
          <button
            type="button"
            onClick={() => setSelected(new Set())}
            className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm"
          >
            Clear
          </button>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5 py-1" role="group" aria-label="Members to include in the report">
          {data.members.map((m) => (
            <label key={m.adultId} className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={isSelected(m.adultId)}
                onChange={(e) => toggleMember(m.adultId, e.target.checked)}
                aria-label={`Include ${m.name} in the report`}
                className="h-4 w-4 accent-[#4a6b57]"
              />
              {m.name}
            </label>
          ))}
        </div>

        {shownMembers.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">
            No members selected — check a name above to include them.
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {shownMembers.map((m) => (
              <li key={m.adultId} className="py-3">
                <p className="text-base font-medium">
                  {m.name}
                  {m.role ? (
                    <span className="ml-2 text-sm font-normal text-[var(--dim)]">{m.role}</span>
                  ) : null}
                </p>
                <dl className="mt-1 grid grid-cols-1 gap-x-4 gap-y-0.5 text-sm sm:grid-cols-2">
                  <ReportRow
                    label="Scouts"
                    value={m.scoutNames.length > 0 ? m.scoutNames.join(", ") : "None linked"}
                  />
                  <ReportRow
                    label="Amount due"
                    value={`${formatMoney(m.amountDueCents)} (${m.unpaidFeeCount} unpaid · ${m.paidFeeCount} paid)`}
                  />
                  <ReportRow
                    label="Tasks"
                    value={`${m.tasksOpen} open · ${m.tasksDone} done`}
                  />
                  <ReportRow
                    label="Order items"
                    value={`${m.orderRequested} requested · ${m.orderOrdered} ordered · ${m.orderReceived} received`}
                  />
                  <ReportRow
                    label="Order subtotal"
                    value={formatMoney(m.orderSubtotalCents)}
                  />
                  <ReportRow
                    label="Donated (round-up)"
                    value={`${formatMoney(m.donatedCents)}${m.roundUpMode !== "none" ? ` · ${roundUpLabel(m.roundUpMode, 0).toLowerCase()}` : ""}${m.donatedDesignation ? ` · designated: ${m.donatedDesignation}` : ""}`}
                  />
                  <ReportRow label="Event opt-ins" value={String(m.eventOptIns)} />
                  <ReportRow label="Photos" value={m.photoOptIn ? "Opted in" : "Not opted in"} />
                  <ReportRow label="Allergies" value={yesNo(m.allergiesIndicated)} />
                  <ReportRow label="Dietary restrictions" value={yesNo(m.dietaryIndicated)} />
                  <ReportRow label="Accommodations" value={yesNo(m.accommodationsIndicated)} />
                  <ReportRow
                    label="Schedules"
                    value={`Work: ${yesNo(m.workScheduleIndicated)} · Extracurricular: ${yesNo(m.extracurricularIndicated)}`}
                  />
                </dl>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Scout report">
        <p className="py-1 text-sm text-[var(--dim)]">
          Scouts belonging to the members selected above. A scout's photos count as covered
          only when every linked adult has opted in.
        </p>
        {shownScouts.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">
            No scouts for the selected members.
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {shownScouts.map((s) => (
              <li key={s.scoutId} className="py-3">
                <p className="text-base font-medium">
                  {s.name}
                  <span className={`ml-2 rounded-full px-2.5 py-0.5 text-xs font-medium ${levelStyle(s.level)}`}>
                    {s.level}
                  </span>
                </p>
                <dl className="mt-1 grid grid-cols-1 gap-x-4 gap-y-0.5 text-sm sm:grid-cols-2">
                  <ReportRow
                    label="Family"
                    value={s.adultNames.length > 0 ? s.adultNames.join(", ") : "Not linked yet"}
                  />
                  <ReportRow
                    label="Amount due"
                    value={`${formatMoney(s.amountDueCents)} (${s.unpaidFeeCount} unpaid)`}
                  />
                  <ReportRow
                    label="Tasks"
                    value={`${s.tasksOpen} open · ${s.tasksDone} done`}
                  />
                  <ReportRow label="Event opt-ins" value={String(s.eventOptIns)} />
                  <ReportRow
                    label="Attendance"
                    value={
                      s.eventsHeld > 0
                        ? `${s.eventsAttended} of ${s.eventsHeld} events held`
                        : "No events held yet"
                    }
                  />
                  <ReportRow label="Photos" value={s.photoOptIn ? "Covered" : "Not covered"} />
                  <ReportRow label="Allergies" value={yesNo(s.allergiesIndicated)} />
                  <ReportRow label="Dietary restrictions" value={yesNo(s.dietaryIndicated)} />
                  <ReportRow label="Accommodations" value={yesNo(s.accommodationsIndicated)} />
                  <ReportRow label="Extracurricular schedule" value={yesNo(s.extracurricularIndicated)} />
                </dl>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <CustomReportBuilder
        data={data}
        shownMembers={shownMembers}
        shownScouts={shownScouts}
        shownStandings={shownStandings}
      />
    </>
  );
}

// Pull a custom report: choose which sections to include and download a
// text report built from exactly those. The member picker above decides
// whose details appear; the sections here decide what appears. Like
// every report on this page, it's read-only — the numbers come straight
// from the records.
function CustomReportBuilder(props: {
  data: AdminReport;
  shownMembers: AdminReport["members"];
  shownScouts: AdminReport["scouts"];
  shownStandings: AdminReport["standings"]["people"];
}) {
  const { data } = props;
  const [includeTotals, setIncludeTotals] = useState(true);
  const [includeStandings, setIncludeStandings] = useState(true);
  const [includeMembers, setIncludeMembers] = useState(true);
  const [includeScouts, setIncludeScouts] = useState(true);
  const nothingChosen = !includeTotals && !includeStandings && !includeMembers && !includeScouts;
  const download = () => {
    const t = data.totals;
    const today = new Date().toLocaleDateString(undefined, {
      month: "long",
      day: "numeric",
      year: "numeric",
    });
    const lines: string[] = [`Custom Report — ${today}`, ""];
    if (includeTotals) {
      lines.push(
        "TROOP TOTALS",
        `Adults: ${t.adultCount} · Scouts: ${t.scoutCount}`,
        ...(data.levels.length > 0
          ? [`Scouts by level: ${data.levels.map((l) => `${l.level} ${l.scoutCount}`).join(" · ")}`]
          : []),
        `Amount due (all fees): ${formatMoney(t.amountDueCents)} · Fees paid so far: ${formatMoney(t.feesPaidCents)}`,
        `Troop order: ${t.orderRequested} requested · ${t.orderOrdered} ordered · ${t.orderReceived} received`,
        `Troop reserve (round-ups): ${formatMoney(t.reserveCents)} — designated: ${
          t.reserveDesignated.length > 0
            ? t.reserveDesignated.map((d) => `${d.scoutName} ${formatMoney(d.cents)}`).join(" · ")
            : "none"
        } · general reserves: ${formatMoney(t.reserveGeneralCents)}`,
        `Attendance: ${t.attendancePresent} present marks across ${t.attendanceEvents} events held`,
        `Positions: ${t.positionsFilled} of ${t.positionsTotal} filled · ${t.openSpots} spots open`,
        `Event opt-ins: ${t.totalOptIns} across ${t.optionalEvents} optional events`,
        `Photo opt-in: ${t.photoOptedInFamilies} of ${t.adultCount} families opted in`,
        "",
      );
    }
    if (includeStandings) {
      lines.push(
        "ACCOUNT STANDINGS",
        `Funds added to accounts as gifts, troop-wide: ${formatMoney(data.standings.totalAccountFundsCents)}`,
      );
      if (props.shownStandings.length === 0) lines.push("No standings for the selected members.");
      for (const p of props.shownStandings) {
        lines.push(
          `- ${p.name} (${p.detail}): ${formatMoney(p.availableCents)} designated for them (${formatMoney(p.accountFundsCents)} in account gifts${p.designatedRoundUpCents > 0 ? ` + ${formatMoney(p.designatedRoundUpCents)} in designated round-ups` : ""}) · ${formatMoney(p.amountDueCents)} due · ${formatMoney(p.feesPaidCents)} paid`,
        );
      }
      lines.push("");
    }
    if (includeMembers) {
      lines.push("MEMBER DETAILS");
      if (props.shownMembers.length === 0) lines.push("No members selected.");
      for (const m of props.shownMembers) {
        lines.push(
          `- ${m.name}${m.role ? ` (${m.role})` : ""}: scouts ${m.scoutNames.join(", ") || "none linked"} · due ${formatMoney(m.amountDueCents)} (${m.unpaidFeeCount} unpaid · ${m.paidFeeCount} paid) · tasks ${m.tasksOpen} open / ${m.tasksDone} done · order ${m.orderRequested} requested / ${m.orderOrdered} ordered / ${m.orderReceived} received · subtotal ${formatMoney(m.orderSubtotalCents)} · donated (round-up) ${formatMoney(m.donatedCents)}${m.donatedDesignation ? ` (${m.donatedDesignation})` : ""} · opt-ins ${m.eventOptIns} · photos ${m.photoOptIn ? "opted in" : "not opted in"}`,
        );
      }
      lines.push("");
    }
    if (includeScouts) {
      lines.push("SCOUT DETAILS");
      if (props.shownScouts.length === 0) lines.push("No scouts for the selected members.");
      for (const s of props.shownScouts) {
        lines.push(
          `- ${s.name} (${s.level}): family ${s.adultNames.join(", ") || "not linked yet"} · due ${formatMoney(s.amountDueCents)} (${s.unpaidFeeCount} unpaid) · tasks ${s.tasksOpen} open / ${s.tasksDone} done · opt-ins ${s.eventOptIns} · attendance ${s.eventsHeld > 0 ? `${s.eventsAttended} of ${s.eventsHeld} events held` : "no events held yet"} · photos ${s.photoOptIn ? "covered" : "not covered"}`,
        );
      }
      lines.push("");
    }
    downloadTextFile(`Custom Report - ${today}.txt`, lines.join("\n"));
  };
  const boxCls = "flex cursor-pointer items-center gap-2 text-sm";
  return (
    <Section title="Build a custom report">
      <p className="py-1 text-sm text-[var(--dim)]">
        Pick the sections you need this time and download a report with just those in it.
        The member picker above decides whose details appear. Everything is read-only,
        computed from the records.
      </p>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5 py-1" role="group" aria-label="Sections to include in the custom report">
        <label className={boxCls}>
          <input
            type="checkbox"
            checked={includeTotals}
            onChange={(e) => setIncludeTotals(e.target.checked)}
            aria-label="Include troop totals"
            className="h-4 w-4 accent-[#4a6b57]"
          />
          Troop totals
        </label>
        <label className={boxCls}>
          <input
            type="checkbox"
            checked={includeStandings}
            onChange={(e) => setIncludeStandings(e.target.checked)}
            aria-label="Include account standings"
            className="h-4 w-4 accent-[#4a6b57]"
          />
          Account standings
        </label>
        <label className={boxCls}>
          <input
            type="checkbox"
            checked={includeMembers}
            onChange={(e) => setIncludeMembers(e.target.checked)}
            aria-label="Include member details"
            className="h-4 w-4 accent-[#4a6b57]"
          />
          Member details
        </label>
        <label className={boxCls}>
          <input
            type="checkbox"
            checked={includeScouts}
            onChange={(e) => setIncludeScouts(e.target.checked)}
            aria-label="Include scout details"
            className="h-4 w-4 accent-[#4a6b57]"
          />
          Scout details
        </label>
      </div>
      <button
        type="button"
        disabled={nothingChosen}
        onClick={download}
        className="mt-2 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
      >
        Download the custom report
      </button>
      {nothingChosen ? (
        <p className="mt-1 text-xs text-[var(--dim)]">
          Check at least one section to include.
        </p>
      ) : null}
    </Section>
  );
}

function ReportRow(props: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap gap-x-1.5">
      <dt className="font-medium text-[var(--dim)]">{props.label}:</dt>
      <dd>{props.value}</dd>
    </div>
  );
}

// Admin management for troop positions and role sign-ups. Approving a
// sign-up is what actually adds the position to the adult's role (and
// completes the task the sign-up created); declining leaves their role
// untouched. Each position's capacity — how many adults can hold it at
// once — is set here, and a position only shows a sign-up checkbox on the
// Roles tab while it has open spots.
// The access a role can be given, edited per position in Admin -> Roles.
// Personal details are listed one by one — phone, email, and mailing
// address are separate grants, never a single "contact info" switch —
// matching the per-detail grants enforced by the server.
const DETAIL_ACCESS_OPTIONS: Array<{ key: string; label: string }> = [
  { key: "phone", label: "Phone numbers" },
  { key: "email", label: "Email addresses" },
  { key: "address", label: "Mailing addresses" },
  { key: "birthdays", label: "Birthdays" },
  { key: "health", label: "Allergies, diet, accommodations & schedules" },
];

const ADMIN_SECTION_OPTIONS: Array<{ key: AdminSectionKey; label: string }> = [
  { key: "tasks", label: "Tasks" },
  { key: "inbox", label: "Inbox" },
  { key: "badges", label: "Badge assignments" },
  { key: "order", label: "Order" },
  { key: "fees", label: "Fees" },
  { key: "people", label: "People" },
  { key: "roles", label: "Roles" },
  { key: "report", label: "Report" },
  { key: "records", label: "Records" },
  { key: "troop", label: "Troop & ideas" },
];

// The two checkbox groups for one role's access levels: which personal
// details its holders may see, and which Admin sections they may open.
// Every box is independent and saves as soon as it's ticked.
function RoleAccessCheckboxes(props: {
  idPrefix: string;
  roleName: string;
  detailAccess: string[];
  adminSections: string[];
  disabled: boolean;
  onChange: (detailAccess: string[], adminSections: string[]) => void;
}) {
  const toggle = (list: string[], key: string, on: boolean) =>
    on ? [...list, key] : list.filter((x) => x !== key);
  return (
    <div className="mt-2 space-y-2">
      <div>
        <p className="text-xs font-medium text-[var(--dim)]">
          Holders of this role can also see these personal details:
        </p>
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1.5">
          {DETAIL_ACCESS_OPTIONS.map((d) => (
            <label key={d.key} className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={props.detailAccess.includes(d.key)}
                disabled={props.disabled}
                onChange={(e) =>
                  props.onChange(
                    toggle(props.detailAccess, d.key, e.target.checked),
                    props.adminSections,
                  )
                }
                aria-label={`Let the ${props.roleName} role see ${d.label.toLowerCase()}`}
                className="h-4 w-4 accent-[#4a6b57]"
              />
              {d.label}
            </label>
          ))}
        </div>
      </div>
      <div>
        <p className="text-xs font-medium text-[var(--dim)]">
          Holders of this role can open these Admin sections:
        </p>
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1.5">
          {ADMIN_SECTION_OPTIONS.map((sec) => (
            <label key={sec.key} className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={props.adminSections.includes(sec.key)}
                disabled={props.disabled}
                onChange={(e) =>
                  props.onChange(
                    props.detailAccess,
                    toggle(props.adminSections, sec.key, e.target.checked),
                  )
                }
                aria-label={`Let the ${props.roleName} role open the ${sec.label} admin section`}
                className="h-4 w-4 accent-[#4a6b57]"
              />
              {sec.label}
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

function AdminRoles(props: { token: string }) {
  const queryClient = useQueryClient();
  const signups = useQuery({
    queryKey: ["role-signups", props.token],
    queryFn: () => api.adminGetRoleSignups({ token: props.token }),
  });
  const positions = useQuery({
    queryKey: ["role-positions", props.token],
    queryFn: () => api.getRolePositions({ token: props.token }),
  });
  const roleAccess = useQuery({
    queryKey: ["role-access", props.token],
    queryFn: () => api.adminGetRoleAccess({ token: props.token }),
  });
  const accessFor = (positionId: number): RoleAccessEntry | undefined =>
    roleAccess.data?.positions.find((p) => p.id === positionId);
  const [error, setError] = useState("");
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newCapacity, setNewCapacity] = useState(1);
  const [newDetailAccess, setNewDetailAccess] = useState<string[]>([]);
  const [newAdminSections, setNewAdminSections] = useState<string[]>([]);
  const resolve = useMutation({
    mutationFn: async (args: { signupId: number; approve: boolean }) =>
      await api.adminResolveRoleSignup({ token: props.token, ...args }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That sign-up couldn't be updated."),
  });
  const upsertPosition = useMutation({
    mutationFn: async (args: {
      positionId: number | null;
      name: string;
      description: string;
      capacity: number;
      adminSections?: string[];
      detailAccess?: string[];
    }) => await api.adminUpsertPosition({ token: props.token, ...args }),
    onSuccess: () => {
      setNewName("");
      setNewDescription("");
      setNewCapacity(1);
      setNewDetailAccess([]);
      setNewAdminSections([]);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That position couldn't be saved."),
  });
  const deletePosition = useMutation({
    mutationFn: async (positionId: number) =>
      await api.adminDeletePosition({ token: props.token, positionId }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That position couldn't be removed."),
  });
  const signupData: RoleSignups | undefined = signups.data;
  const pending = (signupData?.signups ?? []).filter((s) => s.status === "pending");
  const decided = (signupData?.signups ?? []).filter((s) => s.status !== "pending");
  const posData: RolePositions | undefined = positions.data;
  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <>
      <Section title="Role sign-ups — waiting for you">
        <p className="py-1 text-sm text-[var(--dim)]">
          When an adult signs up for a position on the Roles tab, it lands here and as a task
          on your list — nothing about their role or access changes until you approve it.
          Approving adds the position to their role and completes that task.
        </p>
        {signups.isPending ? (
          <p className="py-2 text-sm text-[var(--dim)]">Loading sign-ups…</p>
        ) : signups.isError || !signupData ? (
          <p className="py-2 text-sm text-[var(--danger)]">
            Sign-ups couldn't load — try again in a moment.
          </p>
        ) : pending.length === 0 ? (
          <p className="py-2 text-sm text-[var(--dim)]">
            No sign-ups waiting — when a family volunteers for a position, it shows up here.
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {pending.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="min-w-0">
                  <p className="text-base leading-snug">
                    <span className="font-medium">{s.adultName}</span> — {s.positionName}
                  </p>
                  <p className="text-xs text-[var(--dim)]">
                    Signed up {formatDate(s.createdAt.slice(0, 10))}
                  </p>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <button
                    type="button"
                    disabled={resolve.isPending}
                    onClick={() => resolve.mutate({ signupId: s.id, approve: true })}
                    aria-label={`Approve ${s.adultName} for ${s.positionName}`}
                    className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    disabled={resolve.isPending}
                    onClick={() => resolve.mutate({ signupId: s.id, approve: false })}
                    aria-label={`Decline ${s.adultName} for ${s.positionName}`}
                    className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm disabled:opacity-60"
                  >
                    Decline
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {decided.length > 0 ? (
          <>
            <h3 className="mt-3 text-base font-medium">Decided</h3>
            <ul className="divide-y divide-[var(--border)]">
              {decided.slice(0, 10).map((s) => (
                <li key={s.id} className="py-2">
                  <p className="text-sm">
                    <span className="font-medium">{s.adultName}</span> — {s.positionName}
                    <span className="text-[var(--dim)]">
                      {" "}
                      · {s.status === "approved" ? "Approved" : "Declined"}
                    </span>
                  </p>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
      </Section>

      <Section title="Positions — how many people each one can have">
        <p className="py-1 text-sm text-[var(--dim)]">
          Set each position's capacity: 1 for a one-person role, more for a shared one. A
          position only offers a sign-up checkbox on the Roles tab while its holders are
          below the capacity. Edit a field and it saves when you leave it.
        </p>
        <p className="py-1 text-sm text-[var(--dim)]">
          Each position can also carry access levels: personal details its holders may
          see (phone, email, and mailing address are separate ticks — tick only the ones
          the role needs) and Admin sections its holders may open. Access applies to
          everyone holding the role and is enforced by the site, not just hidden. The
          admin always has full access either way.
        </p>
        {positions.isPending ? (
          <p className="py-2 text-sm text-[var(--dim)]">Loading positions…</p>
        ) : positions.isError || !posData ? (
          <p className="py-2 text-sm text-[var(--danger)]">
            Positions couldn't load — try again in a moment.
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {posData.positions.map((p) => (
              <AdminPositionRow
                key={p.id}
                position={p}
                access={accessFor(p.id)}
                accessDisabled={upsertPosition.isPending || roleAccess.isPending}
                onSave={(name, description, capacity) =>
                  upsertPosition.mutate({
                    positionId: p.id,
                    name,
                    description,
                    capacity,
                    adminSections: accessFor(p.id)?.adminSections,
                    detailAccess: accessFor(p.id)?.detailAccess,
                  })
                }
                onSaveAccess={(detailAccess, adminSections) =>
                  upsertPosition.mutate({
                    positionId: p.id,
                    name: p.name,
                    description: p.description,
                    capacity: p.capacity,
                    adminSections,
                    detailAccess,
                  })
                }
                onDelete={() => deletePosition.mutate(p.id)}
              />
            ))}
          </ul>
        )}
        <form
          className="mt-3 border-t border-[var(--border)] pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!newName.trim()) {
              setError("Give the new position a name first.");
              return;
            }
            upsertPosition.mutate({
              positionId: null,
              name: newName.trim(),
              description: newDescription.trim(),
              capacity: newCapacity,
              adminSections: newAdminSections,
              detailAccess: newDetailAccess,
            });
          }}
        >
          <h3 className="text-base font-medium">Add a position</h3>
          <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="new-position-name" className="block text-sm font-medium">
                Position name
              </label>
              <input
                id="new-position-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                {...FIELDS.adminUpsertPosition.name}
                className={`${inputCls} mt-1`}
              />
            </div>
            <div>
              <label htmlFor="new-position-capacity" className="block text-sm font-medium">
                How many people can hold it
              </label>
              <input
                id="new-position-capacity"
                type="number"
                value={newCapacity}
                onChange={(e) => setNewCapacity(Number(e.target.value) || 1)}
                {...FIELDS.adminUpsertPosition.capacity}
                className={`${inputCls} mt-1`}
              />
            </div>
          </div>
          <div className="mt-3">
            <label htmlFor="new-position-description" className="block text-sm font-medium">
              Description (what the role involves)
            </label>
            <input
              id="new-position-description"
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
              {...FIELDS.adminUpsertPosition.description}
              className={`${inputCls} mt-1`}
            />
          </div>
          <RoleAccessCheckboxes
            idPrefix="new-position"
            roleName={newName.trim() || "new position"}
            detailAccess={newDetailAccess}
            adminSections={newAdminSections}
            disabled={upsertPosition.isPending}
            onChange={(detailAccess, adminSections) => {
              setNewDetailAccess(detailAccess);
              setNewAdminSections(adminSections);
            }}
          />
          <button
            type="submit"
            disabled={upsertPosition.isPending}
            className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
          >
            Add position
          </button>
        </form>
      </Section>
    </>
  );
}

function AdminPositionRow(props: {
  position: RolePosition;
  access?: RoleAccessEntry;
  accessDisabled: boolean;
  onSave: (name: string, description: string, capacity: number) => void;
  onSaveAccess: (detailAccess: string[], adminSections: string[]) => void;
  onDelete: () => void;
}) {
  const p = props.position;
  const [name, setName] = useState(p.name);
  const [description, setDescription] = useState(p.description);
  const [capacity, setCapacity] = useState(p.capacity);
  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  const save = () => {
    const cap = Math.max(1, Math.floor(capacity) || 1);
    if (name.trim() && (name.trim() !== p.name || description.trim() !== p.description || cap !== p.capacity)) {
      props.onSave(name.trim(), description.trim(), cap);
    }
  };
  return (
    <li className="py-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_7rem]">
        <div>
          <label htmlFor={`position-name-${p.id}`} className="block text-xs font-medium text-[var(--dim)]">
            Position
          </label>
          <input
            id={`position-name-${p.id}`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={save}
            {...FIELDS.adminUpsertPosition.name}
            className={`${inputCls} mt-1`}
          />
        </div>
        <div>
          <label htmlFor={`position-capacity-${p.id}`} className="block text-xs font-medium text-[var(--dim)]">
            Spots
          </label>
          <input
            id={`position-capacity-${p.id}`}
            type="number"
            value={capacity}
            onChange={(e) => setCapacity(Number(e.target.value))}
            onBlur={save}
            {...FIELDS.adminUpsertPosition.capacity}
            className={`${inputCls} mt-1`}
          />
        </div>
      </div>
      <div className="mt-2">
        <label htmlFor={`position-desc-${p.id}`} className="block text-xs font-medium text-[var(--dim)]">
          Description
        </label>
        <input
          id={`position-desc-${p.id}`}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          onBlur={save}
          {...FIELDS.adminUpsertPosition.description}
          className={`${inputCls} mt-1`}
        />
      </div>
      <p className="mt-1.5 text-xs text-[var(--dim)]">
        {p.assignees.length > 0
          ? `Held by: ${p.assignees.map((a) => a.name).join(", ")}`
          : "Nobody in this position yet"}
        {" · "}
        {p.spotsLeft > 0 ? `${p.spotsLeft} spot${p.spotsLeft === 1 ? "" : "s"} open` : "Full"}
      </p>
      {props.access ? (
        <RoleAccessCheckboxes
          idPrefix={`position-${p.id}`}
          roleName={p.name}
          detailAccess={props.access.detailAccess}
          adminSections={props.access.adminSections}
          disabled={props.accessDisabled}
          onChange={props.onSaveAccess}
        />
      ) : null}
      <button
        type="button"
        onClick={props.onDelete}
        aria-label={`Remove the ${p.name} position`}
        className="mt-1 rounded-lg px-2 py-1 text-sm text-[var(--danger)]"
      >
        Remove position
      </button>
    </li>
  );
}

type AdminSectionKey = "tasks" | "inbox" | "badges" | "order" | "fees" | "people" | "roles" | "report" | "records" | "troop";

// The monthly exports: pick a month and download one of two separate
// files. The "Full Report - [month] [year]" covers the month's events,
// attendance, tasks, and notes and contains NO financial information;
// all of the month's financial information (fees, orders, funds added,
// account standings) is pulled separately as the "Financial Report -
// [month] [year]", so the general report can be shared without anyone's
// money details in it.
function MonthlyReportExport(props: { token: string }) {
  const [monthValue, setMonthValue] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  });
  const [error, setError] = useState("");
  const dashboard = useQuery({
    queryKey: ["dashboard", props.token],
    queryFn: () => api.getDashboard({ token: props.token }),
  });
  const generate = useMutation({
    mutationFn: async (kind: "general" | "financial") => {
      const [y, m] = monthValue.split("-").map(Number);
      const r = await api.getMonthlyReport({
        token: props.token,
        year: y ?? 2026,
        month: m ?? 1,
      });
      return { kind, r };
    },
    onSuccess: ({ kind, r }) => {
      setError("");
      const troop = dashboard.data?.settings.troopNumber
        ? `Girl Scout Troop ${dashboard.data.settings.troopNumber}`
        : "Girl Scout Troop";
      const generated = `Generated ${new Date().toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })}`;
      if (kind === "general") {
        const g = r.general;
        const lines: string[] = [
          `Full Report - ${r.monthLabel}`,
          troop,
          generated,
          "",
          "This report contains no financial information — the month's fees, orders, funds,",
          "and account standings are pulled separately in the Financial Report.",
          "",
          `EVENTS & ATTENDANCE — ${g.events.length} shared event${g.events.length === 1 ? "" : "s"} this month`,
        ];
        if (g.events.length === 0) lines.push("No shared events were held this month.");
        for (const e of g.events) {
          lines.push(
            `- ${formatDate(e.eventDate)}${e.eventTime ? ` · ${e.eventTime}` : ""} — ${e.title}${e.mandatory ? " (mandatory)" : ""}: ` +
              (e.markedCount > 0
                ? `${e.presentCount} present · ${e.absentCount} absent`
                : "attendance not recorded") +
              ` · Notes: ${e.hasNotes ? `written (${e.noteType})` : "not written"}`,
          );
        }
        lines.push("", "ATTENDANCE BY SCOUT");
        if (g.events.length === 0) lines.push("No events this month.");
        for (const s of g.attendanceByScout) {
          lines.push(`- ${s.name} (${s.level}): attended ${s.attended} of ${s.held}`);
        }
        lines.push(
          "",
          `TASKS — ${g.tasksCreated} created · ${g.tasksCompleted} completed this month`,
          "",
          `NOTES WRITTEN THIS MONTH — ${g.notesWritten.length}`,
        );
        for (const n of g.notesWritten) {
          lines.push(`- ${formatDate(n.eventDate)} — ${n.eventTitle} (${n.noteType} notes)`);
        }
        if (g.newAdults.length > 0 || g.newScouts.length > 0) {
          lines.push("", "NEW THIS MONTH");
          for (const n of g.newAdults) lines.push(`- Adult: ${n}`);
          for (const n of g.newScouts) lines.push(`- Scout: ${n}`);
        }
        downloadTextFile(`Full Report - ${r.monthLabel}.txt`, lines.join("\n"));
      } else {
        const f = r.financial;
        const lines: string[] = [
          `Financial Report - ${r.monthLabel}`,
          troop,
          generated,
          "",
          "All of the month's financial information, kept separate from the Full Report.",
          "",
          `FEES DUE THIS MONTH — total ${formatMoney(f.feesDueTotalCents)}`,
        ];
        if (f.feesDue.length === 0) lines.push("No fees were due this month.");
        for (const fee of f.feesDue) {
          lines.push(
            `- ${fee.label} — ${fee.forName}: ${formatMoney(fee.amountCents)} (${fee.status})`,
          );
        }
        lines.push("", `FEES PAID THIS MONTH — total ${formatMoney(f.feesPaidTotalCents)}`);
        if (f.feesPaid.length === 0) lines.push("No fees were paid this month.");
        for (const fee of f.feesPaid) {
          lines.push(`- ${fee.label} — ${fee.forName}: ${formatMoney(fee.amountCents)}`);
        }
        lines.push("", `ORDER ITEMS REQUESTED THIS MONTH — ${f.ordersAdded.length}`);
        if (f.ordersAdded.length === 0) lines.push("No order items were requested this month.");
        for (const o of f.ordersAdded) {
          const detail = [o.level, o.size].filter(Boolean).join(", ");
          lines.push(
            `- ${o.itemName}${detail ? ` (${detail})` : ""} × ${o.quantity} — requested by ${o.requestedByName} (${o.status})`,
          );
        }
        lines.push("", `FUNDS ADDED TO ACCOUNTS THIS MONTH — ${f.fundsAdded.length}`);
        if (f.fundsAdded.length === 0) lines.push("No funds were added to accounts this month.");
        for (const fund of f.fundsAdded) {
          lines.push(
            `- ${formatMoney(fund.amountCents)} to ${fund.subjectName}'s account, from ${fund.giverName}${fund.note ? ` — ${fund.note}` : ""}`,
          );
        }
        lines.push("", "ACCOUNT STANDINGS — as of today");
        if (f.standings.length === 0) {
          lines.push("Nobody has funds designated to them or an amount due right now.");
        }
        for (const s of f.standings) {
          lines.push(
            `- ${s.name} (${s.detail}): ${formatMoney(s.availableCents)} designated for them · ${formatMoney(s.amountDueCents)} due`,
          );
        }
        lines.push(
          "",
          "AS OF TODAY",
          `Amount due across the troop: ${formatMoney(f.amountDueCents)}`,
          `Troop reserve (round-ups on the current order): ${formatMoney(f.reserveCents)}`,
        );
        downloadTextFile(`Financial Report - ${r.monthLabel}.txt`, lines.join("\n"));
      }
    },
    onError: (e) => setError(e instanceof Error ? e.message : "The report couldn't be built."),
  });
  return (
    <Section title="Monthly reports — export">
      <p className="py-1 text-sm text-[var(--dim)]">
        Pick a month and download its reports. The “Full Report - [month] [year]” covers
        events, attendance, tasks, and notes — and contains no financial information at all.
        Everything financial (fees, order items, funds added to accounts, and account
        standings) is pulled separately as the “Financial Report - [month] [year]”, so the
        general report can be shared without anyone's money details in it. Both exports are
        read-only and computed straight from the records; fix a wrong figure by correcting
        the record it came from.
      </p>
      <div className="mt-2 flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="report-month" className="block text-sm font-medium">
            Month
          </label>
          <input
            id="report-month"
            type="month"
            value={monthValue}
            onChange={(e) => setMonthValue(e.target.value)}
            className="mt-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
          />
        </div>
        <button
          type="button"
          disabled={generate.isPending || !monthValue}
          onClick={() => generate.mutate("general")}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {generate.isPending ? "Building…" : "Download the full report"}
        </button>
        <button
          type="button"
          disabled={generate.isPending || !monthValue}
          onClick={() => generate.mutate("financial")}
          className="rounded-lg border border-[var(--border)] px-4 py-2 font-medium disabled:opacity-60"
        >
          {generate.isPending ? "Building…" : "Download the financial report"}
        </button>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

// Generate an itemized receipt for one adult's order: their items with
// purchase prices, tax allocated by purchase price at the rate entered,
// and the shipping entered split evenly across the items. The receipt is
// saved to that adult's account and to the shared Records.
function AdminReceiptGenerator(props: { token: string; data: AdminData }) {
  const queryClient = useQueryClient();
  const [adultId, setAdultId] = useState(0);
  const [taxRate, setTaxRate] = useState(props.data.settings.estTaxRatePercent);
  const [shipping, setShipping] = useState(
    props.data.settings.estShippingCents > 0
      ? String(props.data.settings.estShippingCents / 100)
      : "",
  );
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [generated, setGenerated] = useState<Receipt | null>(null);
  const generate = useMutation({
    mutationFn: async () =>
      await api.adminGenerateReceipt({
        token: props.token,
        adultId,
        taxRatePercent: Number(taxRate) || 0,
        shippingCents: Math.round((Number(shipping) || 0) * 100),
        title: title.trim(),
        note: note.trim(),
      }),
    onSuccess: (res) => {
      setGenerated(res.receipt);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That receipt couldn't be generated."),
  });
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  const troopLabel = props.data.settings.troopNumber
    ? `Girl Scout Troop ${props.data.settings.troopNumber}`
    : "Girl Scout Troop";
  return (
    <Section title="Generate a receipt">
      <p className="py-1 text-sm text-[var(--dim)]">
        Builds an itemized receipt from one adult's current order items: each item's purchase
        price, its tax portion (tax is figured on the purchase prices at the rate below), and
        its shipping portion (the shipping below, split evenly across all the items). Their
        round-up is added as its own line with its designation. The receipt is saved to their
        account — they'll see it on the Troop order page if their receipt preference includes
        ordered items — and to the troop Records, where any admin can view it.
      </p>
      <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="receipt-adult" className="block text-sm font-medium">Receipt for</label>
          <select
            id="receipt-adult"
            value={adultId}
            onChange={(e) => setAdultId(Number(e.target.value))}
            className={inputCls}
          >
            <option value={0}>Pick an adult…</option>
            {props.data.adults.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="receipt-title" className="block text-sm font-medium">Title (optional)</label>
          <input id="receipt-title" value={title} onChange={(e) => setTitle(e.target.value)} {...FIELDS.adminGenerateReceipt.title} placeholder="e.g. Fall uniform order" className={inputCls} />
        </div>
        <div>
          <label htmlFor="receipt-tax" className="block text-sm font-medium">Tax rate (%)</label>
          <input id="receipt-tax" value={taxRate} onChange={(e) => setTaxRate(e.target.value)} {...FIELDS.adminGenerateReceipt.taxRatePercent} inputMode="decimal" className={inputCls} />
        </div>
        <div>
          <label htmlFor="receipt-shipping" className="block text-sm font-medium">Total shipping for their items ($)</label>
          <input id="receipt-shipping" type="number" inputMode="decimal" step="0.01" min="0" value={shipping} onChange={(e) => setShipping(e.target.value)} placeholder="0.00" className={inputCls} />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="receipt-note" className="block text-sm font-medium">Note on the receipt (optional)</label>
          <input id="receipt-note" value={note} onChange={(e) => setNote(e.target.value)} {...FIELDS.adminGenerateReceipt.note} className={inputCls} />
        </div>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        disabled={generate.isPending || adultId === 0}
        onClick={() => generate.mutate()}
        className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
      >
        {generate.isPending ? "Generating…" : "Generate & save receipt"}
      </button>
      {generated ? (
        <div className="mt-3 rounded-xl bg-[var(--surface-alt)] p-3">
          <p className="text-sm font-medium">
            Receipt saved for {generated.adultName} — total {formatMoney(generated.totalCents)}
          </p>
          <ul className="mt-1 space-y-0.5 text-sm">
            {generated.lines.map((l, idx) => (
              <li key={idx} className="flex flex-wrap justify-between gap-2">
                <span>
                  {l.itemName} × {l.quantity}
                </span>
                <span className="text-[var(--dim)]">
                  {formatMoney(l.lineTotalCents)} · tax {formatMoney(l.taxCents)} · shipping{" "}
                  {formatMoney(l.shippingCents)}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Subtotal {formatMoney(generated.subtotalCents)} · Tax {formatMoney(generated.taxCents)}{" "}
            · Shipping {formatMoney(generated.shippingCents)}
            {generated.roundUpCents > 0
              ? ` · Round-up ${formatMoney(generated.roundUpCents)}${generated.roundUpDesignation ? ` (for ${generated.roundUpDesignation})` : ""}`
              : ""}
            {generated.unpricedCount > 0
              ? ` · ${generated.unpricedCount} unpriced item${generated.unpricedCount === 1 ? "" : "s"} left off`
              : ""}
          </p>
          <button
            type="button"
            onClick={() =>
              downloadTextFile(
                `Receipt - ${generated.adultName} - ${new Date(generated.createdAt).toISOString().slice(0, 10)}.txt`,
                receiptText(generated, troopLabel),
              )
            }
            className="mt-2 rounded-lg bg-[var(--surface)] px-3 py-1.5 text-sm font-medium"
          >
            Download this receipt
          </button>
        </div>
      ) : null}
    </Section>
  );
}

// The shared troop Records: every generated receipt, visible to any admin
// (not just the one who generated it). Each receipt also stays attached to
// the account of the adult it was made for.
function AdminRecords(props: { token: string }) {
  const queryClient = useQueryClient();
  const records = useQuery({
    queryKey: ["admin-receipts", props.token],
    queryFn: () => api.adminGetReceipts({ token: props.token }),
  });
  const dashboard = useQuery({
    queryKey: ["dashboard", props.token],
    queryFn: () => api.getDashboard({ token: props.token }),
  });
  const [openId, setOpenId] = useState<number | null>(null);
  const del = useMutation({
    mutationFn: async (receiptId: number) =>
      await api.adminDeleteReceipt({ token: props.token, receiptId }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const troopLabel = dashboard.data?.settings.troopNumber
    ? `Girl Scout Troop ${dashboard.data.settings.troopNumber}`
    : "Girl Scout Troop";
  const data: ReceiptsData | undefined = records.data;
  return (
    <Section title="Records — order receipts">
      <p className="py-1 text-sm text-[var(--dim)]">
        Every receipt generated on this site, newest first. Any admin can view these — they're
        the troop's shared records, and each one also lives on the account of the adult it was
        made for.
      </p>
      {records.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading records…</p>
      ) : records.isError || !data ? (
        <p className="py-2 text-sm text-[var(--danger)]">The records couldn't load — try again in a moment.</p>
      ) : data.receipts.length === 0 ? (
        <p className="py-2 text-sm text-[var(--dim)]">
          No receipts yet — generate the first one in the Order section.
        </p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {data.receipts.map((r) => (
            <li key={r.id} className="py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-base font-medium">
                  {r.adultName}
                  <span className="ml-2 text-sm font-normal text-[var(--dim)]">
                    {r.title || "Troop order receipt"}
                  </span>
                </p>
                <p className="text-sm text-[var(--dim)]">
                  {new Date(r.createdAt).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}
                </p>
              </div>
              <p className="mt-0.5 text-sm">
                Total <span className="font-medium">{formatMoney(r.totalCents)}</span>
                <span className="text-[var(--dim)]">
                  {" "}— items {formatMoney(r.subtotalCents)} · tax {formatMoney(r.taxCents)} ·
                  shipping {formatMoney(r.shippingCents)}
                  {r.roundUpCents > 0
                    ? ` · round-up ${formatMoney(r.roundUpCents)}${r.roundUpDesignation ? ` (for ${r.roundUpDesignation})` : ""}`
                    : ""}{" "}
                  · generated by {r.createdByName}
                </span>
              </p>
              {openId === r.id ? (
                <ul className="mt-2 space-y-0.5 rounded-xl bg-[var(--surface-alt)] p-3 text-sm">
                  {r.lines.map((l, idx) => (
                    <li key={idx} className="flex flex-wrap justify-between gap-2">
                      <span>
                        {l.itemName}
                        {[l.level, l.size].filter(Boolean).length > 0
                          ? ` (${[l.level, l.size].filter(Boolean).join(", ")})`
                          : ""}{" "}
                        × {l.quantity}
                      </span>
                      <span className="text-[var(--dim)]">
                        {formatMoney(l.lineTotalCents)} · tax {formatMoney(l.taxCents)} ·
                        shipping {formatMoney(l.shippingCents)}
                      </span>
                    </li>
                  ))}
                  {r.unpricedCount > 0 ? (
                    <li className="text-[var(--dim)]">
                      {r.unpricedCount} item{r.unpricedCount === 1 ? "" : "s"} left off — no
                      price recorded.
                    </li>
                  ) : null}
                  {r.note ? <li>Note: {r.note}</li> : null}
                </ul>
              ) : null}
              <div className="mt-1.5 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setOpenId(openId === r.id ? null : r.id)}
                  aria-expanded={openId === r.id}
                  className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-medium"
                >
                  {openId === r.id ? "Hide items" : "View items"}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    downloadTextFile(
                      `Receipt - ${r.adultName} - ${new Date(r.createdAt).toISOString().slice(0, 10)}.txt`,
                      receiptText(r, troopLabel),
                    )
                  }
                  className="rounded-lg bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-medium"
                >
                  Download
                </button>
                <button
                  type="button"
                  disabled={del.isPending}
                  onClick={() => del.mutate(r.id)}
                  aria-label={`Delete the receipt for ${r.adultName}`}
                  className="rounded-lg px-3 py-1.5 text-sm text-[var(--danger)]"
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

// Second-login requests from families. Approving creates the new login
// (temporary PIN set by the admin) linked only to that scout.
// Admin inbox: the messages and feature requests members sent from the
// home page ("Message the admin & feature requests"). Each one also made
// a task on the admin's page when it arrived; deleting here just clears
// the inbox entry once it's handled.
function AdminInbox(props: { token: string }) {
  const queryClient = useQueryClient();
  const inbox = useQuery({
    queryKey: ["member-messages", props.token],
    queryFn: () => api.adminGetMemberMessages({ token: props.token }),
  });
  const [error, setError] = useState("");
  const remove = useMutation({
    mutationFn: async (messageId: number) =>
      await api.adminDeleteMemberMessage({ token: props.token, messageId }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That entry couldn't be removed."),
  });
  const messages = inbox.data?.messages ?? [];
  return (
    <Section title="Inbox — member messages & feature requests">
      <p className="py-1 text-sm text-[var(--dim)]">
        What members sent from “Message the admin & feature requests” on their home page,
        newest first. Each one also created a task on your Tasks list when it arrived.
        Remove an entry once you've handled it.
      </p>
      {inbox.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading the inbox…</p>
      ) : messages.length === 0 ? (
        <p className="py-2 text-sm text-[var(--dim)]">Nothing in the inbox right now.</p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {messages.map((m) => (
            <li key={m.id} className="py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-sm">
                  <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs font-medium">
                    {m.kind === "feature" ? "Feature request" : "Message"}
                  </span>{" "}
                  <span className="font-medium">{m.senderName}</span>
                </p>
                <p className="text-xs text-[var(--dim)]">
                  {new Date(m.createdAt).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}
                </p>
              </div>
              <p className="mt-1.5 whitespace-pre-wrap text-sm">{m.body}</p>
              <button
                type="button"
                disabled={remove.isPending}
                onClick={() => remove.mutate(m.id)}
                aria-label={`Remove the ${m.kind === "feature" ? "feature request" : "message"} from ${m.senderName}`}
                className="mt-2 rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm disabled:opacity-60"
              >
                Remove from inbox
              </button>
            </li>
          ))}
        </ul>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

function AdminLoginRequests(props: { token: string }) {
  const queryClient = useQueryClient();
  const requests = useQuery({
    queryKey: ["login-requests", props.token],
    queryFn: () => api.adminGetLoginRequests({ token: props.token }),
  });
  const [error, setError] = useState("");
  const [tempPins, setTempPins] = useState<Record<number, string>>({});
  const resolve = useMutation({
    mutationFn: async (args: { requestId: number; approve: boolean; tempPin?: string }) =>
      await api.adminResolveLoginRequest({ token: props.token, ...args }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That decision couldn't save."),
  });
  const rows = requests.data?.requests ?? [];
  const pending = rows.filter((r) => r.status === "pending");
  const decided = rows.filter((r) => r.status !== "pending");
  return (
    <Section title="Second login requests">
      <p className="py-1 text-sm text-[var(--dim)]">
        Families can ask for a login for another adult in their scout's life. Approving creates
        a regular login with the temporary PIN in the box beside the Approve button (1234 if you
        don't change it), linked ONLY to that scout — that person will see just their scout.
      </p>
      {requests.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading requests…</p>
      ) : rows.length === 0 ? (
        <p className="py-2 text-sm text-[var(--dim)]">No login requests yet.</p>
      ) : (
        <>
          {pending.length === 0 ? (
            <p className="py-1 text-sm text-[var(--dim)]">Nothing waiting on you right now.</p>
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {pending.map((r) => (
                <li key={r.id} className="py-3">
                  <p className="text-base font-medium">
                    {r.name}
                    <span className="ml-2 text-sm font-normal text-[var(--dim)]">
                      {r.relationship} of {r.scoutName}
                    </span>
                  </p>
                  <p className="mt-0.5 text-sm text-[var(--dim)]">
                    Asked by {r.requestedByName}
                    {r.email ? ` · ${r.email}` : ""}
                    {r.phone ? ` · ${r.phone}` : ""}
                  </p>
                  {r.notes ? <p className="mt-0.5 text-sm">{r.notes}</p> : null}
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <input
                      value={tempPins[r.id] ?? "1234"}
                      onChange={(e) => setTempPins((m) => ({ ...m, [r.id]: e.target.value }))}
                      {...FIELDS.adminResolveLoginRequest.tempPin}
                      aria-label={`Temporary PIN for ${r.name}`}
                      className="w-24 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
                    />
                    <button
                      type="button"
                      disabled={resolve.isPending}
                      onClick={() => resolve.mutate({ requestId: r.id, approve: true, tempPin: (tempPins[r.id] ?? "1234").trim() || "1234" })}
                      className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
                    >
                      Approve — create the login
                    </button>
                    <button
                      type="button"
                      disabled={resolve.isPending}
                      onClick={() => resolve.mutate({ requestId: r.id, approve: false })}
                      className="rounded-lg bg-[var(--surface-alt)] px-4 py-2 text-sm"
                    >
                      Decline
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {decided.length > 0 ? (
            <>
              <p className="mt-3 text-sm font-medium">Earlier requests</p>
              <ul className="divide-y divide-[var(--border)]">
                {decided.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                    <p className="text-sm">
                      <span className="font-medium">{r.name}</span>
                      <span className="text-[var(--dim)]">
                        {" "}· {r.relationship} of {r.scoutName} · asked by {r.requestedByName}
                      </span>
                    </p>
                    <p className="text-sm text-[var(--dim)]">
                      {r.status === "approved" ? "Approved" : "Declined"}
                    </p>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

// Every scout's emergency contacts and pickup list, for the admin — the
// lists she reaches for at events, with the pickup photos for verifying
// who's allowed to take each scout home.
function AdminTab(props: { token: string; allowedSections?: AdminSectionKey[] }) {
  const admin = useQuery({
    queryKey: ["admin-data", props.token],
    queryFn: () => api.getAdminData({ token: props.token }),
  });
  const roleSignups = useQuery({
    queryKey: ["role-signups", props.token],
    queryFn: () => api.adminGetRoleSignups({ token: props.token }),
  });
  const loginRequests = useQuery({
    queryKey: ["login-requests", props.token],
    queryFn: () => api.adminGetLoginRequests({ token: props.token }),
  });
  const inbox = useQuery({
    queryKey: ["member-messages", props.token],
    queryFn: () => api.adminGetMemberMessages({ token: props.token }),
  });
  const [peopleFocus, setPeopleFocus] = useState<{
    kind: "adult" | "scout";
    id: number;
  } | null>(null);
  const [section, setSection] = useState<AdminSectionKey>(
    () =>
      ADMIN_SECTION_OPTIONS.find(
        (x) => !props.allowedSections || props.allowedSections.includes(x.key),
      )?.key ?? "tasks",
  );
  if (admin.isPending) return <p className="py-6 text-sm text-[var(--dim)]">Loading admin…</p>;
  if (admin.isError || !admin.data) {
    return <p className="py-6 text-sm text-[var(--danger)]">Admin data couldn't load — try again in a moment.</p>;
  }
  const data: AdminData = admin.data;
  const openTasks = data.tasks.filter((t) => t.status === "open").length;
  const unpaidFees = data.fees.filter((f) => f.status === "unpaid").length;
  const pendingSignups = (roleSignups.data?.signups ?? []).filter(
    (s) => s.status === "pending",
  ).length;
  const pendingLogins = (loginRequests.data?.requests ?? []).filter(
    (r) => r.status === "pending",
  ).length;
  const inboxCount = inbox.data?.messages.length ?? 0;
  // For task editing: the admin can edit any task and reassign it to
  // anyone — every adult, every scout, the whole troop, or a role.
  const taskEditAdmin: TaskEditContext = {
    meId: 0,
    isAdmin: true,
    myScouts: [],
    allAdults: data.adults.map((a) => ({ id: a.id, name: a.name })),
    allScouts: data.scouts.map((s) => ({ id: s.id, name: s.name })),
    roles: [
      ...new Set(
        data.adults.flatMap((a) =>
          a.role
            .split(",")
            .map((r) => r.trim())
            .filter(Boolean),
        ),
      ),
    ].sort((x, y) => x.localeCompare(y)),
  };
  const allSections: Array<{ key: AdminSectionKey; label: string }> = [
    { key: "tasks", label: openTasks > 0 ? `Tasks (${openTasks} open)` : "Tasks" },
    { key: "inbox", label: inboxCount > 0 ? `Inbox (${inboxCount})` : "Inbox" },
    { key: "badges", label: "Badge assignments" },
    { key: "order", label: "Order" },
    { key: "fees", label: unpaidFees > 0 ? `Fees (${unpaidFees} unpaid)` : "Fees" },
    { key: "people", label: pendingLogins > 0 ? `People (${pendingLogins} login requests)` : "People" },
    { key: "roles", label: pendingSignups > 0 ? `Roles (${pendingSignups} waiting)` : "Roles" },
    { key: "report", label: "Report" },
    { key: "records", label: "Records" },
    { key: "troop", label: "Troop & ideas" },
  ];
  // The admin sees every section; a role holder sees only the sections
  // one of their roles grants (enforced server-side as well).
  const sections = props.allowedSections
    ? allSections.filter((s) => props.allowedSections!.includes(s.key))
    : allSections;
  return (
    <div>
      <p className="text-sm text-[var(--dim)]">
        Everything admin lives in the sections below — tap one to jump straight to it instead
        of scrolling through the whole page.
      </p>
      <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Admin sections">
        {sections.map((s) => (
          <button
            key={s.key}
            type="button"
            aria-pressed={section === s.key}
            onClick={() => {
              setSection(s.key);
              setPeopleFocus(null);
            }}
            className={`rounded-full px-4 py-2 text-sm ${
              section === s.key
                ? "bg-[var(--accent)] text-white"
                : "bg-[var(--surface-alt)] text-[var(--text)]"
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {section === "tasks" ? (
        <Section title="All tasks">
          <p className="py-1 text-sm text-[var(--dim)]">
            As the admin you can edit any task here — fix the wording, the due date, or who
            it's for. Members can edit the private tasks they created for themselves or
            their own scouts from their home page.
          </p>
          <TaskList token={props.token} tasks={data.tasks} emptyText="No tasks yet." showAssignee editFor={taskEditAdmin} />
        </Section>
      ) : null}

      {section === "inbox" ? <AdminInbox token={props.token} /> : null}

      {section === "badges" ? <AdminBadgeAssignments token={props.token} /> : null}

      {section === "order" ? (
        <>
          <AdminOrderCatalog token={props.token} />
          <AdminOrderOverview token={props.token} />
          <AdminReceiptGenerator token={props.token} data={data} />
        </>
      ) : null}

      {section === "fees" ? <AdminFees token={props.token} data={data} /> : null}

      {section === "people" ? (
        peopleFocus?.kind === "adult" ? (
          <>
            <AdminPersonFamily
              data={data}
              kind="adult"
              id={peopleFocus.id}
              onOpenPerson={(kind, id) => setPeopleFocus({ kind, id })}
              onBack={() => setPeopleFocus(null)}
            />
            <AdminAdults token={props.token} data={data} focusAdultId={peopleFocus.id} />
          </>
        ) : peopleFocus?.kind === "scout" ? (
          <>
            <AdminPersonFamily
              data={data}
              kind="scout"
              id={peopleFocus.id}
              onOpenPerson={(kind, id) => setPeopleFocus({ kind, id })}
              onBack={() => setPeopleFocus(null)}
            />
            <AdminScoutSettings token={props.token} data={data} focusScoutId={peopleFocus.id} />
          </>
        ) : (
          <>
            <AdminPeopleDirectory
              token={props.token}
              data={data}
              onOpenPerson={(kind, id) => setPeopleFocus({ kind, id })}
            />
            <details className="rounded-lg border border-[var(--border)] px-4 py-3">
              <summary className="cursor-pointer font-medium">
                More people tools — second logins, credentials, birthdays, visibility
              </summary>
              <div className="mt-3 space-y-4">
                <AdminLoginRequests token={props.token} />
                <AdminCredentials token={props.token} />
                <AdminBirthdays token={props.token} data={data} />
                <AdminVisibility token={props.token} data={data} />
              </div>
            </details>
          </>
        )
      ) : null}

      {section === "roles" ? <AdminRoles token={props.token} /> : null}

      {section === "report" ? <AdminReport token={props.token} /> : null}

      {section === "records" ? <AdminRecords token={props.token} /> : null}

      {section === "troop" ? (
        <>
          <AdminSettings token={props.token} data={data} />
          <AdminEventCategories token={props.token} />
          <AdminTestLogin token={props.token} enabled={data.testLoginEnabled} />
          <AdminPermissionSlips token={props.token} data={data} />
          <AdminActivityIdeas token={props.token} />
        </>
      ) : null}

    </div>
  );
}

// Admin view of badge assignments: which badges families have marked interest
// in (their picks on the Badges tab), grouped two ways — by badge, so the
// admin can see what's popular, and by family, so the admin can see who
// picked what.
function AdminBadgeAssignments(props: { token: string }) {
  const badges = useQuery({
    queryKey: ["badges", props.token],
    queryFn: () => api.getBadges({ token: props.token }),
  });
  const data: BadgesData | undefined = badges.data;
  const withPicks = (data?.badges ?? [])
    .filter((b) => b.picks.length > 0)
    .slice()
    .sort(
      (x, y) =>
        y.highCount - x.highCount ||
        y.mediumCount - x.mediumCount ||
        y.picks.length - x.picks.length ||
        x.name.localeCompare(y.name),
    );
  const totalPicks = withPicks.reduce((n, b) => n + b.picks.length, 0);
  const byFamily = new Map<
    string,
    Array<{ badge: string; level: string; interest: string; scoutName: string }>
  >();
  for (const b of withPicks) {
    for (const p of b.picks) {
      const list = byFamily.get(p.adultName) ?? [];
      list.push({ badge: b.name, level: b.level, interest: p.interest, scoutName: p.scoutName });
      byFamily.set(p.adultName, list);
    }
  }
  const families = [...byFamily.entries()].sort((x, y) => x[0].localeCompare(y[0]));
  return (
    <Section title="Badge assignments — who picked what">
      <p className="py-1 text-sm text-[var(--dim)]">
        The interest picks families make on the Badges tab, gathered here so you don't have
        to scroll the whole catalog to find them. Families change their own picks on the
        Badges tab.
      </p>
      {badges.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading badge picks…</p>
      ) : badges.isError || !data ? (
        <p className="py-2 text-sm text-[var(--danger)]">
          Badge picks couldn't load — try again in a moment.
        </p>
      ) : withPicks.length === 0 ? (
        <p className="py-2 text-sm text-[var(--dim)]">
          No badge picks yet — once families mark their interest on the Badges tab, their
          picks show up here.
        </p>
      ) : (
        <>
          <p className="py-1 text-sm">
            <span className="font-medium">{totalPicks}</span> pick{totalPicks === 1 ? "" : "s"}{" "}
            across <span className="font-medium">{withPicks.length}</span> badge
            {withPicks.length === 1 ? "" : "s"} from{" "}
            <span className="font-medium">{families.length}</span> famil
            {families.length === 1 ? "y" : "ies"}.
          </p>
          <h3 className="mt-3 text-base font-medium">By badge — most wanted first</h3>
          <ul className="divide-y divide-[var(--border)]">
            {withPicks.map((b) => (
              <li key={b.id} className="py-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-base font-medium">
                    {b.name}
                    <span className="ml-2 text-sm font-normal text-[var(--dim)]">{b.level}</span>
                  </p>
                  <p className="text-sm text-[var(--dim)]">
                    {b.highCount} high · {b.mediumCount} medium · {b.lowCount} low
                  </p>
                </div>
                <p className="mt-0.5 text-sm text-[var(--dim)]">
                  {b.picks
                    .map((p) =>
                      p.scoutName
                        ? `${p.scoutName} (${p.interest})`
                        : `${p.adultName.split(" ")[0]} (${p.interest})`,
                    )
                    .join(", ")}
                </p>
              </li>
            ))}
          </ul>
          <h3 className="mt-4 text-base font-medium">By family</h3>
          <ul className="divide-y divide-[var(--border)]">
            {families.map(([name, picks]) => (
              <li key={name} className="py-2.5">
                <p className="text-base font-medium">{name}</p>
                <p className="mt-0.5 text-sm text-[var(--dim)]">
                  {picks
                    .slice()
                    .sort((x, y) => x.badge.localeCompare(y.badge))
                    .map(
                      (p) =>
                        `${p.badge} (${p.level}, ${p.interest}${p.scoutName ? `, for ${p.scoutName}` : ""})`,
                    )
                    .join(" · ")}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
    </Section>
  );
}

// Admin overview of the Troop Order page: what's on the next order and where
// each item stands, plus the round-up money heading to the troop reserve.
// Statuses can be updated right here, same as on the Troop Order tab.
function AdminOrderOverview(props: { token: string }) {
  const queryClient = useQueryClient();
  const order = useQuery({
    queryKey: ["order-items", props.token],
    queryFn: () => api.getOrderItems({ token: props.token }),
  });
  const setStatus = useMutation({
    mutationFn: async (args: { itemId: number; status: "requested" | "ordered" | "received" }) =>
      await api.adminSetOrderStatus({ token: props.token, ...args }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const setConfirmation = useMutation({
    mutationFn: async (args: { itemId: number; confirmed: boolean }) =>
      await api.adminSetReceiptConfirmation({ token: props.token, ...args }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const data: OrderData | undefined = order.data;
  const counts = {
    requested: data?.items.filter((i) => i.status === "requested").length ?? 0,
    ordered: data?.items.filter((i) => i.status === "ordered").length ?? 0,
    received: data?.items.filter((i) => i.status === "received").length ?? 0,
  };
  const statusRank = (s: string) => (s === "requested" ? 0 : s === "ordered" ? 1 : 2);
  const items = (data?.items ?? [])
    .slice()
    .sort((x, y) => statusRank(x.status) - statusRank(y.status));
  return (
    <Section title="Order overview — the next troop order">
      <p className="py-1 text-sm text-[var(--dim)]">
        Everything on the Troop Order page at a glance: what families have requested, what's
        been ordered, and what's arrived. The repository manager is right below this section.
      </p>
      {order.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading the order…</p>
      ) : order.isError || !data ? (
        <p className="py-2 text-sm text-[var(--danger)]">
          The order couldn't load — try again in a moment.
        </p>
      ) : data.items.length === 0 ? (
        <p className="py-2 text-sm text-[var(--dim)]">Nothing on the order yet.</p>
      ) : (
        <>
          <p className="py-1 text-sm">
            <span className="font-medium">{counts.requested}</span> requested ·{" "}
            <span className="font-medium">{counts.ordered}</span> ordered ·{" "}
            <span className="font-medium">{counts.received}</span> received
          </p>
          <ul className="divide-y divide-[var(--border)]">
            {items.map((i) => (
              <li key={i.id} className="py-2.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <p className="text-base font-medium">
                    {i.itemName} <span className="font-normal text-[var(--dim)]">× {i.quantity}</span>
                    {i.level ? <span className="font-normal text-[var(--dim)]"> · {i.level}</span> : null}
                    {i.size ? <span className="font-normal text-[var(--dim)]"> · Size {i.size}</span> : null}
                  </p>
                  <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${orderStatusStyle(i.status)}`}>
                    {ORDER_STATUSES.find((s) => s.key === i.status)?.label ?? i.status}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-[var(--dim)]">
                  Requested by {i.requestedByName || "—"}
                  {i.lineTotalCents != null ? ` · ${formatMoney(i.lineTotalCents)}` : ""}
                </p>
                {i.shopUrl ? (
                  <p className="mt-0.5 text-sm">
                    <a
                      href={i.shopUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[var(--accent)] underline"
                    >
                      View this item on the shop website ↗
                    </a>
                  </p>
                ) : null}
                {i.receivedConfirmedAt ? (
                  <p className="mt-0.5 text-xs">
                    ✓ {i.receivedConfirmedByName || "Family"} confirmed receipt on{" "}
                    {new Date(i.receivedConfirmedAt).toLocaleDateString(undefined, {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                    })}{" "}
                    — locked for the family.
                    <button
                      type="button"
                      disabled={setConfirmation.isPending}
                      onClick={() => setConfirmation.mutate({ itemId: i.id, confirmed: false })}
                      aria-label={`Clear the receipt confirmation for ${i.itemName}`}
                      className="ml-2 underline"
                    >
                      Clear confirmation
                    </button>
                  </p>
                ) : i.status === "received" ? (
                  <p className="mt-0.5 text-xs text-[var(--dim)]">
                    Family hasn't confirmed receipt yet.
                  </p>
                ) : null}
                <label className="mt-1.5 flex items-center gap-2 text-sm">
                  Status
                  <select
                    value={i.status}
                    disabled={setStatus.isPending}
                    onChange={(e) =>
                      setStatus.mutate({
                        itemId: i.id,
                        status: e.target.value as "requested" | "ordered" | "received",
                      })
                    }
                    aria-label={`Set status for ${i.itemName}`}
                    className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
                  >
                    {ORDER_STATUSES.map((s) => (
                      <option key={s.key} value={s.key}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </label>
              </li>
            ))}
          </ul>
          <div className="mt-3 border-t border-[var(--border)] pt-3">
            <h3 className="text-base font-medium">Troop reserve from this order</h3>
            {data.roundUps.length === 0 ? (
              <p className="py-1 text-sm text-[var(--dim)]">No priced items on this order yet.</p>
            ) : (
              <ul className="divide-y divide-[var(--border)]">
                {data.roundUps.map((r) => (
                  <li key={r.adultId} className="py-2">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="text-base font-medium">{r.adultName}</p>
                      <p className="text-sm">
                        {r.roundUpCents > 0 ? (
                          <>
                            <span className="font-medium">{formatMoney(r.roundUpCents)}</span> to
                            the reserve
                          </>
                        ) : (
                          <span className="text-[var(--dim)]">No round-up</span>
                        )}
                      </p>
                    </div>
                    <p className="text-xs text-[var(--dim)]">
                      {roundUpLabel(r.mode, r.fixedAmountCents)} · Items{" "}
                      {formatMoney(r.subtotalCents)} · Total {formatMoney(r.totalCents)} ·
                      Receipts: {receiptLabel(r.receiptPreference)}
                      {r.roundUpCents > 0 ? (
                        <>
                          {" "}· Designated:{" "}
                          {r.designatedScoutName}
                        </>
                      ) : null}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-sm">
              Total heading to the troop reserve from this order:{" "}
              <span className="font-medium">{formatMoney(data.reserveTotalCents)}</span>
            </p>
            {data.reserveTotalCents > 0 ? (
              <p className="text-sm text-[var(--dim)]">
                {(() => {
                  const perScout = new Map<string, number>();
                  let general = 0;
                  for (const r of data.roundUps) {
                    for (const p of r.allocations) {
                      if (p.scoutId == null) general += p.cents;
                      else perScout.set(p.scoutName, (perScout.get(p.scoutName) ?? 0) + p.cents);
                    }
                  }
                  const designated = [...perScout.entries()]
                    .filter(([, c]) => c > 0)
                    .map(([n, c]) => `${n} ${formatMoney(c)}`)
                    .join(" · ");
                  return (
                    <>
                      Designated for a scout: {designated || "none"} · General troop
                      reserves: {formatMoney(general)}
                    </>
                  );
                })()}
              </p>
            ) : null}
          </div>
        </>
      )}
    </Section>
  );
}

// The hidden test login's off switch (Kayla, 2026-11-30: leave it open
// for now, disable it later). It never appears in the member login list
// or any member-facing list either way.
function AdminTestLogin(props: { token: string; enabled: boolean }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const setEnabled = useMutation({
    mutationFn: async (enabled: boolean) =>
      await api.adminSetTestLoginEnabled({ token: props.token, enabled }),
    onSuccess: (_d, enabled) => {
      setError("");
      setMsg(
        enabled
          ? "Test login is open again."
          : "Test login disabled — it can't log in until it's re-enabled here.",
      );
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That change couldn't be saved."),
  });
  return (
    <Section title="Test login">
      <p className="py-1 text-sm text-[var(--dim)]">
        The hidden test login used to check changes on the site. It never shows in the
        member login list or anywhere members can see. It's{" "}
        <strong>{props.enabled ? "open right now" : "disabled"}</strong>
        {props.enabled
          ? " — leave it open while testing is going on; disable it here whenever you're ready, and re-enable it the same way if it's needed again."
          : " — re-enable it here if it's needed for testing again."}
      </p>
      {error ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      {msg ? <p className="mt-1 text-sm">{msg}</p> : null}
      <button
        type="button"
        disabled={setEnabled.isPending}
        onClick={() => setEnabled.mutate(!props.enabled)}
        className="mt-2 rounded-lg border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-60"
      >
        {setEnabled.isPending
          ? "Saving…"
          : props.enabled
            ? "Disable the test login"
            : "Re-enable the test login"}
      </button>
    </Section>
  );
}

function EventCategoryRow(props: {
  token: string;
  category: { id: number; name: string; color: string };
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(props.category.name);
  const [color, setColor] = useState(props.category.color);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async () =>
      await api.upsertEventCategory({
        token: props.token,
        categoryId: props.category.id,
        name: name.trim(),
        color,
      }),
    onSuccess: () => {
      setSaved(true);
      setError("");
      queryClient.invalidateQueries();
      setTimeout(() => setSaved(false), 3000);
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That category couldn't save."),
  });
  const del = useMutation({
    mutationFn: async () =>
      await api.deleteEventCategory({ token: props.token, categoryId: props.category.id }),
    onSuccess: () => queryClient.invalidateQueries(),
    onError: (e) => setError(e instanceof Error ? e.message : "That category couldn't be deleted."),
  });
  const dirty = name.trim() !== props.category.name || color !== props.category.color;
  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <li className="py-2.5">
      <div className="flex flex-wrap items-end gap-2">
        <span
          aria-hidden
          className="mb-2 inline-block h-4 w-4 shrink-0 rounded-full border border-[var(--border)]"
          style={{ backgroundColor: color }}
        />
        <div className="min-w-40 flex-1">
          <label htmlFor={`cat-name-${props.category.id}`} className="block text-xs font-medium text-[var(--dim)]">
            Name
          </label>
          <input
            id={`cat-name-${props.category.id}`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor={`cat-color-${props.category.id}`} className="block text-xs font-medium text-[var(--dim)]">
            Color
          </label>
          <input
            id={`cat-color-${props.category.id}`}
            type="color"
            value={color}
            onChange={(e) => setColor(e.target.value)}
            className="h-10 w-14 cursor-pointer rounded-lg border border-[var(--border)] bg-[var(--surface)] px-1 py-1"
          />
        </div>
        <button
          type="button"
          disabled={!dirty || !name.trim() || save.isPending}
          onClick={() => save.mutate()}
          className="rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          Save
        </button>
        <button
          type="button"
          disabled={del.isPending}
          onClick={() => del.mutate()}
          className="rounded-lg px-2 py-2 text-sm text-[var(--dim)]"
        >
          Delete
        </button>
        {saved ? <span className="pb-2 text-sm text-[var(--accent)]">Saved ✓</span> : null}
      </div>
      {error ? (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
    </li>
  );
}

function AdminEventCategories(props: { token: string }) {
  const queryClient = useQueryClient();
  const calendar = useQuery({
    queryKey: ["calendar", props.token],
    queryFn: () => api.getCalendar({ token: props.token }),
  });
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState("#7a8b99");
  const [error, setError] = useState("");
  const add = useMutation({
    mutationFn: async () =>
      await api.upsertEventCategory({
        token: props.token,
        categoryId: null,
        name: newName.trim(),
        color: newColor,
      }),
    onSuccess: () => {
      setNewName("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That category couldn't be added."),
  });
  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  const cats = calendar.data?.categories ?? [];
  return (
    <Section title="Event categories">
      <p className="py-1 text-sm text-[var(--dim)]">
        Categories label calendar events and meetings — each one has a color that shows on
        the calendar and in the event list. Rename a category or change its color here and
        every event with that category updates. Deleting a category doesn't delete its
        events; they just show no category.
      </p>
      {calendar.isPending ? (
        <p className="py-2 text-sm text-[var(--dim)]">Loading categories…</p>
      ) : cats.length === 0 ? (
        <p className="py-2 text-sm text-[var(--dim)]">No categories yet — add the first one below.</p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {cats.map((c) => (
            <EventCategoryRow key={c.id} token={props.token} category={c} />
          ))}
        </ul>
      )}
      <form
        className="mt-3 border-t border-[var(--border)] pt-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!newName.trim()) {
            setError("Give the new category a name first.");
            return;
          }
          add.mutate();
        }}
      >
        <h3 className="text-base font-medium">Add a category</h3>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <div className="min-w-40 flex-1">
            <label htmlFor="new-cat-name" className="block text-sm font-medium">
              Name
            </label>
            <input
              id="new-cat-name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. Cookie booth"
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="new-cat-color" className="block text-sm font-medium">
              Color
            </label>
            <input
              id="new-cat-color"
              type="color"
              value={newColor}
              onChange={(e) => setNewColor(e.target.value)}
              className="h-10 w-14 cursor-pointer rounded-lg border border-[var(--border)] bg-[var(--surface)] px-1 py-1"
            />
          </div>
          <button
            type="submit"
            disabled={add.isPending}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
          >
            Add category
          </button>
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
      </form>
    </Section>
  );
}

function AdminSettings(props: { token: string; data: AdminData }) {
  const queryClient = useQueryClient();
  const s = props.data.settings;
  const [troopNumber, setTroopNumber] = useState(s.troopNumber);
  const [troopEmail, setTroopEmail] = useState(s.troopEmail);
  const [council, setCouncil] = useState(s.council);
  const [meeting, setMeeting] = useState(s.meeting);
  const [meetingLocation, setMeetingLocation] = useState(s.meetingLocation);
  const [estTaxRate, setEstTaxRate] = useState(s.estTaxRatePercent);
  const [estShipping, setEstShipping] = useState(
    s.estShippingCents > 0 ? String(s.estShippingCents / 100) : "",
  );
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: async () =>
      await api.adminSaveSettings({
        token: props.token,
        troopNumber: troopNumber.trim(),
        troopEmail: troopEmail.trim(),
        council: council.trim(),
        meeting: meeting.trim(),
        meetingLocation: meetingLocation.trim(),
        estTaxRatePercent: Number(estTaxRate) || 0,
        estShippingCents: Math.round((Number(estShipping) || 0) * 100),
      }),
    onSuccess: () => {
      setSaved(true);
      queryClient.invalidateQueries();
    },
  });
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <Section title="Troop settings">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setSaved(false);
          save.mutate();
        }}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="set-troop-number" className="block text-sm font-medium">
              Troop number
            </label>
            <input
              id="set-troop-number"
              value={troopNumber}
              onChange={(e) => setTroopNumber(e.target.value)}
              {...FIELDS.adminSaveSettings.troopNumber}
              placeholder="Not set yet"
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="set-troop-email" className="block text-sm font-medium">
              Troop email
            </label>
            <input
              id="set-troop-email"
              type="email"
              value={troopEmail}
              onChange={(e) => setTroopEmail(e.target.value)}
              {...FIELDS.adminSaveSettings.troopEmail}
              placeholder="No troop email set"
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="set-council" className="block text-sm font-medium">
              Council
            </label>
            <input
              id="set-council"
              value={council}
              onChange={(e) => setCouncil(e.target.value)}
              {...FIELDS.adminSaveSettings.council}
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="set-meeting" className="block text-sm font-medium">
              Meeting schedule
            </label>
            <input
              id="set-meeting"
              value={meeting}
              onChange={(e) => setMeeting(e.target.value)}
              {...FIELDS.adminSaveSettings.meeting}
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="set-location" className="block text-sm font-medium">
              Meeting location
            </label>
            <input
              id="set-location"
              value={meetingLocation}
              onChange={(e) => setMeetingLocation(e.target.value)}
              {...FIELDS.adminSaveSettings.meetingLocation}
              placeholder="No set location"
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="set-est-tax" className="block text-sm font-medium">
              Estimated tax rate (%) for order totals
            </label>
            <input
              id="set-est-tax"
              value={estTaxRate}
              onChange={(e) => setEstTaxRate(e.target.value)}
              {...FIELDS.adminSaveSettings.estTaxRatePercent}
              inputMode="decimal"
              placeholder="e.g. 9.5"
              className={inputCls}
            />
            <p className="mt-1 text-xs text-[var(--dim)]">
              A simple estimate families see in their order total before submitting. Dial it
              in as real orders come in.
            </p>
          </div>
          <div>
            <label htmlFor="set-est-shipping" className="block text-sm font-medium">
              Estimated shipping per order ($)
            </label>
            <input
              id="set-est-shipping"
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0"
              value={estShipping}
              onChange={(e) => setEstShipping(e.target.value)}
              placeholder="e.g. 12.00"
              className={inputCls}
            />
            <p className="mt-1 text-xs text-[var(--dim)]">
              Flat estimate per family order, shown in their estimated total. The actual
              shipping goes on their receipt.
            </p>
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3">
          <button
            type="submit"
            disabled={save.isPending}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
          >
            {save.isPending ? "Saving…" : "Save settings"}
          </button>
          {saved ? <span className="text-sm text-[var(--dim)]">Saved.</span> : null}
        </div>
      </form>
    </Section>
  );
}

function AdminFees(props: { token: string; data: AdminData }) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState("");
  const [amount, setAmount] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [target, setTarget] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const { data } = props;

  const addFee = useMutation({
    mutationFn: async () => {
      const cents = Math.round(Number(amount) * 100);
      const scoutId = target.startsWith("scout-") ? Number(target.slice(6)) : null;
      const adultId = target.startsWith("adult-") ? Number(target.slice(6)) : null;
      return await api.adminAddFee({
        token: props.token,
        label: label.trim(),
        amountCents: cents,
        dueDate,
        notes: notes.trim(),
        paymentMethod,
        scoutId,
        adultId,
      });
    },
    onSuccess: () => {
      setLabel("");
      setAmount("");
      setDueDate("");
      setNotes("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not add that fee."),
  });

  const setStatus = useMutation({
    mutationFn: async (args: { feeId: number; paid: boolean }) =>
      await api.adminSetFeeStatus({ token: props.token, ...args }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const delFee = useMutation({
    mutationFn: async (feeId: number) => await api.adminDeleteFee({ token: props.token, feeId }),
    onSuccess: () => queryClient.invalidateQueries(),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError("");
    if (!label.trim()) {
      setError("Give the fee a label (for example, “Dues”).");
      return;
    }
    const cents = Math.round(Number(amount) * 100);
    if (!amount || Number.isNaN(cents) || cents < 0) {
      setError("Enter an amount like 25 or 25.50.");
      return;
    }
    if (!target) {
      setError("Pick who this fee is for.");
      return;
    }
    addFee.mutate();
  };

  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  const unpaidTotal = data.fees
    .filter((f) => f.status !== "paid")
    .reduce((n, f) => n + f.amountCents, 0);

  return (
    <Section title="Fees">
      <p className="py-1 text-sm text-[var(--dim)]">
        Assign fees to a scout or an adult. Online payment isn't connected yet — the payment
        method field is a note for how a fee was paid (cash, check, and so on).
        {data.fees.length > 0 ? ` Unpaid right now: ${formatMoney(unpaidTotal)}.` : ""}
      </p>
      <ul className="divide-y divide-[var(--border)]">
        {data.fees.map((f) => (
          <li key={f.id} className="flex items-start gap-3 py-2.5">
            <input
              type="checkbox"
              checked={f.status === "paid"}
              onChange={(e) => setStatus.mutate({ feeId: f.id, paid: e.target.checked })}
              aria-label={`Mark fee "${f.label}" for ${f.forName} ${f.status === "paid" ? "unpaid" : "paid"}`}
              className="mt-1 h-5 w-5 shrink-0 accent-[#4a6b57]"
            />
            <div className="min-w-0 flex-1">
              <p className={`text-base leading-snug ${f.status === "paid" ? "text-[var(--dim)]" : ""}`}>
                {f.label} — {formatMoney(f.amountCents)}
              </p>
              <p className="text-xs text-[var(--dim)]">
                For {f.forName}
                {f.dueDate ? ` · Due ${formatDate(f.dueDate)}` : ""}
                {` · ${f.status === "paid" ? "Paid" : "Unpaid"}`}
                {f.paymentMethod ? ` · ${f.paymentMethod}` : ""}
              </p>
              {f.notes ? <p className="text-sm text-[var(--dim)]">{f.notes}</p> : null}
            </div>
            <button
              type="button"
              onClick={() => delFee.mutate(f.id)}
              aria-label={`Delete fee "${f.label}"`}
              className="shrink-0 rounded-lg px-2 py-1 text-sm text-[var(--dim)]"
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
      <form onSubmit={submit} className="mt-3 border-t border-[var(--border)] pt-3">
        <h3 className="text-base font-medium">Assign a fee</h3>
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="fee-label" className="block text-sm font-medium">
              Fee
            </label>
            <input
              id="fee-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              {...FIELDS.adminAddFee.label}
              placeholder="e.g. Annual dues"
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="fee-amount" className="block text-sm font-medium">
              Amount ($)
            </label>
            <input
              id="fee-amount"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              inputMode="decimal"
              placeholder="25.00"
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="fee-for" className="block text-sm font-medium">
              For
            </label>
            <select
              id="fee-for"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              className={inputCls}
            >
              <option value="">Choose a scout or adult…</option>
              <optgroup label="Scouts">
                {data.scouts.map((s) => (
                  <option key={s.id} value={`scout-${s.id}`}>
                    {s.name} ({s.level})
                  </option>
                ))}
              </optgroup>
              <optgroup label="Adults">
                {data.adults.map((a) => (
                  <option key={a.id} value={`adult-${a.id}`}>
                    {a.name}
                  </option>
                ))}
              </optgroup>
            </select>
          </div>
          <div>
            <label htmlFor="fee-due" className="block text-sm font-medium">
              Due date (optional)
            </label>
            <input
              id="fee-due"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="fee-method" className="block text-sm font-medium">
              Payment method (placeholder note)
            </label>
            <select
              id="fee-method"
              value={paymentMethod}
              onChange={(e) => setPaymentMethod(e.target.value)}
              className={inputCls}
            >
              {PAYMENT_METHODS.map((m) => (
                <option key={m} value={m}>
                  {m === "" ? "Not recorded" : m}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="fee-notes" className="block text-sm font-medium">
              Notes (optional)
            </label>
            <input
              id="fee-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              {...FIELDS.adminAddFee.notes}
              className={inputCls}
            />
          </div>
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={addFee.isPending}
          className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {addFee.isPending ? "Adding…" : "Assign fee"}
        </button>
      </form>
    </Section>
  );
}



function AdminScoutSettings(props: {
  token: string;
  data: AdminData;
  focusScoutId?: number;
  onBack?: () => void;
  onOpenScout?: (id: number) => void;
}) {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [newName, setNewName] = useState("");
  const [newLevel, setNewLevel] = useState("Daisy");
  const [newShirt, setNewShirt] = useState("");
  const [newBottoms, setNewBottoms] = useState("");
  const [newShoe, setNewShoe] = useState("");
  const [error, setError] = useState("");
  const upsert = useMutation({
    mutationFn: async (args: {
      scoutId: number | null;
      name: string;
      level: (typeof LEVELS)[number];
      shirtSize: string;
      bottomsSize: string;
      shoeSize: string;
    }) => await api.adminUpsertScout({ token: props.token, ...args }),
    onSuccess: () => {
      setNewName("");
      setNewShirt("");
      setNewBottoms("");
      setNewShoe("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not save that scout."),
  });
  const setLink = useMutation({
    mutationFn: async (args: { adultId: number; scoutId: number; linked: boolean }) =>
      await api.adminSetLink({ token: props.token, ...args }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  const scout =
    props.data.scouts.find((sc) => sc.id === (props.focusScoutId ?? selectedId)) ??
    props.data.scouts[0];
  return (
    <Section title="Scout settings — everything in one place">
      {props.onBack ? (
        <button
          type="button"
          onClick={props.onBack}
          className="text-sm text-[var(--accent)] underline"
        >
          ← Back
        </button>
      ) : null}
      <p className="py-1 text-sm text-[var(--dim)]">
        Each scout's settings live together here — level and sizes, family links,
        emergency contacts and pickup lists, and birthday — instead of being spread
        across separate sections with the scouts repeated in each. Pick a scout:
      </p>
{props.focusScoutId == null ? (
      <div className="mt-1 flex flex-wrap gap-1.5">
        {props.data.scouts.map((sc) => (
          <button
            key={sc.id}
            type="button"
            onClick={() =>
              props.onOpenScout ? props.onOpenScout(sc.id) : setSelectedId(sc.id)
            }
            className={`rounded-full border px-3 py-1.5 text-sm ${
              scout && sc.id === scout.id
                ? "border-[var(--accent)] bg-[var(--accent-soft)] font-medium"
                : "border-[var(--border)]"
            }`}
          >
            {sc.name} ({sc.level})
          </button>
        ))}
      </div>
) : null}
      {scout ? (
        <div key={scout.id} className="mt-3 border-t border-[var(--border)] pt-3">
          <p className="text-base font-medium">
            {scout.name}
            <span
              className={`ml-2 rounded-full px-2.5 py-0.5 text-xs font-medium ${levelStyle(scout.level)}`}
            >
              {scout.level}
            </span>
          </p>
          <p className="mt-3 text-sm font-medium">Level & sizes</p>
          <ul className="divide-y divide-[var(--border)]">
            <ScoutRow
              scout={scout}
              onSave={(name, level, shirtSize, bottomsSize, shoeSize) =>
                upsert.mutate({ scoutId: scout.id, name, level, shirtSize, bottomsSize, shoeSize })
              }
            />
          </ul>
          <p className="mt-3 text-sm font-medium">
            Family links — an adult linked here sees {scout.name}'s tasks and fees
          </p>
          <div className="mt-1.5 flex flex-wrap gap-2">
            {props.data.adults.map((adult) => {
              const linked = props.data.links.some(
                (l) => l.adultId === adult.id && l.scoutId === scout.id,
              );
              return (
                <label
                  key={adult.id}
                  className={`flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 text-sm ${
                    linked
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                      : "border-[var(--border)]"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={linked}
                    onChange={(e) =>
                      setLink.mutate({ adultId: adult.id, scoutId: scout.id, linked: e.target.checked })
                    }
                    aria-label={`Link ${adult.name} to ${scout.name}`}
                    className="h-4 w-4 accent-[#4a6b57]"
                  />
                  {adult.name}
                </label>
              );
            })}
          </div>
          <p className="mt-4 text-sm font-medium">
            Emergency contacts, pickup list & not-allowed list
          </p>
          <p className="mt-0.5 text-sm text-[var(--dim)]">
            What {scout.name}'s family has on file. Families keep these up to date in
            their Settings; you can also add or fix entries here.
          </p>
          <div className="mt-2">
            <ScoutContactsEditor
              token={props.token}
              pin=""
              scoutId={scout.id}
              scoutName={scout.name}
              adminView
            />
          </div>
          <p className="mt-4 text-sm font-medium">Birthday</p>
          <ul className="divide-y divide-[var(--border)]">
            <BirthdayRow
              token={props.token}
              person={{
                personType: "scout",
                personId: scout.id,
                name: scout.name,
                detail: `Scout · ${scout.level}`,
                birthday: scout.birthday,
                showBirthday: scout.showBirthday,
              }}
            />
          </ul>
        </div>
      ) : null}
      {props.focusScoutId == null ? (
      <form
        className="mt-4 border-t border-[var(--border)] pt-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!newName.trim()) {
            setError("Give the new scout a name first.");
            return;
          }
          upsert.mutate({
            scoutId: null,
            name: newName.trim(),
            level: newLevel as (typeof LEVELS)[number],
            shirtSize: newShirt,
            bottomsSize: newBottoms.trim(),
            shoeSize: newShoe.trim(),
          });
        }}
      >
        <h3 className="text-base font-medium">Add a scout</h3>
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor="new-scout-name" className="block text-sm font-medium">
              Name
            </label>
            <input
              id="new-scout-name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              {...FIELDS.adminUpsertScout.name}
              className={`${inputCls} mt-1`}
            />
          </div>
          <div>
            <label htmlFor="new-scout-level" className="block text-sm font-medium">
              Level
            </label>
            <select
              id="new-scout-level"
              value={newLevel}
              onChange={(e) => setNewLevel(e.target.value)}
              className={`${inputCls} mt-1`}
            >
              {LEVELS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="new-scout-shirt" className="block text-sm font-medium">
              Shirt size
            </label>
            <select
              id="new-scout-shirt"
              value={newShirt}
              onChange={(e) => setNewShirt(e.target.value)}
              className={`${inputCls} mt-1`}
            >
              {SHIRT_SIZES.map((sz) => (
                <option key={sz} value={sz}>
                  {sz === "" ? "—" : sz}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="new-scout-bottoms" className="block text-sm font-medium">
              Bottoms size (optional)
            </label>
            <input
              id="new-scout-bottoms"
              value={newBottoms}
              onChange={(e) => setNewBottoms(e.target.value)}
              {...FIELDS.adminUpsertScout.bottomsSize}
              className={`${inputCls} mt-1`}
            />
          </div>
          <div>
            <label htmlFor="new-scout-shoe" className="block text-sm font-medium">
              Shoe size (optional)
            </label>
            <input
              id="new-scout-shoe"
              value={newShoe}
              onChange={(e) => setNewShoe(e.target.value)}
              {...FIELDS.adminUpsertScout.shoeSize}
              className={`${inputCls} mt-1`}
            />
          </div>
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={upsert.isPending}
          className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          Add scout
        </button>
      </form>
      ) : null}
    </Section>
  );
}

function familyCluster(
  data: AdminData,
  kind: "adult" | "scout",
  id: number,
): { adults: AdminData["adults"]; scouts: AdminData["scouts"] } {
  const scoutIds = new Set<number>();
  const adultIds = new Set<number>();
  if (kind === "adult") {
    adultIds.add(id);
    for (const l of data.links) if (l.adultId === id) scoutIds.add(l.scoutId);
  } else {
    scoutIds.add(id);
    for (const l of data.links) if (l.scoutId === id) adultIds.add(l.adultId);
  }
  for (const l of data.links) {
    if (scoutIds.has(l.scoutId)) adultIds.add(l.adultId);
    if (adultIds.has(l.adultId)) scoutIds.add(l.scoutId);
  }
  if (kind === "adult") adultIds.delete(id);
  else scoutIds.delete(id);
  return {
    adults: data.adults.filter((a) => adultIds.has(a.id)),
    scouts: data.scouts.filter((sc) => scoutIds.has(sc.id)),
  };
}

function AdminPersonFamily(props: {
  data: AdminData;
  kind: "adult" | "scout";
  id: number;
  onOpenPerson: (kind: "adult" | "scout", id: number) => void;
  onBack: () => void;
}) {
  const me =
    props.kind === "adult"
      ? props.data.adults.find((a) => a.id === props.id)
      : props.data.scouts.find((sc) => sc.id === props.id);
  const fam = familyCluster(props.data, props.kind, props.id);
  const chipCls =
    "rounded-full border border-[var(--border)] px-3 py-1.5 text-sm hover:bg-[var(--surface)]";
  return (
    <Section title={`Family of ${me?.name ?? "member"}`}>
      <p className="text-sm text-[var(--dim)]">
        Tap a family member to jump to their page. Everything under this card is this
        person's own settings.
      </p>
      <button
        type="button"
        onClick={props.onBack}
        className="text-sm text-[var(--accent)] underline"
      >
        ← Back to everyone
      </button>
      {fam.adults.length + fam.scouts.length === 0 ? (
        <p className="mt-2 text-sm text-[var(--dim)]">
          No family links yet — family links are set in a scout's settings (Family links), and
          the family shows up here once they're linked.
        </p>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          {fam.adults.map((a) => (
            <button
              key={`a${a.id}`}
              type="button"
              className={chipCls}
              onClick={() => props.onOpenPerson("adult", a.id)}
            >
              {a.name}
              {a.role ? ` · ${a.role}` : ""}
              {a.isAdmin ? " · Site admin" : ""}
            </button>
          ))}
          {fam.scouts.map((sc) => (
            <button
              key={`s${sc.id}`}
              type="button"
              className={chipCls}
              onClick={() => props.onOpenPerson("scout", sc.id)}
            >
              {sc.name} · {sc.level}
            </button>
          ))}
        </div>
      )}
    </Section>
  );
}

function AdminPeopleDirectory(props: {
  token: string;
  data: AdminData;
  onOpenPerson: (kind: "adult" | "scout", id: number) => void;
}) {
  return (
    <div className="space-y-4">
      <Section title="People">
        <p className="text-sm text-[var(--dim)]">
          Tap a name to open their page — their family and all of their settings live there.
          Nothing to edit on this list.
        </p>
        <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
          Adults
        </h3>
        <ul className="mt-1 divide-y divide-[var(--border)]">
          {props.data.adults.map((a) => (
            <li key={a.id}>
              <button
                type="button"
                onClick={() => props.onOpenPerson("adult", a.id)}
                className="flex w-full items-baseline justify-between gap-2 py-2 text-left"
              >
                <span className="font-medium">{a.name}</span>
                <span className="text-sm text-[var(--dim)]">
                  {[a.role, a.isAdmin ? "Site admin" : ""].filter(Boolean).join(" · ")}
                </span>
              </button>
            </li>
          ))}
        </ul>
        <h3 className="mt-4 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
          Scouts
        </h3>
        <ul className="mt-1 divide-y divide-[var(--border)]">
          {props.data.scouts.map((sc) => (
            <li key={sc.id}>
              <button
                type="button"
                onClick={() => props.onOpenPerson("scout", sc.id)}
                className="flex w-full items-baseline justify-between gap-2 py-2 text-left"
              >
                <span className="font-medium">{sc.name}</span>
                <span className="text-sm text-[var(--dim)]">{sc.level}</span>
              </button>
            </li>
          ))}
        </ul>
      </Section>
      <details className="rounded-lg border border-[var(--border)] px-4 py-3">
        <summary className="cursor-pointer font-medium">Add a new member or scout</summary>
        <div className="mt-3 space-y-6">
          <AdminAddAdultForm token={props.token} />
          <AdminAddScoutForm token={props.token} />
        </div>
      </details>
    </div>
  );
}

function AdminAddAdultForm(props: { token: string }) {
  const queryClient = useQueryClient();
  const positions = useQuery({
    queryKey: ["role-positions", props.token],
    queryFn: () => api.getRolePositions({ token: props.token }),
  });
  const [newName, setNewName] = useState("");
  const [newTempPin, setNewTempPin] = useState("1234");
  const [newPositions, setNewPositions] = useState<string[]>([]);
  const [error, setError] = useState("");
  const upsert = useMutation({
    mutationFn: async (args: {
      adultId: number | null;
      name: string;
      role: string;
      isAdmin: boolean;
      tempPin?: string;
    }) => await api.adminUpsertAdult({ token: props.token, ...args }),
    onSuccess: () => {
      setNewName("");
      setNewTempPin("1234");
      setNewPositions([]);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not save that adult."),
  });
  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!newName.trim()) {
          setError("Give the new adult a name first.");
          return;
        }
        upsert.mutate({
          adultId: null,
          name: newName.trim(),
          role: newPositions.join(", "),
          isAdmin: false,
          tempPin: newTempPin.trim() || "1234",
        });
      }}
    >
      <h3 className="text-base font-medium">Add a new member</h3>
      <p className="text-xs text-[var(--dim)]">
        New members get the same base access as every other adult — a regular login, not admin
        — and start with the temporary PIN below (1234 unless you change it), setting their own
        PIN at first login. Leave every position unticked and they join with base access only;
        tick positions only if they're already taking on those roles.
      </p>
      <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="dir-new-adult-name" className="block text-sm font-medium">
            Name
          </label>
          <input
            id="dir-new-adult-name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            {...FIELDS.adminUpsertAdult.name}
            className={`${inputCls} mt-1`}
          />
        </div>
        <div>
          <label htmlFor="dir-new-adult-temp-pin" className="block text-sm font-medium">
            Temporary PIN
          </label>
          <input
            id="dir-new-adult-temp-pin"
            value={newTempPin}
            onChange={(e) => setNewTempPin(e.target.value)}
            {...FIELDS.adminUpsertAdult.tempPin}
            className={`${inputCls} mt-1`}
          />
          <p className="mt-1 text-xs text-[var(--dim)]">
            They log in with this once, then set their own PIN.
          </p>
        </div>
        <div>
          <span className="block text-sm font-medium">Positions (optional)</span>
          <div className="mt-1 flex flex-col gap-1.5">
            {(positions.data?.positions ?? []).map((pos) => (
              <label key={pos.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={newPositions.includes(pos.name)}
                  onChange={(e) =>
                    setNewPositions((prev) =>
                      e.target.checked
                        ? [...prev, pos.name]
                        : prev.filter((n) => n !== pos.name),
                    )
                  }
                  className="h-4 w-4 accent-[#4a6b57]"
                />
                {pos.name}
                <span className="text-xs text-[var(--dim)]">
                  ({pos.assignees.length}/{pos.capacity} filled)
                  {pos.spotsLeft <= 0 ? " — full" : ""}
                </span>
              </label>
            ))}
          </div>
        </div>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={upsert.isPending}
        className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
      >
        Add member
      </button>
    </form>
  );
}

function AdminAddScoutForm(props: { token: string }) {
  const queryClient = useQueryClient();
  const [newName, setNewName] = useState("");
  const [newLevel, setNewLevel] = useState("Daisy");
  const [newShirt, setNewShirt] = useState("");
  const [newBottoms, setNewBottoms] = useState("");
  const [newShoe, setNewShoe] = useState("");
  const [error, setError] = useState("");
  const upsert = useMutation({
    mutationFn: async (args: {
      scoutId: number | null;
      name: string;
      level: (typeof LEVELS)[number];
      shirtSize: string;
      bottomsSize: string;
      shoeSize: string;
    }) => await api.adminUpsertScout({ token: props.token, ...args }),
    onSuccess: () => {
      setNewName("");
      setNewShirt("");
      setNewBottoms("");
      setNewShoe("");
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not save that scout."),
  });
  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!newName.trim()) {
          setError("Give the new scout a name first.");
          return;
        }
        upsert.mutate({
          scoutId: null,
          name: newName.trim(),
          level: newLevel as (typeof LEVELS)[number],
          shirtSize: newShirt,
          bottomsSize: newBottoms.trim(),
          shoeSize: newShoe.trim(),
        });
      }}
    >
      <h3 className="text-base font-medium">Add a scout</h3>
      <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <label htmlFor="dir-new-scout-name" className="block text-sm font-medium">
            Name
          </label>
          <input
            id="dir-new-scout-name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            {...FIELDS.adminUpsertScout.name}
            className={`${inputCls} mt-1`}
          />
        </div>
        <div>
          <label htmlFor="dir-new-scout-level" className="block text-sm font-medium">
            Level
          </label>
          <select
            id="dir-new-scout-level"
            value={newLevel}
            onChange={(e) => setNewLevel(e.target.value)}
            className={`${inputCls} mt-1`}
          >
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="dir-new-scout-shirt" className="block text-sm font-medium">
            Shirt size
          </label>
          <select
            id="dir-new-scout-shirt"
            value={newShirt}
            onChange={(e) => setNewShirt(e.target.value)}
            className={`${inputCls} mt-1`}
          >
            {SHIRT_SIZES.map((sz) => (
              <option key={sz} value={sz}>
                {sz === "" ? "—" : sz}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="dir-new-scout-bottoms" className="block text-sm font-medium">
            Bottoms size (optional)
          </label>
          <input
            id="dir-new-scout-bottoms"
            value={newBottoms}
            onChange={(e) => setNewBottoms(e.target.value)}
            {...FIELDS.adminUpsertScout.bottomsSize}
            className={`${inputCls} mt-1`}
          />
        </div>
        <div>
          <label htmlFor="dir-new-scout-shoe" className="block text-sm font-medium">
            Shoe size (optional)
          </label>
          <input
            id="dir-new-scout-shoe"
            value={newShoe}
            onChange={(e) => setNewShoe(e.target.value)}
            {...FIELDS.adminUpsertScout.shoeSize}
            className={`${inputCls} mt-1`}
          />
        </div>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={upsert.isPending}
        className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
      >
        Add scout
      </button>
    </form>
  );
}

function AdminAdults(props: {
  token: string;
  data: AdminData;
  focusAdultId?: number;
  onBack?: () => void;
  onOpenAdult?: (id: number) => void;
}) {
  const queryClient = useQueryClient();
  const positions = useQuery({
    queryKey: ["role-positions", props.token],
    queryFn: () => api.getRolePositions({ token: props.token }),
  });
  const [newName, setNewName] = useState("");
  const [newTempPin, setNewTempPin] = useState("1234");
  const [newPositions, setNewPositions] = useState<string[]>([]);
  const [error, setError] = useState("");
  const upsert = useMutation({
    mutationFn: async (args: { adultId: number | null; name: string; role: string; isAdmin: boolean; tempPin?: string }) =>
      await api.adminUpsertAdult({ token: props.token, ...args }),
    onSuccess: () => {
      setNewName("");
      setNewTempPin("1234");
      setNewPositions([]);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not save that adult."),
  });
  const setRoles = useMutation({
    mutationFn: async (args: { adultId: number; roleNames: string[]; keepCustomRoles: string[] }) =>
      await api.adminSetAdultRoles({ token: props.token, ...args }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Those roles couldn't be saved."),
  });
  const [resetFeedback, setResetFeedback] = useState<{
    id: number;
    status: "saving" | "saved" | "error";
    message?: string;
  } | null>(null);
  const resetPin = useMutation({
    mutationFn: async (args: { adultId: number; tempPin: string }) =>
      await api.adminResetPin({ token: props.token, ...args }),
    onMutate: (args) => setResetFeedback({ id: args.adultId, status: "saving" }),
    onSuccess: (_res, args) => {
      setResetFeedback({ id: args.adultId, status: "saved" });
      queryClient.invalidateQueries();
      setTimeout(
        () =>
          setResetFeedback((cur) =>
            cur && cur.id === args.adultId && cur.status === "saved" ? null : cur,
          ),
        4000,
      );
    },
    onError: (e, args) =>
      setResetFeedback({
        id: args.adultId,
        status: "error",
        message: e instanceof Error ? e.message : "That reset couldn't be saved.",
      }),
  });
  const [tempCodes, setTempCodes] = useState<Record<number, string>>({});
  const issueTempCode = useMutation({
    mutationFn: async (adultId: number) => {
      const res = await api.adminIssueTempCodeword({ token: props.token, adultId });
      return { ...res, adultId };
    },
    onSuccess: (res) => {
      setTempCodes((m) => ({ ...m, [res.adultId]: res.tempCodeword }));
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "That temporary codeword couldn't be issued."),
  });
  const setInactive = useMutation({
    mutationFn: async (args: { adultId: number; inactive: boolean }) =>
      await api.adminSetAdultInactive({
        token: props.token,
        adultId: args.adultId,
        inactive: args.inactive,
        date: args.inactive ? todayLocalDate() : "",
      }),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "That change couldn't be saved."),
  });
  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <Section title="Adults — logins & roles">
      {props.onBack ? (
        <button
          type="button"
          onClick={props.onBack}
          className="text-sm text-[var(--accent)] underline"
        >
          ← Back
        </button>
      ) : null}
      <p className="py-1 text-sm text-[var(--dim)]">
        Edit a name and it saves as you finish the field. Roles are assigned by ticking positions from the troop list under each member — they can't be typed in. “Reset PIN” sets the temporary
        PIN to whatever is in the box beside the button — you choose the temporary PIN (it starts
        filled in as 1234); the adult picks a new one at their next login. “Issue temporary
        codeword” replaces the member's login codeword with a temporary one and shows it to
        you here, so you can give it to them personally — the site sends nothing. It's the
        way back in when their codeword locked after too many wrong tries, or they never set
        one; it stays their codeword until they set their own again in Settings. The allergies, dietary
        restrictions, accommodations, and work/extracurricular schedules each adult entered on
        their profile show under their name here, so you can schedule around them. “Mark
        inactive” limits a member who has left to a read-only view of their own scout's past
        items — only things dated before the day you mark them, and nothing troop-wide or
        about other families; “Reactivate” restores their full access.
      </p>
      <ul className="divide-y divide-[var(--border)]">
        {(props.focusAdultId != null
          ? props.data.adults.filter((x) => x.id === props.focusAdultId)
          : props.data.adults
        ).map((a) => (
          <AdultRow
            key={a.id}
            token={props.token}
            adult={a}
            onSave={(name, role, isAdmin) =>
              upsert.mutate({ adultId: a.id, name, role, isAdmin })
            }
            onResetPin={(tempPin) => resetPin.mutate({ adultId: a.id, tempPin })}
            resetFeedback={resetFeedback && resetFeedback.id === a.id ? resetFeedback : undefined}
            onOpenAlone={
              props.onOpenAdult ? () => props.onOpenAdult!(a.id) : undefined
            }
            onIssueTempCode={() => issueTempCode.mutate(a.id)}
            tempCode={tempCodes[a.id]}
            onSetInactive={(inactive) => setInactive.mutate({ adultId: a.id, inactive })}
            positions={positions.data?.positions ?? []}
            onSetRoles={(roleNames, keepCustomRoles) =>
              setRoles.mutate({ adultId: a.id, roleNames, keepCustomRoles })
            }
          />
        ))}
      </ul>
      {props.focusAdultId == null ? (
      <form
        className="mt-3 border-t border-[var(--border)] pt-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!newName.trim()) {
            setError("Give the new adult a name first.");
            return;
          }
          upsert.mutate({ adultId: null, name: newName.trim(), role: newPositions.join(", "), isAdmin: false, tempPin: newTempPin.trim() || "1234" });
        }}
      >
        <h3 className="text-base font-medium">Add a new member</h3>
        <p className="text-xs text-[var(--dim)]">
          New members get the same base access as every other adult — a regular login, not
          admin — and start with the temporary PIN below (1234 unless you change it),
          setting their own PIN at first login. Leave every position unticked and they join with base access only; tick
          positions only if they're already taking on those roles.
        </p>
        <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="new-adult-name" className="block text-sm font-medium">
              Name
            </label>
            <input
              id="new-adult-name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              {...FIELDS.adminUpsertAdult.name}
              className={`${inputCls} mt-1`}
            />
          </div>
          <div>
            <label htmlFor="new-adult-temp-pin" className="block text-sm font-medium">
              Temporary PIN
            </label>
            <input
              id="new-adult-temp-pin"
              value={newTempPin}
              onChange={(e) => setNewTempPin(e.target.value)}
              {...FIELDS.adminUpsertAdult.tempPin}
              className={`${inputCls} mt-1`}
            />
            <p className="mt-1 text-xs text-[var(--dim)]">
              They log in with this once, then set their own PIN.
            </p>
          </div>
          <div>
            <span className="block text-sm font-medium">Positions (optional)</span>
            <div className="mt-1 flex flex-col gap-1.5">
              {(positions.data?.positions ?? []).map((p) => (
                <label key={p.id} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={newPositions.includes(p.name)}
                    onChange={(e) =>
                      setNewPositions((prev) =>
                        e.target.checked ? [...prev, p.name] : prev.filter((n) => n !== p.name),
                      )
                    }
                    className="h-4 w-4 accent-[#4a6b57]"
                  />
                  {p.name}
                  <span className="text-xs text-[var(--dim)]">
                    ({p.assignees.length}/{p.capacity} filled)
                    {p.spotsLeft <= 0 ? " — full" : ""}
                  </span>
                </label>
              ))}
            </div>
          </div>
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={upsert.isPending}
          className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          Add member
        </button>
      </form>
      ) : null}
    </Section>
  );
}

function AdultRow(props: {
  token: string;
  adult: AdminData["adults"][number];
  onSave: (name: string, role: string, isAdmin: boolean) => void;
  onResetPin: (tempPin: string) => void;
  resetFeedback?: { status: "saving" | "saved" | "error"; message?: string };
  onOpenAlone?: () => void;
  onIssueTempCode: () => void;
  tempCode?: string;
  onSetInactive: (inactive: boolean) => void;
  positions: RolePositions["positions"];
  onSetRoles: (roleNames: string[], keepCustomRoles: string[]) => void;
}) {
  const a = props.adult;
  const [name, setName] = useState(a.name);
  const [tempPin, setTempPin] = useState("1234");
  const rolePartsList = a.role
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const heldLowers = new Set(rolePartsList.map((p) => p.toLowerCase()));
  const positionLowers = new Set(props.positions.map((p) => p.name.toLowerCase()));
  const customParts = rolePartsList.filter((p) => !positionLowers.has(p.toLowerCase()));
  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <li className="py-3">
      {props.onOpenAlone ? (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={props.onOpenAlone}
            className="text-xs text-[var(--accent)] underline"
          >
            Open alone →
          </button>
        </div>
      ) : null}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div>
          <label htmlFor={`adult-name-${a.id}`} className="block text-xs font-medium text-[var(--dim)]">
            Name
          </label>
          <input
            id={`adult-name-${a.id}`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => {
              if (name.trim() && name !== a.name) props.onSave(name.trim(), a.role, a.isAdmin);
            }}
            {...FIELDS.adminUpsertAdult.name}
            className={inputCls}
          />
        </div>
      </div>
      <div className="mt-2">
        <span className="block text-xs font-medium text-[var(--dim)]">
          Roles — assigned from the troop positions
        </span>
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1.5">
          {props.positions.map((p) => {
            const held = heldLowers.has(p.name.toLowerCase());
            return (
              <label key={p.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={held}
                  onChange={(e) => {
                    const next = props.positions
                      .filter((x) =>
                        x.id === p.id ? e.target.checked : heldLowers.has(x.name.toLowerCase()),
                      )
                      .map((x) => x.name);
                    props.onSetRoles(next, customParts);
                  }}
                  aria-label={`Assign ${a.name} the ${p.name} role`}
                  className="h-4 w-4 accent-[#4a6b57]"
                />
                {p.name}
                <span className="text-xs text-[var(--dim)]">
                  ({p.assignees.length}/{p.capacity} filled)
                </span>
              </label>
            );
          })}
        </div>
        {customParts.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {customParts.map((part) => (
              <span
                key={part}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-xs font-medium"
              >
                {part}
                <button
                  type="button"
                  aria-label={`Remove the ${part} role from ${a.name}`}
                  onClick={() =>
                    props.onSetRoles(
                      props.positions
                        .filter((x) => heldLowers.has(x.name.toLowerCase()))
                        .map((x) => x.name),
                      customParts.filter((c) => c !== part),
                    )
                  }
                  className="font-bold leading-none"
                >
                  ×
                </button>
              </span>
            ))}
            <span className="text-xs text-[var(--dim)]">
              Typed-in roles from before — keep them or remove them here; new roles come from
              the positions list.
            </span>
          </div>
        ) : null}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={a.isAdmin}
            onChange={(e) => props.onSave(a.name, a.role, e.target.checked)}
            aria-label={`Make ${a.name} a site admin`}
            className="h-4 w-4 accent-[#4a6b57]"
          />
          Site admin
        </label>
        <span className="flex items-center gap-1.5">
          <input
            value={tempPin}
            onChange={(e) => setTempPin(e.target.value)}
            {...FIELDS.adminResetPin.tempPin}
            aria-label={`Temporary PIN for ${a.name}`}
            className="w-24 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
          />
          <button
            type="button"
            onClick={() => props.onResetPin(tempPin.trim() || "1234")}
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
          >
            Reset PIN
          </button>
        </span>
        {props.resetFeedback ? (
          props.resetFeedback.status === "saving" ? (
            <span className="text-xs text-[var(--dim)]">Saving…</span>
          ) : props.resetFeedback.status === "saved" ? (
            <span className="text-xs font-medium text-[var(--accent)]">
              ✓ Temporary PIN saved
            </span>
          ) : (
            <span role="alert" className="text-xs text-[var(--danger)]">
              {props.resetFeedback.message ?? "That reset couldn't be saved."}
            </span>
          )
        ) : null}
        <button
          type="button"
          onClick={props.onIssueTempCode}
          className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
        >
          Issue temporary codeword
        </button>
        {a.loginLockedOut ? (
          <span className="rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-xs font-medium">
            Codeword locked out — issue a temporary codeword
          </span>
        ) : null}
        {a.mustChangePin ? (
          <span className="text-xs text-[var(--dim)]">Still on temporary PIN</span>
        ) : null}
        {a.inactiveDate ? (
          <>
            <span className="rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-xs font-medium">
              Inactive since {formatDate(a.inactiveDate)}
            </span>
            <button
              type="button"
              onClick={() => props.onSetInactive(false)}
              className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
            >
              Reactivate
            </button>
          </>
        ) : a.isAdmin ? null : (
          <button
            type="button"
            onClick={() => props.onSetInactive(true)}
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
          >
            Mark inactive
          </button>
        )}
      </div>
      {props.tempCode ? (
        <p className="mt-2 rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-sm">
          Temporary codeword for {a.name}:{" "}
          <span className="font-mono font-medium">{props.tempCode}</span> — give it to them
          personally (the site sent nothing). It's now their codeword until they set their
          own in Settings; codewords are case-sensitive, and this one is all lowercase.
        </p>
      ) : null}
      <p className="mt-1.5 text-xs text-[var(--dim)]">
        Receipts: {receiptLabel(a.receiptPreference)} · Round-up:{" "}
        {roundUpLabel(a.roundUpMode, a.roundUpAmountCents)} · Photos:{" "}
        {a.photoOptIn ? "Opted in" : "Not opted in"} · Codeword:{" "}
        {a.hasCodeword ? "Set" : "Not set"}
      </p>
      <ProfileDetailsList
        values={{
          allergies: a.allergies,
          dietaryRestrictions: a.dietaryRestrictions,
          accommodations: a.accommodations,
          workSchedule: a.workSchedule,
          extracurricularSchedule: a.extracurricularSchedule,
        }}
        naFields={a.naFields}
      />
      <p className="mt-1.5 text-xs text-[var(--dim)]">
        Contact: {a.email || "no email yet"} · {a.phone || "no phone yet"} ·{" "}
        {a.address || "no address yet"} · Shared with:{" "}
        {a.contactSharing === "troop" ? "the whole troop" : "admin only"}
      </p>
      <p className="mt-1.5 text-xs text-[var(--dim)]">
        Background check on file with GS corporate:{" "}
        {a.backgroundCheck === "yes" ? "Yes" : a.backgroundCheck === "no" ? "No" : "Not indicated"}{" "}
        · Driving record on file:{" "}
        {a.drivingRecord === "yes" ? "Yes" : a.drivingRecord === "no" ? "No" : "Not indicated"}
      </p>
      {a.shirtSize || a.bottomsSize || a.shoeSize ? (
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          Sizes: shirt {a.shirtSize || "—"} · bottoms {a.bottomsSize || "—"} · shoe{" "}
          {a.shoeSize || "—"}
        </p>
      ) : null}
      {a.religiousAffiliation || a.holidayObservances.length > 0 ? (
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          {a.religiousAffiliation ? `Religious affiliation: ${a.religiousAffiliation}` : null}
          {a.religiousAffiliation && a.holidayObservances.length > 0 ? " · " : null}
          {a.holidayObservances.length > 0
            ? `Holidays — observes: ${
                a.holidayObservances
                  .filter((o) => o.observes)
                  .map((o) => o.holidayName)
                  .join(", ") || "none marked"
              }; does not observe: ${
                a.holidayObservances
                  .filter((o) => !o.observes)
                  .map((o) => o.holidayName)
                  .join(", ") || "none marked"
              }`
            : null}
        </p>
      ) : null}
    </li>
  );
}

// Admin-only view of members' recorded PINs and login codewords. The list
// is never loaded automatically: opening it calls adminGetCredentials,
// which writes an access-log entry for every record shown (which admin,
// whose record, when). The log below is the review of those entries.
function AdminCredentials(props: { token: string }) {
  const [credentials, setCredentials] = useState<
    ApiResponse<typeof api, "adminGetCredentials">["credentials"] | null
  >(null);
  const [log, setLog] = useState<
    ApiResponse<typeof api, "adminGetCredentialAccessLog">["entries"] | null
  >(null);
  const [error, setError] = useState("");
  const viewCredentials = useMutation({
    mutationFn: async () => await api.adminGetCredentials({ token: props.token }),
    onSuccess: (res) => {
      setCredentials(res.credentials);
      setError("");
      // The log just gained entries — clear any loaded copy so it re-reads.
      setLog(null);
    },
    onError: (e) => setError(e instanceof Error ? e.message : "The records couldn't be loaded."),
  });
  const viewLog = useMutation({
    mutationFn: async () => await api.adminGetCredentialAccessLog({ token: props.token }),
    onSuccess: (res) => {
      setLog(res.entries);
      setError("");
    },
    onError: (e) => setError(e instanceof Error ? e.message : "The access log couldn't be loaded."),
  });
  return (
    <Section title="PINs & codewords — admin only">
      <p className="py-1 text-sm text-[var(--dim)]">
        For helping a member who is locked out: their current PIN and the codeword they set, if
        any. These records are never shown anywhere else, and{" "}
        <span className="font-medium">every time this list is opened, the site writes it to the
        access log</span>{" "}
        — which admin looked, whose record, and when — so access to them can be reviewed.
      </p>
      {credentials === null ? (
        <button
          type="button"
          disabled={viewCredentials.isPending}
          onClick={() => viewCredentials.mutate()}
          className="mt-2 rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
        >
          {viewCredentials.isPending ? "Loading…" : "View PINs & codewords (logged)"}
        </button>
      ) : (
        <>
          <ul className="mt-2 divide-y divide-[var(--border)]">
            {credentials.map((c) => (
              <li key={c.adultId} className="py-2 text-sm">
                <span className="font-medium">{c.name}</span>{" "}
                <span className="text-[var(--dim)]">
                  · PIN:{" "}
                  {c.pinRecorded ? (
                    <span className="font-mono">{c.pin}</span>
                  ) : (
                    "not recorded yet (set before PIN records were kept — reset their PIN to record it)"
                  )}
                  {c.mustChangePin ? " (temporary — must change at next login)" : ""} · Codeword:{" "}
                  {c.hasCodeword ? <span className="font-mono">{c.codeword}</span> : "not set"}
                </span>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => setCredentials(null)}
            className="mt-2 text-sm text-[var(--accent)] underline"
          >
            Hide records
          </button>
        </>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      ) : null}
      <div className="mt-4 border-t border-[var(--border)] pt-3">
        <h3 className="text-base font-medium">Credential access log</h3>
        <p className="py-1 text-xs text-[var(--dim)]">
          Every admin view of the records above, newest first. Reading this log isn't logged.
        </p>
        {log === null ? (
          <button
            type="button"
            disabled={viewLog.isPending}
            onClick={() => viewLog.mutate()}
            className="mt-1 rounded-lg border border-[var(--border)] px-4 py-2 text-sm disabled:opacity-60"
          >
            {viewLog.isPending ? "Loading…" : "View access log"}
          </button>
        ) : log.length === 0 ? (
          <p className="py-1 text-sm text-[var(--dim)]">No credential views recorded yet.</p>
        ) : (
          <ul className="mt-1 space-y-1 text-sm">
            {log.map((e) => (
              <li key={e.id}>
                {e.adminName} viewed {e.targetName}'s record —{" "}
                {new Date(e.accessedAt).toLocaleString(undefined, {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                })}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

// Admin permission slips: assign a slip for an activity (optionally tied
// to a calendar event) to chosen scouts, and track who has completed
// theirs. Families see and complete their slips on their home pages.
function AdminPermissionSlips(props: { token: string; data: AdminData }) {
  const queryClient = useQueryClient();
  const slips = useQuery({
    queryKey: ["admin-permission-slips", props.token],
    queryFn: () => api.adminGetPermissionSlips({ token: props.token }),
  });
  const calendar = useQuery({
    queryKey: ["calendar", props.token],
    queryFn: () => api.getCalendar({ token: props.token }),
  });
  const [title, setTitle] = useState("");
  const [details, setDetails] = useState("");
  const [eventId, setEventId] = useState<number | null>(null);
  const [chosen, setChosen] = useState<Set<number>>(new Set());
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const create = useMutation({
    mutationFn: async () =>
      await api.adminCreatePermissionSlips({
        token: props.token,
        calendarItemId: eventId,
        title: title.trim(),
        details: details.trim(),
        scoutIds: [...chosen],
      }),
    onSuccess: (res) => {
      setNotice(`Assigned to ${res.created} scout${res.created === 1 ? "" : "s"} ✓`);
      setError("");
      setTitle("");
      setDetails("");
      setEventId(null);
      setChosen(new Set());
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Those slips couldn't be assigned."),
  });
  const del = useMutation({
    mutationFn: async (slipId: number) =>
      await api.adminDeletePermissionSlip({ token: props.token, slipId }),
    onSuccess: () => queryClient.invalidateQueries(),
    onError: (e) => setError(e instanceof Error ? e.message : "That slip couldn't be removed."),
  });
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  const events = calendar.data?.sharedItems ?? [];
  const list = slips.data?.slips ?? [];
  return (
    <Section title="Permission slips">
      <p className="py-1 text-sm text-[var(--dim)]">
        Assign a permission slip for an activity to the scouts who need it — tie it to a
        calendar event or leave it as its own activity. Each scout's family sees it on their
        home page and marks it completed there; you see the status below.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError("");
          setNotice("");
          if (!title.trim()) {
            setError("Give the slip a title first (e.g. “Field trip permission slip”).");
            return;
          }
          if (chosen.size === 0) {
            setError("Pick at least one scout to assign it to.");
            return;
          }
          create.mutate();
        }}
        className="mt-2 rounded-xl bg-[var(--surface-alt)] p-3"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="slip-title" className="block text-sm font-medium">
              Slip title
            </label>
            <input
              id="slip-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              {...FIELDS.adminCreatePermissionSlips.title}
              className={inputCls}
              placeholder="e.g. Zoo trip permission slip"
            />
          </div>
          <div>
            <label htmlFor="slip-event" className="block text-sm font-medium">
              Activity / event (optional)
            </label>
            <select
              id="slip-event"
              value={eventId ?? ""}
              onChange={(e) => setEventId(e.target.value ? Number(e.target.value) : null)}
              className={inputCls}
            >
              <option value="">Not tied to a calendar event</option>
              {events.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.title}
                  {ev.eventDate ? ` — ${formatDate(ev.eventDate)}` : ""}
                </option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="slip-details" className="block text-sm font-medium">
              Details for families (optional)
            </label>
            <input
              id="slip-details"
              value={details}
              onChange={(e) => setDetails(e.target.value)}
              {...FIELDS.adminCreatePermissionSlips.details}
              className={inputCls}
              placeholder="e.g. Please sign and return by Friday"
            />
          </div>
        </div>
        <fieldset className="mt-3">
          <legend className="text-sm font-medium">Assign to</legend>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1.5">
            {props.data.scouts.map((s) => (
              <label key={s.id} className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={chosen.has(s.id)}
                  onChange={(e) => {
                    setChosen((prev) => {
                      const next = new Set(prev);
                      if (e.target.checked) next.add(s.id);
                      else next.delete(s.id);
                      return next;
                    });
                  }}
                  aria-label={`Assign slip to ${s.name}`}
                  className="h-4 w-4 accent-[#4a6b57]"
                />
                {s.name} ({s.level})
              </label>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setChosen(new Set(props.data.scouts.map((s) => s.id)))}
            className="mt-1.5 text-sm text-[var(--accent)] underline"
          >
            Select all scouts
          </button>
        </fieldset>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={create.isPending}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-white disabled:opacity-60"
          >
            {create.isPending ? "Assigning…" : "Assign slips"}
          </button>
          {notice ? <span className="text-sm text-[var(--dim)]">{notice}</span> : null}
        </div>
      </form>
      {list.length > 0 ? (
        <ul className="mt-3 divide-y divide-[var(--border)]">
          {list.map((s) => (
            <li key={s.id} className="flex flex-wrap items-start gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">
                  {s.title}{" "}
                  <span className={`ml-1 rounded-full px-2 py-0.5 text-xs font-medium ${s.status === "completed" ? "bg-[var(--accent-soft)]" : "bg-[var(--surface-alt)]"}`}>
                    {s.status === "completed" ? "Completed" : "Waiting"}
                  </span>
                </p>
                <p className="text-sm text-[var(--dim)]">
                  {s.scoutName}
                  {s.eventTitle ? ` · ${s.eventTitle}${s.eventDate ? ` (${formatDate(s.eventDate)})` : ""}` : ""}
                  {s.status === "completed" && s.completedByName
                    ? ` · completed by ${s.completedByName}`
                    : ""}
                </p>
                {s.details ? <p className="text-sm text-[var(--dim)]">{s.details}</p> : null}
              </div>
              <button
                type="button"
                disabled={del.isPending}
                onClick={() => del.mutate(s.id)}
                aria-label={`Remove permission slip ${s.title} for ${s.scoutName}`}
                className="rounded-lg px-2 py-1 text-sm text-[var(--danger)]"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="py-2 text-sm text-[var(--dim)]">No permission slips assigned yet.</p>
      )}
    </Section>
  );
}

function ScoutRow(props: {
  scout: AdminData["scouts"][number];
  onSave: (
    name: string,
    level: (typeof LEVELS)[number],
    shirtSize: string,
    bottomsSize: string,
    shoeSize: string,
  ) => void;
}) {
  const s = props.scout;
  const [name, setName] = useState(s.name);
  const [bottoms, setBottoms] = useState(s.bottomsSize);
  const [shoe, setShoe] = useState(s.shoeSize);
  const inputCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2";
  return (
    <li className="py-3">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div>
          <label htmlFor={`scout-name-${s.id}`} className="block text-xs font-medium text-[var(--dim)]">
            Name
          </label>
          <input
            id={`scout-name-${s.id}`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => {
              if (name.trim() && name !== s.name) props.onSave(name.trim(), s.level as (typeof LEVELS)[number], s.shirtSize, bottoms, shoe);
            }}
            {...FIELDS.adminUpsertScout.name}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor={`scout-level-${s.id}`} className="block text-xs font-medium text-[var(--dim)]">
            Level
          </label>
          <select
            id={`scout-level-${s.id}`}
            value={s.level}
            onChange={(e) =>
              props.onSave(s.name, e.target.value as (typeof LEVELS)[number], s.shirtSize, bottoms, shoe)
            }
            className={inputCls}
          >
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={`scout-shirt-${s.id}`} className="block text-xs font-medium text-[var(--dim)]">
            Shirt size
          </label>
          <select
            id={`scout-shirt-${s.id}`}
            value={s.shirtSize}
            onChange={(e) => props.onSave(s.name, s.level as (typeof LEVELS)[number], e.target.value, bottoms, shoe)}
            className={inputCls}
          >
            {SHIRT_SIZES.map((sz) => (
              <option key={sz} value={sz}>
                {sz === "" ? "—" : sz}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={`scout-bottoms-${s.id}`} className="block text-xs font-medium text-[var(--dim)]">
            Bottoms size
          </label>
          <input
            id={`scout-bottoms-${s.id}`}
            value={bottoms}
            onChange={(e) => setBottoms(e.target.value)}
            onBlur={() => {
              if (bottoms !== s.bottomsSize) props.onSave(s.name, s.level as (typeof LEVELS)[number], s.shirtSize, bottoms, shoe);
            }}
            {...FIELDS.adminUpsertScout.bottomsSize}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor={`scout-shoe-${s.id}`} className="block text-xs font-medium text-[var(--dim)]">
            Shoe size
          </label>
          <input
            id={`scout-shoe-${s.id}`}
            value={shoe}
            onChange={(e) => setShoe(e.target.value)}
            onBlur={() => {
              if (shoe !== s.shoeSize) props.onSave(s.name, s.level as (typeof LEVELS)[number], s.shirtSize, bottoms, shoe);
            }}
            {...FIELDS.adminUpsertScout.shoeSize}
            className={inputCls}
          />
        </div>
      </div>
      {(() => {
        const ess = essentialsForLevel(s.level);
        return (
          <p className="mt-1.5 text-xs text-[var(--dim)]">
            {ess ? (
              <>
                Her family sees: <EssentialsLink name={ess.name} url={ess.url} />
              </>
            ) : (
              <>No Essentials PDF on file for the {s.level} level yet.</>
            )}
          </p>
        );
      })()}
      <ProfileDetailsList
        values={{
          allergies: s.allergies,
          dietaryRestrictions: s.dietaryRestrictions,
          accommodations: s.accommodations,
          extracurricularSchedule: s.extracurricularSchedule,
        }}
        naFields={s.naFields}
      />
    </li>
  );
}

function AdminBirthdays(props: { token: string; data: AdminData }) {
  const people = [
    ...props.data.adults.map((a) => ({
      key: `adult-${a.id}`,
      personType: "adult" as const,
      personId: a.id,
      name: a.name,
      detail: a.role ? `Adult · ${a.role}` : "Adult",
      birthday: a.birthday,
      showBirthday: a.showBirthday,
    })),
  ].sort((x, y) => {
    const d = birthdaySortKey(x.birthday) - birthdaySortKey(y.birthday);
    return d !== 0 ? d : x.name.localeCompare(y.name);
  });
  return (
    <Section title="Birthday calendar — adults (admin)">
      <p className="py-1 text-sm text-[var(--dim)]">
        As admin you see every adult birthday here, even ones a family keeps off the shared
        troop calendar. Each family controls their own “show on troop calendar” choice from
        their login; the badge shows their current choice. The year is optional — add it
        when you know it. Blank means not recorded yet. Scouts' birthdays are edited in
        Scout settings above, one scout at a time.
      </p>
      <ul className="divide-y divide-[var(--border)]">
        {people.map((p) => (
          <BirthdayRow key={p.key} token={props.token} person={p} />
        ))}
      </ul>
    </Section>
  );
}

function BirthdayRow(props: {
  token: string;
  person: {
    personType: "scout" | "adult";
    personId: number;
    name: string;
    detail: string;
    birthday: string;
    showBirthday: boolean;
  };
}) {
  const queryClient = useQueryClient();
  const parsed = parseBirthday(props.person.birthday);
  const [month, setMonth] = useState(parsed ? String(parsed.month) : "");
  const [day, setDay] = useState(parsed ? String(parsed.day) : "");
  const [year, setYear] = useState(parsed?.year ? String(parsed.year) : "");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  const save = useMutation({
    mutationFn: async (birthday: string) =>
      await api.adminSetBirthday({
        token: props.token,
        personType: props.person.personType,
        personId: props.person.personId,
        birthday,
      }),
    onSuccess: () => {
      setSaved(true);
      setError("");
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not save that birthday."),
  });

  const setVis = useMutation({
    mutationFn: async (show: boolean) =>
      await api.setBirthdayVisibility({
        token: props.token,
        personType: props.person.personType,
        personId: props.person.personId,
        show,
      }),
    onSuccess: () => queryClient.invalidateQueries(),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    if (!month || !day) {
      setError("Pick a month and a day, or use Clear to remove the birthday.");
      return;
    }
    const mm = month.padStart(2, "0");
    const dd = day.padStart(2, "0");
    const y = year.trim();
    if (y && !/^\d{4}$/.test(y)) {
      setError("Year should be four digits, or leave it blank.");
      return;
    }
    save.mutate(y ? `${y}-${mm}-${dd}` : `${mm}-${dd}`);
  };

  const selectCls =
    "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2";
  const p = props.person;
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-base font-medium">{p.name}</p>
        <p className="text-sm text-[var(--dim)]">
          {p.birthday ? formatBirthday(p.birthday) : "Not recorded"}
        </p>
      </div>
      <p className="text-xs text-[var(--dim)]">{p.detail}</p>
      <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={p.showBirthday}
          disabled={!p.birthday || setVis.isPending}
          onChange={(e) => setVis.mutate(e.target.checked)}
          aria-label={`Show ${p.name}'s birthday on the troop calendar (admin)`}
          className="h-4 w-4 accent-[#4a6b57]"
        />
        {p.showBirthday ? "Shown on troop calendar" : "Hidden from troop calendar (family's choice)"}
      </label>
      <form onSubmit={submit} className="mt-2">
        <div className="grid grid-cols-3 gap-2">
          <div>
            <label htmlFor={`bday-month-${p.personType}-${p.personId}`} className="block text-xs font-medium text-[var(--dim)]">
              Month
            </label>
            <select
              id={`bday-month-${p.personType}-${p.personId}`}
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              className={selectCls}
            >
              <option value="">—</option>
              {MONTH_NAMES.map((m, i) => (
                <option key={m} value={String(i + 1)}>
                  {m}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={`bday-day-${p.personType}-${p.personId}`} className="block text-xs font-medium text-[var(--dim)]">
              Day
            </label>
            <select
              id={`bday-day-${p.personType}-${p.personId}`}
              value={day}
              onChange={(e) => setDay(e.target.value)}
              className={selectCls}
            >
              <option value="">—</option>
              {Array.from({ length: 31 }, (_, i) => String(i + 1)).map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={`bday-year-${p.personType}-${p.personId}`} className="block text-xs font-medium text-[var(--dim)]">
              Year (optional)
            </label>
            <input
              id={`bday-year-${p.personType}-${p.personId}`}
              value={year}
              onChange={(e) => setYear(e.target.value)}
              inputMode="numeric"
              placeholder="—"
              className={selectCls}
            />
          </div>
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : null}
        <div className="mt-2 flex items-center gap-2">
          <button
            type="submit"
            disabled={save.isPending}
            className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
          >
            Save birthday
          </button>
          {p.birthday ? (
            <button
              type="button"
              disabled={save.isPending}
              onClick={() => {
                setMonth("");
                setDay("");
                setYear("");
                setSaved(false);
                save.mutate("");
              }}
              className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
            >
              Clear
            </button>
          ) : null}
          {saved ? <span className="text-sm text-[var(--dim)]">Saved.</span> : null}
        </div>
      </form>
    </li>
  );
}
