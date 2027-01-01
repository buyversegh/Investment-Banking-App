import bcrypt from "bcryptjs";
import express from "express";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import {
  createEmailDelivery,
  createNotificationEmail,
  normalizeUsdAmountText
} from "./email-delivery.js";
import { createSmsDelivery, createSmsNotificationMessage } from "./sms-delivery.js";
import { validateAdminCustomerUpdate } from "./admin-account-management.js";
import { transferAmountToUsdCents } from "./customer-transfers.js";
import { canCancelFinancialRequest, validateFinancialRequest } from "./financial-requests.js";
import { createPasswordResetToken, hashPasswordResetToken, PASSWORD_RESET_TOKEN_TTL_MS } from "./password-reset.js";
import { adminAmountToUsdCents, validateAdminLedgerInput } from "./admin-ledger.js";
import { validateSupportAttachments } from "./support-attachments.js";
import { getUsdGhsRate, registerExchangeRateRoute } from "./exchange-rates.js";
import { getNotificationUsdGhsRate } from "./notification-currency.js";
import { validateWithdrawalAttempt } from "./withdrawals.js";

const supabaseUrl = process.env.SUPABASE_URL;
const publicKey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
if (!supabaseUrl || !publicKey || !serviceKey) {
  throw new Error(
    "Supabase mode needs SUPABASE_URL, SUPABASE_ANON_KEY (or SUPABASE_PUBLISHABLE_KEY), "
    + "and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY) in .env."
  );
}

const SESSION_COOKIE = "gitb_local_session";
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const SUPPORT_ATTACHMENT_BUCKET = "support-ticket-attachments";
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
const authOptions = {
  auth: {
    autoRefreshToken: false,
    detectSessionInUrl: false,
    persistSession: false
  }
};
const admin = createClient(supabaseUrl, serviceKey, authOptions);
const app = express();
const distDirectory = resolve("dist");
if (existsSync(distDirectory)) {
  app.use(express.static(distDirectory, { index: false }));
}
const loginAttempts = new Map();
const sessionRefreshes = new Map();

app.disable("x-powered-by");
app.use(express.json({ limit: "8mb" }));
registerExchangeRateRoute(app);

function authClient() {
  return createClient(supabaseUrl, publicKey, authOptions);
}

function databaseError(error, operation) {
  if (!error) return;
  const wrapped = new Error(`${operation}: ${error.message}`);
  wrapped.code = error.code;
  wrapped.status = error.status;
  throw wrapped;
}

async function insertAdminAccountAction({
  adminUserId,
  targetUserId,
  targetAccountNumber,
  actionType,
  details = {}
}) {
  const { error } = await admin.from("admin_account_actions").insert({
    admin_user_id: adminUserId,
    target_user_id: targetUserId,
    target_account_number: targetAccountNumber,
    action_type: actionType,
    details
  });
  databaseError(error, "Could not record the administrator account action");
}

let processingNotificationEmails = false;

async function processPendingNotificationEmails() {
  if ((!emailDelivery.isConfigured && !smsDelivery.isConfigured) || processingNotificationEmails) return;
  processingNotificationEmails = true;
  try {
    if (emailDelivery.isConfigured) {
      const { data: pendingEmails, error } = await admin.from("notifications")
        .select("id,user_id,title,message,related_type,created_at")
        .is("email_attempted_at", null)
        .order("created_at", { ascending: true })
        .limit(20);
      databaseError(error, "Could not load queued notification emails");

      const userIds = [...new Set((pendingEmails || []).map((item) => item.user_id))];
      let emailByUserId = new Map();
      let profileByEmailAccount = new Map();
      if (userIds.length) {
        const { data: profiles, error: profilesError } = await admin.from("profiles")
          .select("id,email,account_number,balance_usd_cents")
          .in("id", userIds);
        databaseError(profilesError, "Could not load notification email recipients");
        emailByUserId = new Map((profiles || []).map((profile) => [profile.id, profile.email]));
        profileByEmailAccount = new Map((profiles || []).map((profile) => [profile.id, profile]));
      }

      const usdGhsRate = await getNotificationUsdGhsRate(pendingEmails || []);
      for (const notification of pendingEmails || []) {
        const attemptedAt = new Date().toISOString();
        const { data: claimed, error: claimError } = await admin.from("notifications")
          .update({ email_attempted_at: attemptedAt })
          .eq("id", notification.id)
          .is("email_attempted_at", null)
          .select("id")
          .maybeSingle();
        databaseError(claimError, "Could not claim a notification email");
        if (!claimed) continue;

        try {
          const notificationEmail = createNotificationEmail({
            ...notification,
            accountNumber: profileByEmailAccount?.get(notification.user_id)?.account_number,
            currentBalanceUsdCents: profileByEmailAccount?.get(notification.user_id)?.balance_usd_cents,
            usdGhsRate,
            relatedType: notification.related_type
          });
          const result = await emailDelivery.send({
            to: emailByUserId.get(notification.user_id),
            subject: notification.title,
            ...notificationEmail
          });
          if (!result.sent) throw new Error("Email recipient or provider settings are not configured.");
          const { error: sentError } = await admin.from("notifications")
            .update({ email_sent_at: new Date().toISOString(), email_error: null })
            .eq("id", notification.id);
          databaseError(sentError, "Could not record a delivered notification email");
        } catch (sendError) {
          const { error: updateError } = await admin.from("notifications")
            .update({ email_error: sendError.message.slice(0, 300) })
            .eq("id", notification.id);
          databaseError(updateError, "Could not record a failed notification email");
          console.error("Could not deliver a notification email.", {
            notificationId: notification.id,
            message: sendError.message
          });
        }
      }
    }

    if (smsDelivery.isConfigured) {
      const { data: pendingSms, error } = await admin.from("notifications")
        .select("id,user_id,title,message,related_type,created_at")
        .eq("event_type", "request_status")
        .in("title", ["Account credited", "Transfer received"])
        .is("sms_attempted_at", null)
        .order("created_at", { ascending: true })
        .limit(20);
      databaseError(error, "Could not load queued notification SMS messages");

      const userIds = [...new Set((pendingSms || []).map((item) => item.user_id))];
      let profileByUserId = new Map();
      if (userIds.length) {
        const { data: profiles, error: profilesError } = await admin.from("profiles")
          .select("id,phone,country,account_number,balance_usd_cents")
          .in("id", userIds);
        databaseError(profilesError, "Could not load notification SMS recipients");
        profileByUserId = new Map((profiles || []).map((profile) => [profile.id, profile]));
      }

      const usdGhsRate = await getNotificationUsdGhsRate(pendingSms || []);
      for (const notification of pendingSms || []) {
        const attemptedAt = new Date().toISOString();
        const { data: claimed, error: claimError } = await admin.from("notifications")
          .update({ sms_attempted_at: attemptedAt })
          .eq("id", notification.id)
          .is("sms_attempted_at", null)
          .select("id")
          .maybeSingle();
        databaseError(claimError, "Could not claim a notification SMS");
        if (!claimed) continue;

        try {
          const profile = profileByUserId.get(notification.user_id);
          const result = await smsDelivery.send({
            to: profile?.phone,
            country: profile?.country,
            message: createSmsNotificationMessage({
              title: notification.title,
              message: normalizeUsdAmountText(notification.message),
              relatedType: notification.related_type,
              accountNumber: profile?.account_number,
              createdAt: notification.created_at,
              currentBalanceUsdCents: profile?.balance_usd_cents,
              usdGhsRate
            })
          });
          if (!result.sent) throw new Error("SMS recipient or provider settings are not configured.");
          const { error: sentError } = await admin.from("notifications")
            .update({ sms_sent_at: new Date().toISOString(), sms_error: null })
            .eq("id", notification.id);
          databaseError(sentError, "Could not record a delivered notification SMS");
        } catch (sendError) {
          const { error: updateError } = await admin.from("notifications")
            .update({ sms_error: sendError.message.slice(0, 300) })
            .eq("id", notification.id);
          databaseError(updateError, "Could not record a failed notification SMS");
          console.error("Could not deliver a notification SMS.", {
            notificationId: notification.id,
            message: sendError.message
          });
        }
      }
    }
  } finally {
    processingNotificationEmails = false;
  }
}

