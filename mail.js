// ===== MAIL =====
//
// Real email for the Designer Space inbox.
//
// Receiving: Resend catches mail for the domain and calls the webhook below.
// The webhook carries metadata only — never the body or attachments — so the
// full message is fetched from the Receiving API straight after. Resend keeps
// every message on its side even when this server is down, so a missed webhook
// loses nothing; it can be fetched later by id.
//
// Sending: the store already sends through Resend, so replies reuse that.
//
// Storage: Postgres. Customer metafields hold the rest of this API's data, but
// they cap out at 64KB per field and are rate limited per shop, which an inbox
// would blow through in a week.

const crypto = require('crypto');
const { Pool } = require('pg');
const { mountStaff, ensureStaffSchema, staffForRequest, isOwner } = require('./staff');
const attach = require('./attachments');

const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_WEBHOOK_SECRET = process.env.RESEND_WEBHOOK_SECRET;
const DATABASE_URL = process.env.DATABASE_URL;
// Overridable so the suite can point at a local stand-in instead of the real API.
const RESEND_API = process.env.RESEND_API_BASE || 'https://api.resend.com';

// Each person has their own address. MAIL_ACCOUNTS maps a Shopify customer id
// to it, as "id:address" pairs separated by commas:
//
//   9379481780456:mphosauli@naleaxoxo.com,9281086652648:thandi@naleaxoxo.com
//
// Nobody who is not in that map gets in. Unset means nobody at all — failing
// closed, because the alternative is serving someone's mail to whoever is
// logged in. MAIL_OWNER_CUSTOMER_IDS is still honoured for anyone set up
// before addresses were per-person: those ids share MAIL_FROM's address.
const MAIL_FROM = process.env.MAIL_FROM || 'Nalèa XoXo <mphosauli@naleaxoxo.com>';

/* Our composer is the only thing that produces this HTML, but it still comes
   in over the wire, so it is reduced to a small set of tags that carry
   formatting and nothing that can carry behaviour. Anything else is dropped
   rather than escaped: a stray <script> in an outgoing email is nobody's
   idea of formatting. */
const SAFE_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'strike', 'br', 'p', 'div',
  'ul', 'ol', 'li', 'blockquote', 'span']);

function safeHtml(raw) {
  if (!raw) return '';
  let out = String(raw).slice(0, 200000);
  // Whole elements that must never survive, contents and all.
  out = out.replace(/<(script|style|iframe|object|embed|link|meta)\b[\s\S]*?<\/\1\s*>/gi, '');
  out = out.replace(/<(script|style|iframe|object|embed|link|meta)\b[^>]*>/gi, '');
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  // Then every remaining tag, keeping only the ones on the list and only
  // text-align on them; no href, no src, no on-anything.
  out = out.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (whole, tag, attrs) => {
    const name = tag.toLowerCase();
    if (!SAFE_TAGS.has(name)) return '';
    if (whole[1] === '/') return '</' + name + '>';
    const align = /(?:^|[\s;"'])text-align\s*:\s*(left|right|center|justify)/i.exec(attrs || '');
    const style = align ? ' style="text-align:' + align[1].toLowerCase() + '"' : '';
    return '<' + name + style + (name === 'br' ? ' /' : '') + '>';
  });
  return out.trim();
}

function bareAddress(value) {
  const m = String(value || '').match(/<([^>]+)>/);
  return (m ? m[1] : String(value || '')).trim().toLowerCase();
}

const MAIL_ACCOUNTS = (() => {
  const map = new Map();
  for (const pair of String(process.env.MAIL_ACCOUNTS || '').split(',')) {
    const at = pair.indexOf(':');
    if (at < 1) continue;
    const id = pair.slice(0, at).trim();
    const address = bareAddress(pair.slice(at + 1));
    if (id && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) map.set(id, address);
  }
  // Anyone listed the old way keeps working, on the shared address.
  for (const id of String(process.env.MAIL_OWNER_CUSTOMER_IDS || '').split(',')) {
    const trimmed = id.trim();
    if (trimmed && !map.has(trimmed)) map.set(trimmed, bareAddress(MAIL_FROM));
  }
  return map;
})();

const FOLDERS = new Set(['inbox', 'sent', 'drafts', 'spam', 'trash', 'archive']);

let pool = null;

function db() {
  if (!DATABASE_URL) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: DATABASE_URL,
      // Managed Postgres (Railway, Supabase, Neon) terminates TLS with a cert
      // chain Node does not ship a root for. The connection is still encrypted.
      ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000
    });
    pool.on('error', err => console.error('mail: idle client error', err.message));
  }
  return pool;
}

