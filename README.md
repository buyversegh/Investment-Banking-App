# Ghana Investment Trust Bank

## Run locally

Requires Node.js 22.12 or later. Install the project dependencies once:

```sh
npm install
```

Start the web app and local API together:

```sh
npm run dev
```

Open `http://localhost:5173`. Create an account with your first and last name, email, phone number, and country—no username or Ghana Card number is needed. New registrations do not collect Ghana Card numbers. Existing accounts retain any previously stored last-four values. The API generates a unique account number, which can be used along with your email to sign in. By default, data is stored in `data/gitb-local.sqlite` on this computer. The default account balance is zero. Transaction history can be exported as CSV.

## Connect Supabase

The app can use Supabase Auth and Postgres while keeping all Supabase keys on the API server:

1. For an existing Supabase project that already has the application's base schema, run the available updates in order: [customer internal transfers](./supabase/migrations/20261216190000_customer_internal_transfers.sql), [Ghana Card last-four](./supabase/migrations/20261216220000_ghana_card_last_four.sql), [notification wording](./supabase/migrations/20261217130000_remove_simulated_notification_wording.sql), [admin account management](./supabase/migrations/20261218230000_admin_account_management.sql), [admin ledger actions](./supabase/migrations/20261219000000_admin_ledger_actions.sql), [admin ledger notification type](./supabase/migrations/20261219001000_admin_ledger_notification_type.sql), [admin ledger actor notifications](./supabase/migrations/20261219002000_admin_ledger_actor_notification.sql), [notification amount formatting](./supabase/migrations/20261220001000_format_admin_transaction_amounts.sql), [SMS notification delivery](./supabase/migrations/20261222000000_notification_sms_delivery.sql), [skip pre-existing SMS notifications](./supabase/migrations/20261222001000_skip_existing_sms_notifications.sql), [skip existing admin-ledger SMS alerts](./supabase/migrations/20261222002000_skip_existing_admin_ledger_sms.sql), [selected-currency alerts](./supabase/migrations/20261231000000_selected_currency_credit_alerts.sql), and [prevent balance amounts replacing transfer amounts](./supabase/migrations/20261231175500_fix_admin_credit_alert_amount.sql). Apply the final SMS-suppression migration in the Supabase project used by the API **before deploying the corresponding SMS worker fix**; it prevents earlier admin ledger alerts from being sent as delayed SMS. The base-schema and earlier feature migrations are not present in this checkout, so it cannot initialize a new Supabase project by itself. Pushing application code does not apply these SQL updates; run `npm run migrate:supabase` with `SUPABASE_DB_URL` set to the same Supabase project as the API.
2. Copy `.env.example` to `.env`. Set `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` (or `SUPABASE_ANON_KEY`), and `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`) using the values from your project settings. Set `ADMIN_BOOTSTRAP_EMAIL` to the administrator email. Keep the secret/service-role key private; never put it in browser code or commit `.env`.
3. Before switching backends, import existing local accounts and records with `npm run migrate:supabase`. The import is safe to rerun. Existing sessions are not copied.
4. Set `STORAGE_BACKEND=supabase` in `.env`, then restart `npm run dev`. `/api/health` is a fast process-liveness check; `/api/ready` checks whether the Supabase schema is reachable.

Imported users keep their current passwords: the migration keeps their existing bcrypt hash in a server-only table until their first successful sign-in. On that sign-in, the API upgrades the password to Supabase Auth and removes the legacy hash. Imported users must sign in again because local sessions are not migrated.

The Ghana Card migration is retained for compatibility with existing profiles. New registrations no longer save Ghana Card data, and existing last-four values are not deleted.

Customer-to-customer transfers between existing accounts complete immediately in the in-app ledger. The sender and recipient balances and transaction histories update together, with a completed transfer record and in-app notifications. Transfers require sufficient balance and a matching recipient name. No real money moves. Previously submitted pending transfer requests are not processed retroactively. Deposit, bill, and loan submissions remain pending requests and do not update balances or contact a bank/payment provider. The administrator-only master control can create accounts and record internal ledger credits and transfers. These audited actions update the app's account balances and customer transaction history only; they do not move real money or connect to a financial provider.

Withdrawals are currently available only as a local test flow. It lists five Ghanaian banks and mobile money networks, but every submission is rejected as an invalid account or MoMo number. Withdrawal attempts are not stored, do not call a payment provider, and never change balances.

To activate the first administrator, create/sign in to the account matching `ADMIN_BOOTSTRAP_EMAIL`, open **Activate administrator**, and enter the one-time code emailed to that address. The claim is single-use and the role is enforced by the API and database. Admin-created customers receive a one-time email code to choose their own password; administrators never set or see customer passwords.