async function removeSupportAttachments(paths) {
  if (!paths.length) return;
  const { error } = await admin.storage.from(SUPPORT_ATTACHMENT_BUCKET).remove(paths);
  if (error) console.error("Could not clean up incomplete support attachments.", { message: error.message });
}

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

function userFromProfile(row) {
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
    balanceUsdCents: Number(row.balance_usd_cents),
    currency: row.currency,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    passwordChangedAt: row.password_changed_at,
    accountStatus: row.account_status || "active"
  };
}

async function getProfileById(id) {
  const { data, error } = await admin.from("profiles").select("*").eq("id", id).maybeSingle();
  databaseError(error, "Could not read the account profile");
  return data;
}

async function getProfileByIdentity(identity) {
  const normalized = identity.trim().toLowerCase();
  let { data, error } = await admin.from("profiles").select("*").eq("email", normalized).maybeSingle();
  databaseError(error, "Could not look up the account");
  if (!data) {
    ({ data, error } = await admin.from("profiles").select("*").eq("account_number", normalized).maybeSingle());
    databaseError(error, "Could not look up the account");
  }
  return data;
}

function readCookie(req, name) {
  const prefix = `${name}=`;
  const cookie = (req.headers.cookie || "").split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return cookie ? cookie.slice(prefix.length) : "";
}

function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: "strict", path: "/" });
}

function setSessionCookie(res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_LIFETIME_MS
  });
}

async function createSession(authSession, userId, res) {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const now = new Date();
  const accessExpiresAt = new Date((authSession.expires_at || (Date.now() / 1000 + authSession.expires_in)) * 1000);
  const expiresAt = new Date(now.getTime() + SESSION_LIFETIME_MS);
  const { error } = await admin.from("app_sessions").insert({
    token_hash: tokenHash,
    user_id: userId,
    access_token: authSession.access_token,
    refresh_token: authSession.refresh_token,
    access_expires_at: accessExpiresAt.toISOString(),
    expires_at: expiresAt.toISOString()
  });
  databaseError(error, "Could not create a sign-in session");
  setSessionCookie(res, token);
}

async function deleteSession(tokenHash) {
  const { error } = await admin.from("app_sessions").delete().eq("token_hash", tokenHash);
  databaseError(error, "Could not end the sign-in session");
}

function isExpiredAuthError(error) {
  return error?.status === 400 || error?.status === 401 || error?.status === 403;
}

async function refreshSession(row) {
  const { data, error } = await authClient().auth.refreshSession({ refresh_token: row.refresh_token });
  if (error) {
    if (!isExpiredAuthError(error)) databaseError(error, "Could not refresh the sign-in session");
    await deleteSession(row.token_hash);
    return null;
  }
  if (!data.session) {
    await deleteSession(row.token_hash);
    return null;
  }
  const session = data.session;
  const accessExpiresAt = new Date((session.expires_at || (Date.now() / 1000 + session.expires_in)) * 1000);
  const { error: updateError } = await admin.from("app_sessions").update({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    access_expires_at: accessExpiresAt.toISOString()
  }).eq("token_hash", row.token_hash);
  databaseError(updateError, "Could not save the refreshed sign-in session");
  return {
    ...row,
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    access_expires_at: accessExpiresAt.toISOString()
  };
}

async function resolveSession(req, res) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const { data, error } = await admin.from("app_sessions").select("*")
    .eq("token_hash", tokenHash)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  databaseError(error, "Could not read the sign-in session");
  if (!data) {
    clearSessionCookie(res);
    return null;
  }

  let session = data;
  if (Date.parse(session.access_expires_at) <= Date.now() + 30_000) {
    let refreshPromise = sessionRefreshes.get(tokenHash);
    if (!refreshPromise) {
      refreshPromise = refreshSession(session).finally(() => sessionRefreshes.delete(tokenHash));
      sessionRefreshes.set(tokenHash, refreshPromise);
    }
    session = await refreshPromise;
    if (!session) {
      clearSessionCookie(res);
      return null;
    }
  }

  const { data: authData, error: authError } = await authClient().auth.getUser(session.access_token);
  if (authError) {
    if (!isExpiredAuthError(authError)) databaseError(authError, "Could not validate the sign-in session");
    await deleteSession(tokenHash);
    clearSessionCookie(res);
    return null;
  }
  const profile = await getProfileById(authData.user.id);
  if (!profile) {
    await deleteSession(tokenHash);
    clearSessionCookie(res);
    return null;
  }
  req.sessionTokenHash = tokenHash;
  return userFromProfile(profile);
}

async function requireAuth(req, res, next) {
  const user = await resolveSession(req, res);
  if (!user) {
    res.status(401).json({ error: "Please sign in to continue." });
    return;
  }
  if (user.accountStatus === "suspended") {
    res.status(403).json({ error: "This account is suspended. Contact support for assistance." });
    return;
  }
  req.user = user;
  return next();
}

async function requireAdmin(req, res, next) {
  const { data, error } = await admin.from("admin_users")
    .select("user_id")
    .eq("user_id", req.user.id)
    .maybeSingle();
  databaseError(error, "Could not verify administrator access");
  if (!data) {
    res.status(403).json({ error: "Administrator access is required." });
    return;
  }
  req.isAdmin = true;
  return next();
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

function invalidPassword(password) {
  return typeof password !== "string"
    || password.length < 8
    || Buffer.byteLength(password, "utf8") > 72;
}

function newAccountNumber() {
  return `1001${String(randomInt(0, 100000000)).padStart(8, "0")}`;
}

function authErrorIsDuplicate(error) {
  return error?.code === "email_exists"
    || error?.code === "user_already_exists"
    || /already registered|already been registered/i.test(error?.message || "");
}

async function removeIncompleteAuthUser(userId) {
  const { error } = await admin.auth.admin.deleteUser(userId);
  if (error) {
    console.error("Could not remove an incomplete Supabase Auth account.", {
      code: error.code,
      message: error.message
    });
  }
}

async function sendAccountSetupEmail(profile) {
  const { token, tokenHash } = createPasswordResetToken();
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();
  const { error: clearError } = await admin.from("password_reset_tokens")
    .delete()
    .eq("user_id", profile.id);
  databaseError(clearError, "Could not clear previous account setup codes");
  const { error: insertError } = await admin.from("password_reset_tokens").insert({
    token_hash: tokenHash,
    user_id: profile.id,
    created_at: createdAt.toISOString(),
    expires_at: expiresAt
  });
  databaseError(insertError, "Could not create an account setup code");
  const delivery = await emailDelivery.send({
    to: profile.email,
    subject: "Set up your GITB account",
    text: `An administrator created a GITB account for you. Open the app sign-in page, choose “Forgot password”, and use this one-time code to set your password:\n\n${token}\n\nThe code expires in 30 minutes. If you did not expect this account, contact support.`
  });
  if (!delivery.sent) throw new Error("The email provider did not accept the account setup message.");
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, backend: "supabase" });
});

app.get("/api/ready", async (_req, res) => {
  const [profileCheck, passwordResetCheck, adminCheck, accountActionsCheck] = await Promise.all([
    admin.from("profiles").select("id,account_status").limit(1),
    admin.from("password_reset_tokens").select("token_hash").limit(1),
    admin.from("admin_users").select("user_id").limit(1),
    admin.from("admin_account_actions").select("id").limit(1)
  ]);
  const error = profileCheck.error || passwordResetCheck.error || adminCheck.error || accountActionsCheck.error;
  if (error) {
    console.error("Supabase readiness check failed.", { code: error.code, message: error.message });
    res.status(503).json({ ok: false, error: "Supabase is unavailable or its schema has not been applied." });
    return;
  }
  res.json({ ok: true, backend: "supabase" });
});

