import bcrypt from "bcryptjs";
import express from "express";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  createEmailDelivery,
  createNotificationEmail,
  normalizeUsdAmountText
} from "./email-delivery.js";
import { createSmsDelivery, createSmsNotificationMessage } from "./sms-delivery.js";
import { validateAdminCustomerUpdate } from "./admin-account-management.js";
import { applySqliteCustomerTransfer, CustomerTransferError, transferAmountToUsdCents } from "./customer-transfers.js";
import { validateFinancialRequest } from "./financial-requests.js";
import { validateWithdrawalAttempt } from "./withdrawals.js";
import { createPasswordResetToken, hashPasswordResetToken, PASSWORD_RESET_TOKEN_TTL_MS } from "./password-reset.js";
import {
  adminAmountToUsdCents,
  createAdminLedgerPresentation,
  validateAdminLedgerInput
} from "./admin-ledger.js";
import { validateSupportAttachments } from "./support-attachments.js";
import { getUsdGhsRate, registerExchangeRateRoute } from "./exchange-rates.js";
import { getNotificationUsdGhsRate } from "./notification-currency.js";
import {
  migrateCompletedFinancialRequestsSchema,
  migrateAccountManagementSchema,
  migrateGhanaCardLastFourSchema,
  migrateNotificationLedgerSchema,
  migrateNotificationSmsSchema
} from "./sqlite-migrations.js";

const ROOT = dirname(fileURLToPath(import.meta.url));
const DATA_PATH = join(ROOT, "data", "gitb-local.sqlite");
const SUPPORT_ATTACHMENT_DIR = resolve(join(ROOT, "data", "support-attachments"));
const SESSION_COOKIE = "gitb_local_session";
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const PASSWORD_ROUNDS = 12;
const ADMIN_BOOTSTRAP_EMAIL = (process.env.ADMIN_BOOTSTRAP_EMAIL || "").trim().toLowerCase();
const emailDelivery = createEmailDelivery({
  apiKey: process.env.RESEND_API_KEY,
  from: process.env.EMAIL_FROM
});
const smsDelivery = createSmsDelivery({
  authKey: process.env.NALO_SMS_AUTH_KEY,
  usernamePrefix: process.env.NALO_SMS_USERNAME_PREFIX,
  source: process.env.NALO_SMS_SOURCE
});

mkdirSync(dirname(DATA_PATH), { recursive: true });
mkdirSync(SUPPORT_ATTACHMENT_DIR, { recursive: true });

