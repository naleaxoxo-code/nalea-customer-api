// ===== STAFF DOOR =====
//
// A way into the Designer Space inbox that does not go through Shopify.
//
// Why this exists: Shopify signs a person in by emailing them a code. For an
// employee whose only address is returns@naleaxoxo.com that is a locked box
// with the key inside — the code lands in the mailbox they are trying to open.
// So staff do not get a code sent to them at all. Their phone makes the code
// itself, the way an authenticator app does, and nothing travels anywhere.
//
// That also means no employee's personal Gmail or phone number is tied to the
// business, which is the whole point.
//
// The owner (a customer id in MAIL_OWNER_CUSTOMER_IDS) creates and removes
// staff. Everyone else is nobody here.

const crypto = require('crypto');
const QRCode = require('qrcode');

const ISSUER = process.env.MAIL_STAFF_ISSUER || 'Nalèa XoXo';
const SESSION_DAYS = Number(process.env.MAIL_STAFF_SESSION_DAYS || 7);

const OWNER_IDS = new Set(
  String(process.env.MAIL_OWNER_CUSTOMER_IDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);

/* ---------- TOTP (RFC 6238) ----------
   Six digits, thirty-second steps, SHA-1 — what every authenticator app
   expects. Written out here rather than pulled in, because it is twenty lines
   and a dependency that can compute sign-in codes is a dependency worth not
   having. */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of String(str).toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(step / 4294967296), 0);
  counter.writeUInt32BE(step >>> 0, 4);
  const mac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const n =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  return String(n % 1000000).padStart(6, '0');
}

function newSecret() {
  return base32Encode(crypto.randomBytes(20));
}

// Returns the matching step so it can be burned, or null. One step either side
// is allowed because phone clocks drift and people type slowly.
function checkCode(secret, given, now = Date.now()) {
  const clean = String(given || '').replace(/\D/g, '');
  if (clean.length !== 6) return null;
  const step = Math.floor(now / 30000);
  for (const s of [step, step - 1, step + 1]) {
    const expected = codeAt(secret, s);
    const a = Buffer.from(expected);
    const b = Buffer.from(clean);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return s;
  }
  return null;
}

/* ---------- rate limiting ----------
   Held in memory, so it resets when the server restarts and is per-instance.
   That is enough to stop someone sitting there guessing six digits: at five
   tries per fifteen minutes it would take centuries. */

const attempts = new Map();
const WINDOW_MS = 15 * 60 * 1000;
// Counted twice over. The tight one is per source: somebody sitting there
// guessing locks only themselves out in five tries. The loose one is per
// address, as a backstop against guessing from many places at once — set high
// enough that it cannot be used to lock an employee out of her own mail, which
// is the obvious way to turn a defence into an attack. Even twenty tries every
// quarter hour is three chances in a million against a six-digit code.
const MAX_PER_SOURCE = 5;
const MAX_PER_ADDRESS = 20;

function limitKeys(req, address) {
  const ip = String(req.ip || (req.connection && req.connection.remoteAddress) || '?');
  return [{ key: ip + '|' + address, max: MAX_PER_SOURCE }, { key: address, max: MAX_PER_ADDRESS }];
}

function tooManyTries(keys) {
  const now = Date.now();
  return keys.some(({ key, max }) => {
    const rec = attempts.get(key);
    return rec && now - rec.first <= WINDOW_MS && rec.count >= max;
  });
}

function noteTry(keys, ok) {
  const now = Date.now();
  for (const { key } of keys) {
    if (ok) { attempts.delete(key); continue; }
    const rec = attempts.get(key);
    if (!rec || now - rec.first > WINDOW_MS) attempts.set(key, { first: now, count: 1 });
    else rec.count += 1;
  }
}

// Keep the map from growing without bound on a long-running server.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (now - v.first > WINDOW_MS) attempts.delete(k);
}, WINDOW_MS).unref();

/* ---------- schema ---------- */