app.get("/api/admin/status", requireAuth, async (req, res) => {
  const { data: role, error: roleError } = await admin.from("admin_users")
    .select("user_id")
    .eq("user_id", req.user.id)
    .maybeSingle();
  databaseError(roleError, "Could not check administrator access");
  let canBootstrap = false;
  if (!role && ADMIN_BOOTSTRAP_EMAIL && req.user.email.toLowerCase() === ADMIN_BOOTSTRAP_EMAIL) {
    const { count, error } = await admin.from("admin_users")
      .select("user_id", { count: "exact", head: true });
    databaseError(error, "Could not check administrator setup status");
    canBootstrap = count === 0;
  }
  res.json({ isAdmin: Boolean(role), canBootstrap });
});

app.post("/api/admin/bootstrap/request", rateLimit(3, 60 * 60 * 1000), requireAuth, async (req, res) => {
  if (!ADMIN_BOOTSTRAP_EMAIL || req.user.email.toLowerCase() !== ADMIN_BOOTSTRAP_EMAIL) {
    res.status(403).json({ error: "This account is not eligible for administrator setup." });
    return;
  }
  const { count, error: countError } = await admin.from("admin_users")
    .select("user_id", { count: "exact", head: true });
  databaseError(countError, "Could not check administrator setup status");
  if (count > 0) {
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
  const { error: clearError } = await admin.from("admin_bootstrap_tokens")
    .delete()
    .eq("user_id", req.user.id);
  databaseError(clearError, "Could not clear previous administrator setup codes");
  const { error: insertError } = await admin.from("admin_bootstrap_tokens").insert({
    token_hash: tokenHash,
    user_id: req.user.id,
    created_at: createdAt.toISOString(),
    expires_at: expiresAt
  });
  databaseError(insertError, "Could not create an administrator setup code");
  try {
    const delivery = await emailDelivery.send({
      to: req.user.email,
      subject: "Your GITB administrator setup code",
      text: `Use this one-time code to activate administrator access for your GITB account:\n\n${token}\n\nThe code expires in 30 minutes. If you did not request this, ignore this email.`
    });
    if (!delivery.sent) throw new Error("The email provider did not accept the setup message.");
  } catch (sendError) {
    const { error: deleteError } = await admin.from("admin_bootstrap_tokens")
      .delete()
      .eq("token_hash", tokenHash);
    databaseError(deleteError, "Could not clear an undelivered administrator setup code");
    console.error("Could not send the administrator setup email.", { message: sendError.message });
    res.status(502).json({ error: "The administrator setup email could not be delivered. Try again later." });
    return;
  }
  res.json({ ok: true });
});

app.post("/api/admin/bootstrap/confirm", rateLimit(10, 15 * 60 * 1000), requireAuth, async (req, res) => {
  if (!ADMIN_BOOTSTRAP_EMAIL || req.user.email.toLowerCase() !== ADMIN_BOOTSTRAP_EMAIL) {
    res.status(403).json({ error: "This account is not eligible for administrator setup." });
    return;
  }
  const tokenHash = hashPasswordResetToken(req.body.token);
  if (!tokenHash) {
    res.status(400).json({ error: "Enter the one-time setup code from the email." });
    return;
  }
  const { data: token, error: tokenError } = await admin.from("admin_bootstrap_tokens")
    .select("user_id")
    .eq("token_hash", tokenHash)
    .eq("user_id", req.user.id)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  databaseError(tokenError, "Could not verify the administrator setup code");
  if (!token) {
    res.status(400).json({ error: "That setup code is invalid or expired. Request a new one and try again." });
    return;
  }
  const { error: roleError } = await admin.from("admin_users").insert({
    user_id: req.user.id,
    singleton: 1
  });
  if (roleError) {
    if (roleError.code === "23505") {
      res.status(409).json({ error: "Administrator setup has already been completed." });
      return;
    }
    databaseError(roleError, "Could not grant administrator access");
  }
  const { error: deleteError } = await admin.from("admin_bootstrap_tokens")
    .delete()
    .eq("user_id", req.user.id);
  databaseError(deleteError, "Could not clear the administrator setup code");
  res.json({ ok: true, isAdmin: true });
});

app.get("/api/admin/accounts", requireAuth, requireAdmin, async (req, res) => {
  const limit = Number(req.query.limit ?? 25);
  const offset = Number(req.query.offset ?? 0);
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
    || !Number.isInteger(offset) || offset < 0 || offset > 1000000
    || (search && !/^[A-Za-z0-9@._+ -]{1,80}$/.test(search))) {
    res.status(400).json({ error: "Choose valid account filters and a page size from 1 to 100." });
    return;
  }
  let query = admin.from("profiles")
    .select("id,email,full_name,phone,country,account_number,balance_usd_cents,currency,account_status,onboarding_complete,created_at", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (search) query = query.or(
    `email.ilike.%${search}%,full_name.ilike.%${search}%,account_number.ilike.%${search}%`
  );
  const { data, count, error } = await query;
  databaseError(error, "Could not load customer accounts");
  const accountIds = (data || []).map((row) => row.id);
  const { data: adminAccounts, error: adminsError } = accountIds.length
    ? await admin.from("admin_users").select("user_id").in("user_id", accountIds)
    : { data: [], error: null };
  databaseError(adminsError, "Could not check protected administrator accounts");
  const adminAccountIds = new Set((adminAccounts || []).map((row) => row.user_id));
  const accounts = (data || []).map((row) => ({
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    phone: row.phone,
    country: row.country,
    accountNumber: row.account_number,
    balanceUsdCents: Number(row.balance_usd_cents),
    currency: row.currency,
    accountStatus: row.account_status,
    isAdmin: adminAccountIds.has(row.id),
    onboardingComplete: row.onboarding_complete,
    createdAt: row.created_at
  }));
  const { count: accountCount, error: countError } = await admin.from("profiles")
    .select("id", { count: "exact", head: true });
  databaseError(countError, "Could not count customer accounts");
  res.json({ accounts, total: count || 0, accountCount: accountCount || 0 });
});

app.get("/api/admin/summary", requireAuth, requireAdmin, async (_req, res) => {
  const [totalResult, activeResult, suspendedResult] = await Promise.all([
    admin.from("profiles").select("id", { count: "exact", head: true }),
    admin.from("profiles").select("id", { count: "exact", head: true }).eq("account_status", "active"),
    admin.from("profiles").select("id", { count: "exact", head: true }).eq("account_status", "suspended")
  ]);
  databaseError(totalResult.error || activeResult.error || suspendedResult.error, "Could not load account totals");
  res.json({
    total: totalResult.count || 0,
    active: activeResult.count || 0,
    suspended: suspendedResult.count || 0
  });
});

app.get("/api/admin/account-actions", requireAuth, requireAdmin, async (_req, res) => {
  const { data, error } = await admin.from("admin_account_actions")
    .select("target_account_number,action_type,details,created_at,admin_user_id")
    .order("created_at", { ascending: false })
    .limit(50);
  databaseError(error, "Could not load account management history");
  const adminIds = [...new Set((data || []).map((action) => action.admin_user_id))];
  const { data: adminProfiles, error: profilesError } = adminIds.length
    ? await admin.from("profiles").select("id,email").in("id", adminIds)
    : { data: [], error: null };
  databaseError(profilesError, "Could not load account management administrators");
  const adminEmails = new Map((adminProfiles || []).map((profile) => [profile.id, profile.email]));
  res.json({
    actions: (data || []).map((action) => ({
      targetAccountNumber: action.target_account_number,
      actionType: action.action_type,
      details: action.details,
      createdAt: action.created_at,
      adminEmail: adminEmails.get(action.admin_user_id) || "Administrator"
    }))
  });
});

app.get("/api/admin/audit", requireAuth, requireAdmin, async (req, res) => {
  const limit = Number(req.query.limit ?? 20);
  const offset = Number(req.query.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
    || !Number.isInteger(offset) || offset < 0 || offset > 1000000) {
    res.status(400).json({ error: "Choose a page size from 1 to 100 and a valid page offset." });
    return;
  }
  const { data, count, error } = await admin.from("admin_ledger_actions")
    .select(
      "admin_email,action_type,source_account_number,destination_account_number,amount_usd_cents,note,created_at",
      { count: "exact" }
    )
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  databaseError(error, "Could not load the administrator audit history");
  const actions = (data || []).map((row) => ({
    adminEmail: row.admin_email,
    actionType: row.action_type,
    sourceAccountNumber: row.source_account_number,
    destinationAccountNumber: row.destination_account_number,
    amountUsdCents: Number(row.amount_usd_cents),
    note: row.note,
    createdAt: row.created_at
  }));
  res.json({ actions, total: count || 0 });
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
  const { data: existing, error: lookupError } = await admin.from("profiles")
    .select("id")
    .eq("email", email)
    .maybeSingle();
  databaseError(lookupError, "Could not check the customer email");
  if (existing) {
    res.status(409).json({ error: "That email is already registered. Use resend setup instead." });
    return;
  }

  const temporaryPassword = randomBytes(32).toString("base64url");
  const [firstName, ...lastNameParts] = nameParts;
  const { data: created, error: createError } = await admin.auth.admin.createUser({
    email,
    password: temporaryPassword,
    email_confirm: true,
    user_metadata: { full_name: fullName, country: "Ghana" }
  });
  if (createError) {
    if (authErrorIsDuplicate(createError)) {
      res.status(409).json({ error: "That email is already registered. Use resend setup instead." });
      return;
    }
    databaseError(createError, "Could not create the customer authentication account");
  }

  const now = new Date().toISOString();
  let profile;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const { data, error } = await admin.from("profiles").insert({
      id: created.user.id,
      email,
      full_name: fullName,
      first_name: firstName,
      last_name: lastNameParts.join(" "),
      country: "Ghana",
      account_number: newAccountNumber(),
      onboarding_complete: false,
      created_at: now,
      password_changed_at: now
    }).select("id,email,full_name,account_number,balance_usd_cents,currency,onboarding_complete,created_at").single();
    if (!error) {
      profile = data;
      break;
    }
    if (error.code !== "23505" || !String(error.message).includes("account_number")) {
      await removeIncompleteAuthUser(created.user.id);
      databaseError(error, "Could not create the customer profile");
    }
  }
  if (!profile) {
    await removeIncompleteAuthUser(created.user.id);
    throw new Error("Could not allocate a unique account number.");
  }

  const { error: auditError } = await admin.from("admin_ledger_actions").insert({
    idempotency_key: randomBytes(16).toString("hex"),
    admin_user_id: req.user.id,
    admin_email: req.user.email,
    action_type: "account_created",
    destination_user_id: profile.id,
    destination_account_number: profile.account_number,
    amount_usd_cents: 0
  });
  if (auditError) {
    await removeIncompleteAuthUser(created.user.id);
    databaseError(auditError, "Could not record customer account creation");
  }

  let invitationSent = false;
  try {
    await sendAccountSetupEmail(profile);
    invitationSent = true;
  } catch (sendError) {
    console.error("Could not send a new customer account setup email.", { message: sendError.message });
  }
  res.status(201).json({
    account: {
      id: profile.id,
      email: profile.email,
      fullName: profile.full_name,
      accountNumber: profile.account_number,
      balanceUsdCents: Number(profile.balance_usd_cents),
      currency: profile.currency,
      onboardingComplete: profile.onboarding_complete,
      createdAt: profile.created_at
    },
    invitationSent
  });
});

