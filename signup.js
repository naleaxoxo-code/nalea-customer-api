// ===== SIGN UP =====
// The glass sign-in card on the storefront talks to this file.
//
// Nothing about a half-finished sign-up is written to Shopify. The details a
// shopper types — their password above all — are held in this process only,
// for fifteen minutes, until they type back the code we emailed them. Only
// then is the customer created. A password is never stored at rest anywhere,
// and an abandoned sign-up simply evaporates.
//
// It also proxies address lookup so the Google key lives here, on the server,
// and never in the theme where anyone could read it out of the page.

const crypto = require('crypto');

const SHOPIFY_STORE         = process.env.SHOPIFY_STORE;
const SHOPIFY_ADMIN_TOKEN   = process.env.SHOPIFY_ADMIN_TOKEN;
const SHOPIFY_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET;
const RESEND_API_KEY        = process.env.RESEND_API_KEY;
const GOOGLE_MAPS_KEY       = process.env.GOOGLE_MAPS_KEY;

const NALEA_LOGO_URL = 'https://cdn.shopify.com/s/files/1/0789/2166/2696/files/Logo_Trans.png?v=1782117318';
const API = `https://${SHOPIFY_STORE}/admin/api/2024-04`;
const ADMIN_HEADERS = { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': SHOPIFY_ADMIN_TOKEN };

const PENDING_TTL_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS   = 6;

function hash(value) {
  return crypto.createHmac('sha256', SHOPIFY_CLIENT_SECRET || 'unset').update(String(value)).digest('hex');
}

// Pending sign-ups, in memory only. A restart drops them; the shopper simply
// starts again, which is a far better trade than a password written to disk.
const pending = new Map();

function sweep() {
  const now = Date.now();
  for (const [token, entry] of pending) if (entry.expires < now) pending.delete(token);
}
setInterval(sweep, 60 * 1000).unref();

function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max || 200);
}

function validEmail(e) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
}

// South African mobiles, typed however people actually type them.
function normalisePhone(raw) {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (/^\+27\d{9}$/.test(digits)) return digits;
  if (/^27\d{9}$/.test(digits))   return '+' + digits;
  if (/^0\d{9}$/.test(digits))    return '+27' + digits.slice(1);
  if (/^\+\d{8,15}$/.test(digits)) return digits;   // somebody abroad
  return null;
}

function splitName(full) {
  const parts = clean(full, 80).split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: '', last: '' };
  if (parts.length === 1) return { first: parts[0], last: '' };
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
}

async function findCustomerByEmail(email) {
  const url = `${API}/customers/search.json?query=${encodeURIComponent('email:' + email)}&limit=1`;
  const res = await fetch(url, { headers: { 'X-Shopify-Access-Token': SHOPIFY_ADMIN_TOKEN } });
  if (!res.ok) return null;
  const data = await res.json();
  const found = (data.customers || [])[0];
  if (!found) return null;
  return String(found.email || '').toLowerCase() === email.toLowerCase() ? found : null;
}