const database = new DatabaseSync(DATA_PATH);
database.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    full_name TEXT NOT NULL,
    first_name TEXT NOT NULL DEFAULT '',
    last_name TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL DEFAULT 'Ghana',
    ghana_card_last4 TEXT CHECK (
      ghana_card_last4 IS NULL OR (
        length(ghana_card_last4) = 4
        AND ghana_card_last4 NOT GLOB '*[^0-9]*'
      )
    ),
    address TEXT NOT NULL DEFAULT '',
    avatar_data_url TEXT,
    account_number TEXT NOT NULL UNIQUE,
    balance_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_usd_cents >= 0),
    currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'GHS')),
    account_status TEXT NOT NULL DEFAULT 'active' CHECK (account_status IN ('active', 'suspended')),
    onboarding_complete INTEGER NOT NULL DEFAULT 1 CHECK (onboarding_complete IN (0, 1)),
    created_at TEXT NOT NULL,
    last_login_at TEXT,
    password_changed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    amount_usd_cents INTEGER NOT NULL CHECK (amount_usd_cents > 0),
    status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS support_tickets (
    id TEXT PRIMARY KEY,
    reference TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    topic TEXT NOT NULL,
    subject TEXT NOT NULL,
    message TEXT NOT NULL,
    attachments TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'closed')),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS financial_requests (
    id TEXT PRIMARY KEY,
    reference TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_type TEXT NOT NULL CHECK (request_type IN ('transfer', 'deposit', 'bills', 'loans')),
    details TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'under_review', 'approved', 'rejected', 'cancelled', 'completed')),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL CHECK (event_type IN ('ticket_status', 'request_status', 'ledger_action')),
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    related_type TEXT NOT NULL CHECK (related_type IN ('support_ticket', 'financial_request', 'admin_ledger_action')),
    related_id TEXT NOT NULL,
    read_at TEXT,
    email_attempted_at TEXT,
    email_sent_at TEXT,
    email_error TEXT,
    sms_attempted_at TEXT,
    sms_sent_at TEXT,
    sms_error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS admin_users (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    singleton INTEGER NOT NULL DEFAULT 1 UNIQUE CHECK (singleton = 1),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS admin_bootstrap_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS admin_ledger_actions (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    admin_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    admin_email TEXT NOT NULL,
    action_type TEXT NOT NULL CHECK (action_type IN ('account_created', 'deposit', 'transfer')),
    source_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    source_account_number TEXT,
    destination_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    destination_account_number TEXT NOT NULL,
    amount_usd_cents INTEGER NOT NULL CHECK (amount_usd_cents >= 0),
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    CHECK (
      (action_type = 'account_created' AND amount_usd_cents = 0 AND source_user_id IS NULL)
      OR (action_type = 'deposit' AND amount_usd_cents > 0 AND source_user_id IS NULL)
      OR (action_type = 'transfer' AND amount_usd_cents > 0 AND source_user_id IS NOT NULL)
    )
  );
  CREATE TABLE IF NOT EXISTS admin_account_actions (
    id TEXT PRIMARY KEY,
    admin_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    target_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    target_account_number TEXT NOT NULL,
    action_type TEXT NOT NULL CHECK (
      action_type IN ('suspend', 'reactivate', 'edit', 'password_reset', 'delete')
    ),
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS transactions_user_date_idx ON transactions(user_id, created_at);
  CREATE INDEX IF NOT EXISTS tickets_user_date_idx ON support_tickets(user_id, created_at);
  CREATE INDEX IF NOT EXISTS financial_requests_user_date_idx ON financial_requests(user_id, created_at);
  CREATE INDEX IF NOT EXISTS notifications_user_date_idx ON notifications(user_id, created_at);
  CREATE INDEX IF NOT EXISTS notifications_email_queue_idx ON notifications(created_at)
    WHERE email_attempted_at IS NULL;
  CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens(user_id);
  CREATE INDEX IF NOT EXISTS password_reset_tokens_expiry_idx ON password_reset_tokens(expires_at);
  CREATE INDEX IF NOT EXISTS admin_bootstrap_tokens_expiry_idx ON admin_bootstrap_tokens(expires_at);
  CREATE INDEX IF NOT EXISTS admin_ledger_actions_created_idx ON admin_ledger_actions(created_at DESC);
  CREATE INDEX IF NOT EXISTS admin_account_actions_created_idx ON admin_account_actions(created_at DESC);
`);
migrateNotificationLedgerSchema(database);
migrateCompletedFinancialRequestsSchema(database);
migrateGhanaCardLastFourSchema(database);
migrateAccountManagementSchema(database);
 migrateNotificationSmsSchema(database);
const onboardingColumns = new Set(database.prepare("PRAGMA table_info(users)").all().map((column) => column.name));
if (!onboardingColumns.has("onboarding_complete")) {
  database.exec("ALTER TABLE users ADD COLUMN onboarding_complete INTEGER NOT NULL DEFAULT 1 CHECK (onboarding_complete IN (0, 1))");
}
const ticketColumns = new Set(database.prepare("PRAGMA table_info(support_tickets)").all().map((column) => column.name));
if (!ticketColumns.has("attachments")) {
  database.exec("ALTER TABLE support_tickets ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
}
database.exec(`
  CREATE TRIGGER IF NOT EXISTS support_ticket_notification_insert
  AFTER INSERT ON support_tickets
  BEGIN
    INSERT INTO notifications (
      id, user_id, event_type, title, message, related_type, related_id, created_at
    ) VALUES (
      lower(hex(randomblob(16))), NEW.user_id, 'ticket_status', 'Support ticket received',
      'Ticket ' || NEW.reference || ' was received and is open.',
      'support_ticket', NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    );
  END;

  CREATE TRIGGER IF NOT EXISTS support_ticket_notification_status
  AFTER UPDATE OF status ON support_tickets
  WHEN OLD.status <> NEW.status
  BEGIN
    INSERT INTO notifications (
      id, user_id, event_type, title, message, related_type, related_id, created_at
    ) VALUES (
      lower(hex(randomblob(16))), NEW.user_id, 'ticket_status', 'Support ticket updated',
      'Ticket ' || NEW.reference || ' status changed to ' || replace(NEW.status, '_', ' ') || '.',
      'support_ticket', NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    );
  END;

  DROP TRIGGER IF EXISTS financial_request_notification_insert;
  CREATE TRIGGER financial_request_notification_insert
  AFTER INSERT ON financial_requests
  WHEN NOT (NEW.request_type = 'transfer' AND NEW.status = 'completed')
  BEGIN
    INSERT INTO notifications (
      id, user_id, event_type, title, message, related_type, related_id, created_at
    ) VALUES (
      lower(hex(randomblob(16))), NEW.user_id, 'request_status',
      CASE WHEN NEW.request_type = 'transfer' THEN 'Transfer request received' ELSE 'Financial request received' END,
      CASE WHEN NEW.request_type = 'transfer'
        THEN 'Transfer request ' || NEW.reference || ' is pending admin review. Your account balance has not changed.'
        ELSE 'Request ' || NEW.reference || ' is pending review. Your account balance has not changed.'
      END,
      'financial_request', NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    );
  END;

  DROP TRIGGER IF EXISTS financial_request_notification_status;
  CREATE TRIGGER financial_request_notification_status
  AFTER UPDATE OF status ON financial_requests
  WHEN OLD.status <> NEW.status
  BEGIN
    INSERT INTO notifications (
      id, user_id, event_type, title, message, related_type, related_id, created_at
    ) VALUES (
      lower(hex(randomblob(16))), NEW.user_id, 'request_status',
      CASE WHEN NEW.request_type = 'transfer' THEN 'Transfer request updated' ELSE 'Financial request updated' END,
      CASE WHEN NEW.request_type = 'transfer'
        THEN 'Transfer request ' || NEW.reference || ' status changed to ' || replace(NEW.status, '_', ' ') || '. Your account balance has not changed.'
        ELSE 'Request ' || NEW.reference || ' status changed to ' || replace(NEW.status, '_', ' ') || '.'
      END,
      'financial_request', NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    );
  END;
`);
database.exec(`
  UPDATE notifications
  SET title = CASE
        WHEN (SELECT request_type FROM financial_requests WHERE id = notifications.related_id) = 'transfer'
          THEN 'Transfer request received'
        ELSE 'Financial request received'
      END,
      message = CASE
        WHEN (SELECT request_type FROM financial_requests WHERE id = notifications.related_id) = 'transfer'
          THEN 'Transfer request ' || (SELECT reference FROM financial_requests WHERE id = notifications.related_id)
            || ' is pending admin review. Your account balance has not changed.'
        ELSE 'Request ' || (SELECT reference FROM financial_requests WHERE id = notifications.related_id)
          || ' is pending review. Your account balance has not changed.'
      END
  WHERE event_type = 'request_status'
    AND related_type = 'financial_request'
    AND title = 'Financial request submitted'
    AND EXISTS (SELECT 1 FROM financial_requests WHERE id = notifications.related_id);
`);
const userColumns = new Set(database.prepare("PRAGMA table_info(users)").all().map((column) => column.name));
for (const [name, definition] of [
  ["first_name", "TEXT NOT NULL DEFAULT ''"],
  ["last_name", "TEXT NOT NULL DEFAULT ''"],
  ["country", "TEXT NOT NULL DEFAULT 'Ghana'"]
]) {
  if (!userColumns.has(name)) database.exec(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
}
const usersNeedingNameMigration = database.prepare(
  "SELECT id, full_name FROM users WHERE first_name = '' OR last_name = ''"
).all();
const migrateUserName = database.prepare("UPDATE users SET first_name = ?, last_name = ? WHERE id = ?");
for (const user of usersNeedingNameMigration) {
  const [firstName, ...lastNameParts] = user.full_name.trim().split(/\s+/);
  migrateUserName.run(firstName || "Member", lastNameParts.join(" "), user.id);
}
database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(new Date().toISOString());

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "8mb" }));
registerExchangeRateRoute(app);

const loginAttempts = new Map();

function rateLimit(limit, windowMs) {
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || "local";
    const attempt = loginAttempts.get(key);
    if (!attempt || now - attempt.startedAt >= windowMs) {
      loginAttempts.set(key, { startedAt: now, count: 1 });
      next();
      return;
    }
    attempt.count += 1;
    if (attempt.count > limit) {
      res.status(429).json({ error: "Too many attempts. Please wait a few minutes and try again." });
      return;
    }
    next();
  };
}

let processingNotificationEmails = false;

async function processPendingNotificationEmails() {
  if ((!emailDelivery.isConfigured && !smsDelivery.isConfigured) || processingNotificationEmails) return;
  processingNotificationEmails = true;
  try {
    const pending = database.prepare(
      `SELECT notifications.id, notifications.user_id, notifications.event_type,
        notifications.title, notifications.message, notifications.related_type, notifications.email_attempted_at,
        notifications.sms_attempted_at, notifications.created_at, users.email, users.phone, users.country, users.account_number,
        users.balance_usd_cents
       FROM notifications
       JOIN users ON users.id = notifications.user_id
       WHERE (
          (? = 1 AND notifications.email_attempted_at IS NULL)
          OR (? = 1 AND (
            notifications.event_type = 'ledger_action'
            OR (notifications.event_type = 'request_status' AND notifications.title = 'Transfer received')
          ) AND notifications.sms_attempted_at IS NULL)
        )
       ORDER BY notifications.created_at ASC LIMIT 20`
    ).all(emailDelivery.isConfigured ? 1 : 0, smsDelivery.isConfigured ? 1 : 0);
    const usdGhsRate = await getNotificationUsdGhsRate(pending);

    for (const notification of pending) {
      if (emailDelivery.isConfigured && !notification.email_attempted_at) {
        const attemptedAt = new Date().toISOString();
        database.prepare(
          "UPDATE notifications SET email_attempted_at = ? WHERE id = ? AND email_attempted_at IS NULL"
        ).run(attemptedAt, notification.id);
        try {
          const notificationEmail = createNotificationEmail({
            ...notification,
            accountNumber: notification.account_number,
            currentBalanceUsdCents: notification.balance_usd_cents,
            usdGhsRate
          });
          const result = await emailDelivery.send({
            to: notification.email,
            subject: notification.title,
            ...notificationEmail
          });
          if (!result.sent) throw new Error("Email recipient or provider settings are not configured.");
          database.prepare("UPDATE notifications SET email_sent_at = ?, email_error = NULL WHERE id = ?")
            .run(new Date().toISOString(), notification.id);
        } catch (error) {
          database.prepare("UPDATE notifications SET email_error = ? WHERE id = ?")
            .run(error.message.slice(0, 300), notification.id);
          console.error("Could not deliver a notification email.", { notificationId: notification.id, message: error.message });
        }
      }

      if (smsDelivery.isConfigured
        && (notification.event_type === "ledger_action"
          || (notification.event_type === "request_status" && notification.title === "Transfer received"))
        && notification.sms_attempted_at == null) {
        const attemptedAt = new Date().toISOString();
        database.prepare(
          "UPDATE notifications SET sms_attempted_at = ? WHERE id = ? AND sms_attempted_at IS NULL"
        ).run(attemptedAt, notification.id);
        try {
          const result = await smsDelivery.send({
            to: notification.phone,
            country: notification.country,
            message: createSmsNotificationMessage({
              title: notification.title,
              message: normalizeUsdAmountText(notification.message),
              relatedType: notification.related_type,
              accountNumber: notification.account_number,
              createdAt: notification.created_at,
              currentBalanceUsdCents: notification.balance_usd_cents,
              usdGhsRate
            })
          });
          if (!result.sent) throw new Error("SMS recipient or provider settings are not configured.");
          database.prepare("UPDATE notifications SET sms_sent_at = ?, sms_error = NULL WHERE id = ?")
            .run(new Date().toISOString(), notification.id);
        } catch (error) {
          database.prepare("UPDATE notifications SET sms_error = ? WHERE id = ?")
            .run(error.message.slice(0, 300), notification.id);
          console.error("Could not deliver a notification SMS.", { notificationId: notification.id, message: error.message });
        }
      }
    }
  } finally {
    processingNotificationEmails = false;
  }
}

function userFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    firstName: row.first_name,
    lastName: row.last_name,
    phone: row.phone,
    country: row.country,
    address: row.address,
    avatarDataUrl: row.avatar_data_url,
    accountNumber: row.account_number,
    balanceUsdCents: row.balance_usd_cents,
    currency: row.currency,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    passwordChangedAt: row.password_changed_at,
    accountStatus: row.account_status || "active"
  };
}

function getUserById(id) {
  return userFromRow(database.prepare("SELECT * FROM users WHERE id = ?").get(id));
}

function getUserByIdentity(identity) {
  const normalized = identity.trim().toLowerCase();
  return database.prepare(
    `SELECT * FROM users
     WHERE email = ? COLLATE NOCASE OR account_number = ? OR username = ? COLLATE NOCASE`
  ).get(normalized, normalized, normalized);
}

function readCookie(req, name) {
  const prefix = `${name}=`;
  const cookie = (req.headers.cookie || "").split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return cookie ? cookie.slice(prefix.length) : "";
}

function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: "strict", path: "/" });
}

function createSession(userId, res) {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + SESSION_LIFETIME_MS);
  database.prepare(
    "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
  ).run(tokenHash, userId, createdAt.toISOString(), expiresAt.toISOString());
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_LIFETIME_MS
  });
  return tokenHash;
}

function requireAuth(req, res, next) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    res.status(401).json({ error: "Please sign in to continue." });
    return;
  }
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const session = database.prepare(
    `SELECT user_id FROM sessions
     WHERE token_hash = ? AND expires_at > ?`
  ).get(tokenHash, new Date().toISOString());
  if (!session) {
    clearSessionCookie(res);
    res.status(401).json({ error: "Your session has expired. Please sign in again." });
    return;
  }
  const user = getUserById(session.user_id);
  if (!user) {
    clearSessionCookie(res);
    res.status(401).json({ error: "Your session is no longer valid. Please sign in again." });
    return;
  }
  req.user = user;
  req.sessionTokenHash = tokenHash;
  if (user.accountStatus === "suspended") {
    clearSessionCookie(res);
    res.status(403).json({ error: "This account is suspended. Contact support for assistance." });
    return;
  }
  next();
}

function requireAdmin(req, res, next) {
  const adminUser = database.prepare("SELECT 1 FROM admin_users WHERE user_id = ?").get(req.user.id);
  if (!adminUser) {
    res.status(403).json({ error: "Administrator access is required." });
    return;
  }
  next();
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
}

function isPhone(value) {
  if (typeof value !== "string" || value.length > 24 || !/^\+?[\d ()-]+$/.test(value)) return false;
  const digitCount = value.replace(/\D/g, "").length;
  return digitCount >= 7 && digitCount <= 15;
}

const COUNTRIES = new Set(["Ghana", "Nigeria", "United States", "United Kingdom", "Other"]);
const SUPPORT_TOPICS = new Set(["Account access", "Transactions", "Cards", "Other"]);

function isCountry(value) {
  return typeof value === "string" && COUNTRIES.has(value);
}

function newAccountNumber() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const accountNumber = `1001${String(randomInt(0, 100000000)).padStart(8, "0")}`;
    if (!database.prepare("SELECT 1 FROM users WHERE account_number = ?").get(accountNumber)) {
      return accountNumber;
    }
  }
  throw new Error("Unable to allocate an account number.");
}

function newInternalUsername() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const username = `member_${randomBytes(10).toString("hex")}`;
    if (!database.prepare("SELECT 1 FROM users WHERE username = ? COLLATE NOCASE").get(username)) {
      return username;
    }
  }
  throw new Error("Unable to allocate an internal account identifier.");
}

function invalidPassword(password) {
  return typeof password !== "string"
    || password.length < 8
    || Buffer.byteLength(password, "utf8") > 72;
}

function sendAccountSetupEmail(user) {
  const { token, tokenHash } = createPasswordResetToken();
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();
  database.prepare("DELETE FROM password_reset_tokens WHERE user_id = ? OR expires_at <= ?")
    .run(user.id, createdAt.toISOString());
  database.prepare(
    "INSERT INTO password_reset_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
  ).run(tokenHash, user.id, createdAt.toISOString(), expiresAt);
  return emailDelivery.send({
    to: user.email,
    subject: "Set up your GITB account",
    text: `An administrator created a GITB account for you. Open the app sign-in page, choose “Forgot password”, and use this one-time code to set your password:\n\n${token}\n\nThe code expires in 30 minutes. If you did not expect this account, contact support.`
  });
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/admin/status", requireAuth, (req, res) => {
  const isAdmin = Boolean(database.prepare("SELECT 1 FROM admin_users WHERE user_id = ?").get(req.user.id));
  const adminExists = Boolean(database.prepare("SELECT 1 FROM admin_users LIMIT 1").get());
  res.json({
    isAdmin,
    canBootstrap: !isAdmin && !adminExists && Boolean(ADMIN_BOOTSTRAP_EMAIL)
      && req.user.email.toLowerCase() === ADMIN_BOOTSTRAP_EMAIL
  });
});

app.post("/api/admin/bootstrap/request", rateLimit(3, 60 * 60 * 1000), requireAuth, async (req, res) => {
  if (!ADMIN_BOOTSTRAP_EMAIL || req.user.email.toLowerCase() !== ADMIN_BOOTSTRAP_EMAIL) {
    res.status(403).json({ error: "This account is not eligible for administrator setup." });
    return;
  }
  if (database.prepare("SELECT 1 FROM admin_users LIMIT 1").get()) {
    res.status(409).json({ error: "Administrator setup has already been completed." });
    return;
  }
  if (!emailDelivery.isConfigured) {
    res.status(503).json({ error: "Administrator setup email is unavailable until email delivery is configured." });
    return;
  }

  const { token, tokenHash } = createPasswordResetToken();
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();
  database.prepare("DELETE FROM admin_bootstrap_tokens WHERE user_id = ? OR expires_at <= ?")
    .run(req.user.id, createdAt.toISOString());
  database.prepare(
    "INSERT INTO admin_bootstrap_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
  ).run(tokenHash, req.user.id, createdAt.toISOString(), expiresAt);
  try {
    const delivery = await emailDelivery.send({
      to: req.user.email,
      subject: "Your GITB administrator setup code",
      text: `Use this one-time code to activate administrator access for your GITB account:\n\n${token}\n\nThe code expires in 30 minutes. If you did not request this, ignore this email.`
    });
    if (!delivery.sent) throw new Error("The email provider did not accept the setup message.");
  } catch (error) {
    database.prepare("DELETE FROM admin_bootstrap_tokens WHERE token_hash = ?").run(tokenHash);
    console.error("Could not send the administrator setup email.", { message: error.message });
    res.status(502).json({ error: "The administrator setup email could not be delivered. Try again later." });
    return;
  }
  res.json({ ok: true });
});

app.post("/api/admin/bootstrap/confirm", rateLimit(10, 15 * 60 * 1000), requireAuth, (req, res) => {
  if (!ADMIN_BOOTSTRAP_EMAIL || req.user.email.toLowerCase() !== ADMIN_BOOTSTRAP_EMAIL) {
    res.status(403).json({ error: "This account is not eligible for administrator setup." });
    return;
  }
  const tokenHash = hashPasswordResetToken(req.body.token);
  if (!tokenHash) {
    res.status(400).json({ error: "Enter the one-time setup code from the email." });
    return;
  }

  const now = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    const existingAdmin = database.prepare("SELECT 1 FROM admin_users LIMIT 1").get();
    const setupToken = database.prepare(
      "SELECT user_id FROM admin_bootstrap_tokens WHERE token_hash = ? AND user_id = ? AND expires_at > ?"
    ).get(tokenHash, req.user.id, now);
    if (existingAdmin || !setupToken) {
      database.exec("ROLLBACK");
      res.status(existingAdmin ? 409 : 400).json({
        error: existingAdmin
          ? "Administrator setup has already been completed."
          : "That setup code is invalid or expired. Request a new one and try again."
      });
      return;
    }
    database.prepare("INSERT INTO admin_users (user_id, created_at) VALUES (?, ?)").run(req.user.id, now);
    database.prepare("DELETE FROM admin_bootstrap_tokens WHERE user_id = ?").run(req.user.id);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    if (String(error.message).includes("UNIQUE constraint failed")) {
      res.status(409).json({ error: "Administrator setup has already been completed." });
      return;
    }
    throw error;
  }
  res.json({ ok: true, isAdmin: true });
});

app.get("/api/admin/accounts", requireAuth, requireAdmin, (req, res) => {
  const limit = Number(req.query.limit ?? 25);
  const offset = Number(req.query.offset ?? 0);
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
    || !Number.isInteger(offset) || offset < 0 || offset > 1000000
    || (search && !/^[A-Za-z0-9@._+ -]{1,80}$/.test(search))) {
    res.status(400).json({ error: "Choose valid account filters and a page size from 1 to 100." });
    return;
  }
  const pattern = `%${search}%`;
  const accounts = database.prepare(
    `SELECT id, email, full_name AS fullName, phone, country,
       account_number AS accountNumber,
       balance_usd_cents AS balanceUsdCents, currency, account_status AS accountStatus,
       EXISTS (SELECT 1 FROM admin_users WHERE admin_users.user_id = users.id) AS isAdmin,
       onboarding_complete AS onboardingComplete, created_at AS createdAt
     FROM users
     WHERE ? = '' OR email LIKE ? COLLATE NOCASE OR full_name LIKE ? COLLATE NOCASE OR account_number LIKE ?
     ORDER BY created_at DESC LIMIT ? OFFSET ?`
  ).all(search, pattern, pattern, pattern, limit, offset);
  const total = database.prepare(
    `SELECT COUNT(*) AS count FROM users
     WHERE ? = '' OR email LIKE ? COLLATE NOCASE OR full_name LIKE ? COLLATE NOCASE OR account_number LIKE ?`
  ).get(search, pattern, pattern, pattern).count;
  const accountCount = database.prepare("SELECT COUNT(*) AS count FROM users").get().count;
  res.json({ accounts, total, accountCount });
});

app.get("/api/admin/summary", requireAuth, requireAdmin, (_req, res) => {
  const counts = database.prepare(
    `SELECT COUNT(*) AS total,
       SUM(CASE WHEN account_status = 'active' THEN 1 ELSE 0 END) AS active,
       SUM(CASE WHEN account_status = 'suspended' THEN 1 ELSE 0 END) AS suspended
     FROM users`
  ).get();
  res.json({ total: counts.total, active: counts.active || 0, suspended: counts.suspended || 0 });
});

app.get("/api/admin/account-actions", requireAuth, requireAdmin, (_req, res) => {
  const actions = database.prepare(
    `SELECT actions.target_account_number AS targetAccountNumber, actions.action_type AS actionType,
       actions.details, actions.created_at AS createdAt, admin.email AS adminEmail
     FROM admin_account_actions AS actions
     JOIN users AS admin ON admin.id = actions.admin_user_id
     ORDER BY actions.created_at DESC LIMIT 50`
  ).all().map((action) => ({ ...action, details: JSON.parse(action.details) }));
  res.json({ actions });
});

app.get("/api/admin/audit", requireAuth, requireAdmin, (req, res) => {
  const limit = Number(req.query.limit ?? 20);
  const offset = Number(req.query.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
    || !Number.isInteger(offset) || offset < 0 || offset > 1000000) {
    res.status(400).json({ error: "Choose a page size from 1 to 100 and a valid page offset." });
    return;
  }
  const actions = database.prepare(
    `SELECT admin_email AS adminEmail, action_type AS actionType,
       source_account_number AS sourceAccountNumber,
       destination_account_number AS destinationAccountNumber,
       amount_usd_cents AS amountUsdCents, note, created_at AS createdAt
     FROM admin_ledger_actions ORDER BY created_at DESC LIMIT ? OFFSET ?`
  ).all(limit, offset);
  const total = database.prepare("SELECT COUNT(*) AS count FROM admin_ledger_actions").get().count;
  res.json({ actions, total });
});

app.post("/api/admin/accounts", rateLimit(10, 15 * 60 * 1000), requireAuth, requireAdmin, async (req, res) => {
  const fullName = typeof req.body.fullName === "string" ? req.body.fullName.trim().replace(/\s+/g, " ") : "";
  const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const nameParts = fullName.split(" ");
  if (fullName.length < 3 || fullName.length > 100 || nameParts.length < 2
    || nameParts.some((part) => part.length < 1 || part.length > 50) || !isEmail(email)) {
    res.status(400).json({ error: "Enter a valid email address and first and last name." });
    return;
  }
  if (!emailDelivery.isConfigured) {
    res.status(503).json({ error: "Customer invitations are unavailable until email delivery is configured." });
    return;
  }
  if (database.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE").get(email)) {
    res.status(409).json({ error: "That email is already registered. Use resend setup instead." });
    return;
  }

  const userId = randomBytes(16).toString("hex");
  const now = new Date().toISOString();
  const passwordHash = await bcrypt.hash(randomBytes(32).toString("base64url"), PASSWORD_ROUNDS);
  const accountNumber = newAccountNumber();
  const username = newInternalUsername();
  const firstName = nameParts.shift();
  const lastName = nameParts.join(" ");
  const idempotencyKey = randomBytes(16).toString("hex");
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare(
      `INSERT INTO users (
        id, username, email, password_hash, full_name, first_name, last_name,
        country, account_number, onboarding_complete, created_at, password_changed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Ghana', ?, 0, ?, ?)`
    ).run(userId, username, email, passwordHash, fullName, firstName, lastName, accountNumber, now, now);
    database.prepare(
      `INSERT INTO admin_ledger_actions (
        id, idempotency_key, admin_user_id, admin_email, action_type,
        destination_user_id, destination_account_number, amount_usd_cents, note, created_at
      ) VALUES (?, ?, ?, ?, 'account_created', ?, ?, 0, '', ?)`
    ).run(randomUUID(), idempotencyKey, req.user.id, req.user.email, userId, accountNumber, now);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    if (String(error.message).includes("UNIQUE constraint failed")) {
      res.status(409).json({ error: "That email or account number is already in use." });
      return;
    }
    throw error;
  }

  const account = database.prepare(
    "SELECT id, email, full_name AS fullName, account_number AS accountNumber, balance_usd_cents AS balanceUsdCents, currency, onboarding_complete AS onboardingComplete, created_at AS createdAt FROM users WHERE id = ?"
  ).get(userId);
  try {
    const delivery = await sendAccountSetupEmail({ id: userId, email });
    res.status(201).json({ account, invitationSent: delivery.sent });
  } catch (error) {
    console.error("Could not send a new customer account setup email.", { message: error.message });
    res.status(201).json({ account, invitationSent: false });
  }
});