async function ensureSchema() {
  const p = db();
  if (!p) return false;
  await p.query(`
    CREATE TABLE IF NOT EXISTS mail_messages (
      id              BIGSERIAL PRIMARY KEY,
      provider_id     TEXT UNIQUE,
      folder          TEXT NOT NULL DEFAULT 'inbox',
      from_name       TEXT,
      from_email      TEXT NOT NULL DEFAULT '',
      to_email        TEXT NOT NULL DEFAULT '',
      subject         TEXT NOT NULL DEFAULT '',
      preview         TEXT NOT NULL DEFAULT '',
      body_text       TEXT,
      body_html       TEXT,
      thread_key      TEXT,
      is_read         BOOLEAN NOT NULL DEFAULT FALSE,
      is_starred      BOOLEAN NOT NULL DEFAULT FALSE,
      has_attachments BOOLEAN NOT NULL DEFAULT FALSE,
      received_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS mail_folder_date ON mail_messages (folder, received_at DESC);
    CREATE INDEX IF NOT EXISTS mail_thread ON mail_messages (thread_key, received_at);
  `);
  return true;
}

/* Resend signs webhooks with Svix. The signed payload is id.timestamp.body,
   the secret is base64 after the whsec_ prefix, and the header can carry
   several space-separated signatures during a secret rotation, so any match
   counts. The timestamp is checked to stop an old request being replayed. */
