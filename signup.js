// ===== SIGN UP =====
// The glass sign-in card on the storefront talks to this file.
//
// Signing in itself is Shopify's own — the sheet that opens on the card offers
// Google, Facebook, Shop and an emailed code, and Shopify makes the account.
// What Shopify never asks for is a cellphone number and an address, and this
// file saves those two against whoever is signed in.
//
// It also proxies address lookup so the Google key lives here, on the server,
// and never in the theme where anyone could read it out of the page.

const SHOPIFY_STORE       = process.env.SHOPIFY_STORE;
const SHOPIFY_ADMIN_TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;
const GOOGLE_MAPS_KEY     = process.env.GOOGLE_MAPS_KEY;

const API = `https://${SHOPIFY_STORE}/admin/api/2024-04`;
const ADMIN_HEADERS = { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': SHOPIFY_ADMIN_TOKEN };

function clean(s, max) {
  return String(s == null ? '' : s).trim().slice(0, max || 200);
}

// SA mobiles, typed however people type them.
function normalisePhone(raw) {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (/^\+27\d{9}$/.test(digits)) return digits;
  if (/^27\d{9}$/.test(digits))   return '+' + digits;
  if (/^0\d{9}$/.test(digits))    return '+27' + digits.slice(1);
  if (/^\+\d{8,15}$/.test(digits)) return digits;
  return null;
}
function mountSignup({ app, verifyProxySignature, noStore }) {

  // ---- The part Shopify never asks for: a number to ring and a door to find ----
  // Shopify's own sign-in sheet makes the account. This saves the two things it
  // leaves out, against whoever is actually signed in — the proxy tells us who.
  app.post('/auth/profile', async (req, res) => {
    if (noStore) noStore(res);
    if (!verifyProxySignature(req.query)) return res.status(401).json({ error: 'Unauthorized' });

    const customerId = clean(req.query.logged_in_customer_id, 30).replace(/\D/g, '');
    if (!customerId) {
      return res.status(401).json({ error: 'Please sign in first.', signedOut: true });
    }

    const body    = req.body || {};
    const phone   = normalisePhone(body.phone);
    const address = body.address && typeof body.address === 'object' ? body.address : null;
    const typed   = clean(body.addressText, 200);

    if (body.phone && !phone) {
      return res.status(400).json({ error: 'That cellphone number does not look right.' });
    }
    if (!phone && !address && !typed) {
      return res.status(400).json({ error: 'Add a cellphone number or an address first.' });
    }

    try {
      // Their name is already on the account from however they signed in, and
      // the address wants it, so read it back rather than asking twice.
      const whoRes = await fetch(`${API}/customers/${customerId}.json`, { headers: ADMIN_HEADERS });
      const who    = await whoRes.json();
      if (!whoRes.ok || !who.customer) {
        console.error('profile: customer read failed', whoRes.status);
        return res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
      }
      const first = who.customer.first_name || '';
      const last  = who.customer.last_name || '';

      if (phone) {
        const phoneRes = await fetch(`${API}/customers/${customerId}.json`, {
          method: 'PUT', headers: ADMIN_HEADERS,
          body: JSON.stringify({ customer: { id: Number(customerId), phone: phone } })
        });
        if (!phoneRes.ok) {
          const data = await phoneRes.json().catch(() => ({}));
          const errors = data && data.errors ? data.errors : {};
          if (errors.phone) {
            return res.status(400).json({ error: 'That cellphone number is already on another account.' });
          }
          console.error('profile: phone save failed', phoneRes.status, JSON.stringify(data).slice(0, 300));
          return res.status(500).json({ error: 'We could not save that number. Please try again.' });
        }
      }

      const line1 = (address && address.address1) || typed;
      if (line1) {
        const addrRes = await fetch(`${API}/customers/${customerId}/addresses.json`, {
          method: 'POST', headers: ADMIN_HEADERS,
          body: JSON.stringify({ address: {
            address1: line1,
            address2: (address && clean(address.address2, 120)) || '',
            city:     (address && clean(address.city, 80)) || '',
            province: (address && clean(address.province, 80)) || '',
            zip:      (address && clean(address.zip, 20)) || '',
            country:  (address && clean(address.country, 80)) || 'South Africa',
            first_name: first, last_name: last,
            phone: phone || who.customer.phone || ''
          }})
        });
        const addrData = await addrRes.json().catch(() => ({}));
        if (!addrRes.ok) {
          console.error('profile: address save failed', addrRes.status, JSON.stringify(addrData).slice(0, 300));
          return res.status(500).json({ error: 'We could not save that address. Please try again.' });
        }

        // Make it the one checkout reaches for.
        const newId = addrData.customer_address && addrData.customer_address.id;
        if (newId) {
          await fetch(`${API}/customers/${customerId}/addresses/${newId}/default.json`, {
            method: 'PUT', headers: ADMIN_HEADERS
          }).catch(() => {});
        }
      }

      // Where they dropped the pin, kept beside the account so a courier gets
      // the gate, not the street. Best effort — it never blocks the save.
      if (address && address.latitude && address.longitude) {
        fetch(`${API}/customers/${customerId}/metafields.json`, {
          method: 'POST', headers: ADMIN_HEADERS,
          body: JSON.stringify({ metafield: {
            namespace: 'custom', key: 'address_pin', type: 'json',
            value: JSON.stringify({ lat: address.latitude, lng: address.longitude })
          }})
        }).catch(() => {});
      }

      return res.json({ success: true });
    } catch (err) {
      console.error('profile: exception', err.message);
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

  // ---- Keep a logo or photo on the shopper's profile ----
  // They tick "save this in my profile" on the artwork sheet. The file is
  // already uploaded and living on a Shopify URL by then, so all this does is
  // remember the address against whoever is signed in, newest first, capped so
  // one enthusiastic customer cannot grow the field without end.
  const SAVED_ART_KEY = 'custom.saved_artwork';
  const SAVED_ART_MAX = 25;

  app.post('/auth/art', async (req, res) => {
    if (noStore) noStore(res);
    if (!verifyProxySignature(req.query)) return res.status(401).json({ error: 'Unauthorized' });

    const customerId = clean(req.query.logged_in_customer_id, 30).replace(/\D/g, '');
    if (!customerId) return res.status(401).json({ error: 'Please sign in first.', signedOut: true });

    const url = clean((req.body || {}).url, 500);
    if (!/^https:\/\/[^\s"'<>]+$/i.test(url)) {
      return res.status(400).json({ error: 'That artwork address does not look right.' });
    }

    const [namespace, key] = SAVED_ART_KEY.split('.');
    try {
      const read = await fetch(
        `${API}/customers/${customerId}/metafields.json?namespace=${namespace}&key=${key}`,
        { headers: ADMIN_HEADERS }
      );
      const found = read.ok ? await read.json() : { metafields: [] };
      const existing = (found.metafields || [])[0];

      let list = [];
      if (existing && existing.value) {
        try { list = JSON.parse(existing.value); } catch (e) { list = []; }
      }
      if (!Array.isArray(list)) list = [];
      list = [url].concat(list.filter(u => u !== url)).slice(0, SAVED_ART_MAX);

      const write = await fetch(`${API}/customers/${customerId}/metafields.json`, {
        method: 'POST',
        headers: ADMIN_HEADERS,
        body: JSON.stringify({
          metafield: {
            namespace, key,
            type: 'list.url',
            value: JSON.stringify(list)
          }
        })
      });
      if (!write.ok) {
        console.error('art: save failed', write.status, await write.text());
        return res.status(502).json({ error: "We couldn't save that to your profile." });
      }
      return res.json({ success: true, saved: list.length });
    } catch (err) {
      console.error('art: save exception', err.message);
      return res.status(500).json({ error: "We couldn't save that to your profile." });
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
