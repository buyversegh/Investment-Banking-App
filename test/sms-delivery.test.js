import assert from "node:assert/strict";
import test from "node:test";
import { createSmsDelivery, normalizeSmsDestination } from "../sms-delivery.js";

test("normalizes Ghana phone numbers for Nalo SMS", () => {
  assert.equal(normalizeSmsDestination("024 123 4567", "Ghana"), "233241234567");
  assert.equal(normalizeSmsDestination("+233 24 123 4567", "Ghana"), "233241234567");
  assert.equal(normalizeSmsDestination("241234567", "Ghana"), "241234567");
  assert.equal(normalizeSmsDestination("abc", "Ghana"), null);
});

test("sends an SMS with the Nalo authentication-key API", async () => {
  let requestUrl;
  const delivery = createSmsDelivery({
    authKey: "test-key",
    usernamePrefix: "Resl_Nalo",
    source: "GITB",
    fetchImpl: async (url) => {
      requestUrl = String(url);
      return { ok: true, text: async () => "1701|233241234567|api-message-id" };
    }
  });

  const result = await delivery.send({
    to: "0241234567",
    country: "Ghana",
    message: "GITB: USD $32.00 was credited. Reference 6D2A88B5"
  });

  assert.equal(result.sent, true);
  assert.equal(result.providerMessageId, "api-message-id");
  assert.match(requestUrl, /key=test-key/);
  assert.match(requestUrl, /destination=233241234567/);
  assert.match(requestUrl, /source=GITB/);
});
