import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const adults = sqliteTable("adults", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  role: text("role").notNull().default(""),
  // Birthday as "MM-DD" or "YYYY-MM-DD" when the year is known; "" when not recorded.
  birthday: text("birthday").notNull().default(""),
  // Whether this adult's birthday may appear on the troop birthday calendar
  // visible to other families. 1 = show, 0 = keep private. The adult controls
  // their own flag; admins can see all birthdays regardless.
  showBirthday: integer("show_birthday").notNull().default(1),
  // Troop-reserve round-up choice for this adult's troop orders:
  // "none" (no round-up), "per_item" (each item's cost rounded up to the
  // next $5), "per_order" (the order total rounded up to the next $5), or
  // "fixed" (add roundUpAmountCents to the order). The extra goes to the
  // troop's financial reserve.
  roundUpMode: text("round_up_mode", {
    enum: ["none", "per_item", "per_order", "fixed"],
  })
    .notNull()
    .default("none"),
  // The set amount (cents) added when roundUpMode is "fixed".
  roundUpAmountCents: integer("round_up_amount_cents").notNull().default(0),
  // Where this adult's additional funds (their round-up / extra amount)
  // are designated to go: a specific scout's id, or null for the general
  // troop reserves. Shown in the admin reserve breakdown and reports as
  // funds designated per scout vs. general troop reserves.
  roundUpScoutId: integer("round_up_scout_id").references(() => scouts.id),
  // Which receipts this adult wants: "items" (receipts for their ordered
  // items), "donations" (receipts for direct donations, including round-up
  // contributions), "both", or "none". "" = hasn't chosen yet (asked during
  // profile setup). Shown to the admin so she knows what paperwork to send.
  receiptPreference: text("receipt_preference", {
    enum: ["", "items", "donations", "both", "none"],
  })
    .notNull()
    .default(""),
  // Clothing sizes the adult keeps on their own profile (Settings → Me),
  // mirroring the scouts' sizes, so adult apparel orders can auto-fill
  // from them. Free text; "" when not recorded.
  shirtSize: text("shirt_size").notNull().default(""),
  bottomsSize: text("bottoms_size").notNull().default(""),
  shoeSize: text("shoe_size").notNull().default(""),
  // Self-reported profile details the adult fills in on their own profile so
  // the admin can plan around them: allergies, dietary restrictions, and
  // accommodation requests, plus work and extracurricular schedules /
  // availability notes. Free text; "" when not provided.
  allergies: text("allergies").notNull().default(""),
  dietaryRestrictions: text("dietary_restrictions").notNull().default(""),
  accommodations: text("accommodations").notNull().default(""),
  workSchedule: text("work_schedule").notNull().default(""),
  extracurricularSchedule: text("extracurricular_schedule").notNull().default(""),
  // Photo opt-in: 1 = this adult has opted in to photos of themself and
  // their linked scout(s) being used within the troop website and the troop
  // group chat. 0 = not opted in (the default until the adult chooses).
  photoOptIn: integer("photo_opt_in").notNull().default(0),
  // Contact details every adult is asked to provide at profile setup.
  // contactSharing decides who sees them: "troop" = shown to the whole
  // troop on the roster, "admin" = only the admin sees them. The admin
  // always sees everyone's email and phone regardless. "" = not provided.
  email: text("email").notNull().default(""),
  phone: text("phone").notNull().default(""),
  // Mailing address — a required setup field, covered by the same
  // contactSharing choice as email/phone.
  address: text("address").notNull().default(""),
  contactSharing: text("contact_sharing", { enum: ["admin", "troop"] })
    .notNull()
    .default("admin"),
  // Profile-setup bookkeeping. Every setup item is required: it counts as
  // answered when it has a real value, or — for fields that may not apply
  // (allergies, dietary restrictions, accommodations, schedules) — when the
  // adult explicitly ticks "N/A" for it. profileNa is a comma-separated
  // list of those N/A field keys ("allergies", "dietaryRestrictions",
  // "accommodations", "workSchedule", "extracurricularSchedule").
  // setupAnswered is a comma-separated list of choice items the adult has
  // actively made ("photo" for the photo opt-in choice, "contact" for the
  // contact-sharing choice), since a boolean/default alone can't show the
  // choice was made.
  profileNa: text("profile_na").notNull().default(""),
  setupAnswered: text("setup_answered").notNull().default(""),
  // "" while the member is active. When the admin marks the member
  // inactive, this holds the date ("YYYY-MM-DD") they were set inactive.
  // An inactive member keeps a limited, read-only login: they can view
  // only items dated before this date, and only information about their
  // own scout(s) — no troop-wide information and nothing about other
  // families. Set and cleared by the admin in Admin → People
  // (adminSetAdultInactive); admin accounts can't be marked inactive.
  inactiveDate: text("inactive_date").notNull().default(""),
  isAdmin: integer("is_admin").notNull().default(0),
  // 1 only for the hidden test login Kayla asked for (2026-11-30) so
  // changes can be verified end-to-end: it has admin access but is
  // filtered out of the login picker and every member-facing list.
  isTestAccount: integer("is_test_account").notNull().default(0),
  pinSalt: text("pin_salt").notNull(),
  pinHash: text("pin_hash").notNull(),
  // The member's optional personal codeword, offered as a second factor at
  // login (an alternative to the emailed code when a login comes from a new
  // network). Salted hash for verification; "" until the member sets one.
  codewordSalt: text("codeword_salt").notNull().default(""),
  codewordHash: text("codeword_hash").notNull().default(""),
  // Plain-text copies of the member's current PIN and codeword, kept ONLY
  // so an admin can look them up for a member who is locked out (Kayla's
  // request, 2026-11-30). pinText is recorded whenever a PIN is set, reset,
  // or issued; "" for PINs set before this record-keeping began (their
  // value exists only as a hash). These columns are never returned by any
  // member-facing action — the single admin action that returns them
  // (adminGetCredentials) writes an access-log row for every record it
  // shows (see credential_access_log).
  pinText: text("pin_text").notNull().default(""),
  codewordText: text("codeword_text").notNull().default(""),
  // Whether this adult has a background check / a driving record on file
  // with Girl Scouts corporate, as indicated by the adult in Settings:
  // "yes", "no", or "" (not indicated yet). Shown to admins (Admin →
  // People) so the admin can see at a glance who is cleared.
  backgroundCheck: text("background_check", { enum: ["", "yes", "no"] })
    .notNull()
    .default(""),
  drivingRecord: text("driving_record", { enum: ["", "yes", "no"] })
    .notNull()
    .default(""),
  // OPTIONAL, self-reported religious affiliation, offered in Settings
  // purely for information — to help the troop keep an inclusive
  // environment for all scouts (Kayla, 2026-11-30). Never required, and
  // admin-only like the other private profile details. "" = not shared.
  religiousAffiliation: text("religious_affiliation").notNull().default(""),
  mustChangePin: integer("must_change_pin").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Which of the site's listed holidays an adult observes or does not
// observe — one row per designation the adult has made (no row = no
// designation). OPTIONAL and for information purposes only, like the
// religious affiliation on the adult's profile: it helps the troop plan
// an inclusive environment for all scouts. Admin-only visibility.
export const holidayObservances = sqliteTable("holiday_observances", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  // Key of one of the site's holidays (see HOLIDAY_DEFS in actions.ts).
  holidayKey: text("holiday_key").notNull(),
  // 1 = observes this holiday, 0 = does not observe it.
  observes: integer("observes").notNull(),
});