app.post("/api/admin/accounts/:userId/invitation", rateLimit(10, 15 * 60 * 1000), requireAuth, requireAdmin, async (req, res) => {
  if (!emailDelivery.isConfigured) {
    res.status(503).json({ error: "Customer invitations are unavailable until email delivery is configured." });
    return;
  }
  const user = database.prepare("SELECT id, email, onboarding_complete FROM users WHERE id = ?").get(req.params.userId);
  if (!user) {
    res.status(404).json({ error: "That account could not be found." });
    return;
  }
  if (user.onboarding_complete) {
    res.status(409).json({ error: "This customer's account setup is already complete." });
    return;
  }
  try {
    const delivery = await sendAccountSetupEmail(user);
    if (!delivery.sent) throw new Error("The email provider did not accept the invitation.");
  } catch (error) {
    console.error("Could not resend a customer account setup email.", { message: error.message });
    res.status(502).json({ error: "The account exists, but its setup email could not be delivered. Try again later." });
    return;
  }
  res.json({ ok: true });
});

app.patch("/api/admin/accounts/:userId", requireAuth, requireAdmin, (req, res) => {
  const user = database.prepare(
    `SELECT users.id, users.account_number, users.account_status,
       EXISTS (SELECT 1 FROM admin_users WHERE admin_users.user_id = users.id) AS isAdmin
     FROM users WHERE users.id = ?`
  ).get(req.params.userId);
  if (!user) {
    res.status(404).json({ error: "That account could not be found." });
    return;
  }
  if (user.isAdmin) {
    res.status(409).json({ error: "Administrator accounts cannot be changed here." });
    return;
  }

  const action = req.body.action;
  const now = new Date().toISOString();
  let actionType;
  let details;
  if (action === "suspend" || action === "reactivate") {
    const accountStatus = action === "suspend" ? "suspended" : "active";
    if (user.account_status === accountStatus) {
      res.json({ ok: true, accountStatus });
      return;
    }
    actionType = action;
    details = { accountStatus };
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("UPDATE users SET account_status = ? WHERE id = ?").run(accountStatus, user.id);
      if (action === "suspend") {
        database.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);
      }
      database.prepare(
        `INSERT INTO admin_account_actions
          (id, admin_user_id, target_user_id, target_account_number, action_type, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(randomUUID(), req.user.id, user.id, user.account_number, actionType, JSON.stringify(details), now);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    res.json({ ok: true, accountStatus });
    return;
  }

  if (action !== "edit") {
    res.status(400).json({ error: "Choose a supported account action." });
    return;
  }
  const validation = validateAdminCustomerUpdate(req.body);
  if (validation.error) {
    res.status(400).json({ error: validation.error });
    return;
  }
  const updated = validation.details;
  details = { fields: ["fullName", "phone", "country"] };
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare(
      `UPDATE users SET full_name = ?, first_name = ?, last_name = ?, phone = ?, country = ?
       WHERE id = ?`
    ).run(updated.fullName, updated.firstName, updated.lastName, updated.phone, updated.country, user.id);
    database.prepare(
      `INSERT INTO admin_account_actions
        (id, admin_user_id, target_user_id, target_account_number, action_type, details, created_at)
       VALUES (?, ?, ?, ?, 'edit', ?, ?)`
    ).run(randomUUID(), req.user.id, user.id, user.account_number, JSON.stringify(details), now);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  res.json({ ok: true });
});

app.post("/api/admin/accounts/:userId/password-reset", rateLimit(10, 15 * 60 * 1000), requireAuth, requireAdmin, async (req, res) => {
  if (!emailDelivery.isConfigured) {
    res.status(503).json({ error: "Password reset email is unavailable until email delivery is configured." });
    return;
  }
  const user = database.prepare(
    `SELECT users.id, users.email, users.account_number,
       EXISTS (SELECT 1 FROM admin_users WHERE admin_users.user_id = users.id) AS isAdmin
     FROM users WHERE users.id = ?`
  ).get(req.params.userId);
  if (!user) {
    res.status(404).json({ error: "That account could not be found." });
    return;
  }
  if (user.isAdmin) {
    res.status(409).json({ error: "Administrator passwords cannot be reset from customer management." });
    return;
  }

  const { token, tokenHash } = createPasswordResetToken();
  const createdAt = new Date();
  const now = createdAt.toISOString();
  const expiresAt = new Date(createdAt.getTime() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();
  database.prepare("DELETE FROM password_reset_tokens WHERE user_id = ? OR expires_at <= ?")
    .run(user.id, now);
  database.prepare(
    "INSERT INTO password_reset_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
  ).run(tokenHash, user.id, now, expiresAt);
  try {
    const delivery = await emailDelivery.send({
      to: user.email,
      subject: "Your GITB password reset code",
      text: `An administrator requested a password reset for your GITB account. Use this one-time code to set a new password:\n\n${token}\n\nThe code expires in 30 minutes. If you did not expect this, contact support.`
    });
    if (!delivery.sent) throw new Error("The email provider did not accept the password reset message.");
  } catch (error) {
    database.prepare("DELETE FROM password_reset_tokens WHERE token_hash = ?").run(tokenHash);
    console.error("Could not send an administrator-requested password reset email.", { message: error.message });
    res.status(502).json({ error: "The password reset email could not be delivered. Try again later." });
    return;
  }
  database.prepare(
    `INSERT INTO admin_account_actions
      (id, admin_user_id, target_user_id, target_account_number, action_type, details, created_at)
     VALUES (?, ?, ?, ?, 'password_reset', '{}', ?)`
  ).run(randomUUID(), req.user.id, user.id, user.account_number, new Date().toISOString());
  res.json({ ok: true });
});

app.delete("/api/admin/accounts/:userId", requireAuth, requireAdmin, (req, res) => {
  const user = database.prepare(
    `SELECT users.id, users.account_number,
       EXISTS (SELECT 1 FROM admin_users WHERE admin_users.user_id = users.id) AS isAdmin
     FROM users WHERE users.id = ?`
  ).get(req.params.userId);
  if (!user) {
    res.status(404).json({ error: "That account could not be found." });
    return;
  }
  if (user.id === req.user.id || user.isAdmin) {
    res.status(409).json({ error: "Administrator accounts cannot be deleted here." });
    return;
  }

  const attachmentRows = database.prepare(
    "SELECT attachments FROM support_tickets WHERE user_id = ?"
  ).all(user.id);
  const attachmentPaths = attachmentRows.flatMap((row) => JSON.parse(row.attachments))
    .map((attachment) => {
      if (typeof attachment.storageKey !== "string") {
        throw new Error("A support attachment has invalid stored metadata.");
      }
      const filePath = resolve(SUPPORT_ATTACHMENT_DIR, attachment.storageKey);
      if (!filePath.startsWith(`${SUPPORT_ATTACHMENT_DIR}${sep}`)) {
        throw new Error("A support attachment path is outside the private attachment directory.");
      }
      return filePath;
    });
  const now = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare(
      `INSERT INTO admin_account_actions
        (id, admin_user_id, target_user_id, target_account_number, action_type, details, created_at)
       VALUES (?, ?, ?, ?, 'delete', '{}', ?)`
    ).run(randomUUID(), req.user.id, user.id, user.account_number, now);
    database.prepare("DELETE FROM users WHERE id = ?").run(user.id);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  for (const filePath of attachmentPaths) {
    try {
      unlinkSync(filePath);
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error("Customer account was deleted, but a private support attachment could not be removed.", {
          accountNumber: user.account_number,
          message: error.message
        });
        res.status(500).json({ error: "The account was deleted, but private attachment cleanup failed. Contact support." });
        return;
      }
    }
  }
  res.json({ ok: true });
});

app.post("/api/admin/ledger", rateLimit(20, 15 * 60 * 1000), requireAuth, requireAdmin, async (req, res) => {
  const validation = validateAdminLedgerInput(req.body);
  const idempotencyKey = typeof req.body.idempotencyKey === "string" ? req.body.idempotencyKey : "";
  if (validation.error) {
    res.status(400).json({ error: validation.error });
    return;
  }
  if (!/^[a-f\d]{32}$/i.test(idempotencyKey)) {
    res.status(400).json({ error: "Refresh the form and submit the ledger action again." });
    return;
  }
  const action = validation.action;
  let exchangeRate = null;
  if (action.currency === "GHS") {
    try {
      const quote = await getUsdGhsRate();
      exchangeRate = quote.rate;
    } catch (error) {
      console.error("Could not retrieve the reference rate for an administrator ledger action.", { message: error.message });
      res.status(502).json({ error: "The current USD/GHS reference rate is unavailable. Try again later." });
      return;
    }
  }
  const amountUsdCents = adminAmountToUsdCents(action.amount, action.currency, exchangeRate);
  if (amountUsdCents === null) {
    res.status(400).json({ error: "Enter a valid amount in the selected currency." });
    return;
  }
  const source = action.sourceAccountNumber
    ? database.prepare("SELECT id, account_number, balance_usd_cents FROM users WHERE account_number = ?").get(action.sourceAccountNumber)
    : null;
  const destination = database.prepare(
    "SELECT id, account_number, balance_usd_cents FROM users WHERE account_number = ?"
  ).get(action.destinationAccountNumber);
  if ((action.type === "transfer" && !source) || !destination) {
    res.status(404).json({ error: "The source or destination account could not be found." });
    return;
  }

  const actionId = randomUUID();
  const now = new Date().toISOString();
  const presentation = createAdminLedgerPresentation({
    actionId,
    type: action.type,
    amountUsdCents,
    amount: action.amount,
    currency: action.currency,
    note: action.note,
    sourceUserId: source?.id || null,
    sourceAccountNumber: source?.account_number || null,
    destinationUserId: destination.id,
    destinationAccountNumber: destination.account_number,
    adminUserId: req.user.id,
    createdAt: now,
    destinationBalanceUsdCents: destination.balance_usd_cents + amountUsdCents
  });
  database.exec("BEGIN IMMEDIATE");
  try {
    const existing = database.prepare(
      `SELECT id, admin_user_id, action_type, source_user_id, destination_user_id,
         amount_usd_cents, note
       FROM admin_ledger_actions WHERE idempotency_key = ?`
    ).get(idempotencyKey);
    if (existing) {
      const matches = existing.admin_user_id === req.user.id
        && existing.action_type === action.type
        && existing.source_user_id === (source?.id || null)
        && existing.destination_user_id === destination.id
        && existing.amount_usd_cents === amountUsdCents
        && existing.note === action.note;
      database.exec("ROLLBACK");
      if (!matches) {
        res.status(409).json({ error: "This ledger submission key was already used for a different action." });
        return;
      }
      res.json({ ok: true, replayed: true, actionId: existing.id });
      return;
    }

    const currentDestination = database.prepare(
      "SELECT balance_usd_cents FROM users WHERE id = ?"
    ).get(destination.id);
    if (!currentDestination) {
      database.exec("ROLLBACK");
      res.status(404).json({ error: "The destination account could not be found." });
      return;
    }
    if (currentDestination.balance_usd_cents > Number.MAX_SAFE_INTEGER - amountUsdCents) {
      database.exec("ROLLBACK");
      res.status(409).json({ error: "This action would exceed the supported account balance limit." });
      return;
    }
    if (action.type === "transfer") {
      const currentSource = database.prepare(
        "SELECT balance_usd_cents, account_number FROM users WHERE id = ?"
      ).get(source.id);
      if (!currentSource) {
        database.exec("ROLLBACK");
        res.status(404).json({ error: "The source account could not be found." });
        return;
      }
      if (currentSource.balance_usd_cents < amountUsdCents) {
        database.exec("ROLLBACK");
        res.status(409).json({ error: "The source account has insufficient balance for this transfer." });
        return;
      }
      database.prepare("UPDATE users SET balance_usd_cents = balance_usd_cents - ? WHERE id = ?")
        .run(amountUsdCents, source.id);
    }
    database.prepare("UPDATE users SET balance_usd_cents = balance_usd_cents + ? WHERE id = ?")
      .run(amountUsdCents, destination.id);

    if (source) {
      database.prepare(
        `INSERT INTO transactions (id, user_id, description, direction, amount_usd_cents, status, created_at)
         VALUES (?, ?, ?, 'out', ?, 'completed', ?)`
      ).run(
        randomUUID(),
        source.id,
        presentation.debitDescription,
        amountUsdCents,
        now
      );
    }
    database.prepare(
      `INSERT INTO transactions (id, user_id, description, direction, amount_usd_cents, status, created_at)
       VALUES (?, ?, ?, 'in', ?, 'completed', ?)`
    ).run(
      randomUUID(),
      destination.id,
      presentation.creditDescription,
      amountUsdCents,
      now
    );
    database.prepare(
      `INSERT INTO admin_ledger_actions (
        id, idempotency_key, admin_user_id, admin_email, action_type,
        source_user_id, source_account_number, destination_user_id,
        destination_account_number, amount_usd_cents, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      actionId,
      idempotencyKey.toLowerCase(),
      req.user.id,
      req.user.email,
      action.type,
      source?.id || null,
      source?.account_number || null,
      destination.id,
      destination.account_number,
      amountUsdCents,
      action.note,
      now
    );
    const insertNotification = database.prepare(
      `INSERT INTO notifications (
        id, user_id, event_type, title, message, related_type, related_id, created_at
      ) VALUES (?, ?, 'ledger_action', ?, ?, 'admin_ledger_action', ?, ?)`
    );
    for (const notification of presentation.notifications) {
      insertNotification.run(
        randomUUID(),
        notification.userId,
        notification.title,
        notification.message,
        notification.relatedId,
        now
      );
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  res.json({ ok: true, replayed: false, actionId, emailConfigured: emailDelivery.isConfigured });
  void processPendingNotificationEmails().catch((error) => {
    console.error("Could not process notification email delivery after an admin ledger action.", error);
  });
});

app.post("/api/auth/register", rateLimit(5, 15 * 60 * 1000), async (req, res) => {
  const firstName = typeof req.body.firstName === "string" ? req.body.firstName.trim() : "";
  const lastName = typeof req.body.lastName === "string" ? req.body.lastName.trim() : "";
  const fullName = `${firstName} ${lastName}`.trim();
  const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const phone = typeof req.body.phone === "string" ? req.body.phone.trim() : "";
  const country = req.body.country;
  delete req.body.ghanaCardNumber;
  const password = req.body.password;
  if (firstName.length < 2 || firstName.length > 50 || lastName.length < 2 || lastName.length > 50 || fullName.length > 100) {
    res.status(400).json({ error: "Enter a first and last name (2–50 characters each)." });
    return;
  }
  if (!isEmail(email)) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  if (!isPhone(phone)) {
    res.status(400).json({ error: "Enter a valid phone number with 7–15 digits." });
    return;
  }
  if (!isCountry(country)) {
    res.status(400).json({ error: "Choose a country from the list." });
    return;
  }
  if (invalidPassword(password)) {
    res.status(400).json({ error: "Password must be at least 8 characters and no more than 72 UTF-8 bytes." });
    return;
  }
  if (database.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE").get(email)) {
    res.status(409).json({ error: "That email is already registered on this local app." });
    return;
  }

  const userId = randomBytes(16).toString("hex");
  const internalUsername = newInternalUsername();
  const now = new Date().toISOString();
  const passwordHash = await bcrypt.hash(password, PASSWORD_ROUNDS);
  database.prepare(
    `INSERT INTO users (
       id, username, email, password_hash, full_name, first_name, last_name,
       phone, country, account_number,
       created_at, last_login_at, password_changed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    userId, internalUsername, email, passwordHash, fullName, firstName, lastName,
    phone, country, newAccountNumber(), now, now, now
  );
  createSession(userId, res);
  res.status(201).json({ user: getUserById(userId) });
});

app.post("/api/auth/password-reset", rateLimit(5, 15 * 60 * 1000), async (req, res) => {
  const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (!isEmail(email)) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  if (!emailDelivery.isConfigured) {
    res.status(503).json({ error: "Password recovery is unavailable until email delivery is configured on the server." });
    return;
  }

  const user = database.prepare("SELECT id, email FROM users WHERE email = ? COLLATE NOCASE").get(email);
  if (user) {
    const { token, tokenHash } = createPasswordResetToken();
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();
    database.prepare("DELETE FROM password_reset_tokens WHERE user_id = ? OR expires_at <= ?")
      .run(user.id, createdAt.toISOString());
    database.prepare(
      "INSERT INTO password_reset_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
    ).run(tokenHash, user.id, createdAt.toISOString(), expiresAt);

    try {
      const delivery = await emailDelivery.send({
        to: user.email,
        subject: "Your GITB password reset code",
        text: `Use this one-time code to reset your GITB password:\n\n${token}\n\nThe code expires in 30 minutes. If you did not request a reset, you can ignore this email.`
      });
      if (!delivery.sent) throw new Error("The email provider did not accept the password reset message.");
    } catch (error) {
      console.error("Could not send a password reset email.", { message: error.message });
    }
  }

  res.json({ ok: true, message: "If an account exists for that email, a reset code may arrive shortly." });
});

app.post("/api/auth/password-reset/confirm", rateLimit(10, 15 * 60 * 1000), async (req, res) => {
  const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const tokenHash = hashPasswordResetToken(req.body.token);
  const newPassword = req.body.newPassword;
  if (!isEmail(email) || !tokenHash) {
    res.status(400).json({ error: "Enter the email address and reset code from the message." });
    return;
  }
  if (invalidPassword(newPassword)) {
    res.status(400).json({ error: "New password must be at least 8 characters and no more than 72 UTF-8 bytes." });
    return;
  }

  const now = new Date().toISOString();
  const matchingToken = database.prepare(
    `SELECT tokens.user_id FROM password_reset_tokens AS tokens
     JOIN users ON users.id = tokens.user_id
     WHERE tokens.token_hash = ? AND users.email = ? COLLATE NOCASE AND tokens.expires_at > ?`
  ).get(tokenHash, email, now);
  if (!matchingToken) {
    res.status(400).json({ error: "That reset code is invalid or expired. Request a new one and try again." });
    return;
  }

  const passwordHash = await bcrypt.hash(newPassword, PASSWORD_ROUNDS);
  database.exec("BEGIN IMMEDIATE");
  try {
    const currentToken = database.prepare(
      `SELECT tokens.user_id FROM password_reset_tokens AS tokens
       JOIN users ON users.id = tokens.user_id
       WHERE tokens.token_hash = ? AND users.email = ? COLLATE NOCASE AND tokens.expires_at > ?`
    ).get(tokenHash, email, new Date().toISOString());
    if (!currentToken) {
      database.exec("ROLLBACK");
      res.status(400).json({ error: "That reset code is invalid or expired. Request a new one and try again." });
      return;
    }
    database.prepare(
      "UPDATE users SET password_hash = ?, password_changed_at = ?, onboarding_complete = 1 WHERE id = ?"
    ).run(passwordHash, now, currentToken.user_id);
    database.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").run(currentToken.user_id);
    database.prepare("DELETE FROM sessions WHERE user_id = ?").run(currentToken.user_id);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  res.json({ ok: true });
});

app.post("/api/auth/login", rateLimit(10, 15 * 60 * 1000), async (req, res) => {
  const identity = typeof req.body.identity === "string" ? req.body.identity : "";
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const userRow = identity ? getUserByIdentity(identity) : null;
  if (!userRow || !(await bcrypt.compare(password, userRow.password_hash))) {
    res.status(401).json({ error: "Email/account number or password is incorrect." });
    return;
  }
  if (userRow.account_status === "suspended") {
    res.status(403).json({ error: "This account is suspended. Contact support for assistance." });
    return;
  }
  const now = new Date().toISOString();
  database.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(now, userRow.id);
  database.prepare("DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?").run(userRow.id, now);
  createSession(userRow.id, res);
  res.json({ user: getUserById(userRow.id) });
});

app.get("/api/auth/me", (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    res.json({ user: null });
    return;
  }
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const session = database.prepare(
    "SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?"
  ).get(tokenHash, new Date().toISOString());
  if (!session) {
    clearSessionCookie(res);
    res.json({ user: null });
    return;
  }
  res.json({ user: getUserById(session.user_id) });
});

app.post("/api/auth/logout", (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (/^[A-Za-z0-9_-]{43}$/.test(token)) {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get("/api/dashboard", requireAuth, (req, res) => {
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const totals = database.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN direction = 'in' THEN amount_usd_cents ELSE 0 END), 0) AS money_in,
       COALESCE(SUM(CASE WHEN direction = 'out' THEN amount_usd_cents ELSE 0 END), 0) AS money_out
     FROM transactions
     WHERE user_id = ? AND status = 'completed' AND created_at >= ?`
  ).get(req.user.id, monthStart.toISOString());
  const transactions = database.prepare(
    `SELECT description, direction, amount_usd_cents, status, created_at
     FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 8`
  ).all(req.user.id);
  res.json({
    user: req.user,
    moneyInUsdCents: totals.money_in,
    moneyOutUsdCents: totals.money_out,
    transactions
  });
});

app.get("/api/transactions", requireAuth, (req, res) => {
  const limitValue = req.query.limit === undefined ? "25" : req.query.limit;
  const offsetValue = req.query.offset === undefined ? "0" : req.query.offset;
  const limit = Number(limitValue);
  const offset = Number(offsetValue);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
    || !Number.isInteger(offset) || offset < 0 || offset > 1000000) {
    res.status(400).json({ error: "Choose a page size from 1 to 100 and a valid page offset." });
    return;
  }
  const transactions = database.prepare(
    `SELECT description, direction, amount_usd_cents, status, created_at
     FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`
  ).all(req.user.id, limit, offset);
  const total = database.prepare(
    "SELECT COUNT(*) AS count FROM transactions WHERE user_id = ?"
  ).get(req.user.id).count;
  res.json({ transactions, total });
});

app.get("/api/financial-requests", requireAuth, (req, res) => {
  const requests = database.prepare(
    `SELECT id, reference, request_type, details, status, created_at
     FROM financial_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`
  ).all(req.user.id).map((request) => ({
    ...request,
    details: JSON.parse(request.details)
  }));
  res.json({ requests });
});

app.patch("/api/financial-requests/:requestId/cancel", requireAuth, (req, res) => {
  const updated = database.prepare(
    `UPDATE financial_requests SET status = 'cancelled'
     WHERE id = ? AND user_id = ? AND status = 'pending'`
  ).run(req.params.requestId, req.user.id);
  if (updated.changes === 1) {
    res.json({ ok: true, status: "cancelled" });
    void processPendingNotificationEmails().catch((error) => {
      console.error("Could not process notification email delivery.", error);
    });
    return;
  }
  const existing = database.prepare(
    "SELECT status FROM financial_requests WHERE id = ? AND user_id = ?"
  ).get(req.params.requestId, req.user.id);
  if (!existing) {
    res.status(404).json({ error: "That request could not be found." });
    return;
  }
  res.status(409).json({ error: "Only pending requests can be cancelled." });
});

app.post("/api/financial-requests", rateLimit(10, 15 * 60 * 1000), requireAuth, async (req, res) => {
  const requestType = req.body.requestType;
  const validation = validateFinancialRequest(requestType, req.body.details, req.user);
  if (validation.error) {
    res.status(400).json({ error: validation.error });
    return;
  }
  if (requestType === "transfer") {
    const requestId = req.body.requestId === undefined ? randomUUID() : req.body.requestId;
    if (typeof requestId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      res.status(400).json({ error: "Refresh the transfer form and try again." });
      return;
    }

    let exchangeRate = null;
    let exchangeRateDate = null;
    if (validation.details.currency === "GHS") {
      try {
        const quote = await getUsdGhsRate();
        exchangeRate = quote.rate;
        exchangeRateDate = quote.date;
      } catch (error) {
        console.error("Could not retrieve the reference rate for a transfer.", { message: error.message });
        res.status(502).json({ error: "The current USD/GHS reference rate is unavailable. Try again later." });
        return;
      }
    }
    const amountUsdCents = transferAmountToUsdCents(
      validation.details.amount,
      validation.details.currency,
      exchangeRate
    );
    if (amountUsdCents === null) {
      res.status(400).json({ error: "Enter a valid transfer amount in your account currency." });
      return;
    }

    const details = { ...validation.details, amountUsdCents, exchangeRate, exchangeRateDate };
    const createdAt = new Date().toISOString();
    const reference = `GITB-RQ-${randomBytes(5).toString("hex").toUpperCase()}`;
    try {
      const result = applySqliteCustomerTransfer(database, {
        requestId,
        reference,
        senderId: req.user.id,
        recipientAccountNumber: details.recipientAccountNumber,
        recipientName: details.recipientName,
        amountUsdCents,
        details,
        createdAt
      });
      res.status(result.replayed ? 200 : 201).json({
        request: result.request,
        user: getUserById(req.user.id),
        replayed: result.replayed
      });
      void processPendingNotificationEmails().catch((error) => {
        console.error("Could not process notification email delivery.", error);
      });
    } catch (error) {
      if (!(error instanceof CustomerTransferError)) throw error;
      const status = error.code === "account_not_found" ? 404
        : error.code === "insufficient_funds" || error.code === "balance_limit" || error.code === "idempotency_conflict" ? 409
          : 400;
      res.status(status).json({ error: error.message });
    }
    return;
  }

  const id = randomBytes(12).toString("hex");
  const reference = `GITB-RQ-${randomBytes(5).toString("hex").toUpperCase()}`;
  const createdAt = new Date().toISOString();
  const details = JSON.stringify(validation.details);
  database.prepare(
    `INSERT INTO financial_requests (id, reference, user_id, request_type, details, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, reference, req.user.id, requestType, details, createdAt);
  res.status(201).json({
    request: { id, reference, request_type: requestType, details: validation.details, status: "pending", created_at: createdAt }
  });
  void processPendingNotificationEmails().catch((error) => {
    console.error("Could not process notification email delivery.", error);
  });
});

app.post("/api/withdrawals", rateLimit(5, 15 * 60 * 1000), requireAuth, (req, res) => {
  const result = validateWithdrawalAttempt(req.body);
  res.status(result.status).json({ error: result.error, code: result.code });
});

app.get("/api/tickets", requireAuth, (req, res) => {
  const tickets = database.prepare(
    `SELECT id, reference, topic, subject, message, attachments, status, created_at
     FROM support_tickets WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`
  ).all(req.user.id).map((ticket) => ({
    id: ticket.id,
    reference: ticket.reference,
    topic: ticket.topic,
    subject: ticket.subject,
    message: ticket.message,
    attachments: JSON.parse(ticket.attachments).map((attachment, index) => ({
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      url: `/api/tickets/${encodeURIComponent(ticket.id)}/attachments/${index}`
    })),
    status: ticket.status,
    createdAt: ticket.created_at
  }));
  res.json({ tickets });
});

app.get("/api/tickets/:ticketId/attachments/:index", requireAuth, (req, res) => {
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0 || index >= 3) {
    res.status(404).json({ error: "That attachment could not be found." });
    return;
  }
  const ticket = database.prepare(
    "SELECT attachments FROM support_tickets WHERE id = ? AND user_id = ?"
  ).get(req.params.ticketId, req.user.id);
  const attachment = ticket ? JSON.parse(ticket.attachments)[index] : null;
  if (!attachment || typeof attachment.storageKey !== "string"
    || resolve(SUPPORT_ATTACHMENT_DIR, attachment.storageKey).slice(0, SUPPORT_ATTACHMENT_DIR.length + 1)
      !== `${SUPPORT_ATTACHMENT_DIR}${sep}`) {
    res.status(404).json({ error: "That attachment could not be found." });
    return;
  }
  const filePath = resolve(SUPPORT_ATTACHMENT_DIR, attachment.storageKey);
  try {
    const file = readFileSync(filePath);
    res.set("X-Content-Type-Options", "nosniff");
    res.type(attachment.mimeType).attachment(attachment.name).send(file);
  } catch (error) {
    if (error.code === "ENOENT") {
      res.status(404).json({ error: "That attachment could not be found." });
      return;
    }
    throw error;
  }
});

app.post("/api/tickets", rateLimit(5, 15 * 60 * 1000), requireAuth, async (req, res) => {
  const topic = req.body.topic;
  const subject = typeof req.body.subject === "string" ? req.body.subject.trim() : "";
  const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
  const attachmentValidation = validateSupportAttachments(req.body.attachments);
  if (typeof topic !== "string" || !SUPPORT_TOPICS.has(topic)) {
    res.status(400).json({ error: "Choose a support topic from the list." });
    return;
  }
  if (subject.length < 5 || subject.length > 120 || message.length < 10 || message.length > 2000) {
    res.status(400).json({ error: "Enter a subject (5–120 characters) and message (10–2,000 characters)." });
    return;
  }
  if (attachmentValidation.error) {
    res.status(400).json({ error: attachmentValidation.error });
    return;
  }
  const id = randomBytes(12).toString("hex");
  const reference = `GITB-${id.slice(0, 8).toUpperCase()}`;
  const createdAt = new Date().toISOString();
  const storedAttachments = [];
  try {
    for (const [index, attachment] of attachmentValidation.attachments.entries()) {
      const storageKey = `${req.user.id}-${id}-${index}-${randomBytes(4).toString("hex")}.${attachment.extension}`;
      writeFileSync(resolve(SUPPORT_ATTACHMENT_DIR, storageKey), attachment.buffer, { flag: "wx" });
      storedAttachments.push({
        name: attachment.name,
        mimeType: attachment.mimeType,
        size: attachment.size,
        storageKey
      });
    }
    database.prepare(
      `INSERT INTO support_tickets (id, reference, user_id, topic, subject, message, attachments, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, reference, req.user.id, topic, subject, message, JSON.stringify(storedAttachments), createdAt);
  } catch (error) {
    for (const attachment of storedAttachments) {
      try {
        unlinkSync(resolve(SUPPORT_ATTACHMENT_DIR, attachment.storageKey));
      } catch (cleanupError) {
        console.error("Could not clean up an incomplete support attachment.", cleanupError);
      }
    }
    throw error;
  }

  let staffEmailSent = false;
  try {
    const result = await emailDelivery.send({
      to: process.env.SUPPORT_EMAIL_TO,
      subject: `New GITB support ticket ${reference}: ${subject}`,
      text: `A new support ticket was submitted.\n\nReference: ${reference}\nTopic: ${topic}\nSubject: ${subject}\nCustomer: ${req.user.fullName} (${req.user.email})\n\nMessage:\n${message}`,
      attachments: attachmentValidation.attachments.map((attachment) => ({
        filename: attachment.name,
        content: attachment.buffer.toString("base64"),
        content_type: attachment.mimeType
      }))
    });
    staffEmailSent = result.sent;
  } catch (error) {
    console.error("Could not notify support about a new ticket.", { ticketId: id, message: error.message });
  }

  res.status(201).json({
    ticket: { id, reference, topic, subject, status: "open", createdAt },
    staffEmailSent,
    emailConfigured: emailDelivery.isConfigured && Boolean(process.env.SUPPORT_EMAIL_TO)
  });
  void processPendingNotificationEmails().catch((error) => {
    console.error("Could not process notification email delivery.", error);
  });
});

app.get("/api/notifications", requireAuth, (req, res) => {
  const notifications = database.prepare(
    `SELECT id, title, message, related_type, related_id, read_at, created_at
     FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`
  ).all(req.user.id).map((notification) => ({
    id: notification.id,
    title: notification.title,
    message: normalizeUsdAmountText(notification.message),
    relatedType: notification.related_type,
    relatedId: notification.related_id,
    isRead: notification.read_at !== null,
    createdAt: notification.created_at
  }));
  const unreadCount = database.prepare(
    "SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL"
  ).get(req.user.id).count;
  res.json({ notifications, unreadCount, emailEnabled: emailDelivery.isConfigured });
});

app.patch("/api/notifications/:notificationId", requireAuth, (req, res) => {
  if (typeof req.body.isRead !== "boolean") {
    res.status(400).json({ error: "Choose whether the notification should be read." });
    return;
  }
  const readAt = req.body.isRead ? new Date().toISOString() : null;
  const result = database.prepare(
    "UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?"
  ).run(readAt, req.params.notificationId, req.user.id);
  if (result.changes === 0) {
    res.status(404).json({ error: "That notification could not be found." });
    return;
  }
  res.json({ ok: true, isRead: req.body.isRead });
});

app.post("/api/notifications/read-all", requireAuth, (req, res) => {
  const readAt = new Date().toISOString();
  const result = database.prepare(
    "UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL"
  ).run(readAt, req.user.id);
  res.json({ ok: true, updated: result.changes });
});

app.put("/api/profile", requireAuth, (req, res) => {
  const fullName = typeof req.body.fullName === "string" ? req.body.fullName.trim() : "";
  const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const phone = typeof req.body.phone === "string" ? req.body.phone.trim() : "";
  const country = req.body.country;
  const address = typeof req.body.address === "string" ? req.body.address.trim() : "";
  const currency = req.body.currency;
  const avatarDataUrl = req.body.avatarDataUrl;
  if (fullName.length < 2 || fullName.length > 100 || !isEmail(email)) {
    res.status(400).json({ error: "Check your name and email address." });
    return;
  }
  if (phone && !isPhone(phone)) {
    res.status(400).json({ error: "Enter a valid phone number with 7–15 digits." });
    return;
  }
  if (!isCountry(country)) {
    res.status(400).json({ error: "Choose a country from the list." });
    return;
  }
  if (address.length > 240) {
    res.status(400).json({ error: "Address must be no more than 240 characters." });
    return;
  }
  if (currency !== "USD" && currency !== "GHS") {
    res.status(400).json({ error: "Choose USD or GHS as your display currency." });
    return;
  }
  if (avatarDataUrl !== null && avatarDataUrl !== undefined
    && (typeof avatarDataUrl !== "string"
      || avatarDataUrl.length > 7 * 1024 * 1024
      || !/^data:image\/(?:png|jpeg|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(avatarDataUrl))) {
    res.status(400).json({ error: "Choose a valid PNG, JPG, or GIF profile image smaller than 5 MB." });
    return;
  }
  const duplicate = database.prepare(
    "SELECT 1 FROM users WHERE id != ? AND email = ? COLLATE NOCASE"
  ).get(req.user.id, email);
  if (duplicate) {
    res.status(409).json({ error: "That email is already used by another local account." });
    return;
  }
  const [firstName, ...lastNameParts] = fullName.split(/\s+/);
  database.prepare(
    `UPDATE users SET email = ?, full_name = ?, first_name = ?, last_name = ?,
      phone = ?, country = ?, address = ?, avatar_data_url = ?, currency = ? WHERE id = ?`
  ).run(
    email, fullName, firstName, lastNameParts.join(" "), phone, country,
    address, avatarDataUrl ?? req.user.avatarDataUrl, currency, req.user.id
  );
  res.json({ user: getUserById(req.user.id) });
});

app.patch("/api/profile/currency", requireAuth, (req, res) => {
  const currency = req.body.currency;
  if (currency !== "USD" && currency !== "GHS") {
    res.status(400).json({ error: "Choose USD or GHS as your display currency." });
    return;
  }
  database.prepare("UPDATE users SET currency = ? WHERE id = ?").run(currency, req.user.id);
  res.json({ user: getUserById(req.user.id) });
});

app.post("/api/auth/change-password", requireAuth, async (req, res) => {
  const currentPassword = typeof req.body.currentPassword === "string" ? req.body.currentPassword : "";
  const newPassword = req.body.newPassword;
  const row = database.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user.id);
  if (!row || !(await bcrypt.compare(currentPassword, row.password_hash))) {
    res.status(400).json({ error: "Your current password is incorrect." });
    return;
  }
  if (invalidPassword(newPassword)) {
    res.status(400).json({ error: "New password must be at least 8 characters and no more than 72 UTF-8 bytes." });
    return;
  }
  const passwordHash = await bcrypt.hash(newPassword, PASSWORD_ROUNDS);
  const now = new Date().toISOString();
  database.prepare("UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?")
    .run(passwordHash, now, req.user.id);
  database.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
    .run(req.user.id, req.sessionTokenHash);
  res.json({ ok: true, passwordChangedAt: now });
});

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});

app.use((error, _req, res, _next) => {
  console.error("Local API request failed.", error);
  if (res.headersSent) return;
  res.status(500).json({ error: "The local server could not complete that request." });
});

const port = Number(process.env.PORT || process.env.API_PORT || 3001);
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`Local app listening on http://0.0.0.0:${port}`);
});
if (emailDelivery.isConfigured || smsDelivery.isConfigured) {
  const notificationEmailTimer = setInterval(() => {
    void processPendingNotificationEmails().catch((error) => {
      console.error("Could not process notification email delivery.", error);
    });
  }, 15000);
  notificationEmailTimer.unref();
  void processPendingNotificationEmails().catch((error) => {
    console.error("Could not process notification email delivery.", error);
  });
}

function shutdown() {
  server.close(() => {
    database.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
