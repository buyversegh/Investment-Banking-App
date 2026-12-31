import { notificationDisplayMessage, transactionDisplayLabel } from "./transaction-labels.js";
import { MOBILE_MONEY_NETWORKS, WITHDRAWAL_BANKS } from "./withdrawals.js";

(() => {
  const navLabels = {
    dashboard: "Dashboard",
    transactions: "Transactions",
    transfer: "Transfer",
    withdrawal: "Withdraw",
    bills: "Pay bills",
    loans: "Loans",
    deposit: "Deposit",
    cards: "Cards",
    notifications: "Notifications",
    support: "Contact support",
    tickets: "My tickets",
    requests: "My requests",
    profile: "Profile",
    security: "Change password",
    "admin-setup": "Activate administrator",
    admin: "Master control"
  };

  const authScreen = document.getElementById("authScreen");
  const sessionLoading = document.getElementById("sessionLoading");
  const appShell = document.getElementById("appShell");
  const authAlert = document.getElementById("authAlert");
  const loginForm = document.getElementById("loginForm");
  const registerForm = document.getElementById("registerForm");
  const resetView = document.getElementById("resetView");
  const passwordResetRequestForm = document.getElementById("passwordResetRequestForm");
  const passwordResetConfirmForm = document.getElementById("passwordResetConfirmForm");
  const passwordResetFeedback = document.getElementById("passwordResetFeedback");
  const dashboard = document.getElementById("dashboardView");
  const profile = document.getElementById("profileView");
  const dynamic = document.getElementById("dynamicView");
  const sidebar = document.getElementById("sidebar");
  const backdrop = document.getElementById("sidebarBackdrop");
  const menuToggle = document.getElementById("menuToggle");
  const toast = document.getElementById("toast");
  const profileForm = document.getElementById("profileForm");
  const currencyPicker = document.getElementById("displayCurrency");
  const balanceAmount = document.getElementById("balanceAmount");
  const TRANSACTION_PAGE_SIZE = 25;
  const MAX_SUPPORT_ATTACHMENTS = 3;
  const MAX_SUPPORT_ATTACHMENT_BYTES = 1024 * 1024;
  const SUPPORT_ATTACHMENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
  let toastTimer;
  let currentPage = "dashboard";
  let currentUser = null;
  let currentDashboard = null;
  let transactionPageOffset = 0;
  let transactionLoadId = 0;
  let displayCurrency = "USD";
  let conversionRate = null;
  let conversionRateDate = null;
  let exchangeRateError = false;
  let balanceVisible = true;
  let avatarDataUrl = null;
  let avatarReadPromise = null;
  let avatarReadId = 0;
  let notificationsCache = [];
  let unreadNotificationCount = 0;
  let notificationsEmailEnabled = false;
  let notificationRefreshTimer = null;
  let notificationLoadId = 0;
  let adminAccountsOffset = 0;
  let adminAccountsById = new Map();

  const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);

  function createRequestId() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    if (window.crypto?.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  async function apiRequest(path, options = {}) {
    const { headers = {}, ...requestOptions } = options;
    const response = await fetch(path, {
      credentials: "same-origin",
      ...requestOptions,
      headers: { "Content-Type": "application/json", ...headers }
    });
    if (!response.headers.get("content-type")?.includes("application/json")) {
      throw new Error("The account API did not respond. Start both services with npm run dev and try again.");
    }

    document.addEventListener("visibilitychange", () => {
      if (document.hidden || !currentUser) return;
      void loadNotifications();
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  }

  function showToast(message) {
    toast.classList.remove("toast-success");
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("visible"), 3400);
  }

  function showTransferSuccess(reference) {
    clearTimeout(toastTimer);
    toast.classList.remove("toast-success");
    void toast.offsetWidth;
    toast.innerHTML = `<span class="toast-success-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6"></path></svg></span><span class="toast-success-copy"><strong>Transfer sent successfully</strong><small>Both account balances are updated. Ref ${escapeHtml(reference)}</small></span>`;
    toast.classList.add("toast-success", "visible");
    toastTimer = setTimeout(() => {
      toast.classList.remove("visible", "toast-success");
      toast.textContent = "";
    }, 4200);
  }

  function showAuthAlert(message, success = false) {
    authAlert.textContent = message;
    authAlert.classList.toggle("success", success);
    authAlert.hidden = !message;
  }

  function setAuthView(view) {
    showAuthAlert("");
    loginForm.hidden = view !== "login";
    registerForm.hidden = view !== "register";
    resetView.hidden = view !== "reset";
    authScreen.setAttribute("aria-label", view === "login"
      ? "Online banking sign in"
      : view === "register"
        ? "Online banking account setup"
        : "Reset online banking password");
    if (view === "login") loginForm.elements.namedItem("identity").focus();
    if (view === "register") registerForm.elements.namedItem("firstName").focus();
    if (view === "reset") {
      passwordResetRequestForm.reset();
      passwordResetConfirmForm.reset();
      passwordResetConfirmForm.hidden = true;
      passwordResetFeedback.hidden = true;
      passwordResetFeedback.textContent = "";
      passwordResetRequestForm.elements.namedItem("email").focus();
    }
  }

  function setBusy(form, busy, busyText) {
    const button = form.querySelector('button[type="submit"]');
    if (!button) return;
    if (busy) {
      button.dataset.idleText = button.innerHTML;
      button.textContent = busyText;
      button.disabled = true;
    } else {
      button.innerHTML = button.dataset.idleText || button.innerHTML;
      button.disabled = false;
      delete button.dataset.idleText;
    }
  }

  function formatMoney(usdCents, currency = displayCurrency) {
    const usd = Number(usdCents || 0) / 100;
    if (currency === "GHS" && conversionRate === null) return "—";
    const amount = currency === "GHS" ? usd * conversionRate : usd;
    return new Intl.NumberFormat(currency === "GHS" ? "en-GH" : "en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(amount);
  }

  function formatDate(value, options = { dateStyle: "medium" }) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat("en-US", options).format(date);
  }

  function formatDateTime(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? "—"
      : new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
  }

  function closePopover(id) {
    const popover = document.getElementById(id);
    const trigger = document.getElementById(id === "notificationPopover" ? "notificationToggle" : "profileToggle");
    popover.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  }

  function closeDrawer() {
    sidebar.classList.remove("open");
    backdrop.classList.remove("visible");
    menuToggle.setAttribute("aria-expanded", "false");
    menuToggle.setAttribute("aria-label", "Open navigation menu");
  }

  function openDrawer() {
    sidebar.classList.add("open");
    backdrop.classList.add("visible");
    menuToggle.setAttribute("aria-expanded", "true");
    menuToggle.setAttribute("aria-label", "Close navigation menu");
  }

  function getSavedPage() {
    try {
      const savedPage = sessionStorage.getItem("gitb_active_page");
      return Object.prototype.hasOwnProperty.call(navLabels, savedPage) ? savedPage : "dashboard";
    } catch (error) {
      console.warn("Could not restore the last active page.", error);
      return "dashboard";
    }
  }

  function clearSavedPage() {
    try {
      sessionStorage.removeItem("gitb_active_page");
    } catch (error) {
      console.warn("Could not clear the saved account page.", error);
    }
  }

  function setCurrentPage(page) {
    if (page === "admin" && !currentUser?.isAdmin) {
      showToast("Administrator access is required.");
      page = "dashboard";
    }
    if (page === "admin-setup" && !currentUser?.canBootstrap) {
      showToast("Administrator setup is not available for this account.");
      page = "dashboard";
    }
    if (!Object.prototype.hasOwnProperty.call(navLabels, page)) {
      showToast("That page is not available.");
      return;
    }
    currentPage = page;
    try {
      sessionStorage.setItem("gitb_active_page", page);
    } catch (error) {
      console.warn("Could not save the active account page.", error);
    }
    dashboard.hidden = page !== "dashboard";
    profile.hidden = page !== "profile";
    dynamic.hidden = page === "dashboard" || page === "profile";
    document.getElementById("currentPageLabel").textContent = navLabels[page] || "Dashboard";
    document.title = `${navLabels[page] || "Dashboard"} · Ghana Investment Trust Bank`;
    document.querySelectorAll(".nav-item[data-page]").forEach((item) => {
      item.classList.toggle("active", item.dataset.page === page);
    });
    closeDrawer();
    closePopover("profilePopover");
    closePopover("notificationPopover");
    if (!dynamic.hidden) {
      renderModule(page);
      if (page === "notifications") void loadNotifications();
    }
  }

  function field(label, name, placeholder, type = "text", required = true) {
    return `<label class="field"><span>${escapeHtml(label)}</span><input class="input-control" name="${escapeHtml(name)}" type="${escapeHtml(type)}" placeholder="${escapeHtml(placeholder)}" ${required ? "required" : ""} ${type === "number" ? 'min="1" step="0.01" inputmode="decimal"' : ""}></label>`;
  }

  function selectField(label, name, values) {
    return `<label class="field"><span>${escapeHtml(label)}</span><select class="input-control" name="${escapeHtml(name)}" required><option value="" disabled selected>Select an option</option>${values.map((value) => `<option>${escapeHtml(value)}</option>`).join("")}</select></label>`;
  }

  const moduleForms = {
    transfer: {
      title: "Send money",
      intro: "Send money instantly to another customer account.",
      form: `${field("Recipient account number", "recipient", "Enter account number")}${field("Recipient name", "recipientName", "Name on the account")}${selectField("Send in currency", "currency", ["USD", "GHS"])}${field("Amount", "amount", "0.00", "number")}${field("Note (optional)", "note", "What is this transfer for?", "text", false)}`,
      asideTitle: "Before you transfer",
      asideText: "Transfers update both customer balances immediately. GHS amounts are converted at the current reference rate for USD-based balances; receipts show the amount in your selected currency."
    },
    withdrawal: {
      title: "Withdraw funds",
      intro: "Choose a bank or mobile money destination.",
      form: `<label class="field"><span>Withdrawal method</span><select class="input-control" name="method" required><option value="" disabled selected>Choose a method</option><option value="bank">Bank account</option><option value="mobile_money">Mobile Money</option></select></label>${field("Amount (USD)", "amount", "0.00", "number")}<label class="field" data-withdrawal-field="bank" hidden><span>Bank</span><select class="input-control" name="bank" disabled required><option value="" disabled selected>Select a bank</option>${WITHDRAWAL_BANKS.map((bank) => `<option>${escapeHtml(bank)}</option>`).join("")}</select></label><label class="field" data-withdrawal-field="bank" hidden><span>Bank account number</span><input class="input-control" name="accountNumber" type="text" inputmode="numeric" autocomplete="off" maxlength="32" placeholder="Enter bank account number" disabled required></label><label class="field" data-withdrawal-field="mobile_money" hidden><span>Mobile money network</span><select class="input-control" name="network" disabled required><option value="" disabled selected>Select a network</option>${MOBILE_MONEY_NETWORKS.map((network) => `<option>${escapeHtml(network)}</option>`).join("")}</select></label><label class="field" data-withdrawal-field="mobile_money" hidden><span>Mobile money number</span><input class="input-control" name="momoNumber" type="tel" inputmode="tel" autocomplete="off" maxlength="20" placeholder="Enter MoMo number" disabled required></label>`,
      asideTitle: "Withdrawal testing",
      asideText: "Withdrawals are currently disabled. Every attempt is rejected with an invalid destination message; no money is sent and your balance does not change."
    },
    deposit: {
      title: "Add money",
      intro: "Choose a deposit method and amount.",
      form: `${selectField("Deposit method", "method", ["Bank transfer", "Debit card", "Visit a branch"])}${field("Amount (USD)", "amount", "0.00", "number")}`,
      asideTitle: "Deposit safely",
      asideText: "Deposit requests are saved for review only. No bank, card processor, or payment provider is connected."
    },
    bills: {
      title: "Pay a bill",
      intro: "Choose a bill category and enter your payment details.",
      form: `${selectField("Bill category", "category", ["Electricity", "Internet", "Television", "Airtime", "Water"])}${field("Provider", "provider", "Select or enter a provider")}${field("Customer / meter number", "customerId", "Enter your reference number")}${field("Amount (USD)", "amount", "0.00", "number")}`,
      asideTitle: "Bill payments",
      asideText: "Bill requests are saved for review only. No payment provider is connected and nothing will be charged."
    },
    loans: {
      title: "Explore a loan",
      intro: "Tell us what you have in mind to submit a loan request.",
      form: `${selectField("Loan type", "loanType", ["Personal loan", "Business loan", "Salary advance"])}${field("Requested amount (USD)", "amount", "0.00", "number")}${field("Preferred repayment period", "term", "e.g. 12 months")}`,
      asideTitle: "Loan applications",
      asideText: "Loan requests are saved for review only. No eligibility check or lending decision is made."
    },
    support: {
      title: "Contact support",
      intro: "Create a support ticket about your account.",
      form: `${selectField("Topic", "topic", ["Account access", "Transactions", "Cards", "Other"])}<label class="field"><span>Subject</span><input class="input-control" name="subject" placeholder="How can we help?" minlength="5" maxlength="120" required></label><label class="field"><span>Message</span><textarea class="input-control" name="message" placeholder="Share a few details..." minlength="10" maxlength="2000" required></textarea></label><label class="field"><span>Attach images (optional)</span><input class="input-control" name="attachments" type="file" accept="image/png,image/jpeg,image/webp" multiple></label><p class="attachment-help">Up to 3 PNG, JPG, or WebP images, 1 MB each. Avoid including passwords or full card details.</p>`,
      asideTitle: "Support tickets",
      asideText: "Your ticket is saved to your account. When email is configured, support receives a notification."
    }
  };

  function renderTransactions(transactions = []) {
    const container = document.getElementById("recentTransactions");
    if (!transactions.length) {
      container.innerHTML = '<tr class="empty-transaction"><td colspan="4"><span class="empty-mark">✓</span> No transactions yet.</td></tr>';
      return;
    }
    container.innerHTML = transactions.map((transaction) => {
      const direction = transaction.direction === "in" ? "in" : "out";
      const amountPrefix = direction === "in" ? "+" : "−";
      return `<tr><td><span class="transaction-kind ${direction === "in" ? "deposit-kind" : "coral-tint"}"><svg viewBox="0 0 24 24"><path d="${direction === "in" ? "M12 19V5m-6 6 6-6 6 6" : "M12 5v14m6-6-6 6-6-6"}"/></svg></span><span class="transaction-name"><strong>${escapeHtml(transactionDisplayLabel(transaction.description))}</strong><small>${direction === "in" ? "Money in" : "Money out"}</small></span></td><td class="transaction-date">${escapeHtml(formatDateTime(transaction.created_at))}</td><td><span class="status-pill completed"><i></i> ${escapeHtml(transaction.status)}</span></td><td class="amount-col amount-positive">${amountPrefix}${escapeHtml(formatMoney(transaction.amount_usd_cents))}</td></tr>`;
    }).join("");
  }

  function notificationMarkup(notification, compact = false) {
    const unreadClass = notification.isRead ? "" : " unread";
    const title = notificationDisplayMessage(notification.title);
    const message = notificationDisplayMessage(notification.message);
    const incomingTransfer = title === "Transfer received";
    const relatedPage = incomingTransfer
      ? "transactions"
      : notification.relatedType === "support_ticket"
      ? "tickets"
      : notification.relatedType === "admin_ledger_action"
        ? "transactions"
        : "requests";
    const relatedLabel = incomingTransfer
      ? "View transactions"
      : notification.relatedType === "support_ticket"
      ? "View ticket"
      : notification.relatedType === "admin_ledger_action"
        ? "View transactions"
        : "View request";
    return `<article class="notification-card${unreadClass}${compact ? " compact" : ""}"><span class="notification-dot ${notification.isRead ? "blue" : "green"}"></span><div class="notification-copy"><strong>${escapeHtml(title)}</strong><small>${escapeHtml(message)}</small><time>${escapeHtml(formatDateTime(notification.createdAt))}</time></div><div class="notification-actions"><button class="text-button" type="button" data-notification-toggle="${escapeHtml(notification.id)}" data-is-read="${notification.isRead}">Mark as ${notification.isRead ? "unread" : "read"}</button>${compact ? "" : `<button class="text-button" type="button" data-page="${relatedPage}">${relatedLabel}</button>`}</div></article>`;
  }

  function renderNotificationCollections() {
    const preview = document.getElementById("notificationPreview");
    const unreadLabel = document.getElementById("notificationUnreadLabel");
    if (preview) {
      preview.innerHTML = notificationsCache.length
        ? notificationsCache.slice(0, 4).map((notification) => notificationMarkup(notification, true)).join("")
        : '<div class="module-empty">You’re all caught up.</div>';
    }
    if (unreadLabel) unreadLabel.textContent = unreadNotificationCount
      ? `${unreadNotificationCount} unread`
      : "All caught up";

    const count = document.getElementById("notificationCount");
    const toggle = document.getElementById("notificationToggle");
    if (count) {
      count.textContent = unreadNotificationCount > 99 ? "99+" : String(unreadNotificationCount);
      count.hidden = unreadNotificationCount === 0;
    }
    if (toggle) {
      toggle.setAttribute("aria-label", unreadNotificationCount
        ? `Notifications, ${unreadNotificationCount} unread`
        : "Notifications");
    }

    const list = document.getElementById("notificationList");
    if (list && currentPage === "notifications") {
      list.innerHTML = notificationsCache.length
        ? notificationsCache.map((notification) => notificationMarkup(notification)).join("")
        : '<div class="module-empty"><strong>No notifications yet</strong>Updates about account activity, tickets, and requests will appear here.</div>';
      const emailStatus = document.getElementById("notificationEmailStatus");
      if (emailStatus) {
        emailStatus.textContent = notificationsEmailEnabled
          ? "Email status alerts are configured."
          : "Email alerts are not configured yet; in-app updates still work.";
      }
      const markAllButton = document.getElementById("markAllNotificationsRead");
      if (markAllButton) markAllButton.disabled = unreadNotificationCount === 0;
    }
  }

  async function loadNotifications() {
    const requestId = ++notificationLoadId;
    try {
      const result = await apiRequest("/api/notifications");
      if (requestId !== notificationLoadId) return;
      const receivedTransfer = result.notifications.some((notification) =>
        notification.title === "Transfer received"
        && !notificationsCache.some((previous) => previous.id === notification.id)
      );
      notificationsCache = result.notifications;
      unreadNotificationCount = result.unreadCount;
      notificationsEmailEnabled = result.emailEnabled;
      renderNotificationCollections();
      if (receivedTransfer) {
        void refreshDashboard().catch((error) => {
          console.error("Could not refresh the account dashboard after an incoming transfer.", error);
        });
      }
    } catch (error) {
      if (requestId !== notificationLoadId) return;
      console.warn("Could not load account notifications.", error);
      const message = escapeHtml(error.message || "Try opening this page again.");
      const preview = document.getElementById("notificationPreview");
      if (preview) preview.innerHTML = `<div class="module-empty"><strong>Notifications could not be loaded</strong>${message}</div>`;
      const list = document.getElementById("notificationList");
      if (list && currentPage === "notifications") {
        list.innerHTML = `<div class="module-empty"><strong>Notifications could not be loaded</strong>${message}</div>`;
      }
    }
  }

  async function toggleNotificationRead(button) {
    button.disabled = true;
    try {
      await apiRequest(`/api/notifications/${encodeURIComponent(button.dataset.notificationToggle)}`, {
        method: "PATCH",
        body: JSON.stringify({ isRead: button.dataset.isRead !== "true" })
      });
      await loadNotifications();
    } catch (error) {
      showToast(error.message || "The notification could not be updated.");
      button.disabled = false;
    }
  }

  function renderAdminAccounts(accounts, total, offset) {
    const body = document.getElementById("adminAccountsBody");
    if (!body) return;
    adminAccountsById = new Map(accounts.map((account) => [account.id, account]));
    body.innerHTML = accounts.length
      ? accounts.map((account) => {
        const status = account.accountStatus || "active";
        const actions = account.isAdmin
          ? '<span class="protected-admin-label">Protected administrator</span>'
          : `<details class="admin-account-actions-menu"><summary class="button button-outline admin-action-button">Manage</summary><div class="admin-account-actions-options"><button type="button" data-admin-edit="${escapeHtml(account.id)}">Edit details</button><button type="button" data-admin-status="${escapeHtml(account.id)}" data-next-status="${status === "suspended" ? "reactivate" : "suspend"}">${status === "suspended" ? "Reactivate account" : "Suspend account"}</button><button type="button" data-admin-password-reset="${escapeHtml(account.id)}">Send password reset</button>${account.onboardingComplete ? "" : `<button type="button" data-admin-invite="${escapeHtml(account.id)}">Resend setup invitation</button>`}<button class="danger-action" type="button" data-admin-delete="${escapeHtml(account.id)}">Delete account</button></div></details>`;
        return `<tr><td><strong>${escapeHtml(account.fullName)}</strong><small>${escapeHtml(account.email)}</small></td><td>${escapeHtml(account.accountNumber)}</td><td>${escapeHtml(formatMoney(account.balanceUsdCents))}</td><td>${escapeHtml(formatDate(account.createdAt))}</td><td><span class="admin-account-state ${status}">${status === "suspended" ? "Suspended" : "Active"}</span></td><td>${actions}</td></tr>`;
      }).join("")
      : '<tr><td colspan="6" class="module-empty">No customer accounts match this search.</td></tr>';
    const start = total === 0 ? 0 : offset + 1;
    const end = Math.min(offset + accounts.length, total);
    document.getElementById("adminAccountsRange").textContent = `Showing ${start}–${end} of ${total}`;
    document.getElementById("adminAccountsPrevious").disabled = offset === 0;
    document.getElementById("adminAccountsNext").disabled = end >= total;
  }

  async function loadAdminAccounts(offset = adminAccountsOffset) {
    const searchInput = document.getElementById("adminAccountSearch");
    if (!searchInput || currentPage !== "admin") return;
    adminAccountsOffset = offset;
    const query = new URLSearchParams({ limit: "25", offset: String(offset), search: searchInput.value.trim() });
    const body = document.getElementById("adminAccountsBody");
    body.innerHTML = '<tr><td colspan="5" class="module-empty">Loading accounts…</td></tr>';
    try {
      const result = await apiRequest(`/api/admin/accounts?${query}`);
      if (currentPage === "admin") {
        renderAdminAccounts(result.accounts, result.total, offset);
        document.getElementById("adminAccountTotal").textContent = String(result.accountCount);
      }
    } catch (error) {
      body.innerHTML = `<tr><td colspan="5" class="module-empty">${escapeHtml(error.message || "Could not load accounts.")}</td></tr>`;
      showToast(error.message || "Could not load customer accounts.");
    }
  }

  async function loadAdminSummary() {
    try {
      const summary = await apiRequest("/api/admin/summary");
      document.getElementById("adminAccountTotal").textContent = String(summary.total);
      document.getElementById("adminAccountActive").textContent = String(summary.active);
      document.getElementById("adminAccountSuspended").textContent = String(summary.suspended);
    } catch (error) {
      document.getElementById("adminAccountTotal").textContent = "Unavailable";
      showToast(error.message || "Could not load account totals.");
    }
  }

  async function loadAdminAccountActions() {
    const body = document.getElementById("adminAccountActionsBody");
    if (!body || currentPage !== "admin") return;
    body.innerHTML = '<tr><td colspan="5" class="module-empty">Loading account management history…</td></tr>';
    try {
      const result = await apiRequest("/api/admin/account-actions");
      if (currentPage !== "admin") return;
      const labels = {
        suspend: "Account suspended",
        reactivate: "Account reactivated",
        edit: "Customer details edited",
        password_reset: "Password reset requested",
        delete: "Account deleted"
      };
      body.innerHTML = result.actions.length
        ? result.actions.map((action) => `<tr><td>${escapeHtml(labels[action.actionType] || action.actionType)}</td><td>${escapeHtml(action.targetAccountNumber)}</td><td>${escapeHtml(action.adminEmail)}</td><td>${escapeHtml((action.details?.fields || []).join(", ") || "—")}</td><td>${escapeHtml(formatDateTime(action.createdAt))}</td></tr>`).join("")
        : '<tr><td colspan="5" class="module-empty">No account management actions yet.</td></tr>';
    } catch (error) {
      body.innerHTML = `<tr><td colspan="5" class="module-empty">${escapeHtml(error.message || "Could not load account management history.")}</td></tr>`;
      showToast(error.message || "Could not load account management history.");
    }
  }

  async function loadAdminAudit() {
    const body = document.getElementById("adminAuditBody");
    if (!body || currentPage !== "admin") return;
    body.innerHTML = '<tr><td colspan="5" class="module-empty">Loading administrator activity…</td></tr>';
    try {
      const result = await apiRequest("/api/admin/audit?limit=20&offset=0");
      if (currentPage !== "admin") return;
      body.innerHTML = result.actions.length
        ? result.actions.map((action) => {
          const label = action.actionType === "account_created"
            ? "Account created"
            : action.actionType === "deposit"
              ? "Deposit"
              : "Transfer";
          const accounts = action.sourceAccountNumber
            ? `${escapeHtml(action.sourceAccountNumber)} → ${escapeHtml(action.destinationAccountNumber)}`
            : escapeHtml(action.destinationAccountNumber);
          const amount = action.amountUsdCents
            ? escapeHtml(formatMoney(action.amountUsdCents))
            : "—";
          return `<tr><td>${label}<small>${accounts}</small></td><td>${amount}</td><td>${escapeHtml(action.adminEmail)}</td><td>${escapeHtml(action.note || "—")}</td><td>${escapeHtml(formatDateTime(action.createdAt))}</td></tr>`;
        }).join("")
        : '<tr><td colspan="5" class="module-empty">No administrator actions yet.</td></tr>';
    } catch (error) {
      body.innerHTML = `<tr><td colspan="5" class="module-empty">${escapeHtml(error.message || "Could not load audit history.")}</td></tr>`;
      showToast(error.message || "Could not load administrator activity.");
    }
  }

  function renderAdminControl() {
    dynamic.innerHTML = `<div class="dynamic-heading"><p class="eyebrow">ADMINISTRATOR</p><h1>Master control</h1><p>Manage customer accounts and in-app ledger entries.</p></div><div class="account-notice"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></svg>These are in-app ledger entries, not real money movement. Deposits create a completed incoming transaction. Transfers debit the source and credit the destination together; insufficient balances are rejected.</div><div class="admin-control-grid"><article class="panel module-panel"><h2>Create a customer account</h2><p>The customer receives a one-time email code to set their own password.</p><form class="module-form" data-admin-form="create-account"><label class="field"><span>Customer full name</span><input class="input-control" name="fullName" minlength="3" maxlength="100" autocomplete="name" required></label><label class="field"><span>Customer email</span><input class="input-control" name="email" type="email" maxlength="254" autocomplete="email" required></label><button class="button button-primary" type="submit">Create account and invite</button></form></article><article class="panel module-panel"><h2>Internal ledger action</h2><p>Choose USD or GHS; GHS amounts convert at the current reference rate for USD-based balances.</p><form class="module-form" data-admin-form="ledger"><label class="field"><span>Action</span><select class="input-control admin-operation-select" name="type" required><option value="deposit">Deposit / credit one account</option><option value="transfer">Transfer between customer accounts</option></select></label><label class="field" id="adminSourceField" hidden><span>Source account number</span><input class="input-control" name="sourceAccountNumber" inputmode="numeric" pattern="[0-9]{12}" maxlength="12" placeholder="12-digit account number"></label><label class="field"><span>Destination account number</span><input class="input-control" name="destinationAccountNumber" inputmode="numeric" pattern="[0-9]{12}" maxlength="12" placeholder="12-digit account number" required></label><label class="field"><span>Send in currency</span><select class="input-control" name="currency" required><option value="USD" selected>USD $</option><option value="GHS">GHS ₵</option></select></label><label class="field"><span>Amount</span><input class="input-control" name="amount" type="number" min="0.01" step="0.01" inputmode="decimal" placeholder="0.00" required></label><label class="field"><span>Audit note (optional)</span><input class="input-control" name="note" maxlength="200" placeholder="Reason for this entry"></label><button class="button button-primary" type="submit">Review ledger action</button></form></article></div><article class="panel module-panel admin-accounts-panel"><div class="panel-heading"><div><h2>Customer accounts</h2><p>Search by name, email, or account number.</p></div><form class="admin-search-form" data-admin-form="search"><input class="input-control" id="adminAccountSearch" name="search" maxlength="80" placeholder="Search accounts" aria-label="Search accounts"><button class="button button-outline" type="submit">Search</button></form></div><div class="transaction-table-wrap"><table class="module-table admin-table"><thead><tr><th>CUSTOMER</th><th>ACCOUNT</th><th>BALANCE</th><th>CREATED</th><th>ACTION</th></tr></thead><tbody id="adminAccountsBody"><tr><td colspan="5" class="module-empty">Loading accounts…</td></tr></tbody></table></div><div class="transactions-pager"><span id="adminAccountsRange" aria-live="polite">Loading…</span><div><button class="button button-outline" id="adminAccountsPrevious" type="button" data-admin-offset="-25">Previous</button><button class="button button-outline" id="adminAccountsNext" type="button" data-admin-offset="25">Next</button></div></div></article><article class="panel module-panel admin-audit-panel"><div class="panel-heading"><div><h2>Administrator audit history</h2><p>Recent account creation and in-app ledger changes.</p></div></div><div class="transaction-table-wrap"><table class="module-table admin-table"><thead><tr><th>ACTION</th><th>AMOUNT</th><th>ADMIN</th><th>NOTE</th><th>DATE</th></tr></thead><tbody id="adminAuditBody"><tr><td colspan="5" class="module-empty">Loading administrator activity…</td></tr></tbody></table></div></article>`;
    dynamic.querySelector(".dynamic-heading").insertAdjacentHTML("afterend", `<article class="panel admin-account-summary"><div><span class="stat-label">Total accounts created</span><strong id="adminAccountTotal">Loading…</strong></div><div><span class="stat-label">Active</span><strong id="adminAccountActive">—</strong></div><div><span class="stat-label">Suspended</span><strong id="adminAccountSuspended">—</strong></div></article>`);
    const accountsTable = dynamic.querySelector(".admin-accounts-panel thead tr");
    accountsTable.innerHTML = "<th>CUSTOMER</th><th>ACCOUNT</th><th>BALANCE</th><th>CREATED</th><th>STATUS</th><th>ACTIONS</th>";
    dynamic.querySelector("#adminAccountsBody").innerHTML = '<tr><td colspan="6" class="module-empty">Loading accounts…</td></tr>';
    dynamic.querySelector(".admin-audit-panel").insertAdjacentHTML("afterend", `<article class="panel module-panel admin-account-actions-panel"><div class="panel-heading"><div><h2>Account management history</h2><p>Recent changes made to customer accounts.</p></div></div><div class="transaction-table-wrap"><table class="module-table admin-table"><thead><tr><th>ACTION</th><th>ACCOUNT</th><th>ADMIN</th><th>DETAILS</th><th>DATE</th></tr></thead><tbody id="adminAccountActionsBody"><tr><td colspan="5" class="module-empty">Loading account management history…</td></tr></tbody></table></div></article>`);
    const searchForm = dynamic.querySelector('[data-admin-form="search"]');
    searchForm.addEventListener("submit", (event) => {
      event.preventDefault();
      void loadAdminAccounts(0);
    });
    document.getElementById("adminAccountsPrevious").addEventListener("click", () => {
      void loadAdminAccounts(Math.max(0, adminAccountsOffset - 25));
    });
    document.getElementById("adminAccountsNext").addEventListener("click", () => {
      void loadAdminAccounts(adminAccountsOffset + 25);
    });
    const ledgerForm = dynamic.querySelector('[data-admin-form="ledger"]');
    ledgerForm.elements.namedItem("type").addEventListener("change", () => {
      const isTransfer = ledgerForm.elements.namedItem("type").value === "transfer";
      document.getElementById("adminSourceField").hidden = !isTransfer;
      ledgerForm.elements.namedItem("sourceAccountNumber").required = isTransfer;
      delete ledgerForm.dataset.idempotencyKey;
    });
    adminAccountsOffset = 0;
    void loadAdminAccounts(0);
    void loadAdminSummary();
    void loadAdminAudit();
    void loadAdminAccountActions();
  }

  function renderAdminSetup() {
    dynamic.innerHTML = `<div class="dynamic-heading"><p class="eyebrow">SECURE SETUP</p><h1>Activate administrator</h1><p>Administrator access is limited to the configured account and is verified by an email code.</p></div><article class="panel module-panel admin-setup-panel"><h2>Verify your email</h2><p>Request a one-time code to the administrator email address, then enter it below. The code expires after 30 minutes.</p><button class="button button-primary" id="requestAdminSetupCode" type="button">Email me a setup code</button><form class="module-form" data-admin-form="bootstrap" hidden><label class="field"><span>One-time setup code</span><input class="input-control" name="token" autocomplete="one-time-code" minlength="64" maxlength="64" pattern="[A-Fa-f0-9]{64}" required></label><button class="button button-primary" type="submit">Activate administrator access</button></form></article>`;
  }

  function newAdminIdempotencyKey() {
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  async function submitAdminAccount(form) {
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const result = await apiRequest("/api/admin/accounts", {
        method: "POST",
        body: JSON.stringify(Object.fromEntries(new FormData(form).entries()))
      });
      form.reset();
      if (result.invitationSent) {
        showToast(`Account ${result.account.accountNumber} created. Setup instructions were emailed to the customer.`);
      } else {
        showToast(`Account ${result.account.accountNumber} created, but the setup email failed. Use Resend setup in the account list.`);
      }
      await Promise.all([loadAdminAccounts(0), loadAdminAudit()]);
    } catch (error) {
      showToast(error.message || "The customer account could not be created.");
    } finally {
      button.disabled = false;
    }
  }

  async function submitAdminLedger(form) {
    const formData = new FormData(form);
    const type = String(formData.get("type") || "");
    const sourceAccountNumber = String(formData.get("sourceAccountNumber") || "").trim();
    const destinationAccountNumber = String(formData.get("destinationAccountNumber") || "").trim();
    const amount = String(formData.get("amount") || "");
    const currency = String(formData.get("currency") || "");
    const note = String(formData.get("note") || "");
    const prettyAmount = new Intl.NumberFormat(currency === "GHS" ? "en-GH" : "en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(Number(amount));
    const actionText = type === "deposit"
      ? `Credit ${prettyAmount} to account ${destinationAccountNumber}?`
      : `Transfer ${prettyAmount} from ${sourceAccountNumber} to ${destinationAccountNumber}?`;
    if (!window.confirm(`${actionText}\n\nThis updates the app's ledger only. No real money moves.`)) return;

    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    if (!form.dataset.idempotencyKey) form.dataset.idempotencyKey = newAdminIdempotencyKey();
    try {
      const result = await apiRequest("/api/admin/ledger", {
        method: "POST",
        body: JSON.stringify({
          type,
          sourceAccountNumber,
          destinationAccountNumber,
          amount,
          currency,
          note,
          idempotencyKey: form.dataset.idempotencyKey
        })
      });
      delete form.dataset.idempotencyKey;
      form.reset();
      document.getElementById("adminSourceField").hidden = true;
      form.elements.namedItem("sourceAccountNumber").required = false;
      const emailStatus = result.emailConfigured === false
        ? " Email alerts are not configured on the server."
        : "";
      showToast(`Ledger ${type} recorded. Customer balance and transaction history updated; no real money moved.${emailStatus}`);
      await Promise.all([loadAdminAccounts(adminAccountsOffset), loadAdminAudit(), refreshDashboard(), loadNotifications()]);
    } catch (error) {
      showToast(error.message || "The ledger action could not be recorded.");
    } finally {
      button.disabled = false;
    }
  }

  async function requestAdminSetupCode(button) {
    button.disabled = true;
    try {
      await apiRequest("/api/admin/bootstrap/request", { method: "POST", body: "{}" });
      dynamic.querySelector('[data-admin-form="bootstrap"]').hidden = false;
      button.textContent = "Send a new code";
      showToast("Administrator setup code sent to your email.");
    } catch (error) {
      showToast(error.message || "Could not send the administrator setup code.");
    } finally {
      button.disabled = false;
    }
  }

  async function confirmAdminSetup(form) {
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await apiRequest("/api/admin/bootstrap/confirm", {
        method: "POST",
        body: JSON.stringify({ token: new FormData(form).get("token") })
      });
      currentUser.isAdmin = true;
      currentUser.canBootstrap = false;
      document.getElementById("headerAccountType").textContent = "Administrator account";
      document.getElementById("popoverAccountType").textContent = `Administrator account · Acct •••• ${currentUser.accountNumber.slice(-4)}`;
      document.getElementById("adminNavItem").hidden = false;
      document.getElementById("adminSetupNavItem").hidden = true;
      showToast("Administrator access activated.");
      setCurrentPage("admin");
    } catch (error) {
      showToast(error.message || "Administrator access could not be activated.");
    } finally {
      button.disabled = false;
    }
  }

  async function resendCustomerSetup(button) {
    button.disabled = true;
    try {
      await apiRequest(`/api/admin/accounts/${encodeURIComponent(button.dataset.adminInvite)}/invitation`, {
        method: "POST",
        body: "{}"
      });
      showToast("Account setup instructions were emailed to the customer.");
    } catch (error) {
      showToast(error.message || "The setup email could not be resent.");
    } finally {
      button.disabled = false;
    }
  }

  function openAdminAccountEditor(accountId) {
    const account = adminAccountsById.get(accountId);
    if (!account || account.isAdmin) return;
    const dialog = document.createElement("dialog");
    dialog.className = "admin-account-edit-dialog";
    dialog.innerHTML = `<form class="module-form" data-admin-form="edit-account"><div class="panel-heading"><div><h2>Edit customer details</h2><p>${escapeHtml(account.email)} · ${escapeHtml(account.accountNumber)}</p></div></div><label class="field"><span>Full name</span><input class="input-control" name="fullName" minlength="3" maxlength="100" required></label><label class="field"><span>Phone number</span><input class="input-control" name="phone" type="tel" maxlength="24" placeholder="Optional"></label><label class="field"><span>Country</span><select class="input-control" name="country" required><option>Ghana</option><option>Nigeria</option><option>United States</option><option>United Kingdom</option><option>Other</option></select></label><div class="admin-dialog-actions"><button class="button button-outline" type="button" data-admin-edit-cancel>Cancel</button><button class="button button-primary" type="submit">Save changes</button></div></form>`;
    const form = dialog.querySelector("form");
    form.dataset.userId = account.id;
    form.elements.namedItem("fullName").value = account.fullName;
    form.elements.namedItem("phone").value = account.phone || "";
    form.elements.namedItem("country").value = account.country || "Ghana";
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dynamic.append(dialog);
    dialog.showModal();
  }

  async function submitAdminAccountEdit(form) {
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await apiRequest(`/api/admin/accounts/${encodeURIComponent(form.dataset.userId)}`, {
        method: "PATCH",
        body: JSON.stringify({
          action: "edit",
          fullName: form.elements.namedItem("fullName").value,
          phone: form.elements.namedItem("phone").value,
          country: form.elements.namedItem("country").value
        })
      });
      form.closest("dialog").close();
      showToast("Customer details updated.");
      await Promise.all([
        loadAdminAccounts(adminAccountsOffset),
        loadAdminAccountActions()
      ]);
    } catch (error) {
      showToast(error.message || "Customer details could not be updated.");
    } finally {
      button.disabled = false;
    }
  }

  async function changeAdminAccountStatus(button) {
    const account = adminAccountsById.get(button.dataset.adminStatus);
    if (!account) return;
    const action = button.dataset.nextStatus;
    const prompt = action === "suspend"
      ? `Suspend ${account.fullName}'s account? Their active sessions will end and they will not be able to sign in.`
      : `Reactivate ${account.fullName}'s account? They will be able to sign in again.`;
    if (!window.confirm(prompt)) return;
    button.disabled = true;
    try {
      await apiRequest(`/api/admin/accounts/${encodeURIComponent(account.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ action })
      });
      showToast(action === "suspend" ? "Customer account suspended." : "Customer account reactivated.");
      await Promise.all([
        loadAdminAccounts(adminAccountsOffset),
        loadAdminSummary(),
        loadAdminAccountActions()
      ]);
    } catch (error) {
      showToast(error.message || "The account status could not be changed.");
    } finally {
      button.disabled = false;
    }
  }

  async function requestAdminCustomerPasswordReset(button) {
    const account = adminAccountsById.get(button.dataset.adminPasswordReset);
    if (!account || !window.confirm(`Email a password reset code to ${account.email}?`)) return;
    button.disabled = true;
    try {
      await apiRequest(`/api/admin/accounts/${encodeURIComponent(account.id)}/password-reset`, {
        method: "POST",
        body: "{}"
      });
      showToast("Password reset code emailed to the customer.");
      await loadAdminAccountActions();
    } catch (error) {
      showToast(error.message || "The password reset email could not be sent.");
    } finally {
      button.disabled = false;
    }
  }

  async function deleteAdminCustomerAccount(button) {
    const account = adminAccountsById.get(button.dataset.adminDelete);
    if (!account) return;
    const confirmation = window.prompt(
      `Permanently delete ${account.fullName} (${account.accountNumber}) and their profile, transactions, requests, tickets, and sessions?\n\nType DELETE to confirm.`
    );
    if (confirmation !== "DELETE") return;
    button.disabled = true;
    try {
      await apiRequest(`/api/admin/accounts/${encodeURIComponent(account.id)}`, {
        method: "DELETE"
      });
      showToast("Customer account and associated records deleted.");
      await Promise.all([loadAdminSummary(), loadAdminAccountActions()]);
      const lastAccountOffset = Math.floor(Math.max(0, accountCountFromRange() - 1) / 25) * 25;
      await loadAdminAccounts(Math.min(adminAccountsOffset, lastAccountOffset));
    } catch (error) {
      showToast(error.message || "The customer account could not be deleted.");
    } finally {
      button.disabled = false;
    }
  }

  function accountCountFromRange() {
    return Number(document.getElementById("adminAccountTotal")?.textContent) || 0;
  }

  function renderModule(page) {
    if (page === "admin") {
      renderAdminControl();
      return;
    }
    if (page === "admin-setup") {
      renderAdminSetup();
      return;
    }
    if (page === "transactions") {
      dynamic.innerHTML = `<div class="dynamic-heading"><p class="eyebrow">YOUR ACCOUNT</p><h1>Transactions</h1><p>Review your account activity.</p></div><article class="panel module-panel"><div class="panel-heading"><div><h2>All transactions</h2><p>Your complete transaction history</p></div><button class="button button-outline" id="exportTransactions">Export</button></div><div class="transaction-table-wrap"><table class="module-table"><thead><tr><th>TRANSACTION</th><th>DATE</th><th>STATUS</th><th>AMOUNT</th></tr></thead><tbody id="allTransactions"><tr><td colspan="4" class="module-empty">Loading transactions…</td></tr></tbody></table></div><div class="transactions-pager"><span id="transactionRange" aria-live="polite">Loading…</span><div><button class="button button-outline" id="previousTransactions" type="button">Previous</button><button class="button button-outline" id="nextTransactions" type="button">Next</button></div></div></article>`;
      document.getElementById("exportTransactions").addEventListener("click", async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await exportTransactions();
        } finally {
          button.disabled = false;
        }
      });
      document.getElementById("previousTransactions").addEventListener("click", () => {
        loadTransactionPage(Math.max(0, transactionPageOffset - TRANSACTION_PAGE_SIZE));
      });
      document.getElementById("nextTransactions").addEventListener("click", () => {
        loadTransactionPage(transactionPageOffset + TRANSACTION_PAGE_SIZE);
      });
      loadTransactionPage(transactionPageOffset);
      return;
    }
    if (page === "notifications") {
      dynamic.innerHTML = `<div class="dynamic-heading"><p class="eyebrow">ACCOUNT</p><h1>Notifications</h1><p>Updates about your account activity, support tickets, and financial requests.</p></div><article class="panel module-panel"><div class="panel-heading notification-page-heading"><div><h2>Recent updates</h2><p id="notificationEmailStatus">In-app notifications are available.</p></div><button class="button button-outline" id="markAllNotificationsRead" type="button">Mark all as read</button></div><div id="notificationList" aria-live="polite"><div class="module-empty">Loading notifications…</div></div></article>`;
      return;
    }
    if (page === "tickets") {
      dynamic.innerHTML = `<div class="dynamic-heading"><p class="eyebrow">ACCOUNT</p><h1>My tickets</h1><p>Track support tickets, view your message, and download attached images.</p></div><article class="panel module-panel"><div class="panel-heading"><div><h2>Support requests</h2><p>Your submitted tickets and their status</p></div><button class="button button-primary" data-page="support">Contact support</button></div><div id="ticketList" aria-live="polite"><div class="module-empty">Loading your tickets…</div></div></article>`;
      loadTickets();
      return;
    }
    if (page === "requests") {
      dynamic.innerHTML = `<div class="dynamic-heading"><p class="eyebrow">ACCOUNT</p><h1>My requests</h1><p>Customer-to-customer transfers complete instantly. Other financial requests remain pending for review.</p></div><article class="panel module-panel"><h2>Financial requests</h2><p>Completed transfers update in-app balances and transaction histories; no real money moves. Older pending transfer requests are not processed retroactively. Only pending requests can be cancelled.</p><div id="financialRequestList" aria-live="polite"><div class="module-empty">Loading your requests…</div></div></article>`;
      loadFinancialRequests();
      return;
    }
    if (page === "cards") {
      dynamic.innerHTML = `<div class="dynamic-heading"><p class="eyebrow">YOUR ACCOUNT</p><h1>Cards</h1><p>Card actions and requests for this account.</p></div><div class="module-grid"><article class="panel module-panel"><h2>Card services</h2><p>There are no payment cards connected to this account yet.</p><div class="account-notice"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></svg>Card issuing, locking, and replacement require a banking provider. Card services are not available yet.</div><button class="button button-primary" data-page="support" data-support-topic="Cards" data-support-subject="Card services request">Create a card support ticket</button></article><aside class="info-tile"><h3>Track your request</h3><p>Your card enquiry will be saved as a support ticket. You can follow its status under My tickets.</p><button class="button button-outline" data-page="tickets">View my tickets</button></aside></div>`;
      return;
    }
    if (page === "security") {
      dynamic.innerHTML = `<div class="dynamic-heading"><p class="eyebrow">ACCOUNT SETTINGS</p><h1>Change password</h1><p>Keep your account secure.</p></div><div class="module-grid"><article class="panel module-panel"><h2>Password settings</h2><p>Enter your current and new password below.</p><div class="account-notice"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></svg>Supabase Auth verifies and manages your password. Choose a strong, unique password.</div><form class="module-form" data-module-form="password">${field("Current password", "currentPassword", "Enter current password", "password")}${field("New password", "newPassword", "At least 8 characters", "password")}${field("Confirm new password", "confirmPassword", "Re-enter new password", "password")}<button class="button button-primary" type="submit">Update password</button></form></article><aside class="info-tile"><h3>Good password habits</h3><p>Use a unique password with a mix of letters, numbers, and symbols. Never share your password with anyone.</p></aside></div>`;
      return;
    }
    const config = moduleForms[page];
    if (!config) {
      console.error("No screen is registered for account page.", page);
      showToast("That page could not be opened. You are back at the dashboard.");
      setCurrentPage("dashboard");
      return;
    }
    const formHtml = config.form.replaceAll("(USD)", `(${displayCurrency})`);
    const noticeText = page === "support"
      ? "Your support message and optional images will be saved to your account."
      : page === "transfer"
        ? "Transfers complete immediately and update both customer balances. These are in-app transfers; no bank or payment provider is connected."
        : page === "withdrawal"
          ? "Withdrawals are disabled for testing. Submissions are always rejected and do not change your balance."
        : "Requests are saved to your account as pending. No money is sent, charged, or moved.";
    const submitLabel = page === "support"
      ? "Submit support ticket"
      : page === "transfer"
        ? "Send money"
        : page === "withdrawal"
          ? "Submit withdrawal"
        : `Submit ${page === "loans" ? "application" : page === "bills" ? "payment request" : "deposit request"}`;
    dynamic.innerHTML = `<div class="dynamic-heading"><p class="eyebrow">YOUR ACCOUNT</p><h1>${escapeHtml(navLabels[page])}</h1><p>${escapeHtml(config.intro)}</p></div><div class="module-grid"><article class="panel module-panel"><h2>${escapeHtml(config.title)}</h2><p>${escapeHtml(config.intro)}</p><div class="account-notice"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></svg>${escapeHtml(noticeText)}</div><form class="module-form" data-module-form="${escapeHtml(page)}">${formHtml}<button class="button button-primary" type="submit">${escapeHtml(submitLabel)}</button></form></article><aside class="module-aside"><div class="info-tile"><h3>${escapeHtml(config.asideTitle)}</h3><p>${escapeHtml(config.asideText)}</p></div><div class="info-tile"><h3>Account balance</h3><p><strong style="color:#253149;font-family:Manrope,sans-serif;font-size:16px">${escapeHtml(formatMoney(currentUser?.balanceUsdCents || 0))}</strong><br>Account ending in ${escapeHtml(currentUser?.accountNumber?.slice(-4) || "----")}</p></div></aside></div>`;
    if (page === "withdrawal") {
      const form = dynamic.querySelector('[data-module-form="withdrawal"]');
      const method = form.elements.namedItem("method");
      const updateDestinationFields = () => {
        form.querySelectorAll("[data-withdrawal-field]").forEach((wrapper) => {
          const enabled = wrapper.dataset.withdrawalField === method.value;
          wrapper.hidden = !enabled;
          wrapper.querySelector("input, select").disabled = !enabled;
        });
      };
      method.addEventListener("change", updateDestinationFields);
      updateDestinationFields();
    }
  }

  async function exportTransactions() {
    const transactions = [];
    let offset = 0;
    let total = 0;
    do {
      const page = await apiRequest(`/api/transactions?limit=100&offset=${offset}`);
      transactions.push(...page.transactions);
      total = page.total;
      offset += page.transactions.length;
      if (!page.transactions.length) break;
    } while (offset < total);
    if (!transactions.length) {
      showToast("There are no transactions to export yet.");
      return;
    }
    const csvCell = (value) => `"${String(value).replaceAll('"', '""')}"`;
    const rows = [
      ["Description", "Date", "Direction", "Status", `Amount (${displayCurrency})`],
      ...transactions.map((transaction) => [
        transactionDisplayLabel(transaction.description),
        formatDateTime(transaction.created_at),
        transaction.direction === "in" ? "Money in" : "Money out",
        transaction.status,
        formatMoney(transaction.amount_usd_cents)
      ])
    ];
    const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `gitb-transactions-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`${transactions.length} transaction${transactions.length === 1 ? "" : "s"} exported.`);
  }

  async function loadTransactionPage(offset) {
    const requestId = ++transactionLoadId;
    const tableBody = document.getElementById("allTransactions");
    const range = document.getElementById("transactionRange");
    if (!tableBody || !range) return;
    tableBody.innerHTML = '<tr><td colspan="4" class="module-empty">Loading transactions…</td></tr>';
    try {
      const result = await apiRequest(`/api/transactions?limit=${TRANSACTION_PAGE_SIZE}&offset=${offset}`);
      if (currentPage !== "transactions" || requestId !== transactionLoadId) return;
      transactionPageOffset = offset;
      if (!result.transactions.length) {
        tableBody.innerHTML = '<tr><td colspan="4" class="module-empty"><strong>No transactions yet</strong>Your account activity will appear here.</td></tr>';
      } else {
        tableBody.innerHTML = result.transactions.map((transaction) => `<tr><td>${escapeHtml(transactionDisplayLabel(transaction.description))}</td><td>${escapeHtml(formatDateTime(transaction.created_at))}</td><td>${escapeHtml(transaction.status)}</td><td>${escapeHtml(formatMoney(transaction.amount_usd_cents))}</td></tr>`).join("");
      }
      const start = result.total ? offset + 1 : 0;
      const end = Math.min(offset + result.transactions.length, result.total);
      range.textContent = `Showing ${start}–${end} of ${result.total}`;
      document.getElementById("previousTransactions").disabled = offset === 0;
      document.getElementById("nextTransactions").disabled = end >= result.total;
    } catch (error) {
      if (currentPage !== "transactions" || requestId !== transactionLoadId) return;
      tableBody.innerHTML = `<tr><td colspan="4" class="module-empty"><strong>Transactions could not be loaded</strong>${escapeHtml(error.message || "Try opening this page again.")}</td></tr>`;
      range.textContent = "History unavailable";
      document.getElementById("previousTransactions").disabled = true;
      document.getElementById("nextTransactions").disabled = true;
    }
  }

  async function loadTickets() {
    const ticketList = document.getElementById("ticketList");
    if (!ticketList) return;
    try {
      const { tickets } = await apiRequest("/api/tickets");
      if (currentPage !== "tickets" || !document.getElementById("ticketList")) return;
      const list = document.getElementById("ticketList");
      if (!tickets.length) {
        list.innerHTML = '<div class="module-empty"><strong>No support tickets yet</strong>Contact support to create your first ticket.</div>';
        return;
      }
      list.innerHTML = tickets.map((ticket) => {
        const status = ticket.status.replaceAll("_", " ");
        const attachments = (ticket.attachments || []).map((attachment) => `<a class="attachment-link" href="${escapeHtml(attachment.url)}">${escapeHtml(attachment.name)} · ${Math.max(1, Math.ceil(attachment.size / 1024))} KB</a>`).join("");
        return `<details class="ticket-card"><summary class="ticket-summary"><span><strong>${escapeHtml(ticket.subject)}</strong><small>${escapeHtml(ticket.reference)} · ${escapeHtml(ticket.topic)} · ${escapeHtml(formatDateTime(ticket.createdAt))}</small></span><span class="status-pill ticket-status ${escapeHtml(ticket.status)}">${escapeHtml(status)}</span></summary><div class="ticket-detail-content"><p>${escapeHtml(ticket.message)}</p>${attachments ? `<div class="ticket-attachments"><strong>Attachments</strong>${attachments}</div>` : ""}</div></details>`;
      }).join("");
    } catch (error) {
      if (currentPage === "tickets") {
        ticketList.innerHTML = `<div class="module-empty"><strong>Tickets could not be loaded</strong>${escapeHtml(error.message || "Try opening this page again.")}</div>`;
      }
    }
  }

  function financialRequestSummary(request) {
    const details = request.details;
    const values = [`${details.amount} ${details.currency}`];
    if (details.recipientAccountNumber) values.push(`To account ••••${details.recipientAccountNumber.slice(-4)}`);
    if (details.recipientName) values.push(details.recipientName);
    if (details.category) values.push(details.category);
    if (details.provider) values.push(details.provider);
    if (details.customerId) values.push(`Reference ••••${details.customerId.slice(-4)}`);
    if (details.method) values.push(details.method);
    if (details.loanType) values.push(details.loanType);
    if (details.term) values.push(details.term);
    if (details.note) values.push(details.note);
    return values.map(escapeHtml).join(" · ");
  }

  async function loadFinancialRequests() {
    const requestList = document.getElementById("financialRequestList");
    if (!requestList) return;
    try {
      const { requests } = await apiRequest("/api/financial-requests");
      if (currentPage !== "requests" || !document.getElementById("financialRequestList")) return;
      const list = document.getElementById("financialRequestList");
      if (!requests.length) {
        list.innerHTML = '<div class="module-empty"><strong>No requests yet</strong>Requests you submit will appear here with their current status.</div>';
        return;
      }
      const requestNames = {
        transfer: "Internal transfer",
        deposit: "Deposit request",
        bills: "Bill payment request",
        loans: "Loan request"
      };
      list.innerHTML = requests.map((request) => {
        const status = request.status.replaceAll("_", " ");
        return `<details class="request-card"><summary class="request-summary"><span><strong>${escapeHtml(requestNames[request.request_type] || "Financial request")}</strong><small>${escapeHtml(request.reference)} · ${escapeHtml(formatDateTime(request.created_at))}</small></span><span class="status-pill request-status ${escapeHtml(request.status)}">${escapeHtml(status)}</span></summary><div class="request-detail-content"><p>${financialRequestSummary(request)}</p>${request.status === "pending" ? `<button class="button button-outline cancel-request-button" type="button" data-cancel-request="${escapeHtml(request.id)}">Cancel request</button>` : ""}</div></details>`;
      }).join("");
    } catch (error) {
      if (currentPage === "requests") {
        requestList.innerHTML = `<div class="module-empty"><strong>Requests could not be loaded</strong>${escapeHtml(error.message || "Try opening this page again.")}</div>`;
      }
    }
  }

  function updateName(user) {
    const fullName = user.fullName.trim();
    const firstName = user.firstName?.trim() || fullName.split(/\s+/)[0] || "there";
    const initials = fullName.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "U";
    document.getElementById("headerName").textContent = fullName;
    document.getElementById("popoverName").textContent = fullName;
    document.getElementById("customerName").textContent = fullName;
    document.getElementById("greetingName").textContent = firstName;
    document.getElementById("greetingPrefix").textContent = getGreetingPrefix();
    const accountLastFour = user.accountNumber.slice(-4);
    document.getElementById("accountNumber").textContent = user.accountNumber;
    document.getElementById("profileAccountLastFour").textContent = accountLastFour;
    document.getElementById("customerId").textContent = user.id.slice(0, 8).toUpperCase();
    avatarDataUrl = user.avatarDataUrl || null;
    ["headerAvatar", "popoverAvatar", "customerAvatar", "profileAvatar"].forEach((id) => {
      const avatar = document.getElementById(id);
      avatar.style.backgroundImage = avatarDataUrl ? `url("${avatarDataUrl}")` : "";
      avatar.textContent = avatarDataUrl ? "" : initials;
    });
  }

  async function waitForAvatarRead() {
    while (avatarReadPromise) {
      const pendingRead = avatarReadPromise;
      const succeeded = await pendingRead;
      if (pendingRead !== avatarReadPromise) continue;
      avatarReadPromise = null;
      if (!succeeded) return false;
    }
    return true;
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => {
        if (typeof reader.result === "string") resolve(reader.result);
        else reject(new Error(`Could not read ${file.name}.`));
      });
      reader.addEventListener("error", () => reject(new Error(`Could not read ${file.name}.`)));
      reader.readAsDataURL(file);
    });
  }

  function getGreetingPrefix(date = new Date()) {
    const hour = date.getHours();
    if (hour < 12) return "Good morning";
    if (hour < 17) return "Good afternoon";
    return "Good evening";
  }

  function updateProfileForm(user) {
    for (const name of ["email", "fullName", "phone", "country", "address"]) {
      const input = profileForm.elements.namedItem(name);
      input.value = user[name] || "";
    }
  }

  function updateUser(user) {
    const sameAccount = currentUser?.id === user.id;
    currentUser = {
      ...user,
      isAdmin: sameAccount && Boolean(currentUser.isAdmin),
      canBootstrap: sameAccount && Boolean(currentUser.canBootstrap)
    };
    document.getElementById("adminNavItem").hidden = !currentUser.isAdmin;
    document.getElementById("adminSetupNavItem").hidden = !currentUser.canBootstrap;
    document.getElementById("headerAccountType").textContent = currentUser.isAdmin
      ? "Administrator account"
      : "Personal account";
    document.getElementById("popoverAccountType").textContent = `${currentUser.isAdmin ? "Administrator account" : "Personal account"} · Acct •••• ${currentUser.accountNumber.slice(-4)}`;
    displayCurrency = user.currency === "GHS" ? "GHS" : "USD";
    currencyPicker.value = displayCurrency;
    updateName(user);
    updateProfileForm(user);
    document.getElementById("profileCreatedAt").textContent = formatDate(user.createdAt);
    document.getElementById("profileMemberSince").textContent = formatDate(user.createdAt, { month: "long", year: "numeric" });
    document.getElementById("profileLastLogin").textContent = formatDateTime(user.lastLoginAt);
    document.getElementById("profilePasswordChanged").textContent = formatDate(user.passwordChangedAt);
    refreshCurrencyDisplays();
  }

  function refreshCurrencyDisplays() {
    if (!currentUser) return;
    const balance = currentUser.balanceUsdCents || 0;
    balanceAmount.textContent = balanceVisible ? formatMoney(balance) : "••••••••••";
    document.getElementById("profileBalance").textContent = formatMoney(balance);
    document.getElementById("moneyInAmount").textContent = formatMoney(currentDashboard?.moneyInUsdCents || 0);
    document.getElementById("moneyOutAmount").textContent = formatMoney(currentDashboard?.moneyOutUsdCents || 0);
    updateConverter();
  }

  async function refreshDashboard() {
    const data = await apiRequest("/api/dashboard");
    currentDashboard = data;
    if (data.user) updateUser(data.user);
    document.getElementById("lastLoginValue").textContent = formatDateTime(currentUser.lastLoginAt);
    document.getElementById("memberSinceValue").textContent = formatDate(currentUser.createdAt, { month: "short", year: "numeric" });
    renderTransactions(data.transactions);
    refreshCurrencyDisplays();
    if (currentPage === "transactions") renderModule("transactions");
  }

  async function enterApp(user, { created = false, restorePage = false } = {}) {
    updateUser(user);
    const dashboardRefresh = refreshDashboard().catch((error) => error);
    try {
      const access = await apiRequest("/api/admin/status");
      currentUser.isAdmin = access.isAdmin;
      currentUser.canBootstrap = access.canBootstrap;
      document.getElementById("adminNavItem").hidden = !access.isAdmin;
      document.getElementById("adminSetupNavItem").hidden = !access.canBootstrap;
      document.getElementById("headerAccountType").textContent = access.isAdmin
        ? "Administrator account"
        : "Personal account";
      document.getElementById("popoverAccountType").textContent = `${access.isAdmin ? "Administrator account" : "Personal account"} · Acct •••• ${currentUser.accountNumber.slice(-4)}`;
    } catch (error) {
      console.error("Could not check administrator access.", error);
      currentUser.isAdmin = false;
      currentUser.canBootstrap = false;
      document.getElementById("adminNavItem").hidden = true;
      document.getElementById("adminSetupNavItem").hidden = true;
      showToast("Administrator controls are unavailable. Check that the latest database migration is applied.");
    }
    setCurrentPage(restorePage ? getSavedPage() : "dashboard");
    sessionLoading.hidden = true;
    authScreen.hidden = true;
    appShell.hidden = false;
    appShell.removeAttribute("inert");
    appShell.removeAttribute("aria-busy");
    void loadNotifications();
    if (notificationRefreshTimer === null) {
      notificationRefreshTimer = setInterval(() => {
        if (!document.hidden) void loadNotifications();
      }, 30000);
    }
    const dashboardError = await dashboardRefresh;
    if (dashboardError) {
      console.error("Could not load the account dashboard.", dashboardError);
      showToast("Signed in, but account details could not be refreshed. Check that the account API is running.");
    }
    if (created) showToast(`Your account is ready. Account number: ${user.accountNumber}`);
  }

  function updateConverter() {
    const from = document.getElementById("converterFromCurrency").value;
    const to = document.getElementById("converterToCurrency").value;
    const amountInput = document.getElementById("converterAmount");
    const amount = Number(amountInput.value);
    const output = document.getElementById("converterResult");
    if (!Number.isFinite(amount) || amount < 0) {
      output.textContent = "—";
    } else if (from === to) {
      output.textContent = new Intl.NumberFormat(to === "GHS" ? "en-GH" : "en-US", {
        style: "currency", currency: to, minimumFractionDigits: 2, maximumFractionDigits: 2
      }).format(amount);
    } else if (conversionRate === null) {
      output.textContent = "—";
    } else {
      const result = from === "USD" ? amount * conversionRate : amount / conversionRate;
      output.textContent = new Intl.NumberFormat(to === "GHS" ? "en-GH" : "en-US", {
        style: "currency", currency: to, minimumFractionDigits: 2, maximumFractionDigits: 2
      }).format(result);
    }
    const rateElement = document.getElementById("converterRate");
    if (conversionRate === null) {
      rateElement.textContent = exchangeRateError
        ? "Reference rate unavailable. Please try again later."
        : "Loading USD/GHS reference rate…";
      return;
    }

    const rateText = from === to
      ? `1 ${from} = 1 ${to}`
      : from === "USD"
        ? `1 USD = GHS ${conversionRate.toFixed(4)}`
        : `1 GHS = USD ${(1 / conversionRate).toFixed(4)}`;
    const formattedDate = new Date(`${conversionRateDate}T00:00:00.000Z`).toLocaleDateString(undefined, {
      year: "numeric", month: "short", day: "numeric", timeZone: "UTC"
    });
    rateElement.textContent = `${rateText} · Reference rate dated ${formattedDate}. Not a transaction quote.`;
  }

  async function loadExchangeRate() {
    try {
      const result = await apiRequest("/api/exchange-rates/usd-ghs");
      if (result.base !== "USD" || result.quote !== "GHS"
        || !Number.isFinite(result.rate) || result.rate <= 0
        || typeof result.date !== "string") {
        throw new Error("The exchange-rate response was invalid.");
      }
      conversionRate = result.rate;
      conversionRateDate = result.date;
      exchangeRateError = false;
      if (currentUser) refreshCurrencyDisplays();
      else updateConverter();
      if (currentDashboard?.transactions) renderTransactions(currentDashboard.transactions);
      return;
    } catch (error) {
      console.error("Could not load the USD/GHS reference rate.", error);
      exchangeRateError = true;
    }
    updateConverter();
  }

  async function handleLogin(event) {
    event.preventDefault();
    if (!loginForm.reportValidity()) return;
    showAuthAlert("");
    setBusy(loginForm, true, "Signing in…");
    try {
      const formData = new FormData(loginForm);
      const result = await apiRequest("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          identity: formData.get("identity"),
          password: formData.get("password")
        })
      });
      loginForm.reset();
      await enterApp(result.user);
    } catch (error) {
      showAuthAlert(error.message || "Could not sign in. Check that the account server is running.");
    } finally {
      setBusy(loginForm, false);
    }
  }

  async function handleRegister(event) {
    event.preventDefault();
    if (!registerForm.reportValidity()) return;
    const formData = new FormData(registerForm);
    const password = String(formData.get("password") || "");
    if (password !== formData.get("confirmPassword")) {
      showAuthAlert("Your passwords do not match.");
      return;
    }
    showAuthAlert("");
    setBusy(registerForm, true, "Creating account…");
    try {
      const result = await apiRequest("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          firstName: formData.get("firstName"),
          lastName: formData.get("lastName"),
          email: formData.get("email"),
          phone: formData.get("phone"),
          country: formData.get("country"),
          password
        })
      });
      registerForm.reset();
      await enterApp(result.user, { created: true });
    } catch (error) {
      showAuthAlert(error.message || "Could not create your account. Check that the account server is running.");
    } finally {
      setBusy(registerForm, false);
    }
  }

  passwordResetRequestForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!passwordResetRequestForm.reportValidity()) return;
    const email = String(new FormData(passwordResetRequestForm).get("email") || "").trim();
    const button = passwordResetRequestForm.querySelector('button[type="submit"]');
    passwordResetFeedback.hidden = true;
    button.disabled = true;
    try {
      const result = await apiRequest("/api/auth/password-reset", {
        method: "POST",
        body: JSON.stringify({ email })
      });
      passwordResetConfirmForm.elements.namedItem("email").value = email;
      passwordResetConfirmForm.hidden = false;
      passwordResetFeedback.textContent = result.message;
      passwordResetFeedback.hidden = false;
      passwordResetConfirmForm.elements.namedItem("token").focus();
    } catch (error) {
      passwordResetFeedback.textContent = error.message || "A reset code could not be requested.";
      passwordResetFeedback.hidden = false;
    } finally {
      button.disabled = false;
    }
  });

  passwordResetConfirmForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!passwordResetConfirmForm.reportValidity()) return;
    const formData = new FormData(passwordResetConfirmForm);
    const newPassword = String(formData.get("newPassword") || "");
    if (newPassword !== formData.get("confirmPassword")) {
      passwordResetFeedback.textContent = "Your new passwords do not match.";
      passwordResetFeedback.hidden = false;
      return;
    }

    const button = passwordResetConfirmForm.querySelector('button[type="submit"]');
    passwordResetFeedback.hidden = true;
    button.disabled = true;
    try {
      await apiRequest("/api/auth/password-reset/confirm", {
        method: "POST",
        body: JSON.stringify({
          email: formData.get("email"),
          token: formData.get("token"),
          newPassword
        })
      });
      passwordResetRequestForm.reset();
      passwordResetConfirmForm.reset();
      setAuthView("login");
      showAuthAlert("Your password has been reset. Sign in with your new password.", true);
    } catch (error) {
      passwordResetFeedback.textContent = error.message || "Your password could not be reset.";
      passwordResetFeedback.hidden = false;
    } finally {
      button.disabled = false;
    }
  });

  async function signOut() {
    try {
      await apiRequest("/api/auth/logout", { method: "POST", body: "{}" });
    } catch (error) {
      showToast(error.message || "Could not end the account session.");
      return;
    }
    currentUser = null;
    currentDashboard = null;
    document.getElementById("adminNavItem").hidden = true;
    document.getElementById("adminSetupNavItem").hidden = true;
    clearInterval(notificationRefreshTimer);
    notificationRefreshTimer = null;
    notificationLoadId += 1;
    notificationsCache = [];
    unreadNotificationCount = 0;
    notificationsEmailEnabled = false;
    renderNotificationCollections();
    transactionPageOffset = 0;
    transactionLoadId += 1;
    avatarDataUrl = null;
    avatarReadId += 1;
    avatarReadPromise = null;
    profileForm.reset();
    profileForm.querySelector('button[type="submit"]').disabled = false;
    document.getElementById("avatarInput").disabled = false;
    clearSavedPage();
    authScreen.hidden = false;
    appShell.hidden = true;
    appShell.setAttribute("inert", "");
    appShell.setAttribute("aria-busy", "true");
    setAuthView("login");
    showAuthAlert("You have signed out.", true);
    document.title = "Sign in · Ghana Investment Trust Bank";
  }

  loginForm.addEventListener("submit", handleLogin);
  registerForm.addEventListener("submit", handleRegister);
  profileForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!profileForm.reportValidity()) return;
    const submitButton = profileForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    const avatarInput = document.getElementById("avatarInput");
    avatarInput.disabled = true;
    try {
      if (!await waitForAvatarRead()) return;
      const data = Object.fromEntries(new FormData(profileForm).entries());
      data.currency = displayCurrency;
      data.avatarDataUrl = avatarDataUrl;
      const result = await apiRequest("/api/profile", { method: "PUT", body: JSON.stringify(data) });
      if (data.avatarDataUrl && result.user.avatarDataUrl !== data.avatarDataUrl) {
        throw new Error("Your profile photo was not saved. Please select it again and retry.");
      }
      updateUser(result.user);
      showToast("Profile saved to your account.");
    } catch (error) {
      showToast(error.message || "Your profile could not be saved.");
    } finally {
      submitButton.disabled = false;
      avatarInput.disabled = false;
    }
  });

  document.getElementById("avatarInput").addEventListener("change", (event) => {
    const input = event.currentTarget;
    const file = input.files && input.files[0];
    if (!file) return;
    const readId = ++avatarReadId;
    const submitButton = profileForm.querySelector('button[type="submit"]');
    if (!["image/jpeg", "image/png", "image/gif"].includes(file.type)) {
      avatarReadPromise = null;
      submitButton.disabled = false;
      showToast("Choose a JPG, PNG, or GIF image.");
      input.value = "";
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      avatarReadPromise = null;
      submitButton.disabled = false;
      showToast("Choose an image smaller than 5 MB.");
      input.value = "";
      return;
    }
    submitButton.disabled = true;
    const reader = new FileReader();
    avatarReadPromise = new Promise((resolve) => {
      reader.addEventListener("load", () => {
        if (readId !== avatarReadId) {
          resolve(false);
          return;
        }
        if (typeof reader.result !== "string") {
          showToast("The selected image could not be read.");
          submitButton.disabled = false;
          input.value = "";
          resolve(false);
          return;
        }
        avatarDataUrl = reader.result;
        ["profileAvatar", "headerAvatar", "popoverAvatar", "customerAvatar"].forEach((id) => {
          const avatar = document.getElementById(id);
          avatar.style.backgroundImage = `url("${avatarDataUrl}")`;
          avatar.textContent = "";
        });
        submitButton.disabled = false;
        input.value = "";
        resolve(true);
      }, { once: true });
      reader.addEventListener("error", () => {
        if (readId === avatarReadId) {
          showToast("The selected image could not be read.");
          submitButton.disabled = false;
          input.value = "";
        }
        resolve(false);
      }, { once: true });
    });
    reader.readAsDataURL(file);
  });

  currencyPicker.addEventListener("change", async () => {
    if (!currentUser) return;
    const previousCurrency = displayCurrency;
    displayCurrency = currencyPicker.value;
    refreshCurrencyDisplays();
    try {
      const result = await apiRequest("/api/profile/currency", {
        method: "PATCH",
        body: JSON.stringify({ currency: displayCurrency })
      });
      updateUser(result.user);
      if (currentPage !== "dashboard" && currentPage !== "profile") renderModule(currentPage);
    } catch (error) {
      displayCurrency = previousCurrency;
      currencyPicker.value = previousCurrency;
      refreshCurrencyDisplays();
      showToast(error.message || "Currency preference could not be saved.");
    }
  });

  document.getElementById("converterAmount").addEventListener("input", updateConverter);
  document.getElementById("converterFromCurrency").addEventListener("change", () => {
    const from = document.getElementById("converterFromCurrency").value;
    const to = document.getElementById("converterToCurrency");
    if (to.value === from) to.value = from === "USD" ? "GHS" : "USD";
    updateConverter();
  });
  document.getElementById("converterToCurrency").addEventListener("change", updateConverter);
  document.getElementById("swapCurrencies").addEventListener("click", () => {
    const from = document.getElementById("converterFromCurrency");
    const to = document.getElementById("converterToCurrency");
    const currentFrom = from.value;
    from.value = to.value;
    to.value = currentFrom;
    updateConverter();
  });

  document.getElementById("balanceToggle").addEventListener("click", (event) => {
    balanceVisible = !balanceVisible;
    refreshCurrencyDisplays();
    event.currentTarget.setAttribute("aria-label", balanceVisible ? "Hide balance" : "Show balance");
  });

  dynamic.addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const inviteButton = target.closest("[data-admin-invite]");
    if (inviteButton) {
      await resendCustomerSetup(inviteButton);
      return;
    }

    const editButton = target.closest("[data-admin-edit]");
    if (editButton) {
      openAdminAccountEditor(editButton.dataset.adminEdit);
      return;
    }

    const editCancelButton = target.closest("[data-admin-edit-cancel]");
    if (editCancelButton) {
      editCancelButton.closest("dialog").close();
      return;
    }

    const statusButton = target.closest("[data-admin-status]");
    if (statusButton) {
      await changeAdminAccountStatus(statusButton);
      return;
    }

    const passwordResetButton = target.closest("[data-admin-password-reset]");
    if (passwordResetButton) {
      await requestAdminCustomerPasswordReset(passwordResetButton);
      return;
    }

    const deleteButton = target.closest("[data-admin-delete]");
    if (deleteButton) {
      await deleteAdminCustomerAccount(deleteButton);
      return;
    }

    const accountPager = target.closest("[data-admin-offset]");
    if (accountPager) {
      void loadAdminAccounts(Math.max(0, adminAccountsOffset + Number(accountPager.dataset.adminOffset)));
      return;
    }

    const setupCodeButton = target.closest("#requestAdminSetupCode");
    if (setupCodeButton) {
      await requestAdminSetupCode(setupCodeButton);
      return;
    }

    const notificationButton = target.closest("[data-notification-toggle]");
    if (notificationButton) {
      await toggleNotificationRead(notificationButton);
      return;
    }

    if (target.closest("#markAllNotificationsRead")) {
      const button = target.closest("#markAllNotificationsRead");
      button.disabled = true;
      try {
        await apiRequest("/api/notifications/read-all", { method: "POST", body: "{}" });
        await loadNotifications();
      } catch (error) {
        showToast(error.message || "Notifications could not be marked as read.");
        button.disabled = false;
      }
      return;
    }

    const cancelButton = target.closest("[data-cancel-request]");
    if (cancelButton) {
      if (!window.confirm("Cancel this pending request? This will not move any money.")) return;
      cancelButton.disabled = true;
      try {
        await apiRequest(`/api/financial-requests/${encodeURIComponent(cancelButton.dataset.cancelRequest)}/cancel`, {
          method: "PATCH",
          body: "{}"
        });
        showToast("Request cancelled. No money moved.");
        loadFinancialRequests();
        void loadNotifications();
      } catch (error) {
        showToast(error.message || "The request could not be cancelled.");
        cancelButton.disabled = false;
      }
    }
  });

  dynamic.addEventListener("submit", async (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.matches("[data-admin-form]")) {
      event.preventDefault();
      if (form.dataset.adminForm === "search") {
        void loadAdminAccounts(0);
        return;
      }
      if (!form.reportValidity()) return;
      if (form.dataset.adminForm === "create-account") await submitAdminAccount(form);
      else if (form.dataset.adminForm === "ledger") await submitAdminLedger(form);
      else if (form.dataset.adminForm === "bootstrap") await confirmAdminSetup(form);
      else if (form.dataset.adminForm === "edit-account") await submitAdminAccountEdit(form);
      return;
    }
    if (!form.matches("[data-module-form]")) return;
    event.preventDefault();
    if (!form.reportValidity()) return;
    if (form.dataset.moduleForm === "password") {
      const formData = new FormData(form);
      const newPassword = String(formData.get("newPassword") || "");
      if (newPassword !== formData.get("confirmPassword")) {
        showToast("Your new password and confirmation do not match.");
        return;
      }
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        const result = await apiRequest("/api/auth/change-password", {
          method: "POST",
          body: JSON.stringify({
            currentPassword: formData.get("currentPassword"),
            newPassword
          })
        });

        dynamic.addEventListener("input", (event) => {
          const target = event.target;
          if (!(target instanceof HTMLInputElement)) return;
          const ledgerForm = target.closest('[data-admin-form="ledger"]');
          if (ledgerForm) delete ledgerForm.dataset.idempotencyKey;
        });
        if (currentUser) {
          currentUser.passwordChangedAt = result.passwordChangedAt;
          document.getElementById("profilePasswordChanged").textContent = formatDate(result.passwordChangedAt);
        }
        form.reset();
        showToast("Password updated for your account.");
      } catch (error) {
        showToast(error.message || "Password could not be updated.");
      } finally {
        button.disabled = false;
      }
      return;
    }
    if (form.dataset.moduleForm === "support") {
      const button = form.querySelector('button[type="submit"]');
      const attachmentInput = form.elements.namedItem("attachments");
      const files = Array.from(attachmentInput.files || []);
      if (files.length > MAX_SUPPORT_ATTACHMENTS) {
        showToast(`Attach up to ${MAX_SUPPORT_ATTACHMENTS} images.`);
        return;
      }
      if (files.some((file) => !SUPPORT_ATTACHMENT_TYPES.has(file.type)
        || file.size === 0 || file.size > MAX_SUPPORT_ATTACHMENT_BYTES)) {
        showToast("Choose PNG, JPG, or WebP images no larger than 1 MB each.");
        return;
      }
      button.disabled = true;
      try {
        const attachments = await Promise.all(files.map(async (file) => ({
          name: file.name,
          dataUrl: await readFileAsDataUrl(file)
        })));
        const ticketData = Object.fromEntries(new FormData(form).entries());
        delete ticketData.attachments;
        const result = await apiRequest("/api/tickets", {
          method: "POST",
          body: JSON.stringify({ ...ticketData, attachments })
        });
        setCurrentPage("tickets");
        void loadNotifications();
        if (result.staffEmailSent) {
          showToast(`Ticket ${result.ticket.reference} saved and sent to support.`);
        } else if (result.emailConfigured) {
          showToast(`Ticket ${result.ticket.reference} saved, but the support email could not be delivered.`);
        } else {
          showToast(`Ticket ${result.ticket.reference} saved. Staff email is not configured yet.`);
        }
      } catch (error) {
        showToast(error.message || "Your support ticket could not be saved.");
      } finally {
        button.disabled = false;
      }
      return;
    }
    const requestType = form.dataset.moduleForm;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const details = Object.fromEntries(new FormData(form).entries());
      if (requestType === "withdrawal") {
        await apiRequest("/api/withdrawals", {
          method: "POST",
          body: JSON.stringify({ ...details, currency: displayCurrency })
        });
        showToast("No withdrawal was made.");
        return;
      }
      const requestBody = {
        requestType,
        details
      };
      if (requestType === "transfer") {
        form.dataset.requestId ||= createRequestId();
        requestBody.requestId = form.dataset.requestId;
      }
      const result = await apiRequest("/api/financial-requests", {
        method: "POST",
        body: JSON.stringify(requestBody)
      });
      form.reset();
      delete form.dataset.requestId;
      if (requestType === "transfer") {
        if (result.user) updateUser(result.user);
        setCurrentPage("requests");
        void loadNotifications();
        void refreshDashboard().catch((error) => {
          console.error("Could not refresh the account dashboard after the transfer.", error);
        });
        showTransferSuccess(result.request.reference);
        return;
      }
      setCurrentPage("requests");
      void loadNotifications();
      showToast(`Request ${result.request.reference} saved as pending. No money moved.`);
    } catch (error) {
      showToast(error.message || "Your request could not be saved.");
    } finally {
      button.disabled = false;
    }
  });

  document.getElementById("profileToggle").addEventListener("click", () => {
    const popover = document.getElementById("profilePopover");
    const open = popover.hidden;
    closePopover("notificationPopover");
    popover.hidden = !open;
    document.getElementById("profileToggle").setAttribute("aria-expanded", String(open));
  });
  document.getElementById("notificationToggle").addEventListener("click", () => {
    const popover = document.getElementById("notificationPopover");
    const open = popover.hidden;
    closePopover("profilePopover");
    popover.hidden = !open;
    document.getElementById("notificationToggle").setAttribute("aria-expanded", String(open));
    if (open) void loadNotifications();
  });
  document.getElementById("notificationPopover").addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest("[data-notification-toggle]");
    if (button) await toggleNotificationRead(button);
  });

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const authButton = target.closest("[data-auth-view]");
    if (authButton) {
      setAuthView(authButton.dataset.authView);
      return;
    }
    const passwordToggle = target.closest("[data-toggle-password]");
    if (passwordToggle) {
      const input = document.getElementById(passwordToggle.dataset.togglePassword);
      input.type = input.type === "password" ? "text" : "password";
      passwordToggle.setAttribute("aria-label", input.type === "password" ? "Show password" : "Hide password");
      return;
    }
    const pageButton = target.closest("[data-page]");
    if (pageButton && !appShell.hidden) {
      event.preventDefault();
      const page = pageButton.dataset.page;
      if (page === "signout") {
        signOut();
      } else if (page && navLabels[page]) {
        setCurrentPage(page);
        if (page === "support" && pageButton.dataset.supportTopic) {
          const supportForm = dynamic.querySelector('[data-module-form="support"]');
          supportForm.elements.namedItem("topic").value = pageButton.dataset.supportTopic;
          supportForm.elements.namedItem("subject").value = pageButton.dataset.supportSubject || "";
          supportForm.elements.namedItem("message").focus();
        }
      }
      return;
    }
    if (!target.closest("#profileToggle") && !target.closest("#profilePopover")) closePopover("profilePopover");
    if (!target.closest("#notificationToggle") && !target.closest("#notificationPopover")) closePopover("notificationPopover");
  });

  menuToggle.addEventListener("click", () => {
    if (sidebar.classList.contains("open")) closeDrawer();
    else openDrawer();
  });
  backdrop.addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeDrawer();
      closePopover("profilePopover");
      closePopover("notificationPopover");
    }
  });

  document.addEventListener("change", (event) => {
    if (event.target instanceof HTMLSelectElement && event.target.classList.contains("input-control")) {
      event.target.dataset.selected = "true";
    }
    if (event.target instanceof HTMLSelectElement && event.target.matches(".admin-operation-select")) {
      const sourceField = document.getElementById("adminSourceField");
      if (sourceField) sourceField.hidden = event.target.value !== "transfer";
    }
  });

  const today = new Date();
  document.getElementById("todayLabel").textContent = today.toLocaleDateString("en-US", {
    weekday: "long", year: "numeric", month: "long", day: "numeric"
  }).toUpperCase();
  document.querySelector(".date-button span").textContent = today.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  document.getElementById("profileSessionInfo").textContent = "Authenticated account session";
  updateConverter();
  loadExchangeRate();

  apiRequest("/api/auth/me").then(({ user }) => {
    if (user) return enterApp(user, { restorePage: true });
    clearSavedPage();
    sessionLoading.hidden = true;
    appShell.hidden = true;
    authScreen.hidden = false;
    setAuthView("login");
  }).catch((error) => {
    console.error("Could not check the sign-in session.", error);
    sessionLoading.hidden = true;
    appShell.hidden = true;
    authScreen.hidden = false;
    showAuthAlert("Could not connect to the account server. Start the app with npm run dev and try again.");
  });
})();