async function sendSignupCode(toEmail, code, firstName) {
  if (!RESEND_API_KEY) {
    console.error('signup: RESEND_API_KEY not set — cannot send the code');
    return false;
  }
  const greet = firstName ? firstName : 'there';
  const html = `
  <div style="background:#faf6f8;padding:40px 16px;font-family:Helvetica,Arial,sans-serif;">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.06);">
      <div style="background:linear-gradient(135deg,#f7cdd8,#bfe6d4);padding:28px 0;text-align:center;">
        <img src="${NALEA_LOGO_URL}" alt="Nalèa XoXo" style="height:56px;">
      </div>
      <div style="padding:32px;">
        <p style="font-size:16px;color:#3a2233;margin:0 0 4px;">Hi ${greet} 💗</p>
        <h1 style="font-size:20px;color:#3a2233;margin:0 0 20px;">Here's your code</h1>
        <p style="font-size:14px;color:#6b5a63;line-height:1.5;margin:0 0 24px;">
          Type this back on the page to finish making your account. It expires in 15 minutes.
        </p>
        <div style="background:#faf1f4;border:1px dashed #e79ab5;border-radius:12px;padding:20px;text-align:center;margin-bottom:24px;">
          <span style="font-size:32px;font-weight:700;letter-spacing:10px;color:#c85c86;">${code}</span>
        </div>
        <p style="font-size:12px;color:#a99aa1;line-height:1.5;margin:0;">
          If you didn't start making an account at Nalèa XoXo, you can ignore this email — nothing was created.
        </p>
      </div>
      <div style="background:#3a2233;padding:18px;text-align:center;">
        <span style="color:#f7cdd8;font-size:12px;">Nalèa XoXo · Printed in South Africa</span>
      </div>
    </div>
  </div>`;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${RESEND_API_KEY}` },
      body: JSON.stringify({
        from: 'Nalèa XoXo <hello@naleaxoxo.com>',
        to: [toEmail],
        subject: `${code} is your Nalèa XoXo code`,
        html
      })
    });
    if (!res.ok) {
      console.error('signup: code email failed', res.status, (await res.text()).slice(0, 200));
      return false;
    }
    return true;
  } catch (err) {
    console.error('signup: code email exception', err.message);
    return false;
  }
}

function mountSignup({ app, verifyProxySignature, noStore }) {

  // ---- Step one: everything they typed, held here, code on its way ----
  app.post('/auth/register', async (req, res) => {
    if (noStore) noStore(res);
    if (!verifyProxySignature(req.query)) return res.status(401).json({ error: 'Unauthorized' });

    const body     = req.body || {};
    const email    = clean(body.email, 120).toLowerCase();
    const password = String(body.password == null ? '' : body.password);
    const name     = clean(body.name, 80);
    const phoneRaw = clean(body.phone, 40);
    const address  = body.address && typeof body.address === 'object' ? body.address : null;

    if (!validEmail(email))     return res.status(400).json({ error: 'That email address does not look right.' });
    if (password.length < 8)    return res.status(400).json({ error: 'Your password needs at least 8 characters.' });
    if (password.length > 200)  return res.status(400).json({ error: 'That password is too long.' });
    if (!name)                  return res.status(400).json({ error: 'Please tell us your name.' });

    const phone = normalisePhone(phoneRaw);
    if (!phone) return res.status(400).json({ error: 'Please check your cellphone number.' });

    try {
      const existing = await findCustomerByEmail(email);
      if (existing) {
        return res.status(409).json({ error: 'You already have an account with this email — sign in instead.', exists: true });
      }
    } catch (err) {
      console.error('signup: lookup failed', err.message);
      return res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
    }

    const code  = String(crypto.randomInt(100000, 999999));
    const token = crypto.randomBytes(24).toString('hex');
    const { first, last } = splitName(name);

    pending.set(token, {
      email, password, first, last, phone,
      address: address ? {
        address1:  clean(address.address1, 120),
        address2:  clean(address.address2, 120),
        city:      clean(address.city, 80),
        province:  clean(address.province, 80),
        zip:       clean(address.zip, 20),
        country:   clean(address.country, 80) || 'South Africa',
        latitude:  Number(address.latitude)  || null,
        longitude: Number(address.longitude) || null
      } : null,
      codeHash: hash(code),
      attempts: 0,
      expires: Date.now() + PENDING_TTL_MS
    });

    const sent = await sendSignupCode(email, code, first);
    if (!sent) {
      pending.delete(token);
      return res.status(500).json({ error: "We couldn't send your code right now. Please try again in a moment." });
    }

    return res.json({ success: true, token, email });
  });

  // ---- Resend, same pending sign-up, fresh code ----
  app.post('/auth/resend', async (req, res) => {
    if (noStore) noStore(res);
    if (!verifyProxySignature(req.query)) return res.status(401).json({ error: 'Unauthorized' });

    const token = clean((req.body || {}).token, 80);
    const entry = pending.get(token);
    if (!entry || entry.expires < Date.now()) {
      pending.delete(token);
      return res.status(410).json({ error: 'That took too long — please start again.', restart: true });
    }

    const code = String(crypto.randomInt(100000, 999999));
    entry.codeHash = hash(code);
    entry.attempts = 0;
    entry.expires  = Date.now() + PENDING_TTL_MS;

    const sent = await sendSignupCode(entry.email, code, entry.first);
    if (!sent) return res.status(500).json({ error: "We couldn't send your code right now. Please try again in a moment." });

    return res.json({ success: true, email: entry.email });
  });

  // ---- Step two: the code is right, so now the account is real ----
  app.post('/auth/verify', async (req, res) => {
    if (noStore) noStore(res);
    if (!verifyProxySignature(req.query)) return res.status(401).json({ error: 'Unauthorized' });

    const body  = req.body || {};
    const token = clean(body.token, 80);
    const code  = clean(body.code, 10).replace(/\D/g, '');

    const entry = pending.get(token);
    if (!entry || entry.expires < Date.now()) {
      pending.delete(token);
      return res.status(410).json({ error: 'That took too long — please start again.', restart: true });
    }

    entry.attempts += 1;
    if (entry.attempts > MAX_ATTEMPTS) {
      pending.delete(token);
      return res.status(429).json({ error: 'Too many tries — please start again.', restart: true });
    }

    const given    = Buffer.from(hash(code));
    const expected = Buffer.from(entry.codeHash);
    const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
    if (!ok) {
      return res.status(400).json({ error: 'That code is not right. Check the email and try again.' });
    }

    const payload = {
      customer: {
        first_name: entry.first,
        last_name:  entry.last,
        email:      entry.email,
        phone:      entry.phone,
        verified_email: true,
        password:   entry.password,
        password_confirmation: entry.password,
        send_email_welcome: false,
        tags: 'signed-up-on-site'
      }
    };
    if (entry.address && entry.address.address1) {
      payload.customer.addresses = [{
        address1: entry.address.address1,
        address2: entry.address.address2,
        city:     entry.address.city,
        province: entry.address.province,
        zip:      entry.address.zip,
        country:  entry.address.country,
        first_name: entry.first,
        last_name:  entry.last,
        phone:      entry.phone,
        default:    true
      }];
    }

    try {
      const createRes = await fetch(`${API}/customers.json`, {
        method: 'POST', headers: ADMIN_HEADERS, body: JSON.stringify(payload)
      });
      const data = await createRes.json();

      if (!createRes.ok) {
        const errors = data && data.errors ? data.errors : {};
        // A phone already on another account is the one failure worth naming,
        // because the shopper can actually do something about it.
        if (errors.phone) {
          return res.status(400).json({ error: 'That cellphone number is already on another account.' });
        }
        if (errors.email) {
          pending.delete(token);
          return res.status(409).json({ error: 'You already have an account with this email — sign in instead.', exists: true });
        }
        console.error('signup: customer create failed', createRes.status, JSON.stringify(data).slice(0, 400));
        return res.status(500).json({ error: 'Something went wrong making your account. Please try again.' });
      }

      const customerId = data.customer && data.customer.id;

      // Where they dropped the pin, kept beside the account so a courier gets
      // the gate, not the street. Best effort — it never blocks the sign-up.
      if (customerId && entry.address && entry.address.latitude && entry.address.longitude) {
        fetch(`${API}/customers/${customerId}/metafields.json`, {
          method: 'POST', headers: ADMIN_HEADERS,
          body: JSON.stringify({ metafield: {
            namespace: 'custom', key: 'address_pin', type: 'json',
            value: JSON.stringify({ lat: entry.address.latitude, lng: entry.address.longitude })
          }})
        }).catch(() => {});
      }

      pending.delete(token);
      return res.json({ success: true, email: entry.email });
    } catch (err) {
      console.error('signup: verify exception', err.message);
      return res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
    }
  });

  // ---- Address lookup, proxied so the key stays on this side ----
  app.get('/places/suggest', async (req, res) => {
    if (noStore) noStore(res);
    if (!verifyProxySignature(req.query)) return res.status(401).json({ error: 'Unauthorized' });
    if (!GOOGLE_MAPS_KEY) return res.json({ success: true, suggestions: [], unavailable: true });

    const q = clean(req.query.q, 120);
    if (q.length < 3) return res.json({ success: true, suggestions: [] });

    try {
      const url = 'https://places.googleapis.com/v1/places:autocomplete';
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': GOOGLE_MAPS_KEY },
        body: JSON.stringify({
          input: q,
          includedRegionCodes: ['ZA'],
          languageCode: 'en'
        })
      });
      const data = await r.json();
      if (!r.ok) {
        console.error('places: suggest failed', r.status, JSON.stringify(data).slice(0, 200));
        return res.json({ success: true, suggestions: [] });
      }
      const suggestions = (data.suggestions || [])
        .filter(s => s.placePrediction)
        .slice(0, 6)
        .map(s => ({
          id:   s.placePrediction.placeId,
          main: (s.placePrediction.structuredFormat && s.placePrediction.structuredFormat.mainText &&
                 s.placePrediction.structuredFormat.mainText.text) || s.placePrediction.text.text,
          rest: (s.placePrediction.structuredFormat && s.placePrediction.structuredFormat.secondaryText &&
                 s.placePrediction.structuredFormat.secondaryText.text) || ''
        }));
      return res.json({ success: true, suggestions });
    } catch (err) {
      console.error('places: suggest exception', err.message);
      return res.json({ success: true, suggestions: [] });
    }
  });

  app.get('/places/detail', async (req, res) => {
    if (noStore) noStore(res);
    if (!verifyProxySignature(req.query)) return res.status(401).json({ error: 'Unauthorized' });
    if (!GOOGLE_MAPS_KEY) return res.status(503).json({ error: 'Address lookup is not switched on yet.' });

    const id = clean(req.query.id, 200);
    if (!id) return res.status(400).json({ error: 'No place given' });

    try {
      const r = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(id)}?languageCode=en`, {
        headers: {
          'X-Goog-Api-Key': GOOGLE_MAPS_KEY,
          'X-Goog-FieldMask': 'formattedAddress,addressComponents,location'
        }
      });
      const data = await r.json();
      if (!r.ok) {
        console.error('places: detail failed', r.status, JSON.stringify(data).slice(0, 200));
        return res.status(502).json({ error: 'Could not read that address.' });
      }
      return res.json({ success: true, address: shapeAddress(data) });
    } catch (err) {
      console.error('places: detail exception', err.message);
      return res.status(500).json({ error: 'Could not read that address.' });
    }
  });

  app.get('/places/reverse', async (req, res) => {
    if (noStore) noStore(res);
    if (!verifyProxySignature(req.query)) return res.status(401).json({ error: 'Unauthorized' });
    if (!GOOGLE_MAPS_KEY) return res.status(503).json({ error: 'Address lookup is not switched on yet.' });

    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: 'No location given' });

    try {
      const r = await fetch(
        `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&language=en&key=${GOOGLE_MAPS_KEY}`
      );
      const data = await r.json();
      const first = (data.results || [])[0];
      if (!first) return res.status(404).json({ error: "We couldn't find your street from here. Please type it in." });

      const address = shapeAddress({
        formattedAddress: first.formatted_address,
        addressComponents: (first.address_components || []).map(c => ({
          longText: c.long_name, shortText: c.short_name, types: c.types
        })),
        location: { latitude: lat, longitude: lng }
      });
      return res.json({ success: true, address });
    } catch (err) {
      console.error('places: reverse exception', err.message);
      return res.status(500).json({ error: "We couldn't find your street from here. Please type it in." });
    }
  });
}

// Google's pieces, rearranged into the shape Shopify wants an address in.
function shapeAddress(place) {
  const parts = place.addressComponents || [];
  const get = (type, short) => {
    const hit = parts.find(c => (c.types || []).indexOf(type) !== -1);
    if (!hit) return '';
    return (short ? hit.shortText : hit.longText) || '';
  };

  const number = get('street_number');
  const street = get('route');
  const line1  = [number, street].filter(Boolean).join(' ')
              || get('premise') || get('sublocality') || '';

  const suburb = get('sublocality_level_1') || get('sublocality') || get('neighborhood') || '';
  const city   = get('locality') || get('postal_town') || get('administrative_area_level_2') || '';

  return {
    address1:  line1,
    address2:  suburb && suburb !== city ? suburb : '',
    city:      city,
    province:  get('administrative_area_level_1'),
    zip:       get('postal_code'),
    country:   get('country') || 'South Africa',
    formatted: place.formattedAddress || '',
    latitude:  place.location ? place.location.latitude  : null,
    longitude: place.location ? place.location.longitude : null
  };
}

module.exports = { mountSignup };