app.post("/api/admin/accounts/:userId/invitation", rateLimit(10, 15 * 60 * 1000), requireAuth, requireAdmin, async (req, res) => {
  const { data: profile, error } = await admin.from("profiles")
    .select("id,email,onboarding_complete")
    .eq("id", req.params.userId)
    .maybeSingle();
  databaseError(error, "Could not find the customer account");
  if (!profile) {
    res.status(404).json({ error: "That account could not be found." });
    return;
  }
  if (profile.onboarding_complete) {
    res.status(409).json({ error: "This customer's account setup is already complete." });
    return;
  }
  if (!emailDelivery.isConfigured) {
    res.status(503).json({ error: "Customer invitations are unavailable until email delivery is configured." });
    return;
  }
  try {
    await sendAccountSetupEmail(profile);
  } catch (sendError) {
    console.error("Could not resend a customer account setup email.", { message: sendError.message });
    res.status(502).json({ error: "The account exists, but its setup email could not be delivered. Try again later." });
    return;
  }
  res.json({ ok: true });
});

app.patch("/api/admin/accounts/:userId", requireAuth, requireAdmin, async (req, res) => {
  const { data: profile, error } = await admin.from("profiles")
    .select("id,account_number,account_status")
    .eq("id", req.params.userId)
    .maybeSingle();
  databaseError(error, "Could not load the customer account");
  if (!profile) {
    res.status(404).json({ error: "That account could not be found." });
    return;
  }
  const { data: adminAccount, error: adminError } = await admin.from("admin_users")
    .select("user_id")
    .eq("user_id", profile.id)
    .maybeSingle();
  databaseError(adminError, "Could not check whether the account is an administrator");
  if (adminAccount) {
    res.status(409).json({ error: "Administrator accounts cannot be changed here." });
    return;
  }

  const action = req.body.action;
  if (action === "suspend" || action === "reactivate") {
    const accountStatus = action === "suspend" ? "suspended" : "active";
    if (profile.account_status === accountStatus) {
      res.json({ ok: true, accountStatus });
      return;
    }
    const { error: updateError } = await admin.from("profiles")
      .update({ account_status: accountStatus })
      .eq("id", profile.id);
    databaseError(updateError, "Could not change the customer account status");
    if (action === "suspend") {
      const { error: sessionsError } = await admin.from("app_sessions").delete().eq("user_id", profile.id);
      databaseError(sessionsError, "Could not end the suspended customer's sessions");
    }
    await insertAdminAccountAction({
      adminUserId: req.user.id,
      targetUserId: profile.id,
      targetAccountNumber: profile.account_number,
      actionType: action,
      details: { accountStatus }
    });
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
  const { error: updateError } = await admin.from("profiles").update({
    full_name: updated.fullName,
    first_name: updated.firstName,
    last_name: updated.lastName,
    phone: updated.phone,
    country: updated.country
  }).eq("id", profile.id);
  databaseError(updateError, "Could not update the customer profile");
  await insertAdminAccountAction({
    adminUserId: req.user.id,
    targetUserId: profile.id,
    targetAccountNumber: profile.account_number,
    actionType: "edit",
    details: { fields: ["fullName", "phone", "country"] }
  });
  res.json({ ok: true });
});

app.post("/api/admin/accounts/:userId/password-reset", rateLimit(10, 15 * 60 * 1000), requireAuth, requireAdmin, async (req, res) => {
  if (!emailDelivery.isConfigured) {
    res.status(503).json({ error: "Password reset email is unavailable until email delivery is configured." });
    return;
  }
  const { data: profile, error } = await admin.from("profiles")
    .select("id,email,account_number")
    .eq("id", req.params.userId)
    .maybeSingle();
  databaseError(error, "Could not load the customer account");
  if (!profile) {
    res.status(404).json({ error: "That account could not be found." });
    return;
  }
  const { data: adminAccount, error: adminError } = await admin.from("admin_users")
    .select("user_id")
    .eq("user_id", profile.id)
    .maybeSingle();
  databaseError(adminError, "Could not check whether the account is an administrator");
  if (adminAccount) {
    res.status(409).json({ error: "Administrator passwords cannot be reset from customer management." });
    return;
  }

  const { token, tokenHash } = createPasswordResetToken();
  const createdAt = new Date();
  const now = createdAt.toISOString();
  const expiresAt = new Date(createdAt.getTime() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();
  const { error: clearUserCodesError } = await admin.from("password_reset_tokens")
    .delete().eq("user_id", profile.id);
  databaseError(clearUserCodesError, "Could not clear previous password reset codes");
  const { error: clearExpiredCodesError } = await admin.from("password_reset_tokens")
    .delete().lte("expires_at", now);
  databaseError(clearExpiredCodesError, "Could not clear expired password reset codes");
  const { error: insertError } = await admin.from("password_reset_tokens").insert({
    token_hash: tokenHash,
    user_id: profile.id,
    created_at: now,
    expires_at: expiresAt
  });
  databaseError(insertError, "Could not create a password reset code");
  try {
    const delivery = await emailDelivery.send({
      to: profile.email,
      subject: "Your GITB password reset code",
      text: `An administrator requested a password reset for your GITB account. Use this one-time code to set a new password:\n\n${token}\n\nThe code expires in 30 minutes. If you did not expect this, contact support.`
    });
    if (!delivery.sent) throw new Error("The email provider did not accept the password reset message.");
  } catch (sendError) {
    const { error: deleteError } = await admin.from("password_reset_tokens").delete().eq("token_hash", tokenHash);
    databaseError(deleteError, "Could not remove the undelivered password reset code");
    console.error("Could not send an administrator-requested password reset email.", { message: sendError.message });
    res.status(502).json({ error: "The password reset email could not be delivered. Try again later." });
    return;
  }
  await insertAdminAccountAction({
    adminUserId: req.user.id,
    targetUserId: profile.id,
    targetAccountNumber: profile.account_number,
    actionType: "password_reset"
  });
  res.json({ ok: true });
});

app.delete("/api/admin/accounts/:userId", requireAuth, requireAdmin, async (req, res) => {
  const { data: profile, error } = await admin.from("profiles")
    .select("id,account_number")
    .eq("id", req.params.userId)
    .maybeSingle();
  databaseError(error, "Could not load the customer account");
  if (!profile) {
    res.status(404).json({ error: "That account could not be found." });
    return;
  }
  if (profile.id === req.user.id) {
    res.status(409).json({ error: "You cannot delete your own administrator account." });
    return;
  }
  const { data: adminAccount, error: adminError } = await admin.from("admin_users")
    .select("user_id")
    .eq("user_id", profile.id)
    .maybeSingle();
  databaseError(adminError, "Could not check whether the account is an administrator");
  if (adminAccount) {
    res.status(409).json({ error: "Administrator accounts cannot be deleted here." });
    return;
  }

  const { data: tickets, error: ticketsError } = await admin.from("support_tickets")
    .select("attachments")
    .eq("user_id", profile.id);
  databaseError(ticketsError, "Could not load customer support attachments");
  const attachmentPaths = [];
  for (const attachment of (tickets || []).flatMap((ticket) => ticket.attachments || [])) {
    if (typeof attachment.path !== "string"
      || !attachment.path.startsWith(`${profile.id}/`)
      || attachment.path.includes("..")) {
      res.status(500).json({ error: "Customer attachment metadata is invalid. The account was not deleted." });
      return;
    }
    attachmentPaths.push(attachment.path);
  }

  const { data: auditAction, error: auditError } = await admin.from("admin_account_actions")
    .insert({
      admin_user_id: req.user.id,
      target_user_id: profile.id,
      target_account_number: profile.account_number,
      action_type: "delete"
    })
    .select("id")
    .single();
  databaseError(auditError, "Could not record the account deletion");
  const { error: deleteError } = await admin.auth.admin.deleteUser(profile.id);
  if (deleteError) {
    const { error: rollbackError } = await admin.from("admin_account_actions").delete().eq("id", auditAction.id);
    databaseError(rollbackError, "Could not remove the incomplete account deletion audit record");
    databaseError(deleteError, "Could not delete the customer account");
  }
  if (attachmentPaths.length) {
    const { error: storageError } = await admin.storage.from(SUPPORT_ATTACHMENT_BUCKET).remove(attachmentPaths);
    if (storageError) {
      console.error("Customer account was deleted, but private support attachments could not be removed.", {
        accountNumber: profile.account_number,
        message: storageError.message
      });
      res.status(500).json({ error: "The account was deleted, but private attachment cleanup failed. Contact support." });
      return;
    }
  }
  res.json({ ok: true });
});

app.post("/api/admin/ledger", rateLimit(20, 15 * 60 * 1000), requireAuth, requireAdmin, async (req, res) => {
  const validation = validateAdminLedgerInput(req.body);
  const idempotencyKey = typeof req.body.idempotencyKey === "string" ? req.body.idempotencyKey.toLowerCase() : "";
  if (validation.error) {
    res.status(400).json({ error: validation.error });
    return;
  }
  if (!/^[a-f\d]{32}$/.test(idempotencyKey)) {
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
  let source = null;
  if (action.sourceAccountNumber) {
    const { data, error } = await admin.from("profiles")
      .select("id,account_number")
      .eq("account_number", action.sourceAccountNumber)
      .maybeSingle();
    databaseError(error, "Could not find the source account");
    source = data;
  }
  const { data: destination, error: destinationError } = await admin.from("profiles")
    .select("id,account_number")
    .eq("account_number", action.destinationAccountNumber)
    .maybeSingle();
  databaseError(destinationError, "Could not find the destination account");
  if ((action.type === "transfer" && !source) || !destination) {
    res.status(404).json({ error: "The source or destination account could not be found." });
    return;
  }

  const { data: actionId, error: ledgerError } = await admin.rpc("admin_apply_ledger_action", {
    p_actor_user_id: req.user.id,
    p_action_type: action.type,
    p_source_user_id: source?.id || null,
    p_destination_user_id: destination.id,
    p_amount_usd_cents: amountUsdCents,
    p_note: action.note,
    p_idempotency_key: idempotencyKey,
    p_debit_transaction_id: source ? randomUUID() : null,
    p_credit_transaction_id: randomUUID()
  });
  if (ledgerError) {
    const message = ledgerError.message || "";
    if (message.includes("insufficient_funds")) {
      res.status(409).json({ error: "The source account has insufficient balance for this transfer." });
      return;
    }
    if (message.includes("account_not_found")) {
      res.status(404).json({ error: "The source or destination account could not be found." });
      return;
    }
    if (message.includes("idempotency_conflict")) {
      res.status(409).json({ error: "This ledger submission key was already used for a different action." });
      return;
    }
    if (message.includes("balance_limit")) {
      res.status(409).json({ error: "This action would exceed the supported account balance limit." });
      return;
    }
    if (message.includes("account_suspended")) {
      res.status(409).json({ error: "This action cannot move money to or from a suspended account." });
      return;
    }
    if (ledgerError.code === "23514" && message.includes("notifications")
      && message.includes("related_type")) {
      res.status(503).json({
        error: "The Supabase notification schema needs updating. Apply the latest database migration and retry."
      });
      return;
    }
    if (ledgerError.code === "PGRST202" || ledgerError.code === "42883"
      || /admin_apply_ledger_action.*does not exist/i.test(message)) {
      res.status(503).json({
        error: "The admin ledger migration is missing from Supabase. Apply the latest database migration and retry."
      });
      return;
    }
    databaseError(ledgerError, "Could not apply the internal ledger action");
  }
  const amountLabel = action.currency === "USD" ? `USD $${action.amount}` : `GHS${action.amount}`;
  const reference = idempotencyKey.slice(0, 8).toUpperCase();
  const notificationMessages = action.type === "deposit"
    ? {
        "Account credited": `Credit Alert, Amount: ${amountLabel}`,
        "Administrator deposit recorded": `Credit Alert, Amount: ${amountLabel}`
      }
    : {
        "Transfer sent": `${amountLabel} was transferred to account ending ${destination.account_number.slice(-4)}. Reference ${reference}. Internal ledger update only.`,
        "Transfer received": `You received ${amountLabel} from account ending ${source.account_number.slice(-4)}. Reference ${reference}. Internal ledger update only.`,
        "Administrator transfer recorded": `You transferred ${amountLabel} from account ending ${source.account_number.slice(-4)} to account ending ${destination.account_number.slice(-4)}. Reference ${reference}. Internal ledger update only.`
      };
  for (const [title, message] of Object.entries(notificationMessages)) {
    const { error: notificationError } = await admin.from("notifications")
      .update({ message })
      .eq("related_type", "admin_ledger_action")
      .in("related_id", [idempotencyKey, actionId])
      .eq("title", title);
    databaseError(notificationError, "Could not update administrator ledger notification currency");
  }
  res.json({ ok: true, actionId, emailConfigured: emailDelivery.isConfigured });
  void processPendingNotificationEmails().catch((emailError) => {
    console.error("Could not process notification email delivery after an admin ledger action.", emailError);
  });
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

  const { data: profile, error: profileError } = await admin.from("profiles")
    .select("id,email")
    .eq("email", email)
    .maybeSingle();
  databaseError(profileError, "Could not check the account email");
  if (profile) {
    const { token, tokenHash } = createPasswordResetToken();
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();
    const { error: clearUserCodesError } = await admin.from("password_reset_tokens")
      .delete()
      .eq("user_id", profile.id);
    databaseError(clearUserCodesError, "Could not clear previous password reset codes");
    const { error: clearExpiredCodesError } = await admin.from("password_reset_tokens")
      .delete()
      .lte("expires_at", createdAt.toISOString());
    databaseError(clearExpiredCodesError, "Could not clear expired password reset codes");
    const { error: insertError } = await admin.from("password_reset_tokens").insert({
      token_hash: tokenHash,
      user_id: profile.id,
      created_at: createdAt.toISOString(),
      expires_at: expiresAt
    });
    databaseError(insertError, "Could not create a password reset code");

    try {
      const delivery = await emailDelivery.send({
        to: profile.email,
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

  const { data: resetToken, error: lookupError } = await admin.from("password_reset_tokens")
    .select("user_id")
    .eq("token_hash", tokenHash)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  databaseError(lookupError, "Could not verify the password reset code");
  if (!resetToken) {
    res.status(400).json({ error: "That reset code is invalid or expired. Request a new one and try again." });
    return;
  }

  const { data: profile, error: profileError } = await admin.from("profiles")
    .select("id")
    .eq("id", resetToken.user_id)
    .eq("email", email)
    .maybeSingle();
  databaseError(profileError, "Could not verify the password reset account");
  if (!profile) {
    res.status(400).json({ error: "That reset code is invalid or expired. Request a new one and try again." });
    return;
  }

  const { data: consumed, error: consumeError } = await admin.from("password_reset_tokens")
    .delete()
    .eq("token_hash", tokenHash)
    .eq("user_id", profile.id)
    .gt("expires_at", new Date().toISOString())
    .select("user_id")
    .maybeSingle();
  databaseError(consumeError, "Could not consume the password reset code");
  if (!consumed) {
    res.status(400).json({ error: "That reset code is invalid or expired. Request a new one and try again." });
    return;
  }

  const { error: updateError } = await admin.auth.admin.updateUserById(profile.id, { password: newPassword });
  databaseError(updateError, "Could not update the account password");
  const now = new Date().toISOString();
  const [profileUpdate, sessionsDelete] = await Promise.all([
    admin.from("profiles").update({ password_changed_at: now, onboarding_complete: true }).eq("id", profile.id),
    admin.from("app_sessions").delete().eq("user_id", profile.id)
  ]);
  databaseError(profileUpdate.error, "Could not record the password change");
  databaseError(sessionsDelete.error, "Could not end the account sessions");
  res.json({ ok: true });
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

  const { data: existing, error: lookupError } = await admin.from("profiles").select("id").eq("email", email).maybeSingle();
  databaseError(lookupError, "Could not check the email address");
  if (existing) {
    res.status(409).json({ error: "That email is already registered." });
    return;
  }

  const { data: created, error: createError } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName, phone, country }
  });
  if (createError) {
    if (authErrorIsDuplicate(createError)) {
      res.status(409).json({ error: "That email is already registered." });
      return;
    }
    databaseError(createError, "Could not create the Supabase Auth account");
  }

  const now = new Date().toISOString();
  let profile;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const { data, error } = await admin.from("profiles").insert({
      id: created.user.id,
      email,
      full_name: fullName,
      first_name: firstName,
      last_name: lastName,
      phone,
      country,
      account_number: newAccountNumber(),
      created_at: now,
      last_login_at: now,
      password_changed_at: now
    }).select("*").single();
    if (!error) {
      profile = data;
      break;
    }
    if (error.code !== "23505" || !String(error.message).includes("account_number")) {
      await removeIncompleteAuthUser(created.user.id);
      databaseError(error, "Could not create the account profile");
    }
  }
  if (!profile) {
    await removeIncompleteAuthUser(created.user.id);
    throw new Error("Could not allocate a unique account number.");
  }

  try {
    const { data: signedIn, error: signInError } = await authClient().auth.signInWithPassword({ email, password });
    databaseError(signInError, "Could not sign in to the new account");
    await createSession(signedIn.session, created.user.id, res);
  } catch (error) {
    await removeIncompleteAuthUser(created.user.id);
    throw error;
  }
  res.status(201).json({ user: userFromProfile(profile) });
});

app.post("/api/auth/login", rateLimit(10, 15 * 60 * 1000), async (req, res) => {
  const identity = typeof req.body.identity === "string" ? req.body.identity : "";
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const profile = identity ? await getProfileByIdentity(identity) : null;
  if (!profile) {
    res.status(401).json({ error: "Email/account number or password is incorrect." });
    return;
  }
  if (profile.account_status === "suspended") {
    res.status(403).json({ error: "This account is suspended. Contact support for assistance." });
    return;
  }

  let { data: signedIn, error: signInError } = await authClient().auth.signInWithPassword({
    email: profile.email,
    password
  });
  if (signInError) {
    const { data: legacy, error: legacyError } = await admin.from("legacy_credentials")
      .select("password_hash")
      .eq("user_id", profile.id)
      .maybeSingle();
    databaseError(legacyError, "Could not check the legacy sign-in credential");
    if (!legacy || !(await bcrypt.compare(password, legacy.password_hash))) {
      res.status(401).json({ error: "Email/account number or password is incorrect." });
      return;
    }

    const { error: upgradeError } = await admin.auth.admin.updateUserById(profile.id, { password });
    databaseError(upgradeError, "Could not upgrade the account password");
    const { error: removeError } = await admin.rpc("complete_legacy_password_migration", {
      target_user_id: profile.id
    });
    databaseError(removeError, "Could not remove the migrated password hash");
    ({ data: signedIn, error: signInError } = await authClient().auth.signInWithPassword({
      email: profile.email,
      password
    }));
    databaseError(signInError, "Could not sign in after upgrading the account password");
  }

  const now = new Date().toISOString();
  const { error: updateError } = await admin.from("profiles").update({ last_login_at: now }).eq("id", profile.id);
  databaseError(updateError, "Could not update the account sign-in time");
  await createSession(signedIn.session, profile.id, res);
  res.json({ user: userFromProfile({ ...profile, last_login_at: now }) });
});

app.get("/api/auth/me", async (req, res) => {
  const user = await resolveSession(req, res);
  res.json({ user });
});

app.post("/api/auth/logout", async (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (/^[A-Za-z0-9_-]{43}$/.test(token)) {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    await deleteSession(tokenHash);
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get("/api/dashboard", requireAuth, async (req, res) => {
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const [totalsResult, transactionsResult] = await Promise.all([
    admin.from("transactions").select("direction,amount_usd_cents")
      .eq("user_id", req.user.id).eq("status", "completed").gte("created_at", monthStart.toISOString()),
    admin.from("transactions").select("description,direction,amount_usd_cents,status,created_at")
      .eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(8)
  ]);
  databaseError(totalsResult.error, "Could not load monthly transaction totals");
  databaseError(transactionsResult.error, "Could not load recent transactions");
  const totals = (totalsResult.data || []).reduce((result, transaction) => {
    const amount = Number(transaction.amount_usd_cents);
    if (transaction.direction === "in") result.moneyInUsdCents += amount;
    else result.moneyOutUsdCents += amount;
    return result;
  }, { moneyInUsdCents: 0, moneyOutUsdCents: 0 });
  res.json({
    user: req.user,
    ...totals,
    transactions: transactionsResult.data || []
  });
});

app.get("/api/transactions", requireAuth, async (req, res) => {
  const limitValue = req.query.limit === undefined ? "25" : req.query.limit;
  const offsetValue = req.query.offset === undefined ? "0" : req.query.offset;
  const limit = Number(limitValue);
  const offset = Number(offsetValue);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
    || !Number.isInteger(offset) || offset < 0 || offset > 1000000) {
    res.status(400).json({ error: "Choose a page size from 1 to 100 and a valid page offset." });
    return;
  }
  const { data, count, error } = await admin.from("transactions")
    .select("description,direction,amount_usd_cents,status,created_at", { count: "exact" })
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  databaseError(error, "Could not load transactions");
  res.json({ transactions: data || [], total: count || 0 });
});

app.get("/api/financial-requests", requireAuth, async (req, res) => {
  const { data, error } = await admin.from("financial_requests")
    .select("id,reference,request_type,details,status,created_at")
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false })
    .limit(100);
  databaseError(error, "Could not load financial requests");
  res.json({ requests: data || [] });
});

app.patch("/api/financial-requests/:requestId/cancel", requireAuth, async (req, res) => {
  const { data: existing, error: lookupError } = await admin.from("financial_requests")
    .select("id,status")
    .eq("id", req.params.requestId)
    .eq("user_id", req.user.id)
    .maybeSingle();
  databaseError(lookupError, "Could not find the financial request");
  if (!existing) {
    res.status(404).json({ error: "That request could not be found." });
    return;
  }
  if (!canCancelFinancialRequest(existing.status)) {
    res.status(409).json({ error: "Only pending requests can be cancelled." });
    return;
  }

  const { data, error } = await admin.from("financial_requests")
    .update({ status: "cancelled" })
    .eq("id", existing.id)
    .eq("user_id", req.user.id)
    .eq("status", "pending")
    .select("id,status")
    .maybeSingle();
  databaseError(error, "Could not cancel the financial request");
  if (!data) {
    res.status(409).json({ error: "This request is no longer pending and cannot be cancelled." });
    return;
  }
  res.json({ ok: true, status: data.status });
  void processPendingNotificationEmails().catch((emailError) => {
    console.error("Could not process notification email delivery.", emailError);
  });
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

    const reference = `GITB-RQ-${randomBytes(5).toString("hex").toUpperCase()}`;
    const { data: transfer, error: transferError } = await admin.rpc("apply_customer_internal_transfer", {
      p_request_id: requestId,
      p_sender_user_id: req.user.id,
      p_recipient_account_number: validation.details.recipientAccountNumber,
      p_recipient_name: validation.details.recipientName,
      p_amount: validation.details.amount,
      p_currency: validation.details.currency,
      p_note: validation.details.note,
      p_amount_usd_cents: amountUsdCents,
      p_reference: reference,
      p_exchange_rate: exchangeRate,
      p_exchange_rate_date: exchangeRateDate
    });
    if (transferError) {
      const message = transferError.message || "";
      if (message.includes("insufficient_funds")) {
        res.status(409).json({ error: "Your balance is too low for this transfer." });
        return;
      }
      if (message.includes("account_not_found")) {
        res.status(404).json({ error: "The sending or recipient account could not be found." });
        return;
      }
      if (message.includes("recipient_name_mismatch")) {
        res.status(400).json({ error: "The recipient name does not match that account." });
        return;
      }
      if (message.includes("self_transfer")) {
        res.status(400).json({ error: "Choose an account other than your own." });
        return;
      }
      if (message.includes("invalid_transfer")) {
        res.status(400).json({ error: "Check the amount, currency, and recipient details." });
        return;
      }
      if (message.includes("balance_limit") || message.includes("idempotency_conflict")) {
        res.status(409).json({ error: "This transfer could not be applied. Refresh the form and try again." });
        return;
      }
      databaseError(transferError, "Could not apply the internal customer transfer");
    }

    const profile = await getProfileById(req.user.id);
    if (!profile) {
      res.status(404).json({ error: "The sending account could not be found." });
      return;
    }
    res.status(transfer.replayed ? 200 : 201).json({
      request: transfer.request,
      user: userFromProfile(profile),
      replayed: transfer.replayed
    });
    void processPendingNotificationEmails().catch((emailError) => {
      console.error("Could not process notification email delivery.", emailError);
    });
    return;
  }

  const reference = `GITB-RQ-${randomBytes(5).toString("hex").toUpperCase()}`;
  const { data, error } = await admin.from("financial_requests").insert({
    reference,
    user_id: req.user.id,
    request_type: requestType,
    details: validation.details
  }).select("id,reference,request_type,details,status,created_at").single();
  databaseError(error, "Could not save the financial request");
  res.status(201).json({ request: data });
  void processPendingNotificationEmails().catch((emailError) => {
    console.error("Could not process notification email delivery.", emailError);
  });
});

app.post("/api/withdrawals", rateLimit(5, 15 * 60 * 1000), requireAuth, (req, res) => {
  const result = validateWithdrawalAttempt(req.body);
  res.status(result.status).json({ error: result.error, code: result.code });
});

app.get("/api/tickets", requireAuth, async (req, res) => {
  const { data, error } = await admin.from("support_tickets")
    .select("id,reference,topic,subject,message,attachments,status,created_at")
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false })
    .limit(100);
  databaseError(error, "Could not load support tickets");
  res.json({
    tickets: (data || []).map((ticket) => ({
      id: ticket.id,
      reference: ticket.reference,
      topic: ticket.topic,
      subject: ticket.subject,
      message: ticket.message,
      attachments: (ticket.attachments || []).map((attachment, index) => ({
        name: attachment.name,
        mimeType: attachment.mimeType,
        size: attachment.size,
        url: `/api/tickets/${encodeURIComponent(ticket.id)}/attachments/${index}`
      })),
      status: ticket.status,
      createdAt: ticket.created_at
    }))
  });
});

