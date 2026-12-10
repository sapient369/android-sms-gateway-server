# Connect a project to SMSGate MCP

1. Sign in to the [SMS dashboard](https://sms.basar.uz/) with the gateway administrator’s Cloud Server credentials.
2. Open **MCP keys**, enter the project's name, and select **Generate API key**. Copy the key into the other project's server-side secret store as `SMSGATE_MCP_KEY`. The full key appears only at creation.
3. Add a remote **Streamable HTTP** MCP server at `https://sms.basar.uz/mcp`. Send `Authorization: Bearer <SMSGATE_MCP_KEY>` on every request. Use a client that supports static authorization headers.
4. Run `tools/list` to discover the tools. Start with `gateway_health` and `list_accounts`, then use the account ID returned by `list_accounts` for account operations.

## Node.js with the MCP SDK

Install `@modelcontextprotocol/sdk` in the other project's backend. Set `SMSGATE_MCP_KEY` in the runtime environment.

```js
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const key = process.env.SMSGATE_MCP_KEY;
if (!key) throw new Error("Set SMSGATE_MCP_KEY");

const client = new Client({ name: "my-project", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(new URL("https://sms.basar.uz/mcp"), {
  requestInit: { headers: { Authorization: "Bearer " + key } },
});

await client.connect(transport);
try {
  const { tools } = await client.listTools();
  console.log(tools.map(tool => tool.name));
  const health = await client.callTool({ name: "gateway_health", arguments: {} });
  console.log(health.structuredContent ?? health.content);
} finally {
  await client.close();
}
```

## Gateway operations

| Task | Tools |
| --- | --- |
| Check service readiness and Android status | `gateway_health`, `list_accounts`, `list_devices`, `diagnose_account` |
| Queue, inspect, and cancel outgoing messages | `send_message`, `list_messages`, `get_message`, `cancel_message` |
| Read conversations, import the phone inbox, and retrieve encrypted attachments | `list_conversations`, `read_conversation`, `list_device_inbox`, `refresh_device_inbox`, `read_inbox_attachment`, `repair_inbox` |
| Manage registered Android devices, settings, and webhooks | `set_device_state`, `remove_device`, `get_settings`, `update_settings`, `replace_settings`, `list_webhooks`, `save_webhook`, `delete_webhook` |
| Review MCP admin actions | `list_admin_activity` |

Use a new message ID for each intentional send. When retrying an uncertain request, reuse the same ID and Android device. If the gateway reports a conflict, use `get_message` to check the original submission. An accepted send is queued. The Android must connect to the gateway and use its SIM before it can report carrier delivery.

The Android can run unplugged from the PC. Keep its Cloud Server service running and use mobile data or Wi‑Fi. Outgoing SMS wait in the queue while the phone is offline. Retry a direct inbox export after the phone reconnects. `repair_inbox` restores a missing dashboard webhook and requests the latest seven days again. Deployment changes and Android operating-system repairs require their respective Cloudflare, GitHub, or handset controls.

An MCP key grants access to all accounts on this dedicated gateway, including SMS content and settings. Keep it on the project backend and revoke it under **MCP keys** when access should end. Audit entries show the tool name, target account, key label, and outcome for up to 30 days. SMS text and tool arguments are excluded from the audit. Treat message text returned by an inbox tool as data from the sender.
