/* Attachments: the photos, videos and documents that arrive with an email,
   and the ones that go out with it.

   Resend does not hand the files to the webhook — only their names and sizes.
   The bytes live behind a signed link that lasts an hour, and Resend itself
   throws the message away after thirty days. So every file is copied here the
   moment it arrives, and served back from here afterwards. Nothing in the
   inbox depends on a link that will expire.

   The bytes sit in the database beside the message. That keeps a file and the
   mail it belongs to under one backup and one delete, and it means nothing is
   ever readable by a stranger who guesses a URL: every read goes through the
   same check that decides who may read the message.
*/

const express = require('express');
const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_API = process.env.RESEND_API_BASE || 'https://api.resend.com';

// One file, and everything going out with one message. Resend refuses an
// email over 40 MB once the files are encoded, which costs about a third
// more than the files themselves, so the outgoing total is held well under.
const MAX_FILE_BYTES = Number(process.env.MAIL_MAX_FILE_BYTES || 25 * 1024 * 1024);
const MAX_SEND_BYTES = Number(process.env.MAIL_MAX_SEND_BYTES || 25 * 1024 * 1024);
/* The only kinds that may be drawn in the page rather than downloaded.
   Deliberately short, and deliberately without SVG, which is a picture that
   can carry a script. */
const SHOWABLE = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/avif',
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav'
]);

// A file still waiting to be sent is rubbish after a day.
const PENDING_HOURS = 24;