app.get("/api/tickets/:ticketId/attachments/:index", requireAuth, async (req, res) => {
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0 || index >= 3) {
    res.status(404).json({ error: "That attachment could not be found." });
    return;
  }
  const { data: ticket, error: ticketError } = await admin.from("support_tickets")
    .select("attachments")
    .eq("id", req.params.ticketId)
    .eq("user_id", req.user.id)
    .maybeSingle();
  databaseError(ticketError, "Could not load the support attachment");
  const attachment = ticket?.attachments?.[index];
  if (!attachment || typeof attachment.path !== "string"
    || !attachment.path.startsWith(`${req.user.id}/`) || attachment.path.includes("..")) {
    res.status(404).json({ error: "That attachment could not be found." });
    return;
  }

  const { data, error } = await admin.storage.from(SUPPORT_ATTACHMENT_BUCKET).download(attachment.path);
  databaseError(error, "Could not download the support attachment");
  if (!data) {
    res.status(404).json({ error: "That attachment could not be found." });
    return;
  }
  res.set("X-Content-Type-Options", "nosniff");
  res.type(attachment.mimeType).attachment(attachment.name)
    .send(Buffer.from(await data.arrayBuffer()));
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
      const path = `${req.user.id}/${id}/${index}-${randomBytes(4).toString("hex")}.${attachment.extension}`;
      const { error } = await admin.storage.from(SUPPORT_ATTACHMENT_BUCKET).upload(
        path,
        attachment.buffer,
        { contentType: attachment.mimeType, upsert: false }
      );
      if (error) {
        databaseError(error, "Could not store a support attachment");
      }
      storedAttachments.push({
        name: attachment.name,
        mimeType: attachment.mimeType,
        size: attachment.size,
        path
      });
    }

    const { error } = await admin.from("support_tickets").insert({
      id,
      reference,
      user_id: req.user.id,
      topic,
      subject,
      message,
      attachments: storedAttachments,
      created_at: createdAt
    });
    if (error) {
      databaseError(error, "Could not create the support ticket");
    }
  } catch (error) {
    if (storedAttachments.length) await removeSupportAttachments(storedAttachments.map((item) => item.path));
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
  } catch (emailError) {
    console.error("Could not notify support about a new ticket.", { ticketId: id, message: emailError.message });
  }

  res.status(201).json({
    ticket: { id, reference, topic, subject, status: "open", createdAt },
    staffEmailSent,
    emailConfigured: emailDelivery.isConfigured && Boolean(process.env.SUPPORT_EMAIL_TO)
  });
  void processPendingNotificationEmails().catch((emailError) => {
    console.error("Could not process notification email delivery.", emailError);
  });
});