export const scouts = sqliteTable("scouts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  level: text("level", {
    enum: ["Daisy", "Brownie", "Junior", "Cadette", "Senior", "Ambassador"],
  }).notNull(),
  shirtSize: text("shirt_size").notNull().default(""),
  // Clothing sizes the family keeps on the scout's profile (Settings →
  // the scout's view), alongside the shirt size: bottoms and shoes.
  // Free text (e.g. "Kids 10", "3"); "" when not recorded.
  bottomsSize: text("bottoms_size").notNull().default(""),
  shoeSize: text("shoe_size").notNull().default(""),
  // Birthday as "MM-DD" or "YYYY-MM-DD" when the year is known; "" when not recorded.
  birthday: text("birthday").notNull().default(""),
  // Whether this scout's birthday may appear on the troop birthday calendar
  // visible to other families. Controlled by the scout's linked adult(s).
  showBirthday: integer("show_birthday").notNull().default(1),
  // Health/dietary/accommodation details and extracurricular schedule,
  // filled in by the scout's linked adult(s) so the admin can plan around
  // them. Free text; "" when not provided.
  allergies: text("allergies").notNull().default(""),
  dietaryRestrictions: text("dietary_restrictions").notNull().default(""),
  accommodations: text("accommodations").notNull().default(""),
  extracurricularSchedule: text("extracurricular_schedule").notNull().default(""),
  // Comma-separated profile field keys the scout's adult explicitly marked
  // "N/A" during setup (same keys as the adults' list, minus workSchedule).
  // A scout's setup counts as complete when every field has a value or an
  // N/A mark.
  profileNa: text("profile_na").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const adultScouts = sqliteTable("adult_scouts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  scoutId: integer("scout_id")
    .notNull()
    .references(() => scouts.id),
});