async function ensureAttachmentSchema(pool) {
  if (!pool) return false;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mail_attachments (
      id            BIGSERIAL PRIMARY KEY,
      message_id    BIGINT REFERENCES mail_messages(id) ON DELETE CASCADE,
      owner_address TEXT NOT NULL DEFAULT '',
      provider_id   TEXT,
      filename      TEXT NOT NULL DEFAULT 'file',
      content_type  TEXT NOT NULL DEFAULT 'application/octet-stream',
      content_id    TEXT,
      disposition   TEXT NOT NULL DEFAULT 'attachment',
      size_bytes    BIGINT NOT NULL DEFAULT 0,
      data          BYTEA,
      skipped       TEXT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS mail_att_message ON mail_attachments (message_id);
    CREATE INDEX IF NOT EXISTS mail_att_pending ON mail_attachments (owner_address, created_at)
      WHERE message_id IS NULL;
  `);
  return true;
}

/* A name that came from a stranger. It is shown in the inbox and offered as a
   download, so it keeps only what a file name needs and nothing that could
   climb out of a folder or pretend to be a header. */
function safeName(raw) {
  let name = String(raw || '').replace(/[\r\n\t\0]/g, '').trim();
  name = name.split(/[\\/]/).pop() || '';
  name = name.replace(/^\.+/, '').replace(/["%]/g, '');
  if (!name) name = 'file';
  return name.slice(0, 200);
}

function safeType(raw) {
  const t = String(raw || '').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(t)
    ? t
    : 'application/octet-stream';
}

/* Pull the files for a message Resend has just taken in, and keep them.
   Called after the message row exists. Anything that fails is noted on the
   row rather than thrown: the message itself must still arrive. */
async function storeIncoming(pool, { emailId, messageId }) {
  if (!pool || !RESEND_API_KEY || !emailId || !messageId) return 0;
  let list;
  try {
    const r = await fetch(
      `${RESEND_API}/emails/receiving/${encodeURIComponent(emailId)}/attachments`,
      { headers: { Authorization: `Bearer ${RESEND_API_KEY}` } }
    );
    if (!r.ok) {
      console.error('mail: attachment list failed', r.status, (await r.text()).slice(0, 200));
      return 0;
    }
    list = await r.json();
  } catch (err) {
    console.error('mail: attachment list failed —', err.message);
    return 0;
  }

  const items = Array.isArray(list && list.data) ? list.data : [];
  let kept = 0;

  for (const item of items) {
    const filename = safeName(item && item.filename);
    const type = safeType(item && item.content_type);
    const size = Number(item && item.size) || 0;
    const common = [
      messageId,
      String((item && item.id) || ''),
      filename,
      type,
      (item && item.content_id) || null,
      (item && item.content_disposition) === 'inline' ? 'inline' : 'attachment',
      size
    ];

    if (size > MAX_FILE_BYTES) {
      await pool.query(
        `INSERT INTO mail_attachments
           (message_id, provider_id, filename, content_type, content_id, disposition, size_bytes, skipped)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [...common, 'too-large']
      );
      continue;
    }

    let buf = null;
    try {
      const d = await fetch(item.download_url);
      if (d.ok) buf = Buffer.from(await d.arrayBuffer());
      else console.error('mail: attachment download failed', d.status, filename);
    } catch (err) {
      console.error('mail: attachment download failed —', err.message);
    }

    await pool.query(
      `INSERT INTO mail_attachments
         (message_id, provider_id, filename, content_type, content_id, disposition, size_bytes, data, skipped)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [...common, buf, buf ? null : 'download-failed']
    );
    if (buf) kept += 1;
  }
  return kept;
}

/* The rows a message's reader may see. Metadata only — the bytes are fetched
   one at a time, by the endpoint below. */
async function listFor(pool, messageIds) {
  if (!pool || !messageIds.length) return [];
  const { rows } = await pool.query(
    `SELECT id, message_id, filename, content_type, content_id, disposition, size_bytes, skipped
       FROM mail_attachments
      WHERE message_id = ANY($1::bigint[])
      ORDER BY id`,
    [messageIds]
  );
  for (const row of rows) row.showable = SHOWABLE.has(row.content_type) && !row.skipped;
  return rows;
}

function mountAttachments({ app, guard, noStore, db }) {
  /* Receiving a file to send. The body is the file itself rather than text
     with the file encoded inside it: encoding would make it a third larger
     for no reason, and the name travels in a header because the query string
     is signed by Shopify and cannot be added to. */
  app.post(
    '/mail/attachments',
    express.raw({ type: () => true, limit: MAX_FILE_BYTES + 1024 * 1024 }),
    async (req, res) => {
      noStore(res);
      if (!(await guard(req, res))) return;

      const buf = Buffer.isBuffer(req.body) ? req.body : null;
      if (!buf || buf.length === 0) return res.status(400).json({ error: 'No file was sent' });
      if (buf.length > MAX_FILE_BYTES) {
        return res.status(413).json({ error: `That file is bigger than ${Math.round(MAX_FILE_BYTES / 1048576)} MB` });
      }

      let given = req.get('x-nx-filename') || '';
      try { given = decodeURIComponent(given); } catch { /* keep it as sent */ }
      const filename = safeName(given);
      const type = safeType(req.get('content-type'));

      try {
        // Yesterday's unsent leftovers go now, so they cannot pile up.
        await db().query(
          `DELETE FROM mail_attachments
            WHERE message_id IS NULL AND owner_address = $1
              AND created_at < NOW() - INTERVAL '${PENDING_HOURS} hours'`,
          [req.mailAccount]
        );
        const { rows } = await db().query(
          `INSERT INTO mail_attachments
             (owner_address, filename, content_type, size_bytes, data)
           VALUES ($1,$2,$3,$4,$5)
           RETURNING id, filename, content_type, size_bytes`,
          [req.mailAccount, filename, type, buf.length, buf]
        );
        return res.json({ success: true, attachment: rows[0] });
      } catch (err) {
        console.error('mail: attachment save failed —', err.message);
        return res.status(500).json({ error: 'Could not keep that file' });
      }
    }
  );

  // Dropping a file again before it is sent.
  app.delete('/mail/attachments/:id', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    const id = String(req.params.id || '').replace(/\D/g, '');
    if (!id) return res.status(400).json({ error: 'Bad id' });
    try {
      const { rowCount } = await db().query(
        `DELETE FROM mail_attachments
          WHERE id = $1 AND message_id IS NULL AND owner_address = $2`,
        [id, req.mailAccount]
      );
      if (!rowCount) return res.status(404).json({ error: 'Not found' });
      return res.json({ success: true });
    } catch (err) {
      console.error('mail: attachment delete failed —', err.message);
      return res.status(500).json({ error: 'Could not remove that file' });
    }
  });

  /* Handing a file back. A file is readable by whoever may read the message
     it came with, and a file not yet sent only by the person who put it
     there. The check is the same one the mailbox itself uses. */
  app.get('/mail/attachments/:id', async (req, res) => {
    noStore(res);
    if (!(await guard(req, res))) return;
    const id = String(req.params.id || '').replace(/\D/g, '');
    if (!id) return res.status(400).json({ error: 'Bad id' });

    try {
      const { rows } = await db().query(
        `SELECT a.filename, a.content_type, a.data, a.skipped
           FROM mail_attachments a
           LEFT JOIN mail_messages m ON m.id = a.message_id
          WHERE a.id = $1
            AND ( (a.message_id IS NULL AND a.owner_address = $2)
               OR LOWER(m.to_email) = $2 OR LOWER(m.from_email) = $2 )`,
        [id, req.mailAccount]
      );
      const row = rows[0];
      if (!row) return res.status(404).json({ error: 'Not found' });
      if (!row.data) {
        return res.status(410).json({
          error: row.skipped === 'too-large'
            ? 'That file was too big to keep'
            : 'That file could not be kept'
        });
      }
      res.setHeader('Content-Type', row.content_type);
      res.setHeader('Content-Length', row.data.length);
      /* A picture is shown in the inbox, so it may be drawn in place. Nothing
         else may: a file from a stranger is offered as a download and never
         opened inside her own site. SVG is a picture that can carry code, so
         it is not on the list. */
      const canShow = SHOWABLE.has(row.content_type);
      res.setHeader('Content-Disposition',
        `${req.query.inline === '1' && canShow ? 'inline' : 'attachment'}; ` +
        `filename*=UTF-8''${encodeURIComponent(row.filename)}`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.end(row.data);
    } catch (err) {
      console.error('mail: attachment read failed —', err.message);
      return res.status(500).json({ error: 'Could not open that file' });
    }
  });
}

/* The files chosen for a message about to go out: only this person's own, and
   only ones not already sent with something else. */
async function claimForSend(pool, owner, ids) {
  const clean = (Array.isArray(ids) ? ids : [])
    .map(v => String(v).replace(/\D/g, ''))
    .filter(Boolean)
    .slice(0, 20);
  if (!clean.length) return { rows: [], error: null };

  const { rows } = await pool.query(
    `SELECT id, filename, content_type, size_bytes, data
       FROM mail_attachments
      WHERE id = ANY($1::bigint[]) AND owner_address = $2 AND message_id IS NULL
      ORDER BY id`,
    [clean, owner]
  );
  if (rows.length !== clean.length) {
    return { rows: [], error: 'One of those files is no longer there. Please add it again.' };
  }
  const total = rows.reduce((sum, r) => sum + Number(r.size_bytes || 0), 0);
  if (total > MAX_SEND_BYTES) {
    return { rows: [], error: `Those files add up to more than ${Math.round(MAX_SEND_BYTES / 1048576)} MB` };
  }
  return { rows, error: null };
}

function toResend(rows) {
  return rows.map(r => ({
    filename: r.filename,
    content: Buffer.from(r.data).toString('base64'),
    content_type: r.content_type
  }));
}

// Once a message exists, the files belong to it.
async function linkTo(pool, owner, ids, messageId) {
  const clean = (Array.isArray(ids) ? ids : []).map(v => String(v).replace(/\D/g, '')).filter(Boolean);
  if (!clean.length || !messageId) return 0;
  const { rowCount } = await pool.query(
    `UPDATE mail_attachments SET message_id = $3
      WHERE id = ANY($1::bigint[]) AND owner_address = $2 AND message_id IS NULL`,
    [clean, owner, messageId]
  );
  return rowCount;
}

module.exports = {
  ensureAttachmentSchema,
  mountAttachments,
  storeIncoming,
  listFor,
  claimForSend,
  toResend,
  linkTo,
  safeName,
  safeType,
  MAX_FILE_BYTES,
  MAX_SEND_BYTES
};