app.get("/api/notifications", requireAuth, async (req, res) => {
  const { data, error } = await admin.from("notifications")
    .select("id,title,message,related_type,related_id,read_at,created_at")
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false })
    .limit(50);
  databaseError(error, "Could not load notifications");
  const { count, error: countError } = await admin.from("notifications")
    .select("id", { count: "exact", head: true })
    .eq("user_id", req.user.id)
    .is("read_at", null);
  databaseError(countError, "Could not count unread notifications");
  res.json({
    notifications: (data || []).map((notification) => ({
      id: notification.id,
      title: notification.title,
      message: normalizeUsdAmountText(notification.message),
      relatedType: notification.related_type,
      relatedId: notification.related_id,
      isRead: notification.read_at !== null,
      createdAt: notification.created_at
    })),
    unreadCount: count || 0,
    emailEnabled: emailDelivery.isConfigured
  });
});

app.patch("/api/notifications/:notificationId", requireAuth, async (req, res) => {
  if (typeof req.body.isRead !== "boolean") {
    res.status(400).json({ error: "Choose whether the notification should be read." });
    return;
  }
  const { data, error } = await admin.from("notifications")
    .update({ read_at: req.body.isRead ? new Date().toISOString() : null })
    .eq("id", req.params.notificationId)
    .eq("user_id", req.user.id)
    .select("id")
    .maybeSingle();
  databaseError(error, "Could not update the notification");
  if (!data) {
    res.status(404).json({ error: "That notification could not be found." });
    return;
  }
  res.json({ ok: true, isRead: req.body.isRead });
});

