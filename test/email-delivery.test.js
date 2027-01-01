import assert from "node:assert/strict";
import test from "node:test";
import { createNotificationEmail } from "../email-delivery.js";

test("keeps the selected currency in credit alert emails", () => {
  const usdAlert = createNotificationEmail({
    title: "Transfer received",
    message: "Credit Alert, Amount: USD $50.00, Acct Num: 1000xxxxxx02, Date: 16-12-2026 12:00:00, Narration: E-Transfer, Current bal:USD $60.00"
  });
  const ghsAlert = createNotificationEmail({
    title: "Transfer received",
    message: "Credit Alert, Amount: GHS100.00, Acct Num: 1000xxxxxx02, Date: 16-12-2026 12:00:00, Narration: E-Transfer, Current bal:USD $20.00"
  });

  assert.match(usdAlert.text, /Amount: USD \$50\.00/);
  assert.match(usdAlert.text, /Current bal:USD \$60\.00/);
  assert.match(ghsAlert.text, /Amount: GHS100\.00/);
  assert.match(ghsAlert.text, /Current bal:USD \$20\.00/);
});

test("shows GHS-equivalent balances for GHS credits while preserving USD balances", () => {
  const common = {
    title: "Transfer received",
    currentBalanceUsdCents: 2000,
    usdGhsRate: 10
  };
  const ghsAlert = createNotificationEmail({
    ...common,
    message: "Credit Alert, Amount: GHS100.00, Acct Num: 1000xxxxxx02, Date: 16-12-2026 12:00:00"
  });
  const usdAlert = createNotificationEmail({
    ...common,
    message: "Credit Alert, Amount: USD $10.00, Acct Num: 1000xxxxxx02, Date: 16-12-2026 12:00:00"
  });

  assert.match(ghsAlert.text, /Amount: GHS100\.00/);
  assert.match(ghsAlert.text, /Current bal:~GHS200\.00/);
  assert.match(usdAlert.text, /Amount: USD \$10\.00/);
  assert.match(usdAlert.text, /Current bal:USD \$20\.00/);
});

test("keeps the USD balance in email when the GHS reference rate is unavailable", () => {
  const email = createNotificationEmail({
    title: "Transfer received",
    message: "Credit Alert, Amount: GHS100.00, Acct Num: 1000xxxxxx02, Date: 16-12-2026 12:00:00",
    currentBalanceUsdCents: 2000
  });

  assert.match(email.text, /Current bal:USD \$20\.00/);
});