function verifySvix(req) {
  if (!RESEND_WEBHOOK_SECRET) return false;
  const id = req.get('svix-id');
  const ts = req.get('svix-timestamp');
  const sigHeader = req.get('svix-signature');
  if (!id || !ts || !sigHeader || !req.rawBody) return false;

  const age = Math.abs(Date.now() / 1000 - Number(ts));
  if (!Number.isFinite(age) || age > 300) return false;

  const secret = Buffer.from(RESEND_WEBHOOK_SECRET.replace(/^whsec_/, ''), 'base64');
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${id}.${ts}.${req.rawBody.toString('utf8')}`)
    .digest('base64');

  for (const part of sigHeader.split(' ')) {
    const given = part.includes(',') ? part.split(',')[1] : part;
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(given || '', 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}

async function fetchReceived(emailId) {
  if (!RESEND_API_KEY) return null;
  const r = await fetch(`${RESEND_API}/emails/receiving/${encodeURIComponent(emailId)}`, {
    headers: { Authorization: `Bearer ${RESEND_API_KEY}` }
  });
  if (!r.ok) {
    console.error('mail: receiving fetch failed', r.status, (await r.text()).slice(0, 200));
    return null;
  }
  return r.json();
}

function firstString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim();
  }
  return '';
}

/* A reply keeps the subject with Re: stuck on the front, so stripping those
   prefixes groups a conversation without needing the Message-ID chain. */
function threadKeyFor(subject, from) {
  const base = (subject || '').replace(/^((re|fwd|fw)\s*:\s*)+/i, '').trim().toLowerCase();
  return base ? base.slice(0, 180) : `nosubject:${(from || '').toLowerCase()}`;
}

function previewOf(text, html) {
  const src = text || String(html || '').replace(/<[^>]*>/g, ' ');
  return src.replace(/\s+/g, ' ').trim().slice(0, 200);
}

// The address belonging to whoever is signed in, or null if they have none.
function accountFor(req) {
  const id = String(req.query.logged_in_customer_id || '');
  return (id && MAIL_ACCOUNTS.get(id)) || null;
}

function mountMail({ app, verifyProxySignature, noStore }) {
  // The schema is created once at boot. A failure here is logged rather than
  // fatal so the rest of the API still serves if the database is not up yet.
  ensureSchema()
    .then(async ok => {
      console.log(ok ? 'mail: schema ready' : 'mail: DATABASE_URL not set — mail endpoints will 503');
      if (ok) {
        await ensureStaffSchema(db());
        await attach.ensureAttachmentSchema(db());
      }
    })
    .catch(err => console.error('mail: schema failed —', err.message));

  // The staff door: a way in for an employee who has no Shopify account and
  // no personal address we want tied to the shop.
  mountStaff({ app, verifyProxySignature, noStore, db });

  // Photos, videos and documents: the ones that arrive and the ones sent.
  attach.mountAttachments({ app, guard, noStore, db });

  async function guard(req, res) {
    // Who you are is settled before anything about this server is admitted —
    // an unsigned caller should learn nothing, including how it is configured.
    if (!verifyProxySignature(req.query)) {
      res.status(401).json({ error: 'Unauthorized' });
      return false;
    }
    if (!db()) {
      res.status(503).json({ error: 'Mail storage is not configured' });
      return false;
    }
    // Two doors lead here. The shop owner arrives signed in to Shopify; an
    // employee arrives with a token from the staff door. Either way what comes
    // out is one address, and the rest of this file knows nothing else.
    let account = accountFor(req);
    if (!account) {
      const person = await staffForRequest(db(), req);
      if (person) account = person.address;
    }
    if (!account) {
      res.status(403).json({ error: 'Forbidden' });
      return false;
    }
    /* The owner may stand in any of the work mailboxes. They are the
       business's own addresses — returns@, finance@, hello@ — not anyone's
       private post, and she is the one they belong to. Only she may do this,
       and only for an address that is actually one of hers. Anyone else
       asking is simply told there is no such mailbox. */
    const askedFor = bareAddress(String((req.query && req.query.as) || ''));
    if (askedFor && askedFor !== account) {
      if (!isOwner(req) || !(await worksHere(askedFor))) {
        res.status(404).json({ error: 'No such mailbox' });
        return false;
      }
      account = askedFor;
      req.standingIn = true;
    }

    // Everything downstream works from this, never from the request.
    req.mailAccount = account;
    return true;
  }

  // Is this one of the business's own addresses?
  async function worksHere(address) {
    for (const a of MAIL_ACCOUNTS.values()) if (a === address) return true;
    try {
      const { rows } = await db().query(
        `SELECT 1 FROM mail_staff WHERE address = $1 LIMIT 1`, [address]
      );
      return rows.length > 0;
    } catch (err) {
      console.error('mail: mailbox check failed \u2014', err.message);
      return false;
    }
  }


  /* Every work address the shop has. The owner's figures should cover the
     whole business, not only the mailbox she happens to be standing in:
     support@ and info@ are hers too, and a count that ignores them tells
     her nothing. An employee's figures stay their own. */
  async function addressesFor(req) {
    if (!isOwner(req)) return [req.mailAccount];
    const out = new Set();
    const mine = bareAddress(accountFor(req) || req.mailAccount);
    if (mine) out.add(mine);
    if (req.mailAccount) out.add(req.mailAccount);
    for (const a of MAIL_ACCOUNTS.values()) {
      const b = bareAddress(a);
      if (b) out.add(b);
    }
    try {
      const { rows } = await db().query(`SELECT address FROM mail_staff`);
      for (const r of rows) {
        const b = bareAddress(r.address);
        if (b) out.add(b);
      }
    } catch (err) {
      console.error('mail: staff addresses skipped \u2014', err.message);
    }
    return Array.from(out);
  }
  /* ===== THE MAILBOXES SHE CAN STAND IN =====
     The owner is handed every work address with what is waiting in each, so
     she can move between them from the sidebar. An employee is handed their
     own and nothing else: the list itself would otherwise say who exists. */
  app.get('/mail/accounts', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;

    const mine = bareAddress(accountFor(req) || req.mailAccount);
    if (!isOwner(req)) {
      return res.json({
        success: true,
        current: req.mailAccount,
        can_switch: false,
        accounts: [{ address: req.mailAccount, name: '', owner: false }]
      });
    }

    try {
      const staff = await db().query(
        `SELECT address, name, is_active FROM mail_staff ORDER BY created_at ASC`
      );
      const seen = new Set();
      const list = [];
      const add = (address, name, owner, off) => {
        const a = bareAddress(address);
        if (!a || seen.has(a)) return;
        seen.add(a);
        list.push({ address: a, name: name || '', owner: !!owner, switched_off: !!off });
      };
      add(mine, 'You', true, false);
      for (const a of MAIL_ACCOUNTS.values()) add(a, '', true, false);
      for (const r of staff.rows) add(r.address, r.name, false, !r.is_active);

      // What is waiting in each, so the list says where to look first.
      const counts = await db().query(
        `SELECT LOWER(to_email) AS address, COUNT(*) FILTER (WHERE NOT is_read)::int AS unread
           FROM mail_messages
          WHERE folder = 'inbox' AND LOWER(to_email) = ANY($1::text[])
          GROUP BY LOWER(to_email)`,
        [list.map(x => x.address)]
      );
      const unread = new Map(counts.rows.map(r => [r.address, r.unread]));
      for (const x of list) x.unread = unread.get(x.address) || 0;

      /* How much each mailbox saw this month and when it last heard from
         anyone, which is what lets the busiest one rise to the top of the
         list. This is the nice-to-have half: if it fails the list is still
         perfectly usable, so it must never take the mailboxes down with it. */
      try {
        const extra = await db().query(
          `SELECT LOWER(to_email) AS address,
                  COUNT(*) FILTER (WHERE date_trunc('month', received_at AT TIME ZONE 'Africa/Johannesburg')
                    = date_trunc('month', now() AT TIME ZONE 'Africa/Johannesburg'))::int AS month,
                  COUNT(*) FILTER (WHERE (received_at AT TIME ZONE 'Africa/Johannesburg')::date
                    = (now() AT TIME ZONE 'Africa/Johannesburg')::date)::int AS today,
                  MAX(received_at) AS last_at
             FROM mail_messages
            WHERE folder NOT IN ('sent', 'drafts')
              AND LOWER(to_email) = ANY($1::text[])
            GROUP BY LOWER(to_email)`,
          [list.map(x => x.address)]
        );
        const by = new Map(extra.rows.map(r => [r.address, r]));
        for (const x of list) {
          const r = by.get(x.address) || {};
          x.month = r.month || 0;
          x.today = r.today || 0;
          x.last_at = r.last_at || null;
        }
      } catch (e) {
        console.error('mail: per-mailbox figures skipped \u2014', e.message);
        for (const x of list) { x.month = 0; x.today = 0; x.last_at = null; }
      }

      return res.json({ success: true, current: req.mailAccount, can_switch: true, accounts: list });
    } catch (err) {
      console.error('mail: accounts failed \u2014', err.message);
      return res.status(500).json({ error: 'Could not list the mailboxes' });
    }
  });

  // ===== INBOUND WEBHOOK =====
  app.post('/webhooks/resend-inbound', async (req, res) => {
    if (!verifySvix(req)) return res.status(401).json({ error: 'Bad signature' });

    const event = req.body || {};
    if (event.type !== 'email.received') return res.json({ ok: true, ignored: event.type || null });

    // Acknowledge immediately. Resend retries on a slow or failed reply, and a
    // duplicate delivery would otherwise arrive while the first is still being
    // fetched. The insert below is idempotent on provider_id regardless.
    res.json({ ok: true });

    const emailId = event.data && (event.data.email_id || event.data.id);
    if (!emailId) return;

    try {
      const full = (await fetchReceived(emailId)) || {};
      const data = event.data || {};

      // The webhook's `from` is the bare address; the sender's display name
      // survives only on the original header, so that is read first.
      const from = firstString(full.headers && full.headers.from, full.from, data.from);
      const match = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
      const fromName = match ? match[1].trim() : '';
      const fromEmail = (match ? match[2] : from).toLowerCase();
      const subject = firstString(full.subject, data.subject);
      const text = typeof full.text === 'string' ? full.text : '';
      const html = typeof full.html === 'string' ? full.html : '';

      const stored = await db().query(
        `INSERT INTO mail_messages
           (provider_id, folder, from_name, from_email, to_email, subject, preview,
            body_text, body_html, thread_key, has_attachments, received_at)
         VALUES ($1,'inbox',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (provider_id) DO NOTHING
         RETURNING id`,
        [
          String(emailId),
          fromName,
          fromEmail,
          firstString(full.to, data.to),
          subject,
          previewOf(text, html),
          text,
          html,
          threadKeyFor(subject, fromEmail),
          Array.isArray(full.attachments) && full.attachments.length > 0,
          full.created_at || data.created_at || new Date().toISOString()
        ]
      );

      /* The webhook carries no files, only their names, and the links behind
         them die within the hour. Whatever came with this message is copied
         here now, while it still can be. */
      const newId = stored.rows[0] && stored.rows[0].id;
      if (newId && Array.isArray(full.attachments) && full.attachments.length > 0) {
        const kept = await attach.storeIncoming(db(), { emailId, messageId: newId });
        console.log('mail: kept', kept, 'of', full.attachments.length, 'files for', emailId);
      }
    } catch (err) {
      // Nothing is lost: Resend keeps the message and it can be pulled by id.
      console.error('mail: store failed for', emailId, '—', err.message);
    }
  });

  // ===== LIST =====
  app.get('/mail/messages', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;

    const folder = FOLDERS.has(req.query.folder) ? req.query.folder : 'inbox';
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const search = String(req.query.q || '').trim();

    // The inbox screen draws every folder and every thread in one go, so it
    // asks for the bodies up front rather than opening each message to get
    // them — opening is what marks a message read, and pre-fetching would
    // mark the whole mailbox read before anyone had looked at it.
    const full = req.query.full === '1';
    const cols = full
      ? `id, folder, from_name, from_email, to_email, subject, preview, body_text,
         body_html, thread_key, is_read, is_starred, has_attachments, received_at`
      : `id, from_name, from_email, to_email, subject, preview, thread_key,
         is_read, is_starred, has_attachments, received_at`;

    // Built positionally so the placeholders always match what is passed —
    // every clause appends its own value as it adds its own $n.
    const params = [];
    const clauses = [];

    // Only this person's own mail: what was sent to their address, and what
    // they sent from it. Someone else's post is not theirs to read.
    params.push(req.mailAccount);
    clauses.push(`(LOWER(to_email) = $${params.length} OR LOWER(from_email) = $${params.length})`);

    if (req.query.folder !== 'all') {
      params.push(folder);
      clauses.push(`folder = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      const n = params.length;
      clauses.push(`(subject ILIKE $${n} OR from_email ILIKE $${n} OR from_name ILIKE $${n} OR preview ILIKE $${n})`);
    }
    params.push(limit);

    try {
      const { rows } = await db().query(
        `SELECT ${cols}
           FROM mail_messages
          ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
          ORDER BY received_at DESC
          LIMIT $${params.length}`,
        params
      );
      /* The inbox draws everything in one pass, so the files are listed in
         the same breath. Only their names and sizes travel here; the bytes
         are fetched one at a time, when someone asks for one. */
      if (full && rows.length) {
        const files = await attach.listFor(db(), rows.map(r => r.id));
        const byMessage = new Map();
        for (const f of files) {
          const list = byMessage.get(String(f.message_id)) || [];
          list.push(f);
          byMessage.set(String(f.message_id), list);
        }
        for (const row of rows) row.attachments = byMessage.get(String(row.id)) || [];
      }
      return res.json({ success: true, folder: req.query.folder === 'all' ? 'all' : folder, messages: rows });
    } catch (err) {
      console.error('mail: list failed —', err.message);
      return res.status(500).json({ error: 'Could not load mail' });
    }
  });

  // ===== COUNTS (for the sidebar) =====
  app.get('/mail/counts', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    try {
      const { rows } = await db().query(
        `SELECT folder, COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE NOT is_read)::int AS unread
           FROM mail_messages
          WHERE LOWER(to_email) = $1 OR LOWER(from_email) = $1
          GROUP BY folder`,
        [await addressesFor(req)]
      );
      const counts = {};
      for (const r of rows) counts[r.folder] = { total: r.total, unread: r.unread };
      return res.json({ success: true, counts });
    } catch (err) {
      console.error('mail: counts failed —', err.message);
      return res.status(500).json({ error: 'Could not load counts' });
    }
  });

  /* ===== EMAIL HISTORY, DAY BY DAY (for the chart on the dashboard) =====
     Every day in the window is returned, including the quiet ones: a chart
     that silently skips empty days tells a flattering lie about how busy
     the shop is. Days are South African days. */
  app.get('/mail/history', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    var days = parseInt(req.query.days, 10);
    if (!(days > 0)) days = 90;
    if (days > 180) days = 180;
    try {
      const ZA = "AT TIME ZONE 'Africa/Johannesburg'";
      const { rows } = await db().query(
        `WITH d AS (
           SELECT generate_series(
             (now() ${ZA})::date - ($2::int - 1),
             (now() ${ZA})::date,
             '1 day'::interval
           )::date AS day
         ),
         m AS (
           SELECT (received_at ${ZA})::date AS day,
                  folder, is_read, is_starred, has_attachments
             FROM mail_messages
            WHERE LOWER(to_email) = ANY($1::text[])
               OR LOWER(from_email) = ANY($1::text[])
         )
         SELECT d.day,
           COUNT(*) FILTER (WHERE m.folder NOT IN ('sent', 'drafts'))::int AS received,
           COUNT(*) FILTER (WHERE m.folder = 'sent')::int AS sent,
           COUNT(*) FILTER (WHERE m.folder = 'drafts')::int AS drafts,
           COUNT(*) FILTER (WHERE m.is_starred)::int AS starred,
           COUNT(*) FILTER (WHERE m.has_attachments)::int AS attachments,
           COUNT(*) FILTER (WHERE m.folder NOT IN ('sent', 'drafts')
                              AND NOT m.is_read)::int AS unread
           FROM d LEFT JOIN m ON m.day = d.day
          GROUP BY d.day
          ORDER BY d.day`,
        [await addressesFor(req), days]
      );
      const out = rows.map(r => {
        const received = r.received || 0, sent = r.sent || 0;
        return {
          day: (r.day instanceof Date) ? r.day.toISOString().slice(0, 10) : String(r.day).slice(0, 10),
          received: received,
          sent: sent,
          drafts: r.drafts || 0,
          starred: r.starred || 0,
          attachments: r.attachments || 0,
          unread: r.unread || 0,
          total: received + sent
        };
      });
      return res.json({ success: true, days: out });
    } catch (err) {
      console.error('mail: history failed \u2014', err.message);
      return res.status(500).json({ error: 'Could not load the history' });
    }
  });

  /* ===== STATS (for the dashboard card) =====
     What the mailbox is actually doing: how much is waiting, what landed
     today and this week, and whether this month is running ahead of last
     month. The card on the dashboard rotates through these, so they are all
     answered in one query rather than four round trips.

     Dates are counted in South African time, not UTC, so "today" means the
     day she is actually having. Sent mail and drafts are left out: this is
     about what comes in. */
  app.get('/mail/stats', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    try {
      const ZA = "AT TIME ZONE 'Africa/Johannesburg'";
      const { rows } = await db().query(
        `WITH b AS (SELECT (now() ${ZA})::date AS today)
         SELECT
           COUNT(*) FILTER (WHERE folder = 'inbox' AND NOT is_read)::int AS unread,
           COUNT(*) FILTER (WHERE inbound AND day = b.today)::int AS today,
           COUNT(*) FILTER (WHERE inbound AND day > b.today - 7)::int AS week,
           COUNT(*) FILTER (WHERE inbound AND date_trunc('month', day)
                            = date_trunc('month', b.today))::int AS month,
           COUNT(*) FILTER (WHERE inbound AND date_trunc('month', day)
                            = date_trunc('month', b.today) - interval '1 month')::int AS prev_month,
           COUNT(*) FILTER (WHERE inbound)::int AS total
         FROM (
           SELECT folder, is_read,
                  (received_at ${ZA})::date AS day,
                  folder NOT IN ('sent', 'drafts') AS inbound
             FROM mail_messages
            WHERE LOWER(to_email) = ANY($1::text[]) OR LOWER(from_email) = ANY($1::text[])
         ) m, b`,
        [await addressesFor(req)]
      );

      const s = rows[0] || {};
      const month = s.month || 0;
      const prev = s.prev_month || 0;
      // With no previous month to compare against, a number this month is
      // simply new rather than a rise of infinity per cent.
      let change = null;
      if (prev > 0) change = Math.round(((month - prev) / prev) * 100);
      else if (month > 0) change = 100;

      return res.json({
        success: true,
        stats: {
          unread: s.unread || 0,
          today: s.today || 0,
          week: s.week || 0,
          month: month,
          prevMonth: prev,
          total: s.total || 0,
          change: change,
          direction: change === null ? 'flat' : (change > 0 ? 'up' : (change < 0 ? 'down' : 'flat'))
        }
      });
    } catch (err) {
      console.error('mail: stats failed —', err.message);
      return res.status(500).json({ error: 'Could not load stats' });
    }
  });

  // ===== ONE MESSAGE, WITH ITS THREAD =====
  app.get('/mail/messages/:id', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });

    try {
      const { rows } = await db().query(
        `SELECT * FROM mail_messages
          WHERE id = $1 AND (LOWER(to_email) = $2 OR LOWER(from_email) = $2)`,
        [id, req.mailAccount]
      );
      // Someone else's message is not merely hidden, it does not exist here.
      if (!rows.length) return res.status(404).json({ error: 'Not found' });
      const message = rows[0];

      const thread = await db().query(
        `SELECT id, from_name, from_email, subject, body_text, body_html, folder, received_at
           FROM mail_messages
          WHERE thread_key = $1 AND (LOWER(to_email) = $2 OR LOWER(from_email) = $2)
          ORDER BY received_at ASC
          LIMIT 50`,
        [message.thread_key, req.mailAccount]
      );

      // Reading is marked only when the caller says someone actually opened
      // it. The inbox screen loads every message up front to draw its list,
      // and that must not quietly mark the whole mailbox read.
      if (req.query.read === '1') {
        await db().query(
          `UPDATE mail_messages SET is_read = TRUE
            WHERE id = $1 AND (LOWER(to_email) = $2 OR LOWER(from_email) = $2)`,
          [id, req.mailAccount]
        );
        message.is_read = true;
      }

      const files = await attach.listFor(db(), [message.id, ...thread.rows.map(t => t.id)]);
      message.attachments = files.filter(f => String(f.message_id) === String(message.id));
      for (const t of thread.rows) {
        t.attachments = files.filter(f => String(f.message_id) === String(t.id));
      }

      return res.json({ success: true, message, thread: thread.rows });
    } catch (err) {
      console.error('mail: read failed —', err.message);
      return res.status(500).json({ error: 'Could not open the message' });
    }
  });

  // ===== FLAGS =====
  app.post('/mail/messages/:id/flags', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });

    const sets = [];
    const params = [id];
    for (const key of ['is_read', 'is_starred']) {
      if (typeof req.body[key] === 'boolean') {
        params.push(req.body[key]);
        sets.push(`${key} = $${params.length}`);
      }
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change' });

    try {
      params.push(req.mailAccount);
      const { rowCount } = await db().query(
        `UPDATE mail_messages SET ${sets.join(', ')}
          WHERE id = $1 AND (LOWER(to_email) = $%d OR LOWER(from_email) = $%d)`.replace(/\$%d/g, '$' + params.length),
        params
      );
      if (!rowCount) return res.status(404).json({ error: 'Not found' });
      return res.json({ success: true });
    } catch (err) {
      console.error('mail: flags failed —', err.message);
      return res.status(500).json({ error: 'Could not update the message' });
    }
  });

  // ===== MOVE BETWEEN FOLDERS =====
  app.post('/mail/messages/:id/move', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    const id = parseInt(req.params.id, 10);
    const folder = req.body && req.body.folder;
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });
    if (!FOLDERS.has(folder)) return res.status(400).json({ error: 'Unknown folder' });

    try {
      const { rowCount } = await db().query(
        `UPDATE mail_messages SET folder = $2
          WHERE id = $1 AND (LOWER(to_email) = $3 OR LOWER(from_email) = $3)`,
        [id, folder, req.mailAccount]
      );
      if (!rowCount) return res.status(404).json({ error: 'Not found' });
      return res.json({ success: true, folder });
    } catch (err) {
      console.error('mail: move failed —', err.message);
      return res.status(500).json({ error: 'Could not move the message' });
    }
  });

  // ===== DELETE PERMANENTLY =====
  app.post('/mail/messages/:id/delete', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });

    try {
      const { rowCount } = await db().query(
        `DELETE FROM mail_messages
          WHERE id = $1 AND (LOWER(to_email) = $2 OR LOWER(from_email) = $2)`,
        [id, req.mailAccount]
      );
      if (!rowCount) return res.status(404).json({ error: 'Not found' });
      return res.json({ success: true, deleted: true });
    } catch (err) {
      console.error('mail: delete failed \u2014', err.message);
      return res.status(500).json({ error: 'Could not delete the message' });
    }
  });

  // ===== DRAFTS =====
  // A draft is just a message filed under drafts. Saving the same one again
  // updates it in place rather than leaving a trail of half-written copies.
  app.post('/mail/draft', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    const body = req.body || {};
    const to = String(body.to || '').trim().toLowerCase();
    const subject = String(body.subject || '').trim().slice(0, 300);
    const text = typeof body.text === 'string' ? body.text : '';
    const id = parseInt(body.id, 10);

    try {
      if (Number.isInteger(id)) {
        const { rows } = await db().query(
          `UPDATE mail_messages
              SET to_email = $2, subject = $3, body_text = $4, preview = $5, received_at = NOW()
            WHERE id = $1 AND folder = 'drafts'
              AND (LOWER(to_email) = $6 OR LOWER(from_email) = $6)
          RETURNING id`,
          [id, to, subject, text, previewOf(text, ''), req.mailAccount]
        );
        if (rows.length) {
          await attach.linkTo(db(), req.mailAccount, body.attachment_ids, rows[0].id)
            .catch(e => console.error('mail: draft attachment link failed \u2014', e.message));
          const files = await attach.listFor(db(), [rows[0].id]);
          return res.json({ success: true, id: rows[0].id, attachments: files });
        }
        // It was removed or sent while being written; fall through and make a new one.
      }
      const { rows } = await db().query(
        `INSERT INTO mail_messages
           (provider_id, folder, from_name, from_email, to_email, subject, preview,
            body_text, thread_key, is_read, received_at)
         VALUES ($1,'drafts',$2,$3,$4,$5,$6,$7,$8,TRUE,NOW())
         RETURNING id`,
        [
          `draft:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
          MAIL_FROM.replace(/\s*<[^>]*>\s*$/, '').trim() || 'Nal\u00e8a XoXo',
          req.mailAccount,
          to,
          subject,
          previewOf(text, ''),
          text,
          threadKeyFor(subject, req.mailAccount)
        ]
      );
      await attach.linkTo(db(), req.mailAccount, body.attachment_ids, rows[0].id)
        .catch(e => console.error('mail: draft attachment link failed \u2014', e.message));
      const files = await attach.listFor(db(), [rows[0].id]);
      return res.json({ success: true, id: rows[0].id, attachments: files });
    } catch (err) {
      console.error('mail: draft failed \u2014', err.message);
      return res.status(500).json({ error: 'Could not save the draft' });
    }
  });

  // ===== SEND =====
  app.post('/mail/send', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    if (!RESEND_API_KEY) return res.status(503).json({ error: 'Sending is not configured' });

    const to = String((req.body && req.body.to) || '').trim();
    const subject = String((req.body && req.body.subject) || '').trim();
    const text = String((req.body && req.body.text) || '').trim();
    // A formatted message arrives as both: the HTML for mail readers that want
    // it, and the plain text for those that do not. Only the HTML is trusted
    // to our own composer, so it is cleaned before it goes anywhere.
    const html = safeHtml(String((req.body && req.body.html) || ''));
    const replyTo = parseInt(req.body && req.body.in_reply_to, 10);

    let fileIds = Array.isArray(req.body && req.body.attachment_ids) ? req.body.attachment_ids : [];

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ error: 'Bad recipient' });
    if (!text && !fileIds.length) return res.status(400).json({ error: 'The message is empty' });

    try {
      /* A file saved with a draft belongs to the draft. The moment that draft
         is being sent it belongs to nothing again, so it can be picked up with
         the rest and carried out on the real message. */
      const fromDraft = parseInt(req.body && req.body.draft_id, 10);
      let released = [];
      if (Number.isInteger(fromDraft)) {
        released = await db().query(
          `UPDATE mail_attachments SET message_id = NULL
            WHERE message_id = $1 AND owner_address = $2
          RETURNING id`,
          [fromDraft, req.mailAccount]
        ).then(r => r.rows.map(x => String(x.id)))
         .catch(e => { console.error('mail: draft attachment release failed \u2014', e.message); return []; });
        // A draft sent straight from the list says nothing about its files;
        // whatever was kept with it goes.
        if (!fileIds.length) fileIds = released;
      }

      // The files are gathered before anything leaves: a message that cannot
      // carry what was attached to it should not go without them.
      const claimed = await attach.claimForSend(db(), req.mailAccount, fileIds);
      if (claimed.error) return res.status(400).json({ error: claimed.error });
      // Sent as the person signed in, from their own address, with the
      // shop's name in front of it so the recipient sees who it is.
      const display = MAIL_FROM.replace(/\s*<[^>]*>\s*$/, '').trim() || 'Nalèa XoXo';
      const fromLine = `${display} <${req.mailAccount}>`;

      const r = await fetch(`${RESEND_API}/emails`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RESEND_API_KEY}` },
        body: JSON.stringify(Object.assign(
          { from: fromLine, to: [to], subject: subject || '(no subject)', text },
          html ? { html } : {},
          claimed.rows.length ? { attachments: attach.toResend(claimed.rows) } : {}
        ))
      });
      const sent = await r.json().catch(() => ({}));
      if (!r.ok) {
        console.error('mail: send failed', r.status, JSON.stringify(sent).slice(0, 300));
        // Nothing left, so the draft keeps what it had.
        if (released.length) {
          await attach.linkTo(db(), req.mailAccount, released, fromDraft)
            .catch(e => console.error('mail: draft attachment restore failed \u2014', e.message));
        }
        return res.status(502).json({ error: 'The message could not be sent' });
      }

      // Keep a copy in Sent, on the same thread as whatever it answered.
      let threadKey = threadKeyFor(subject, to);
      if (Number.isInteger(replyTo)) {
        const prev = await db().query('SELECT thread_key FROM mail_messages WHERE id = $1', [replyTo]);
        if (prev.rows.length) threadKey = prev.rows[0].thread_key;
      }

      const copy = await db().query(
        `INSERT INTO mail_messages
           (provider_id, folder, from_name, from_email, to_email, subject, preview,
            body_text, body_html, thread_key, is_read, has_attachments, received_at)
         VALUES ($1,'sent',$2,$3,$4,$5,$6,$7,$8,$9,TRUE,$10,NOW())
         ON CONFLICT (provider_id) DO NOTHING
         RETURNING id`,
        [
          sent.id ? `sent:${sent.id}` : `sent:${Date.now()}`,
          display,
          req.mailAccount,
          to,
          subject,
          previewOf(text, ''),
          text,
          html || null,
          threadKey,
          claimed.rows.length > 0
        ]
      );

      // The copy in Sent keeps the files, so they can be opened again later.
      const copyId = copy.rows[0] && copy.rows[0].id;
      if (copyId && claimed.rows.length) {
        await attach.linkTo(db(), req.mailAccount, claimed.rows.map(r => r.id), copyId)
          .catch(e => console.error('mail: attachment link failed \u2014', e.message));
      }

      // If this started life as a draft, it is a real message now.
      const draftId = parseInt(req.body && req.body.draft_id, 10);
      if (Number.isInteger(draftId)) {
        await db()
          .query(
            `DELETE FROM mail_messages
              WHERE id = $1 AND folder = 'drafts'
                AND (LOWER(to_email) = $2 OR LOWER(from_email) = $2)`,
            [draftId, req.mailAccount]
          )
          .catch(function (e) { console.error('mail: draft cleanup failed —', e.message); });
      }

      return res.json({ success: true, id: sent.id || null });
    } catch (err) {
      console.error('mail: send threw —', err.message);
      return res.status(500).json({ error: 'The message could not be sent' });
    }
  });
}

module.exports = { mountMail };