app.post("/api/notifications/read-all", requireAuth, async (req, res) => {
  const { data, error } = await admin.from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("user_id", req.user.id)
    .is("read_at", null)
    .select("id");
  databaseError(error, "Could not mark notifications as read");
  res.json({ ok: true, updated: data?.length || 0 });
});

app.put("/api/profile", requireAuth, async (req, res) => {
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
  const { data: duplicate, error: duplicateError } = await admin.from("profiles")
    .select("id").eq("email", email).neq("id", req.user.id).maybeSingle();
  databaseError(duplicateError, "Could not check the email address");
  if (duplicate) {
    res.status(409).json({ error: "That email is already used by another account." });
    return;
  }

  if (email !== req.user.email) {
    const { error } = await admin.auth.admin.updateUserById(req.user.id, { email, email_confirm: true });
    if (error) {
      if (authErrorIsDuplicate(error)) {
        res.status(409).json({ error: "That email is already used by another account." });
        return;
      }
      databaseError(error, "Could not update the Supabase Auth email");
    }
  }

  const [firstName, ...lastNameParts] = fullName.split(/\s+/);
  const { data, error } = await admin.from("profiles").update({
    full_name: fullName,
    first_name: firstName,
    last_name: lastNameParts.join(" "),
    phone,
    country,
    address,
    avatar_data_url: avatarDataUrl ?? req.user.avatarDataUrl,
    currency
  }).eq("id", req.user.id).select("*").single();
  databaseError(error, "Could not save the account profile");
  res.json({ user: userFromProfile(data) });
});