export const tasks = sqliteTable("tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  notes: text("notes").notNull().default(""),
  dueDate: text("due_date").notNull().default(""),
  status: text("status", { enum: ["open", "done"] }).notNull().default("open"),
  assigneeType: text("assignee_type", { enum: ["adult", "scout", "troop", "role"] })
    .notNull()
    .default("troop"),
  adultId: integer("adult_id").references(() => adults.id),
  scoutId: integer("scout_id").references(() => scouts.id),
  // For assigneeType "role": the adult role this task is assigned to (e.g.
  // "Treasurer"). Every adult whose role matches sees the task. "" otherwise.
  assigneeRole: text("assignee_role").notNull().default(""),
  // Set on the follow-up tasks the site auto-creates when a shared calendar
  // event is created (take attendance / write up notes, due the event day),
  // so re-sharing an event never duplicates them. Null for all other tasks.
  calendarItemId: integer("calendar_item_id").references(() => calendarItems.id),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
});

export const fees = sqliteTable("fees", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  label: text("label").notNull(),
  amountCents: integer("amount_cents").notNull(),
  dueDate: text("due_date").notNull().default(""),
  notes: text("notes").notNull().default(""),
  status: text("status", { enum: ["unpaid", "paid"] }).notNull().default("unpaid"),
  // Placeholder only — no real payment processing yet. Records how a fee
  // was (or will be) paid, e.g. "Cash", "Check", or "Online (coming soon)".
  paymentMethod: text("payment_method").notNull().default(""),
  scoutId: integer("scout_id").references(() => scouts.id),
  adultId: integer("adult_id").references(() => adults.id),
  paidAt: integer("paid_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const calendarItems = sqliteTable("calendar_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  notes: text("notes").notNull().default(""),
  // Event date as "YYYY-MM-DD".
  eventDate: text("event_date").notNull().default(""),
  // Optional time note as free text, e.g. "5:00 PM" or "All day".
  eventTime: text("event_time").notNull().default(""),
  // Where the event happens, e.g. "Florence Public Library" — free text.
  location: text("location").notNull().default(""),
  // Optional event category (Meeting, Field Trip, ...), admin-managed in
  // event_categories with a display color. Null = no category.
  categoryId: integer("category_id").references(() => eventCategories.id),
  // 1 = approved onto the shared troop calendar (everyone sees it). An item
  // only becomes shared when its creator checks "Add to everyone's
  // calendar". 0 = personal item, visible only to the adult who created it.
  shared: integer("shared").notNull().default(0),
  // 1 = mandatory event: everyone is expected, no opt-in needed. 0 =
  // optional event: adults opt in for themselves and their linked scouts
  // (see event_optins). Set by the item's creator or the admin.
  mandatory: integer("mandatory").notNull().default(0),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const eventCategories = sqliteTable("event_categories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().default(""),
  // Hex color, e.g. "#5b7a68", shown as the category's dot/chip color.
  color: text("color").notNull().default("#7a8b99"),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const badges = sqliteTable("badges", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  level: text("level").notNull().default(""),
  category: text("category").notNull().default(""),
  // Mirrors the Troop Space catalog notes: price and Girl Scout Shop link,
  // plus which requirements booklet/pamphlet covers the badge.
  notes: text("notes").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const badgeSteps = sqliteTable("badge_steps", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  badgeId: integer("badge_id")
    .notNull()
    .references(() => badges.id),
  label: text("label").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
});

export const badgeInterest = sqliteTable("badge_interest", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  badgeId: integer("badge_id")
    .notNull()
    .references(() => badges.id),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  // Null = the adult's own general pick for the badge. Set = the pick is
  // for that scout specifically (recorded by the scout's linked adult),
  // so a family with several children can mark a different interest
  // level per kid on the same badge (Kayla, 2026-11-30).
  scoutId: integer("scout_id").references(() => scouts.id),
  interest: text("interest", { enum: ["high", "medium", "low"] }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const updates = sqliteTable("updates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  pinned: integer("pinned").notNull().default(0),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const notifications = sqliteTable("notifications", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  // "update" | "task" | "calendar"
  kind: text("kind").notNull().default(""),
  text: text("text").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  readAt: integer("read_at", { mode: "timestamp_ms" }),
});

export const orderItems = sqliteTable("order_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  itemName: text("item_name").notNull(),
  quantity: text("quantity").notNull().default("1"),
  // Size for clothing items (e.g. "Medium"), "" for non-clothing.
  size: text("size").notNull().default(""),
  // Scout level the item is for, chosen when the item was added. Required
  // items whose color/design depends on the level (everything required
  // except the flag patch and the World Trefoil pin) can't be added without
  // one. "" when the item is the same for every level.
  level: text("level").notNull().default(""),
  notes: text("notes").notNull().default(""),
  // Requested -> Ordered -> Received, changed by the admin (Kayla) only.
  status: text("status", { enum: ["requested", "ordered", "received"] })
    .notNull()
    .default("requested"),
  // The requesting family's own confirmation that they actually got the
  // item, set from their past-orders view once the admin has marked the
  // item received. Once set it is locked for the family — only an admin
  // can clear or change it (adminSetReceiptConfirmation).
  receivedConfirmedAt: integer("received_confirmed_at", { mode: "timestamp_ms" }),
  receivedConfirmedBy: integer("received_confirmed_by").references(() => adults.id),
  // Set when the admin assigns a badge to a specific scout (badges enter
  // orders only this way — Kayla, 2026-11-30). Null for regular items,
  // whose "who is this for" lives in the admin task's notes.
  forScoutId: integer("for_scout_id").references(() => scouts.id),
  // 1 when the member must pay for this item (a badge the troop reserves
  // can't cover): it joins their next order, they acknowledge the
  // requirement to pay before the next order date, and the badge isn't
  // issued until it's paid.
  paymentRequired: integer("payment_required").notNull().default(0),
  payAckAt: integer("pay_ack_at", { mode: "timestamp_ms" }),
  payAckBy: integer("pay_ack_by").references(() => adults.id),
  requestedByAdultId: integer("requested_by_adult_id").references(() => adults.id),
  // The task auto-created on the admin's page for this item.
  taskId: integer("task_id").references(() => tasks.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const orderCatalog = sqliteTable("order_catalog", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  category: text("category").notNull().default(""),
  notes: text("notes").notNull().default(""),
  // Null when the price isn't known yet.
  priceCents: integer("price_cents"),
  // Clothing items must offer size options when added to the order.
  isClothing: integer("is_clothing").notNull().default(0),
  // Program level this catalog entry belongs to ("Daisy", "Brownie",
  // "Junior", or "Adult" for the Essentials-guide clothing/uniform items);
  // "" for level-neutral entries like the generic required uniform pieces.
  level: text("level").notNull().default(""),
  // Product code printed in the Essentials guide (e.g. "0368"); "" when the
  // guide shows no code for the item.
  productCode: text("product_code").notNull().default(""),
  // 1 = this item's color/design depends on the scout's level, so a level
  // must be picked when it's added to the order. Per Kayla: of the required
  // uniform items, only the flag patch and the World Trefoil pin are the
  // same across all levels; every other required item is level-specific.
  levelSpecific: integer("level_specific").notNull().default(0),
  // Comma-separated size options for clothing, e.g. "XS,Small,Medium,Large,XL,2XL".
  sizes: text("sizes").notNull().default(""),
  // The item's page on the shop website, when a link is on record. Items
  // without a link (here or in their notes) are hidden from members until
  // the admin adds one (Kayla, 2026-11-30).
  shopUrl: text("shop_url").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const activityIdeas = sqliteTable("activity_ideas", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  notes: text("notes").notNull().default(""),
  link: text("link").notNull().default(""),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const positions = sqliteTable("positions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // The position's name doubles as the role name written onto an adult's
  // role field when the admin approves a sign-up for it.
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  // How many adults can hold this position at once, set by the admin: 1 for
  // single-person roles, more for shared ones. A position is open for
  // sign-up only while its current holders are below this number.
  capacity: integer("capacity").notNull().default(1),
  // Admin sections the holders of this position may open and use, as a
  // comma-separated list of section keys ("tasks", "inbox", "badges",
  // "order", "fees", "people", "roles", "report", "records", "troop",
  // "migration"). "" = the position grants no admin-section access (the
  // default for every position). Enforced server-side in the actions
  // (see adminSectionsFor in actions.ts); the admin (is_admin) always
  // has every section. Which personal details a position's holders may
  // see is NOT stored here — that stays in the per-detail role grants
  // (settings rows vis_roles_<detail>), edited for one role at a time
  // from the same Roles screen.
  adminSections: text("admin_sections").notNull().default(""),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const roleSignups = sqliteTable("role_signups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  positionId: integer("position_id")
    .notNull()
    .references(() => positions.id),
  // "pending" until the admin approves (the role is added to the adult) or
  // declines. Signing up never changes the adult's role or access by
  // itself — it creates a task on the admin's page instead.
  status: text("status", { enum: ["pending", "approved", "declined"] })
    .notNull()
    .default("pending"),
  // The task auto-created on the admin's page for this sign-up.
  taskId: integer("task_id").references(() => tasks.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
});

export const eventOptins = sqliteTable("event_optins", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  calendarItemId: integer("calendar_item_id")
    .notNull()
    .references(() => calendarItems.id),
  // Who is opting in: exactly one of adultId (the adult themself) or
  // scoutId (a scout, opted in by a linked adult) is set.
  adultId: integer("adult_id").references(() => adults.id),
  scoutId: integer("scout_id").references(() => scouts.id),
  // The adult who recorded the opt-in (the adult themself, their linked
  // adult for a scout, or the admin).
  recordedByAdultId: integer("recorded_by_adult_id")
    .notNull()
    .references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// A message a member sends the admin from the site: either a feature
// request for the website ("feature") or a plain message ("message").
// Each submission also creates a task on the admin's page and a
// notification, and stays listed in the Admin → Inbox until the admin
// deletes it.
export const memberMessages = sqliteTable("member_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  kind: text("kind", { enum: ["feature", "message"] }).notNull(),
  body: text("body").notNull().default(""),
  // The task auto-created on the admin's page for this submission.
  taskId: integer("task_id").references(() => tasks.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const sessions = sqliteTable("sessions", {
  token: text("token").primaryKey(),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  // Last activity on this session as epoch milliseconds. Sessions idle
  // for more than 10 minutes are rejected by requireAdult (Kayla,
  // 2026-11-30: "change the login timeout to 10 minutes"). 0 = a session
  // created before this tracking began; requireAdult treats it as fresh
  // once and stamps it, so the timeout change logged nobody out.
  lastSeenAtMs: integer("last_seen_at_ms").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Funds a member adds to another person's account as a gift (the
// birthday-gift flow's add-funds option): exactly one of subjectAdultId
// or subjectScoutId is set — the person whose account it is. Like fees,
// this records the gift in the site's records only; no payment is
// processed. The giver, the recipient's family, and the admin can see
// the record.
export const accountFunds = sqliteTable("account_funds", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  subjectAdultId: integer("subject_adult_id").references(() => adults.id),
  subjectScoutId: integer("subject_scout_id").references(() => scouts.id),
  amountCents: integer("amount_cents").notNull(),
  note: text("note").notNull().default(""),
  givenByAdultId: integer("given_by_adult_id")
    .notNull()
    .references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// A member's dismissal of the birthday gift-ideas prompt for one
// birthday occurrence: the viewer (adult) won't see the gift prompt for
// that person (subject adult or scout) for that occurrence date again —
// next year's birthday is a new occurrence and may prompt again. Kayla,
// 2026-11-30: dismissing must stick for that occurrence "so that nobody
// feels pressured".
export const birthdayPromptDismissals = sqliteTable("birthday_prompt_dismissals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  viewerAdultId: integer("viewer_adult_id")
    .notNull()
    .references(() => adults.id),
  subjectAdultId: integer("subject_adult_id").references(() => adults.id),
  subjectScoutId: integer("subject_scout_id").references(() => scouts.id),
  // The birthday occurrence the dismissal applies to, "YYYY-MM-DD" (the
  // next occurrence of the person's birthday on/after the dismissal).
  occurrenceDate: text("occurrence_date").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Favorite order items, saved per person: exactly one of subjectAdultId
// (the adult themself) or subjectScoutId (a scout) is set. itemName is
// the repository item's name as it appears in the order catalog (or the
// "Name (Level badge)" form for badges) — the same name key order items
// use. Managed by the adult (for themself and their linked scouts) in
// Settings; when a person's birthday is shared with the troop, their
// favorites surface on the birthday calendar as gift ideas.
export const favorites = sqliteTable("favorites", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  subjectAdultId: integer("subject_adult_id").references(() => adults.id),
  subjectScoutId: integer("subject_scout_id").references(() => scouts.id),
  itemName: text("item_name").notNull(),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// How one adult's additional funds (their troop-order round-up) are
// split: one row per destination — a scout (scoutId set) or the general
// troop reserves (scoutId null) — with the percent of the adult's
// round-up that goes there. Percents across an adult's rows sum to 100.
// An adult with no rows uses the legacy single designation on their
// profile (round_up_scout_id: 100% to that scout, or 100% to the general
// reserves when null). Kayla, 2026-11-30: "Allow for additional funds to
// be split between multiple children if the individual has more than one
// scout."
export const roundUpAllocations = sqliteTable("round_up_allocations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  scoutId: integer("scout_id").references(() => scouts.id),
  percent: integer("percent").notNull().default(100),
});

// Devices/browsers a member has successfully verified for login
// two-factor: the codeword is required only from a device never
// verified, or when more than 12 hours have passed since the member's
// last successful codeword entry on that device (last_verified_at_ms);
// otherwise a correct PIN from a verified device logs straight in. The
// key is "dev:<per-browser id>" — a random id the browser keeps in
// localStorage. (The action runtime exposes no client IP, and no
// third-party IP lookup is used, so nothing about the viewer leaves for
// an outside service.) A member's first-ever login (no trusted devices
// yet) trusts that browser without a codeword, so turning 2FA on never
// locks existing members out of their usual browser.
export const trustedNetworks = sqliteTable("trusted_networks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  networkKey: text("network_key").notNull(),
  // When this device/browser last proved itself with a successful
  // codeword entry (epoch ms). The codeword is required again from this
  // device once more than 12 hours have passed since then (Kayla,
  // 2026-11-30); a successful entry re-stamps it. 0 = verified before
  // this stamping began — treated as due for a fresh codeword entry.
  lastVerifiedAtMs: integer("last_verified_at_ms").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One pending emailed login code. Only the salted hash of the code is
// stored. attemptsLeft starts at 5 and counts down on every wrong code (or
// wrong codeword) entry; at 0 the challenge is "locked" and the member
// cannot get a new code on their own — the admin issues one instead
// (adminSendLoginCode, source "admin"), which supersedes the locked one.
// networkKey "" = issued by the admin before knowing which network the
// member is stuck on; it matches whatever network they verify from.
export const loginChallenges = sqliteTable("login_challenges", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  networkKey: text("network_key").notNull().default(""),
  codeSalt: text("code_salt").notNull(),
  codeHash: text("code_hash").notNull(),
  attemptsLeft: integer("attempts_left").notNull().default(5),
  status: text("status", {
    enum: ["pending", "locked", "used", "expired", "superseded"],
  })
    .notNull()
    .default("pending"),
  source: text("source", { enum: ["login", "admin"] }).notNull().default("login"),
  // Expiry as epoch milliseconds (compared against Date.now()).
  expiresAtMs: integer("expires_at_ms").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Audit trail for admin views of members' PIN/codeword records: one row
// per record shown by adminGetCredentials — which admin looked, whose
// record, and when. Admins review it in Admin → People
// (adminGetCredentialAccessLog). Viewing the log itself is not logged.
export const credentialAccessLog = sqliteTable("credential_access_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adminAdultId: integer("admin_adult_id")
    .notNull()
    .references(() => adults.id),
  targetAdultId: integer("target_adult_id")
    .notNull()
    .references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull().default(""),
});

// Attendance the admin records at each shared event/meeting: one row per
// person marked. Exactly one of scoutId (a scout) or adultId (an adult) is
// set. present 1 = was there, 0 = marked absent. No row = not recorded yet.
export const attendance = sqliteTable("attendance", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  calendarItemId: integer("calendar_item_id")
    .notNull()
    .references(() => calendarItems.id),
  scoutId: integer("scout_id").references(() => scouts.id),
  adultId: integer("adult_id").references(() => adults.id),
  present: integer("present").notNull().default(1),
  recordedByAdultId: integer("recorded_by_adult_id")
    .notNull()
    .references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One write-up per calendar event: the meeting/event notes Kayla asked to
// have on the calendar event itself and collected on the Resources page,
// grouped by type ("meeting" or "event") and sorted by event date,
// newest first.
export const eventNotes = sqliteTable("event_notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  calendarItemId: integer("calendar_item_id")
    .notNull()
    .references(() => calendarItems.id),
  noteType: text("note_type", { enum: ["meeting", "event"] })
    .notNull()
    .default("event"),
  body: text("body").notNull().default(""),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  updatedByAdultId: integer("updated_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Emergency contacts for a scout, added by the scout's linked adult(s) or
// the admin. Visible to the scout's family and the admin only.
export const emergencyContacts = sqliteTable("emergency_contacts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  scoutId: integer("scout_id")
    .notNull()
    .references(() => scouts.id),
  name: text("name").notNull(),
  relationship: text("relationship").notNull().default(""),
  phone: text("phone").notNull().default(""),
  notes: text("notes").notNull().default(""),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// People authorized to pick a scout up. A photo of the adult can be
// attached (stored as a blob; only its key is kept here) so leaders can
// verify the person at pickup. Visible to the scout's family and the
// admin only.
export const pickupPeople = sqliteTable("pickup_people", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  scoutId: integer("scout_id")
    .notNull()
    .references(() => scouts.id),
  name: text("name").notNull(),
  relationship: text("relationship").notNull().default(""),
  phone: text("phone").notNull().default(""),
  photoBlobKey: text("photo_blob_key").notNull().default(""),
  notes: text("notes").notNull().default(""),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Individuals a scout's adult has identified as NOT allowed to be around
// that scout (Kayla, 2026-11-30): a name plus a relationship/note, kept in
// the scout's Settings behind the PIN gate. Visible only to the scout's
// linked adult(s) and the admin (so it can be honored at pickup and
// events) — never to other families.
export const scoutRestrictions = sqliteTable("scout_restrictions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  scoutId: integer("scout_id")
    .notNull()
    .references(() => scouts.id),
  name: text("name").notNull(),
  relationship: text("relationship").notNull().default(""),
  notes: text("notes").notNull().default(""),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// A permission slip the admin assigns for an activity: one row per scout
// it is assigned to, optionally tied to a shared calendar event. The
// scout's linked adult(s) see it on their home page and mark it completed;
// the admin sees every slip and its status. Completion records who marked
// it and when.
export const permissionSlips = sqliteTable("permission_slips", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  calendarItemId: integer("calendar_item_id").references(() => calendarItems.id),
  title: text("title").notNull(),
  details: text("details").notNull().default(""),
  scoutId: integer("scout_id")
    .notNull()
    .references(() => scouts.id),
  status: text("status", { enum: ["assigned", "completed"] })
    .notNull()
    .default("assigned"),
  completedByAdultId: integer("completed_by_adult_id").references(() => adults.id),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// A request for a second login for a scout (e.g. the other parent or a
// grandparent). Submitted by one of the scout's linked adults with the new
// person's name and relationship; "pending" until the admin approves —
// approving creates a regular adult login (temporary PIN) linked ONLY to
// that scout, so their view is limited to that scout, and completes the
// task the request created on the admin's page.
export const loginRequests = sqliteTable("login_requests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  requestedByAdultId: integer("requested_by_adult_id")
    .notNull()
    .references(() => adults.id),
  scoutId: integer("scout_id")
    .notNull()
    .references(() => scouts.id),
  name: text("name").notNull(),
  relationship: text("relationship").notNull().default(""),
  email: text("email").notNull().default(""),
  phone: text("phone").notNull().default(""),
  notes: text("notes").notNull().default(""),
  status: text("status", { enum: ["pending", "approved", "declined"] })
    .notNull()
    .default("pending"),
  // The adult login created when the request was approved.
  createdAdultId: integer("created_adult_id").references(() => adults.id),
  // The task auto-created on the admin's page for this request.
  taskId: integer("task_id").references(() => tasks.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
});

// A generated order receipt, saved to the account of the adult it was
// generated for (adultId) and listed in the Admin → Records area so any
// admin can view it later. Lines are stored as JSON: each line carries the
// item's purchase price, its tax portion (allocated in proportion to the
// purchase prices), and its shipping portion (the order's total shipping
// split evenly across the items). The adult's round-up contribution is
// recorded separately and is not taxed or shipped.
export const receipts = sqliteTable("receipts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adultId: integer("adult_id")
    .notNull()
    .references(() => adults.id),
  title: text("title").notNull().default(""),
  note: text("note").notNull().default(""),
  // The tax rate the admin entered, as a percent string ("9.5").
  taxRatePercent: text("tax_rate_percent").notNull().default("0"),
  linesJson: text("lines_json").notNull().default("[]"),
  subtotalCents: integer("subtotal_cents").notNull().default(0),
  taxCents: integer("tax_cents").notNull().default(0),
  shippingCents: integer("shipping_cents").notNull().default(0),
  roundUpCents: integer("round_up_cents").notNull().default(0),
  // Where the round-up was designated at generation time: the scout's name,
  // or "Troop reserves (general)". "" when there was no round-up.
  roundUpDesignation: text("round_up_designation").notNull().default(""),
  totalCents: integer("total_cents").notNull().default(0),
  // Order items left off the receipt because no price is recorded for them.
  unpricedCount: integer("unpriced_count").notNull().default(0),
  createdByAdultId: integer("created_by_adult_id").references(() => adults.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