The administrator Master Control shows total, active, and suspended account counts. Admins can edit customer name, phone, and country; suspend or reactivate customer accounts; email a password reset code; and permanently delete customer accounts and their associated records. Administrator accounts are protected from these customer actions. Account management operations are audited. Password reset emails require Resend configuration.

Support tickets, their status, and up to three private PNG/JPG/WebP attachments (1 MB each) are stored with the account. Customers can review ticket messages and status, and can download their own attachments. Pending financial requests can be cancelled; requests in any other status cannot.

Ticket, financial-request, and administrator-ledger status changes create in-app notifications. Notification emails use a plain-text layout and two-decimal USD amounts. Notifications can be marked read or unread, and the bell refreshes while the app is open. To enable email alerts and email the support team when a ticket is submitted, configure `RESEND_API_KEY`, `EMAIL_FROM` (a sender verified with Resend), and `SUPPORT_EMAIL_TO` in the server-only `.env`, then restart the API. Never put these values in browser code or commit `.env`. Without email settings, in-app notifications still work and the admin ledger form reports that email alerts are not configured.

To send administrator-ledger transaction alerts by SMS through Nalo, configure `NALO_SMS_AUTH_KEY`, `NALO_SMS_USERNAME_PREFIX`, and `NALO_SMS_SOURCE` in the server-only `.env` or Render environment. `NALO_SMS_USERNAME_PREFIX` defaults to `Resl_Nalo`, and `NALO_SMS_SOURCE` must be an approved sender ID. Local Ghana numbers beginning with `0` are converted to international `233` format. SMS delivery is optional; it only runs for ledger-action notifications and never changes account balances.

Password recovery uses a one-time email code that expires after 30 minutes and ends existing sessions when used. It requires `RESEND_API_KEY` and a verified `EMAIL_FROM` in the server-only `.env`; reset requests do not reveal whether an email belongs to an account. Card enquiries can be submitted as support tickets. Card issuing, real external transfers, deposits, bill payments, and loans remain unavailable until their respective providers are connected; the app never claims money moved through a real financial service.

To keep using the local SQLite database, leave `STORAGE_BACKEND=sqlite` (or omit it).

## Open on your phone

1. Connect your phone and computer to the same trusted Wi-Fi network.
2. Keep `npm run dev` running on your computer.
3. Open the **Network** URL printed by Vite on your phone. If Windows Firewall asks, allow access on **Private networks** only.

The phone and computer share the same database when they use the same running server. The USD/GHS converter fetches reference rates from Frankfurter's no-key API, which aggregates central-bank and other official sources. Rates are reference values, not transaction prices. Customer-to-customer transfers update only the app ledger; deposit, bill, and loan submissions remain pending, and no real funds move.

Authentication is handled by the selected backend. Use a unique password, and do not expose the app on a public or untrusted network. Password recovery and real banking or payment services require external integrations that are not connected yet.

## Deploy to Render

The repository includes [render.yaml](./render.yaml) for:

- a Render Web Service named `gitb-api` running the original Express backend;
- a Render Static Site named `gitb-global` publishing `dist`;
- an `/api/*` rewrite from the static site to `https://gitb-api.onrender.com/api/*`.

In Render, create the blueprint from this repository or create the two services manually. Set these server environment variables on `gitb-api`:

- `STORAGE_BACKEND=supabase`
- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY` (or `SUPABASE_ANON_KEY`)
- `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`)
- `RESEND_API_KEY`
- `EMAIL_FROM`
- `SUPPORT_EMAIL_TO`
- `ADMIN_BOOTSTRAP_EMAIL`

Do not expose Supabase secret keys or email credentials in the frontend static site. Keep `SUPABASE_DB_URL` only for migration/administration tooling; the running API uses the Supabase REST/API credentials.

Web Service settings:

- Build command: `npm ci && npm run build`
- Start command: `npm start`
- Health check: `/api/health` (fast liveness check; does not depend on Supabase response time)

Static Site settings:

- Build command: `npm ci && npm run build`
- Publish directory: `dist`

Add `gitbglobal.com` to the Static Site in Render, then configure DNS to the values Render provides. Verify `https://gitbglobal.com/api/health` reports `{"ok":true,"backend":"supabase"}` and `https://gitbglobal.com/api/ready` reports whether the Supabase schema is reachable. The static frontend keeps its existing same-origin API paths, with `/api/*` rewritten to the Express service.