app.patch("/api/profile/currency", requireAuth, async (req, res) => {
  const currency = req.body.currency;
  if (currency !== "USD" && currency !== "GHS") {
    res.status(400).json({ error: "Choose USD or GHS as your display currency." });
    return;
  }
  const { data, error } = await admin.from("profiles").update({ currency })
    .eq("id", req.user.id).select("*").single();
  databaseError(error, "Could not save the display currency");
  res.json({ user: userFromProfile(data) });
});

app.post("/api/auth/change-password", requireAuth, async (req, res) => {
  const currentPassword = typeof req.body.currentPassword === "string" ? req.body.currentPassword : "";
  const newPassword = req.body.newPassword;
  const { error: currentPasswordError } = await authClient().auth.signInWithPassword({
    email: req.user.email,
    password: currentPassword
  });
  if (currentPasswordError) {
    res.status(400).json({ error: "Your current password is incorrect." });
    return;
  }
  if (invalidPassword(newPassword)) {
    res.status(400).json({ error: "New password must be at least 8 characters and no more than 72 UTF-8 bytes." });
    return;
  }
  const { error: updateError } = await admin.auth.admin.updateUserById(req.user.id, { password: newPassword });
  databaseError(updateError, "Could not update the account password");
  const now = new Date().toISOString();
  const [profileResult, sessionsResult] = await Promise.all([
    admin.from("profiles").update({ password_changed_at: now }).eq("id", req.user.id),
    admin.from("app_sessions").delete().eq("user_id", req.user.id).neq("token_hash", req.sessionTokenHash)
  ]);
  databaseError(profileResult.error, "Could not record the password change");
  databaseError(sessionsResult.error, "Could not end other sign-in sessions");
  res.json({ ok: true, passwordChangedAt: now });
});

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});

app.use((req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api/")) return next();
  const indexFile = resolve(distDirectory, "index.html");
  if (!existsSync(indexFile)) return next();
  res.sendFile(indexFile);
});

app.use((error, _req, res, _next) => {
  console.error("Supabase API request failed.", {
    code: error.code,
    status: error.status,
    message: error.message
  });
  if (res.headersSent) return;
  res.status(500).json({ error: "The server could not complete that request." });
});

const port = Number(process.env.PORT || process.env.API_PORT || 3001);
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`Supabase app listening on http://0.0.0.0:${port}`);
});
if (emailDelivery.isConfigured || smsDelivery.isConfigured) {
  const notificationEmailTimer = setInterval(() => {
    void processPendingNotificationEmails().catch((notificationEmailError) => {
      console.error("Could not process notification email delivery.", notificationEmailError);
    });
  }, 15000);
  notificationEmailTimer.unref();
  void processPendingNotificationEmails().catch((error) => {
      console.error("Could not process notification email delivery.", error);
  });
}

function shutdown() {
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
