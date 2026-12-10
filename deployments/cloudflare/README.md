# SMSGate on Cloudflare

`sms.basar.uz` routes to the `smsgate-production` Worker. A single gateway container runs the Go API and its maintenance worker, and the private `DatabaseBinding` entrypoint runs their SQLite queries against the dedicated `smsgate-production` D1 database. With `SSE__ONLY=true`, message notifications go to the Android event stream even if a registered device has a Firebase token.

## Deployment

Run these commands from the repository root after publishing the Linux/amd64 image built with `deployments/cloudflare/Dockerfile`. Set the digest-pinned image reference in `wrangler.jsonc` to the published image.

```sh
npx wrangler d1 migrations apply DB --remote --config deployments/cloudflare/wrangler.jsonc
npx wrangler deploy --config deployments/cloudflare/wrangler.jsonc --secrets-file /path/to/secrets.json
```

For the initial deployment, provide a JSON file with independent random `GATEWAY_PRIVATE_TOKEN` and `JWT_SECRET` values. Keep the secret file outside Git. Later deployments can omit `--secrets-file` to retain the existing secrets. The D1 schema is intended for a new database. Moving historical data from an existing MySQL database requires a separate data migration.

## Android

In SMSGate, set **Settings → Cloud Server → API URL** to `https://sms.basar.uz/api/mobile/v1`, enter the private registration token, and choose **SSE Only** as the notification channel. Start the Cloud Server service and register the device. The application uses its returned username and password for the third-party API at `https://sms.basar.uz/api/3rdparty/v1`.

## Send from a browser

Open `https://sms.basar.uz` and sign in with the Cloud server username and password shown in SMSGate on Android. The Worker validates Turnstile before requesting a token scoped to sending messages and reading sent history and device activity. It holds the session in memory while the tab is open. Enter an international phone number and a message, then select **Send SMS** to queue the message and follow its delivery status. The dashboard displays outgoing message metadata and the Android’s last contact time.

`TURNSTILE_SITE_KEY` and `TURNSTILE_HOSTNAME` are public Worker variables. Store `TURNSTILE_SECRET` as a Worker secret. For an existing deployment its value is retained on deploy.

See [Add SMS phone verification to a website](sms-verification.md) for the backend API and verification workflow.

## Verification

Set `SMSGATE_TEST_URL` and `SMSGATE_TEST_PRIVATE_TOKEN` and run `node deployments/cloudflare/smoke-test.mjs`. This creates a simulated Android account, without using a SIM, to exercise registration, the SSE stream, SMS queue and status updates, encrypted inbox uploads, and JWT rotation. To verify the handset itself, repeat a test send with Wi-Fi off and the phone on carrier data.

D1 limits a string, BLOB, or row to 2,000,000 bytes. Large MMS payloads above that limit require separate blob storage. The existing MySQL deployment path remains available without `DATABASE__D1_ENDPOINT`.