async function ensureStaffSchema(pool) {
  if (!pool) return false;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mail_staff (
      id           BIGSERIAL PRIMARY KEY,
      address      TEXT UNIQUE NOT NULL,
      name         TEXT NOT NULL DEFAULT '',
      totp_secret  TEXT NOT NULL,
      is_active    BOOLEAN NOT NULL DEFAULT TRUE,
      enrolled_at  TIMESTAMPTZ,
      last_seen_at TIMESTAMPTZ,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    -- Added after the fact, so done one at a time rather than in the CREATE.
    ALTER TABLE mail_staff ADD COLUMN IF NOT EXISTS role       TEXT NOT NULL DEFAULT '';
    ALTER TABLE mail_staff ADD COLUMN IF NOT EXISTS department TEXT NOT NULL DEFAULT '';
    ALTER TABLE mail_staff ADD COLUMN IF NOT EXISTS location   TEXT NOT NULL DEFAULT '';
    ALTER TABLE mail_staff ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ;
    ALTER TABLE mail_staff ADD COLUMN IF NOT EXISTS menus TEXT NOT NULL DEFAULT 'inbox';
    CREATE TABLE IF NOT EXISTS mail_staff_session (
      token_hash TEXT PRIMARY KEY,
      staff_id   BIGINT NOT NULL REFERENCES mail_staff(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS mail_staff_session_expiry ON mail_staff_session (expires_at);
    -- A code is good for one sign-in only, so a shoulder-surfed six digits
    -- cannot be reused inside its own thirty-second window.
    -- Minutes spent with the inbox actually open, gathered a few at a time.
    CREATE TABLE IF NOT EXISTS mail_staff_activity (
      staff_id BIGINT NOT NULL REFERENCES mail_staff(id) ON DELETE CASCADE,
      day      DATE NOT NULL,
      minutes  INT NOT NULL DEFAULT 0,
      PRIMARY KEY (staff_id, day)
    );
    CREATE TABLE IF NOT EXISTS mail_staff_used (
      staff_id BIGINT NOT NULL REFERENCES mail_staff(id) ON DELETE CASCADE,
      step     BIGINT NOT NULL,
      used_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (staff_id, step)
    );
  `);
  return true;
}

/* ---------- identity ---------- */

const hashToken = token => crypto.createHash('sha256').update(String(token)).digest('hex');

function tokenFrom(req) {
  const header = String(req.get('authorization') || '');
  if (/^Bearer /i.test(header)) return header.slice(7).trim();
  return String((req.query && req.query.staff_token) || (req.body && req.body.staff_token) || '').trim();
}

// Who this request is, as a staff member, or null. Used by the mail routes so
// a signed-in employee reaches their own post and nobody else's.
async function staffForRequest(pool, req) {
  const token = tokenFrom(req);
  if (!pool || !token || token.length < 20) return null;
  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.address, s.name, s.menus
         FROM mail_staff_session ss
         JOIN mail_staff s ON s.id = ss.staff_id
        WHERE ss.token_hash = $1 AND ss.expires_at > NOW() AND s.is_active`,
      [hashToken(token)]
    );
    if (!rows.length) return null;
    /* Two clocks, not one. last_seen_at says the inbox is open in front of
       them; last_active_at says they are actually doing something in it. A
       heartbeat from an idle tab says so by sending active=0, and everything
       else anyone does counts as doing something. */
    noteSeen(pool, rows[0].id, String(req.query.active || '') !== '0').catch(() => {});
    return rows[0];
  } catch (err) {
    console.error('staff: lookup failed —', err.message);
    return null;
  }
}

/* Hours are measured as the gap between one sign of life and the next, which
   is only honest while those signs keep coming — so the inbox pings every
   couple of minutes whenever its tab is in front. A gap longer than
   ACTIVE_GAP_MIN means they went away and came back, and the time in between
   is not counted. What this measures is time with the inbox open and in front
   of them, which is not the same as time worked, and should not be read as if
   it were. */
const ACTIVE_GAP_MIN = Number(process.env.MAIL_STAFF_ACTIVE_GAP_MIN || 10);

async function noteSeen(pool, id, active) {
  const { rows } = await pool.query(`SELECT last_seen_at FROM mail_staff WHERE id = $1`, [id]);
  const prev = rows[0] && rows[0].last_seen_at;
  await pool.query(
    active
      ? `UPDATE mail_staff SET last_seen_at = NOW(), last_active_at = NOW() WHERE id = $1`
      : `UPDATE mail_staff SET last_seen_at = NOW() WHERE id = $1`,
    [id]
  );
  if (!prev) return;
  const minutes = Math.round((Date.now() - new Date(prev).getTime()) / 60000);
  if (minutes < 1 || minutes > ACTIVE_GAP_MIN) return;
  await pool.query(
    `INSERT INTO mail_staff_activity (staff_id, day, minutes) VALUES ($1, CURRENT_DATE, $2)
     ON CONFLICT (staff_id, day) DO UPDATE SET minutes = mail_staff_activity.minutes + EXCLUDED.minutes`,
    [id, minutes]
  );
}

function isOwner(req) {
  const id = String((req.query && req.query.logged_in_customer_id) || '');
  return Boolean(id && OWNER_IDS.has(id));
}

/* ---------- routes ---------- */

function mountStaff({ app, verifyProxySignature, noStore, db }) {
  const bad = (res, code, error) => res.status(code).json({ error });

  // The owner's own screen. Everything under here is theirs alone.
  function ownerOnly(req, res) {
    if (!verifyProxySignature(req.query)) return bad(res, 401, 'Unauthorized') && false;
    if (!isOwner(req)) return bad(res, 403, 'Forbidden') && false;
    if (!db()) return bad(res, 503, 'Mail storage is not configured') && false;
    return true;
  }

  async function enrolment(row) {
    const label = encodeURIComponent(row.address);
    const otpauth =
      `otpauth://totp/${encodeURIComponent(ISSUER)}:${label}` +
      `?secret=${row.totp_secret}&issuer=${encodeURIComponent(ISSUER)}&digits=6&period=30`;
    let qr = null;
    try {
      qr = await QRCode.toString(otpauth, { type: 'svg', margin: 1, width: 240 });
    } catch (err) {
      console.error('staff: qr failed —', err.message);
    }
    // The secret is shown so it can be typed by hand when a camera will not
    // cooperate. It is shown once, here, and never listed again.
    return { otpauth, secret: row.totp_secret, qr_svg: qr };
  }

  /* Which rooms of the space a person is let into. The owner ticks these on
     the Team page; everyone keeps their inbox, because that is the address
     they were given. */
  const ROOMS = ['dashboard', 'tasks', 'inbox', 'calendar', 'analytics', 'team', 'subs', 'settings', 'help'];
  function cleanMenus(value) {
    const asked = Array.isArray(value)
      ? value
      : String(value == null ? '' : value).split(',');
    const kept = ROOMS.filter(room => asked.some(a => String(a).trim() === room));
    if (!kept.includes('inbox')) kept.unshift('inbox');
    return kept.join(',');
  }
  function menusOf(row) {
    return cleanMenus(row && row.menus).split(',');
  }

  // ----- owner: list -----
  app.get('/staff', async (req, res) => {
    noStore(res);
    if (!ownerOnly(req, res)) return;
    try {
      const { rows } = await db().query(
        `SELECT id, address, name, is_active, enrolled_at, last_seen_at, created_at, menus
           FROM mail_staff ORDER BY created_at ASC`
      );
      return res.json({
        success: true,
        staff: rows.map(r => Object.assign({}, r, { menus: menusOf(r) }))
      });
    } catch (err) {
      console.error('staff: list failed —', err.message);
      return bad(res, 500, 'Could not load the staff list');
    }
  });

  // ----- owner: who is working -----
  app.get('/staff/activity', async (req, res) => {
    noStore(res);
    if (!ownerOnly(req, res)) return;
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 14, 1), 60);
    try {
      const people = await db().query(
        `SELECT s.id, s.name, s.address, s.is_active, s.enrolled_at, s.last_seen_at, s.last_active_at,
                s.role, s.department, s.location, s.menus,
                COALESCE(box.total, 0)::int  AS mail_total,
                COALESCE(box.unread, 0)::int AS mail_unread,
                COALESCE(today.minutes, 0)::int  AS today_minutes,
                COALESCE(span.minutes, 0)::int   AS span_minutes,
                COALESCE(all_time.minutes, 0)::int AS total_minutes
           FROM mail_staff s
           LEFT JOIN mail_staff_activity today
                  ON today.staff_id = s.id AND today.day = CURRENT_DATE
           LEFT JOIN LATERAL (
                  SELECT SUM(minutes) AS minutes FROM mail_staff_activity a
                   WHERE a.staff_id = s.id AND a.day > CURRENT_DATE - $1::int
                ) span ON TRUE
           LEFT JOIN LATERAL (
                  SELECT SUM(minutes) AS minutes FROM mail_staff_activity a
                   WHERE a.staff_id = s.id
                ) all_time ON TRUE
           LEFT JOIN LATERAL (
                  -- There is no task list, so what is actually waiting for
                  -- someone is the post addressed to them.
                  SELECT COUNT(*) AS total,
                         COUNT(*) FILTER (WHERE NOT m.is_read) AS unread
                    FROM mail_messages m
                   WHERE LOWER(m.to_email) = s.address AND m.folder = 'inbox'
                ) box ON TRUE
          ORDER BY s.created_at ASC`,
        [days]
      );

      // One row per person per day, so the page can draw a chart without
      // guessing at the days nobody worked.
      const series = await db().query(
        `SELECT staff_id, day::text AS day, minutes
           FROM mail_staff_activity
          WHERE day > CURRENT_DATE - $1::int
          ORDER BY day ASC`,
        [days]
      );

      const onlineFor = Number(process.env.MAIL_STAFF_ONLINE_MIN || 5);
      // Quiet for this long with the inbox still open means away, not gone.
      const awayAfter = Number(process.env.MAIL_STAFF_AWAY_MIN || 5);
      const now = Date.now();
      const staff = people.rows.map(r => {
        const seen = r.last_seen_at ? now - new Date(r.last_seen_at).getTime() : Infinity;
        const did = r.last_active_at ? now - new Date(r.last_active_at).getTime() : Infinity;
        const here = Boolean(r.is_active && seen < onlineFor * 60000);
        return {
          ...r,
          menus: menusOf(r),
          online: here,
          presence: !here ? 'offline' : (did < awayAfter * 60000 ? 'online' : 'away')
        };
      });

      return res.json({
        success: true,
        days,
        online_within_minutes: onlineFor,
        away_after_minutes: awayAfter,
        staff,
        series: series.rows
      });
    } catch (err) {
      console.error('staff: activity failed \u2014', err.message);
      return res.status(500).json({ error: 'Could not load the hours' });
    }
  });

  // ----- owner: add -----
  app.post('/staff', async (req, res) => {
    noStore(res);
    if (!ownerOnly(req, res)) return;
    const name = String((req.body && req.body.name) || '').trim().slice(0, 80);
    const role = String((req.body && req.body.role) || '').trim().slice(0, 60);
    const department = String((req.body && req.body.department) || '').trim().slice(0, 60);
    const location = String((req.body && req.body.location) || '').trim().slice(0, 60);
    const address = String((req.body && req.body.address) || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) return bad(res, 400, 'That is not an email address');

    try {
      const { rows } = await db().query(
        `INSERT INTO mail_staff (address, name, totp_secret, role, department, location)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (address) DO NOTHING
         RETURNING id, address, name, totp_secret`,
        [address, name, newSecret(), role, department, location]
      );
      if (!rows.length) return bad(res, 409, 'Someone already has that address');
      return res.json({ success: true, staff: { id: rows[0].id, address, name }, ...(await enrolment(rows[0])) });
    } catch (err) {
      console.error('staff: add failed —', err.message);
      return bad(res, 500, 'Could not add that person');
    }
  });

  // ----- owner: change who someone is -----
  app.post('/staff/:id/details', async (req, res) => {
    noStore(res);
    if (!ownerOnly(req, res)) return;
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return bad(res, 400, 'Bad id');
    const body = req.body || {};
    const sets = [], params = [id];
    for (const field of ['name', 'role', 'department', 'location']) {
      if (typeof body[field] !== 'string') continue;
      params.push(body[field].trim().slice(0, 80));
      sets.push(`${field} = $${params.length}`);
    }
    if (!sets.length) return bad(res, 400, 'Nothing to change');
    try {
      const { rowCount } = await db().query(
        `UPDATE mail_staff SET ${sets.join(', ')} WHERE id = $1`, params
      );
      if (!rowCount) return bad(res, 404, 'Not found');
      return res.json({ success: true });
    } catch (err) {
      console.error('staff: details failed \u2014', err.message);
      return bad(res, 500, 'Could not save that');
    }
  });

  // ----- owner: which rooms this person is let into -----
  app.post('/staff/:id/menus', async (req, res) => {
    noStore(res);
    if (!ownerOnly(req, res)) return;
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return bad(res, 400, 'Bad id');
    const body = req.body || {};
    if (!Array.isArray(body.menus) && typeof body.menus !== 'string') {
      return bad(res, 400, 'Nothing to change');
    }
    const menus = cleanMenus(body.menus);
    try {
      const { rowCount } = await db().query(
        `UPDATE mail_staff SET menus = $2 WHERE id = $1`, [id, menus]
      );
      if (!rowCount) return bad(res, 404, 'Not found');
      return res.json({ success: true, menus: menus.split(',') });
    } catch (err) {
      console.error('staff: menus failed \u2014', err.message);
      return bad(res, 500, 'Could not save that');
    }
  });

  // ----- owner: new QR for a lost phone -----
  app.post('/staff/:id/reset', async (req, res) => {
    noStore(res);
    if (!ownerOnly(req, res)) return;
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return bad(res, 400, 'Bad id');
    try {
      const { rows } = await db().query(
        `UPDATE mail_staff SET totp_secret = $2, enrolled_at = NULL WHERE id = $1
         RETURNING id, address, name, totp_secret`,
        [id, newSecret()]
      );
      if (!rows.length) return bad(res, 404, 'Not found');
      // The old phone stops working the moment the secret changes; so should
      // anything it is still signed into. The spent-code list goes too — it
      // was about the old secret, and keeping it would make the new phone
      // wait out the current half-minute for no reason.
      await db().query(`DELETE FROM mail_staff_session WHERE staff_id = $1`, [id]);
      await db().query(`DELETE FROM mail_staff_used WHERE staff_id = $1`, [id]);
      return res.json({ success: true, staff: { id, address: rows[0].address, name: rows[0].name }, ...(await enrolment(rows[0])) });
    } catch (err) {
      console.error('staff: reset failed —', err.message);
      return bad(res, 500, 'Could not reset that person');
    }
  });

  // ----- owner: switch on or off -----
  app.post('/staff/:id/active', async (req, res) => {
    noStore(res);
    if (!ownerOnly(req, res)) return;
    const id = parseInt(req.params.id, 10);
    const active = req.body && req.body.active;
    if (!Number.isInteger(id)) return bad(res, 400, 'Bad id');
    if (typeof active !== 'boolean') return bad(res, 400, 'Say true or false');
    try {
      const { rowCount } = await db().query(`UPDATE mail_staff SET is_active = $2 WHERE id = $1`, [id, active]);
      if (!rowCount) return bad(res, 404, 'Not found');
      // Switching someone off puts them out now, not when their week runs out.
      if (!active) await db().query(`DELETE FROM mail_staff_session WHERE staff_id = $1`, [id]);
      return res.json({ success: true, active });
    } catch (err) {
      console.error('staff: active failed —', err.message);
      return bad(res, 500, 'Could not change that person');
    }
  });

  // ----- owner: remove -----
  app.delete('/staff/:id', async (req, res) => {
    noStore(res);
    if (!ownerOnly(req, res)) return;
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return bad(res, 400, 'Bad id');
    try {
      const { rowCount } = await db().query(`DELETE FROM mail_staff WHERE id = $1`, [id]);
      if (!rowCount) return bad(res, 404, 'Not found');
      return res.json({ success: true, deleted: true });
    } catch (err) {
      console.error('staff: delete failed —', err.message);
      return bad(res, 500, 'Could not remove that person');
    }
  });

  // ----- staff: sign in -----
  // No Shopify account, no emailed code. The address and the six digits their
  // own phone is showing, and that is the whole door.
  app.post('/staff/login', async (req, res) => {
    noStore(res);
    if (!verifyProxySignature(req.query)) return bad(res, 401, 'Unauthorized');
    if (!db()) return bad(res, 503, 'Mail storage is not configured');

    const address = String((req.body && req.body.address) || '').trim().toLowerCase();
    const code = String((req.body && req.body.code) || '').trim();
    if (!address || !code) return bad(res, 400, 'Type your address and the code from your app');

    const limits = limitKeys(req, address);
    if (tooManyTries(limits)) return bad(res, 429, 'Too many tries. Wait fifteen minutes and try again.');

    try {
      const { rows } = await db().query(
        `SELECT id, address, name, totp_secret, is_active FROM mail_staff WHERE address = $1`,
        [address]
      );
      const person = rows[0];
      // An unknown address and a wrong code fail the same way, so the door
      // cannot be used to find out who works here.
      const step = person && person.is_active ? checkCode(person.totp_secret, code) : null;
      if (!step) {
        noteTry(limits, false);
        return bad(res, 401, 'That address or code is not right');
      }

      // Burn the code. A second sign-in with the same six digits is refused.
      const burn = await db().query(
        `INSERT INTO mail_staff_used (staff_id, step) VALUES ($1, $2)
         ON CONFLICT DO NOTHING RETURNING step`,
        [person.id, step]
      );
      if (!burn.rows.length) {
        noteTry(limits, false);
        return bad(res, 401, 'That code has been used. Wait for the next one.');
      }
      noteTry(limits, true);

      const token = crypto.randomBytes(32).toString('base64url');
      const expires = new Date(Date.now() + SESSION_DAYS * 86400000);
      await db().query(
        `INSERT INTO mail_staff_session (token_hash, staff_id, expires_at) VALUES ($1, $2, $3)`,
        [hashToken(token), person.id, expires]
      );
      await db().query(
        `UPDATE mail_staff SET enrolled_at = COALESCE(enrolled_at, NOW()), last_seen_at = NOW(), last_active_at = NOW() WHERE id = $1`,
        [person.id]
      );
      // Housekeeping, cheap and quiet.
      db().query(`DELETE FROM mail_staff_session WHERE expires_at < NOW()`).catch(() => {});
      db().query(`DELETE FROM mail_staff_used WHERE used_at < NOW() - INTERVAL '1 hour'`).catch(() => {});

      return res.json({
        success: true,
        token,
        expires_at: expires.toISOString(),
        staff: { address: person.address, name: person.name }
      });
    } catch (err) {
      console.error('staff: login failed —', err.message);
      return bad(res, 500, 'Could not sign you in');
    }
  });

  // ----- staff: who am I -----
  app.get('/staff/me', async (req, res) => {
    noStore(res);
    if (!verifyProxySignature(req.query)) return bad(res, 401, 'Unauthorized');
    const person = await staffForRequest(db(), req);
    if (!person) return bad(res, 401, 'Not signed in');
    /* Their own standing, handed back with the heartbeat, so the inbox can
       show them the same dot their team sees rather than guessing at it. */
    let presence = 'online';
    if (String(req.query.active || '') === '0') {
      // The tab says nothing has happened, so the clock is what decides.
      try {
        const { rows } = await db().query(
          `SELECT last_active_at FROM mail_staff WHERE id = $1`, [person.id]
        );
        const did = rows[0] && rows[0].last_active_at
          ? Date.now() - new Date(rows[0].last_active_at).getTime()
          : Infinity;
        const awayAfter = Number(process.env.MAIL_STAFF_AWAY_MIN || 5);
        presence = did < awayAfter * 60000 ? 'online' : 'away';
      } catch (err) {
        // Their standing is a nicety; not knowing it must not sign them out.
      }
    }
    return res.json({
      success: true,
      presence,
      staff: { address: person.address, name: person.name, menus: menusOf(person) }
    });
  });

  // ----- staff: sign out -----
  app.post('/staff/logout', async (req, res) => {
    noStore(res);
    if (!verifyProxySignature(req.query)) return bad(res, 401, 'Unauthorized');
    const token = tokenFrom(req);
    if (token && db()) {
      await db()
        .query(`DELETE FROM mail_staff_session WHERE token_hash = $1`, [hashToken(token)])
        .catch(() => {});
    }
    return res.json({ success: true });
  });
}

module.exports = {
  mountStaff,
  ensureStaffSchema,
  staffForRequest,
  isOwner,
  // exported for the test suite
  _totp: { newSecret, codeAt, checkCode, base32Encode, base32Decode }
};
