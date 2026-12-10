# Add SMS phone verification to a website

Use `https://sms.basar.uz/api/3rdparty/v1` from your website’s backend. SMSGate queues messages and your registered Android sends them through its SIM. Your website creates the verification code, tracks its expiry and attempts, and decides when a phone is verified.

## Connect the backend

1. Keep the Android’s SMSGate service running on cellular data or Wi-Fi. The server URL on the Android is `https://sms.basar.uz/api/mobile/v1`.
2. For initial integration, set `SMSGATE_USERNAME` and `SMSGATE_PASSWORD` in the website’s **server-side secrets**. Use the Cloud server username and password shown on the Android. Keep both values out of browser bundles, Git, and logs.
3. Send `POST /api/3rdparty/v1/messages` with HTTP Basic authentication. Give each verification challenge its own UUID. Use the same UUID, message, and recipient if you need to check an ambiguous submission.

```sh
curl --user "$SMSGATE_USERNAME:$SMSGATE_PASSWORD" \
  --header 'Content-Type: application/json' \
  --data '{"id":"6d09ea8e-d60f-43bf-ab7a-c5cd1f022cba","phoneNumbers":["+12025550123"],"textMessage":{"text":"Your Example Site code is 481207. It expires in 5 minutes."},"ttl":300,"withDeliveryReport":true}' \
  https://sms.basar.uz/api/3rdparty/v1/messages
```

The number and code above are examples. Use an E.164 recipient starting with `+` and its country code. `ttl` is the SMS queue deadline in seconds. The website must enforce its own expiry when verifying the code.

| Result | What the website should do |
| --- | --- |
| `202 Accepted` | Record the message ID. SMSGate has queued it for the Android. |
| Timeout, `5xx`, or `409 Conflict` | Check `GET /api/3rdparty/v1/messages/{id}` with the same authentication. A response can be lost after a successful write. Reconcile that ID before generating a replacement. |
| `400` or another validation error | Check the payload and number format. |
| `401` or `403` | Check credentials or token scopes. |

Status `Sent` means the phone reported sending the SMS. `Delivered` means the carrier returned a delivery report. Your website should mark a number verified only after the user returns the correct code.

## Verification flow

1. `POST /phone-verifications` accepts the number. Normalize it to E.164, apply limits per number, account, and source IP, and enforce a resend cooldown. Generate a six-digit code with a cryptographic random generator and save a keyed digest tied to the challenge ID and phone number. Bind the challenge to the requesting session or account.
2. Give the challenge a short lifetime such as five minutes. Send the code using SMSGate. Return only the challenge ID and expiry to the browser. Keep codes, message bodies, and phone numbers out of routine logs.
3. `POST /phone-verifications/{id}/confirm` accepts the entered code. Check the requesting session, expiry, and attempt limit. Compare the digest in constant time, then consume the challenge atomically so it can succeed once. An expired or replaced code needs a new challenge.
4. Show send failures separately from incorrect codes. A briefly unavailable phone can leave the SMS queued until its TTL expires.

In Node.js, build a six-digit code with `randomInt(0, 1_000_000)` from `node:crypto` and pad with leading zeroes. Use a separate random secret with HMAC-SHA-256 to store the digest. A six-digit code has too few possibilities for an ordinary unkeyed hash to protect it after a database leak.

## Use a scoped token in production

Sign in to the [SMS dashboard](https://sms.basar.uz/) as the gateway administrator. Open **Website tokens** and select **Generate REST tokens**. Copy the access and refresh tokens into your backend secret store before closing the dialog.

For programmatic issuance, use `POST https://sms.basar.uz/api/3rdparty/v1/auth/token` with Basic authentication and JSON scopes `["messages:send", "messages:read"]`. Send the access token as `Authorization: Bearer …` on message requests. Before expiry, call `POST /api/3rdparty/v1/auth/token/refresh` with the refresh token as Bearer authentication. Save its replacement refresh token and serialize refreshes when there are concurrent requests. SMSGate rotates refresh tokens on use.

The browser dashboard at `https://sms.basar.uz/` uses Turnstile when you sign in. Your website’s server-to-server API calls use SMSGate authentication. Use your own abuse controls on the website’s code-request endpoint.

- [SMSGate authentication reference](https://docs.sms-gate.app/integration/authentication/)
- [Sending messages and delivery options](https://docs.sms-gate.app/features/sending-messages/)
- [Private server API paths](https://docs.sms-gate.app/getting-started/private-server/#using-the-api)
