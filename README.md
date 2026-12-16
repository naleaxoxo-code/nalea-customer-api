# Nalea Customer API

Shopify App Proxy server for saving customer metafields from the storefront.

## Environment Variables (set in Railway)

| Variable | Description |
|---|---|
| `SHOPIFY_STORE` | Your store domain e.g. `nalea-xoxo.myshopify.com` |
| `SHOPIFY_ADMIN_TOKEN` | Admin API access token from Shopify Dev Dashboard |
| `SHOPIFY_PROXY_SECRET` | App proxy shared secret from Shopify Dev Dashboard |

## Endpoint

`POST /apps/nalea/customer` — updates customer metafields

### Body
```json
{
  "namespace": "custom",
  "metafields": [
    { "key": "gender", "value": "Female", "type": "single_line_text_field" },
    { "key": "pronouns", "value": "She/Her", "type": "single_line_text_field" }
  ]
}
```

## Mail (Designer Space inbox)

Receiving runs through Resend: it catches mail for the domain, calls the
webhook below with metadata, and the full message is fetched straight after.
Resend keeps every message on its side even while this server is down, so a
missed webhook loses nothing.

### Extra environment variables

| Variable | Description |
|---|---|
| `DATABASE_URL` | Postgres connection string. Without it the mail endpoints return 503. |
| `RESEND_WEBHOOK_SECRET` | Signing secret for the inbound webhook (`whsec_…`). Without it every delivery is rejected. |
| `MAIL_OWNER_CUSTOMER_IDS` | Comma-separated Shopify customer ids allowed to read the mailbox. Unset means nobody. |
| `MAIL_FROM` | The address replies are sent as, e.g. `Nalèa XoXo <mphosauli@naleaxoxo.com>`. |
| `RESEND_API_BASE` | Optional. Overrides the Resend API host; used by the tests. |

### Endpoints

`POST /webhooks/resend-inbound` — Resend calls this. Svix-signed; replays
older than five minutes are refused. Storing is idempotent on the provider id,
so a repeated delivery does not duplicate a message.

Everything below goes through the Shopify app proxy and is restricted to
`MAIL_OWNER_CUSTOMER_IDS`:

- `GET  /mail/messages?folder=inbox&q=&limit=` — list, newest first
- `GET  /mail/counts` — per-folder totals and unread counts
- `GET  /mail/messages/:id` — one message plus its thread; marks it read
- `POST /mail/messages/:id/flags` — `{ is_read, is_starred }`
- `POST /mail/messages/:id/move` — `{ folder }`, one of inbox/sent/drafts/spam/trash/archive
- `POST /mail/send` — `{ to, subject, text, in_reply_to }`; keeps a copy in Sent
