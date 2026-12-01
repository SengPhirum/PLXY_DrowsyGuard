// Fleet monitor for the DrowsyGuard documentation site.
//
// A live dashboard for whatever DrowsyGuard devices are publishing to a broker: one
// card per device, a timeline of alerts, counters, filters, and browser and audio
// notifications. It exists so that "the device publishes MQTT" can be demonstrated
// and tested from a laptop or a phone in a room, without installing anything.
//
// WHY THERE IS NO MQTT LIBRARY HERE
// --------------------------------
// A browser cannot open a raw MQTT socket, so this speaks MQTT over WebSocket - and
// it speaks it itself, in about two hundred lines, rather than pulling mqtt.js off a
// CDN. Three reasons, in order of how much they matter:
//
//   1. This page is published on GitHub Pages under the project's own domain, and
//      the only thing it does is display a driver's alertness state. Adding a
//      third-party script to that page means a third party can change what it does,
//      for every reader, forever. Subresource integrity pins a version but not the
//      decision to depend on one.
//   2. It has to be testable. tests/fleet_page_harness.mjs drives the codec below
//      against byte sequences from the MQTT 3.1.1 and 5 specifications; a wrapped
//      library would have moved that test to "we called the library correctly".
//   3. The subset needed is small and closed: CONNECT, SUBSCRIBE, receive PUBLISH,
//      acknowledge it, ping, disconnect. This page never publishes anything, which
//      is most of what an MQTT client is for.
//
// SANITISING
// ----------
// Everything below the WebSocket is hostile input. The public broker this page
// defaults to is shared with the entire internet, so anyone can publish anything to
// the topic being watched - a remark containing markup, a device id a kilometre
// long, a risk of 1e308, a JSON document that is not an object at all. Every field
// is therefore passed through clean()/num() before it is stored, and every value
// reaches the DOM through textContent. There is no innerHTML in this file and there
// should never be one: this page's whole job is to render strings a stranger chose.
//
// PASSWORDS
// ---------
// Held in a variable and nowhere else. The host, port, path and topic are remembered
// in localStorage because retyping them at every demonstration is the difference
// between a tool and a chore; the password is not, and the field is emptied after a
// connect. A documentation page that persisted broker credentials in a browser
// profile would be a worse idea than the feature it is documenting. A password that
// arrives inside a pasted address - mqtt://user:secret@host - goes to the same
// variable by the same route, and the address box is rewritten without it.
//
// ADDRESSES, AND SAYING WHY IT FAILED
// -----------------------------------
// What somebody has in their hand is the address the DEVICE uses: mqtt://host:1883.
// What a browser needs is the same broker's WebSocket listener, which is a different
// scheme and nearly always a different port. So the modal takes a pasted address in
// any of the forms people have, fills in what carries over, and says plainly what
// does not. And because a browser reports every WebSocket failure as the same bare
// event, the page keeps track of how far each attempt got - never opened, opened and
// then closed, accepted and then lost - which is the only evidence there is, and is
// usually enough to name the cause.
'use strict';

(function () {
  // Every page on this site loads this script (see mkdocs.yml - a <script src> in
  // the page body cannot work, because python-markdown stashes raw HTML before
  // MkDocs rewrites relative paths). So the first thing it does is leave.
  const root = document.getElementById('fleet-app');
  if (!root) return;

  const $ = (id) => document.getElementById(id);

  // --- the official EMQX public broker ------------------------------------ //
  // https://www.emqx.com/en/mqtt/public-mqtt5-broker
  // Demonstration and testing only: no authentication, no isolation, and everything
  // published to it is readable by anyone who guesses the topic. Said again on the
  // page itself, next to the field.
  const DEMO = {host: 'broker.emqx.io', wss: 8084, ws: 8083, path: '/mqtt'};
  const DEFAULT_TOPIC = 'plxy/drowsyguard/demo-fleet/+/alerts';

  // --- the local bridge ---------------------------------------------------- //
  // scripts/mqtt_ws_bridge.py, started with `./plxy.sh fleet-bridge mqtt://host:port`.
  // For a broker that has no WebSocket listener at all, which no setting on this
  // page can do anything about: a relay on the reader's own machine that carries
  // this page's WebSocket to the broker's TCP port. The port and the close code are
  // pinned against that script by tests/test_mqtt_ws_bridge.py.
  const BRIDGE = {host: '127.0.0.1', port: 8765, path: '/mqtt',
                  upstreamFailed: 4502};

  // ======================================================================== //
  // MQTT codec
  // ======================================================================== //
  const T = {
    CONNECT: 1, CONNACK: 2, PUBLISH: 3, PUBACK: 4, SUBSCRIBE: 8, SUBACK: 9,
    PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14,
  };

  // The variable-length integer MQTT uses for every remaining-length field. Four
  // bytes maximum, 268 435 455 the largest value - which is also the reason a
  // malformed stream cannot make the decoder loop forever.
  function encodeVarInt(n) {
    const out = [];
    if (n < 0 || n > 268435455) throw new Error('length out of range');
    do {
      let byte = n % 128;
      n = Math.floor(n / 128);
      if (n > 0) byte |= 0x80;
      out.push(byte);
    } while (n > 0);
    return out;
  }

  // Returns {value, bytes} or null when the buffer does not hold a whole one yet -
  // which is normal: a WebSocket frame boundary has nothing to do with a packet
  // boundary, so a partial header arrives regularly rather than exceptionally.
  function decodeVarInt(buf, at) {
    let value = 0;
    let mult = 1;
    for (let i = 0; i < 4; i++) {
      if (at + i >= buf.length) return null;
      const byte = buf[at + i];
      value += (byte & 0x7f) * mult;
      if ((byte & 0x80) === 0) return {value: value, bytes: i + 1};
      mult *= 128;
    }
    throw new Error('malformed remaining length');
  }

  function encodeString(s) {
    const bytes = new TextEncoder().encode(s);
    if (bytes.length > 65535) throw new Error('string too long');
    return [bytes.length >> 8, bytes.length & 0xff, ...bytes];
  }

  function decodeString(buf, at) {
    if (at + 2 > buf.length) throw new Error('truncated string length');
    const n = (buf[at] << 8) | buf[at + 1];
    if (at + 2 + n > buf.length) throw new Error('truncated string');
    return {
      // fatal:false rather than throwing on bad UTF-8: a topic with an invalid byte
      // in it is a topic to display as U+FFFD, not a reason to drop the connection.
      value: new TextDecoder('utf-8', {fatal: false}).decode(buf.subarray(at + 2, at + 2 + n)),
      bytes: 2 + n,
    };
  }

  // CONNECT. `version` is 4 for MQTT 3.1.1 or 5 for MQTT 5 - the wire difference is
  // one protocol-level byte plus, for 5, a property-length byte after the keepalive.
  function encodeConnect(opts) {
    const version = opts.version === 5 ? 5 : 4;
    const flags = 0x02                                    // clean session / start
        | (opts.username ? 0x80 : 0)
        | (opts.username && opts.password ? 0x40 : 0);
    // An absent or zero keepalive becomes the 60 s default rather than 0. MQTT
    // reads 0 as "no keepalive at all", which would leave this page relying on the
    // broker never timing it out - and the ping timer below is set to half of
    // whatever is announced here, so the two have to agree.
    const requested = Number(opts.keepalive) > 0 ? Number(opts.keepalive) : 60;
    const keepalive = Math.min(65535, Math.max(10, requested));
    const vh = [
      ...encodeString('MQTT'), version, flags,
      keepalive >> 8, keepalive & 0xff,
    ];
    if (version === 5) vh.push(0x00);                     // no properties
    const payload = [...encodeString(opts.clientId)];
    if (opts.username) {
      payload.push(...encodeString(opts.username));
      if (opts.password) payload.push(...encodeString(opts.password));
    }
    const body = [...vh, ...payload];
    return new Uint8Array([(T.CONNECT << 4), ...encodeVarInt(body.length), ...body]);
  }

  function encodeSubscribe(topic, qos, packetId, version) {
    const vh = [packetId >> 8, packetId & 0xff];
    if (version === 5) vh.push(0x00);                     // no properties
    const body = [...vh, ...encodeString(topic), qos & 0x03];
    // 0x82: SUBSCRIBE requires the reserved bits to be 0010, and a broker that
    // enforces it (most do) closes the connection on anything else.
    return new Uint8Array([(T.SUBSCRIBE << 4) | 0x02, ...encodeVarInt(body.length),
                           ...body]);
  }

  // QoS 1 acknowledgement. Two bytes of packet id and nothing else, which is valid
  // in both versions: in MQTT 5 a PUBACK whose remaining length is 2 means success
  // with no properties.
  function encodePuback(packetId) {
    return new Uint8Array([(T.PUBACK << 4), 0x02, packetId >> 8, packetId & 0xff]);
  }

  const encodePingreq = () => new Uint8Array([(T.PINGREQ << 4), 0x00]);
  const encodeDisconnect = () => new Uint8Array([(T.DISCONNECT << 4), 0x00]);

  // Pulls whole packets out of an accumulating buffer. Returns the packets found and
  // how many bytes were consumed, so the caller keeps the remainder for next time.
  function decodePackets(buf, version) {
    const packets = [];
    let at = 0;
    for (;;) {
      if (at >= buf.length) break;
      const header = buf[at];
      const len = decodeVarInt(buf, at + 1);
      if (len === null) break;                            // header still incomplete
      const start = at + 1 + len.bytes;
      if (start + len.value > buf.length) break;          // body still incomplete
      const body = buf.subarray(start, start + len.value);
      packets.push(parsePacket(header, body, version));
      at = start + len.value;
    }
    return {packets: packets, consumed: at};
  }

  function parsePacket(header, body, version) {
    const type = header >> 4;
    if (type === T.CONNACK) {
      // Byte 0 is the acknowledge flags, byte 1 the return code (3.1.1) or reason
      // code (5). Zero means accepted in both.
      return {type: type, code: body.length > 1 ? body[1] : 0,
              sessionPresent: body.length > 0 ? (body[0] & 1) === 1 : false};
    }
    if (type === T.SUBACK) {
      // The last byte is the granted QoS, or a failure code: 0x80 in 3.1.1, and
      // anything >= 0x80 in 5. A broker that refuses the subscription answers here
      // rather than by closing the socket, and a page that ignored it would sit
      // there looking connected and receiving nothing.
      // The packet id comes first and says WHICH subscription this answers. That
      // matters because this page makes two - alerts and status - and treating the
      // answers as interchangeable let a granted status topic paint over a refused
      // alert one: a page that says "live" and will never receive an alert.
      const code = body.length > 2 ? body[body.length - 1] : 0x80;
      return {type: type, packetId: body.length >= 2 ? (body[0] << 8) | body[1] : 0,
              granted: code, ok: code < 0x80};
    }
    if (type === T.PINGRESP) return {type: type};
    if (type === T.DISCONNECT) {
      // Broker to client exists only in MQTT 5, and its first byte is the reason the
      // broker is about to close the socket - the one time it says so in words.
      return {type: type, code: body.length > 0 ? body[0] : 0};
    }
    if (type === T.PUBLISH) {
      const qos = (header >> 1) & 0x03;
      let at = 0;
      const topic = decodeString(body, at);
      at += topic.bytes;
      let packetId = 0;
      if (qos > 0) {
        if (at + 2 > body.length) throw new Error('truncated packet id');
        packetId = (body[at] << 8) | body[at + 1];
        at += 2;
      }
      if (version === 5) {
        // Properties, which this page has no use for but must step over exactly:
        // getting the length wrong turns the first bytes of the payload into a
        // property and the rest into a document that will not parse.
        const props = decodeVarInt(body, at);
        if (props === null) throw new Error('truncated properties');
        at += props.bytes + props.value;
        if (at > body.length) throw new Error('properties overrun the packet');
      }
      return {
        type: type, topic: topic.value, qos: qos, packetId: packetId,
        retain: (header & 1) === 1, dup: ((header >> 3) & 1) === 1,
        payload: new TextDecoder('utf-8', {fatal: false}).decode(body.subarray(at)),
      };
    }
    return {type: type};
  }

  // ======================================================================== //
  // sanitising
  // ======================================================================== //
  // Everything from the broker goes through one of these before it is stored. The
  // control-character strip is not cosmetic: a device id containing a newline would
  // break every log line that mentions it, and one containing U+202E reverses the
  // rendering of everything after it on the page.
  function clean(v, max) {
    if (typeof v !== 'string') return '';
    let out = '';
    for (const ch of v) {
      const code = ch.codePointAt(0);
      if (code < 0x20 || code === 0x7f) continue;                 // C0 and DEL
      if (code >= 0x80 && code <= 0x9f) continue;                 // C1
      if (code >= 0x200b && code <= 0x200f) continue;             // zero width, marks
      if (code >= 0x202a && code <= 0x202e) continue;             // bidi overrides
      if (code >= 0x2066 && code <= 0x2069) continue;             // bidi isolates
      out += ch;
      if (out.length >= max) break;
    }
    return out.trim();
  }

  // Deliberately narrower than Number(). `Number(null)`, `Number([])` and
  // `Number('')` are all 0, so the obvious one-liner turns a missing field into a
  // confident zero - which for `risk` reads as "this driver is fine" rather than
  // "this message told us nothing". Only a finite number, or a string that is one,
  // counts as a value.
  function num(v, lo, hi, fallback) {
    if (typeof v === 'number') {
      return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
    }
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) return Math.min(hi, Math.max(lo, n));
    }
    return fallback;
  }

  const SEVERITIES = ['critical', 'high', 'medium', 'info'];
  const ALERTS = ['drowsy', 'microsleep', 'yawning', 'head_nod',
                  'no_driver', 'test'];

  // One published document into one alert, or null. Rejecting is the normal path for
  // anything unexpected: this topic is shared, and a page that rendered every
  // message it received would be a display for whatever a stranger felt like sending.
  function parseAlert(topic, text) {
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      return null;
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    const schema = clean(j.schema, 48);
    // Versioned on purpose. A v2 alert with a renamed field would otherwise render
    // as a device with no risk and no remark, which looks like a broken device
    // rather than a page that needs updating.
    if (schema && !schema.startsWith('drowsyguard.alert.')) return null;
    const deviceId = clean(j.device_id, 32) || deviceFromTopic(topic);
    if (!deviceId) return null;
    const alert = clean(j.alert, 24).toLowerCase();
    return {
      schema: schema || 'drowsyguard.alert.v1',
      eventId: clean(j.event_id, 64),
      seq: num(j.seq, 0, 4294967295, 0),
      deviceId: deviceId,
      fleetId: clean(j.fleet_id, 32),
      remark: clean(j.remark, 48),
      alert: ALERTS.includes(alert) ? alert : (alert || 'unknown'),
      severity: SEVERITIES.includes(clean(j.severity, 16)) ? clean(j.severity, 16)
                                                           : 'info',
      risk: num(j.risk, 0, 1, 0),
      perclos: num(j.perclos, 0, 1, 0),
      alertCount: num(j.alert_count, 0, 4294967295, 0),
      uptimeMs: num(j.uptime_ms, 0, 4294967295 * 1000, 0),
      ts: clean(j.ts, 32),
      tsSource: clean(j.ts_source, 16),
      topic: clean(topic, 200),
      // When the browser saw it. Kept separately from the device's own timestamp
      // because the device may not have one at all - it has no RTC - and "last seen"
      // has to work either way.
      seenAt: Date.now(),
    };
  }

  function parseStatus(topic, text) {
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      return null;
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    const schema = clean(j.schema, 48);
    if (schema && !schema.startsWith('drowsyguard.status.')) return null;
    const deviceId = clean(j.device_id, 32) || deviceFromTopic(topic);
    if (!deviceId) return null;
    return {
      deviceId: deviceId,
      fleetId: clean(j.fleet_id, 32),
      remark: clean(j.remark, 48),
      online: j.online === true,
      reason: clean(j.reason, 24),
      uptimeMs: num(j.uptime_ms, 0, 4294967295 * 1000, 0),
      alertCount: num(j.alert_count, 0, 4294967295, 0),
      seenAt: Date.now(),
    };
  }

  // plxy/drowsyguard/{fleet}/{device}/alerts -> {device}. The fallback for a payload
  // with no device_id in it, which is what a hand-crafted `mosquitto_pub` test
  // message usually is.
  function deviceFromTopic(topic) {
    const parts = String(topic || '').split('/');
    return parts.length >= 2 ? clean(parts[parts.length - 2], 32) : '';
  }

  // ======================================================================== //
  // state
  // ======================================================================== //
  const state = {
    devices: new Map(),        // deviceId -> {...}
    events: [],                // newest first, capped
    counters: {received: 0, rejected: 0, critical: 0, duplicates: 0},
    seenEventIds: new Set(),   // de-duplication, see below
    seenOrder: [],
    filterText: '',
    filterSeverity: 'all',
    connection: 'idle',
    error: '',
    notify: false,
    sound: false,
  };

  const EVENT_CAP = 200;
  const DEDUP_CAP = 500;

  // The device de-duplicates on its side; QoS 1 and a retained message mean the
  // browser sees repeats anyway - a reconnect redelivers whatever the broker still
  // holds. Same identifier, same rule: an event_id already on the timeline is
  // counted and dropped.
  function isDuplicate(id) {
    if (!id) return false;
    if (state.seenEventIds.has(id)) return true;
    state.seenEventIds.add(id);
    state.seenOrder.push(id);
    while (state.seenOrder.length > DEDUP_CAP) {
      state.seenEventIds.delete(state.seenOrder.shift());
    }
    return false;
  }

  function ingestAlert(ev) {
    if (isDuplicate(ev.eventId)) {
      state.counters.duplicates++;
      return false;
    }
    state.counters.received++;
    if (ev.severity === 'critical') state.counters.critical++;

    const d = state.devices.get(ev.deviceId) || {
      deviceId: ev.deviceId, alerts: 0, online: null, counts: {},
    };
    d.remark = ev.remark || d.remark || '';
    d.fleetId = ev.fleetId || d.fleetId || '';
    d.risk = ev.risk;
    d.perclos = ev.perclos;
    d.lastAlert = ev.alert;
    d.lastSeverity = ev.severity;
    d.uptimeMs = ev.uptimeMs;
    d.topic = ev.topic;
    d.seenAt = ev.seenAt;
    d.alerts++;
    d.counts[ev.alert] = (d.counts[ev.alert] || 0) + 1;
    // The device's own running total wins when it sent one: it counts alerts this
    // page was not open for, which is most of them.
    d.deviceCount = ev.alertCount || d.deviceCount || 0;
    state.devices.set(ev.deviceId, d);

    state.events.unshift(ev);
    while (state.events.length > EVENT_CAP) state.events.pop();
    return true;
  }

  function ingestStatus(st) {
    const d = state.devices.get(st.deviceId) || {
      deviceId: st.deviceId, alerts: 0, counts: {},
    };
    d.remark = st.remark || d.remark || '';
    d.fleetId = st.fleetId || d.fleetId || '';
    d.online = st.online;
    d.statusReason = st.reason;
    d.statusAt = st.seenAt;
    if (!d.seenAt) d.seenAt = st.seenAt;
    if (st.alertCount) d.deviceCount = st.alertCount;
    state.devices.set(st.deviceId, d);
  }

  // ======================================================================== //
  // rendering
  // ======================================================================== //
  const AGO_STEPS = [[86400, 'd'], [3600, 'h'], [60, 'm'], [1, 's']];

  function ago(ms) {
    if (!ms) return 'never';
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 2) return 'just now';
    for (const [unit, label] of AGO_STEPS) {
      if (s >= unit) return `${Math.floor(s / unit)}${label} ago`;
    }
    return 'just now';
  }

  function uptime(ms) {
    if (!ms) return '—';
    const t = Math.floor(ms / 1000);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(Math.floor(t / 3600))}:${p(Math.floor(t / 60) % 60)}:${p(t % 60)}`;
  }

  // Every DOM node this page builds is built here, with textContent. There is no
  // innerHTML in this file: the strings being rendered were chosen by whoever is
  // publishing to the topic, and on the default broker that is anybody.
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function matchesFilter(d) {
    if (state.filterSeverity !== 'all' && d.lastSeverity !== state.filterSeverity) {
      return false;
    }
    if (!state.filterText) return true;
    const q = state.filterText.toLowerCase();
    return [d.deviceId, d.remark, d.fleetId, d.lastAlert]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
  }

  function riskBand(risk, severity) {
    if (severity === 'critical' || risk >= 0.75) return 'bad';
    if (severity === 'high' || risk >= 0.55) return 'warn';
    return 'ok';
  }

  function renderDevices() {
    const grid = $('fleet-devices');
    if (!grid) return;
    const all = [...state.devices.values()];
    const shown = all.filter(matchesFilter)
        // Worst first, then most recent. A dashboard sorted by name makes the
        // operator look for the problem; this one puts it at the top.
        .sort((a, b) => (b.risk || 0) - (a.risk || 0) || (b.seenAt || 0) - (a.seenAt || 0));

    grid.textContent = '';
    for (const d of shown) {
      const card = el('article', 'fleet-card' + (d.online === false ? ' is-offline' : ''));
      const head = el('header');
      const name = el('h3', null, d.remark || d.deviceId);
      const dot = el('span', 'fleet-dot ' + (d.online === false ? 'off'
          : d.online === true ? 'on' : 'unknown'));
      dot.title = d.online === false
          ? `Offline${d.statusReason ? ' (' + d.statusReason + ')' : ''}`
          : d.online === true ? 'Online' : 'No status message seen';
      head.append(dot, name);
      card.append(head);
      card.append(el('p', 'fleet-id', d.deviceId
          + (d.fleetId ? ' · ' + d.fleetId : '')));

      const risk = el('div', 'fleet-risk');
      const value = el('strong',
          'fleet-risk-value fleet-band-' + riskBand(d.risk, d.lastSeverity),
          (d.risk || 0).toFixed(2));
      risk.append(value, el('span', 'fleet-risk-label', 'risk'));
      card.append(risk);

      const bar = el('div', 'fleet-bar');
      const fill = el('i', 'fleet-band-' + riskBand(d.risk, d.lastSeverity));
      fill.style.width = Math.round((d.risk || 0) * 100) + '%';
      bar.append(fill);
      card.append(bar);

      const meta = el('dl', 'fleet-meta');
      const add = (k, v, title) => {
        const dt = el('dt', null, k);
        const dd = el('dd', null, v);
        if (title) dd.title = title;
        meta.append(dt, dd);
      };
      add('last alert', d.lastAlert ? `${d.lastAlert} (${d.lastSeverity})` : '—');
      add('last seen', ago(d.seenAt), d.seenAt ? new Date(d.seenAt).toISOString() : '');
      add('PERCLOS', d.perclos === undefined ? '—'
          : Math.round(d.perclos * 100) + '%');
      add('alerts', `${d.alerts} here / ${d.deviceCount || 0} on device`,
          'Seen by this page since it was opened, and the running total the device '
          + 'reports since its last boot.');
      add('uptime', uptime(d.uptimeMs));
      card.append(meta);

      const topics = el('div', 'fleet-copy');
      const code = el('code', null, d.topic || '—');
      const btn = el('button', 'fleet-mini', 'Copy topic');
      btn.type = 'button';
      btn.addEventListener('click', () => copyToClipboard(d.topic || '', btn));
      topics.append(code, btn);
      card.append(topics);
      grid.append(card);
    }

    $('fleet-devices-empty').hidden = shown.length > 0;
    if (!shown.length) {
      $('fleet-devices-empty').textContent = all.length
          ? 'No device matches the filter.'
          : 'No devices yet. Nothing has published to this topic since you connected.';
    }
    setText('fleet-count-devices', all.length);
    setText('fleet-count-shown', shown.length);
  }

  const SEV_ORDER = {critical: 3, high: 2, medium: 1, info: 0};

  function renderTimeline() {
    const list = $('fleet-timeline');
    if (!list) return;
    const shown = state.events.filter((ev) => {
      if (state.filterSeverity !== 'all' && ev.severity !== state.filterSeverity) {
        return false;
      }
      if (!state.filterText) return true;
      const q = state.filterText.toLowerCase();
      return [ev.deviceId, ev.remark, ev.alert, ev.fleetId]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(q));
    }).slice(0, 60);

    list.textContent = '';
    for (const ev of shown) {
      const li = el('li', 'fleet-sev-' + ev.severity);
      li.append(el('time', null, new Date(ev.seenAt).toLocaleTimeString()));
      li.append(el('span', 'fleet-badge fleet-sev-' + ev.severity, ev.alert));
      li.append(el('span', 'fleet-who', ev.remark || ev.deviceId));
      li.append(el('span', 'fleet-num', 'risk ' + ev.risk.toFixed(2)));
      // The device's own timestamp when it had one. It says so when it did not -
      // there is no clock on the board unless something set it.
      li.append(el('span', 'fleet-when',
          ev.ts ? ev.ts : `uptime ${uptime(ev.uptimeMs)}`));
      list.append(li);
    }
    $('fleet-timeline-empty').hidden = shown.length > 0;
  }

  function renderCounters() {
    const c = state.counters;
    setText('fleet-count-alerts', c.received);
    setText('fleet-count-critical', c.critical);
    setText('fleet-count-rejected', c.rejected);
    setText('fleet-count-duplicates', c.duplicates);
    const active = [...state.devices.values()].filter(
        (d) => d.lastSeverity && SEV_ORDER[d.lastSeverity] >= 2
               && Date.now() - (d.seenAt || 0) < 120000).length;
    setText('fleet-count-active', active);
  }

  function setText(id, v) {
    const e = $(id);
    if (e && e.textContent !== String(v)) e.textContent = String(v);
  }

  function renderConnection() {
    const pill = $('fleet-state');
    if (!pill) return;
    const labels = {
      idle: 'not connected', connecting: 'connecting…', open: 'handshaking…',
      subscribed: 'live', closed: 'disconnected', error: 'error',
      retrying: 'reconnecting…',
    };
    pill.textContent = labels[state.connection] || state.connection;
    pill.className = 'fleet-pill state-' + state.connection;
    const note = $('fleet-conn-note');
    if (note) {
      note.textContent = state.error || {
        idle: 'Press Configure MQTT, then Connect. Nothing is sent anywhere until '
            + 'you do.',
        connecting: 'Opening the WebSocket…',
        open: 'Socket open, waiting for the broker to accept the connection.',
        subscribed: 'Subscribed. Alerts appear as devices publish them.',
        closed: 'The connection closed.',
        retrying: 'Reconnecting with an increasing delay.',
      }[state.connection] || '';
    }
    // 'retrying' belongs in this list: the page is still trying, so the button has to
    // be the way to make it stop. It used to read "Connect" there and disconnect when
    // pressed.
    $('fleet-connect').textContent = ['subscribed', 'open', 'connecting', 'retrying']
        .includes(state.connection) ? 'Disconnect' : 'Connect';
  }

  let renderPending = false;
  // Coalesced into an animation frame. A fleet of twenty devices under a burst of
  // alerts would otherwise rebuild the whole grid several times per broker message,
  // which on a phone is visible as a stutter.
  function render() {
    if (renderPending) return;
    renderPending = true;
    const run = () => {
      renderPending = false;
      renderDevices();
      renderTimeline();
      renderCounters();
      renderConnection();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else run();
  }

  // ======================================================================== //
  // notifications
  // ======================================================================== //
  // Two channels, both off until asked for: a browser notification for when the tab
  // is not in front, and a tone for when it is. A dashboard nobody is looking at is
  // the normal case, which is the whole reason for the first one.
  function notify(ev) {
    if (state.notify && typeof Notification === 'function'
        && Notification.permission === 'granted') {
      try {
        // The body is composed from already-sanitised fields. A notification renders
        // as plain text, but it is still a string a stranger chose.
        new Notification(`${ev.alert.toUpperCase()} — ${ev.remark || ev.deviceId}`, {
          body: `risk ${ev.risk.toFixed(2)} · ${ev.severity}`,
          tag: ev.eventId || undefined,
        });
      } catch (e) { /* a browser that refuses is not an error worth showing */ }
    }
    if (state.sound) beep(ev.severity);
  }

  let audioCtx = null;
  function beep(severity) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtx = audioCtx || new Ctx();
      const now = audioCtx.currentTime;
      // Two rising notes for critical, one for anything else. Deliberately not the
      // device's own voice clips: this page is a monitor, and a dashboard that says
      // "microsleep" out loud in an office is a dashboard people mute.
      const notes = severity === 'critical' ? [660, 990] : [520];
      notes.forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.frequency.value = freq;
        osc.type = 'sine';
        gain.gain.setValueAtTime(0.0001, now + i * 0.18);
        gain.gain.exponentialRampToValueAtTime(0.18, now + i * 0.18 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.18 + 0.16);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(now + i * 0.18);
        osc.stop(now + i * 0.18 + 0.18);
      });
    } catch (e) { /* audio is a nicety; never a failure */ }
  }

  // ======================================================================== //
  // clipboard
  // ======================================================================== //
  // navigator.clipboard needs a secure context. This page is served over HTTPS from
  // GitHub Pages so it normally has one, but the same file is opened from `file://`
  // and from `mkdocs serve` on plain HTTP during development, where it does not - so
  // the fallback is a supported path rather than a legacy afterthought.
  async function copyToClipboard(text, btn) {
    if (!text || text === '—') return false;
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (e) { ok = false; }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (e) { ok = false; }
    }
    if (btn) {
      const was = btn.textContent;
      // Says which way it went. A button that claims success it did not have sends
      // the operator to paste an empty clipboard into their broker.
      btn.textContent = ok ? 'Copied' : 'Select it';
      setTimeout(() => { btn.textContent = was; }, 1400);
    }
    return ok;
  }

  // ======================================================================== //
  // the broker address
  // ======================================================================== //
  // false = plaintext, true = TLS. The first table is the listeners a DEVICE uses and
  // a browser cannot: raw TCP. `tcp://` and `ssl://` are the Paho spellings of the
  // same two, and they get pasted as often as the others.
  const TCP_SCHEMES = {mqtt: false, tcp: false, mqtts: true, ssl: true, tls: true};
  const WS_SCHEMES = {ws: false, wss: true};

  // An IPv4 literal or a bracketed IPv6 one. It matters for exactly one message: a
  // certificate is issued for a name, so WSS to a bare address fails the TLS
  // handshake unless the broker's certificate lists that address - and the browser
  // reports that as the same anonymous failure as a wrong port.
  function isIpHost(host) {
    const h = String(host || '');
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || /^\[[0-9a-f:.]+\]$/i.test(h);
  }

  // Browsers treat loopback as trustworthy, so an HTTPS page MAY open ws:// to it.
  // Warning about mixed content there would be warning about something that works.
  function isLoopbackHost(host) {
    const h = String(host || '').toLowerCase();
    return h === 'localhost' || h.endsWith('.localhost') || h === '[::1]'
        || /^127(\.\d{1,3}){3}$/.test(h);
  }

  function isMixedContent(s) {
    return typeof location !== 'undefined' && location.protocol === 'https:'
        && !s.secure && !isLoopbackHost(s.host);
  }

  // Is this page itself served from somewhere other than the reader's machine? The
  // published documentation is; `./plxy.sh docs-preview` is not. It decides whether
  // the browser will ask before letting the page talk to a bridge on loopback.
  function pageIsRemote() {
    return typeof location !== 'undefined' && !isLoopbackHost(location.hostname)
        && location.protocol !== 'file:';
  }

  // Percent-decoding, when it is percent-encoding. A password pasted raw may hold a
  // "%" that is not an escape at all, and decodeURIComponent throws on those - in
  // which case the text is taken as it stands rather than refused.
  function unescapeUrl(v) {
    try {
      return decodeURIComponent(v);
    } catch (e) {
      return v;
    }
  }

  // One pasted address into its parts, or {ok:false, error}. Written by hand rather
  // than with `new URL()`: that parser treats mqtt:// as an opaque scheme in some
  // engines and a hierarchical one in others, and this has to mean the same thing in
  // the test harness as it does in a phone browser.
  function parseBrokerUrl(text) {
    const raw = clean(typeof text === 'string' ? text : '', 600);
    if (!raw) return {ok: false, error: 'Paste or type a broker address first.'};

    let rest = raw;
    let scheme = '';
    const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
    if (m) {
      scheme = m[1].toLowerCase();
      rest = rest.slice(m[0].length);
    }
    const isTcp = Object.prototype.hasOwnProperty.call(TCP_SCHEMES, scheme);
    const isWs = Object.prototype.hasOwnProperty.call(WS_SCHEMES, scheme);
    if (scheme && !isTcp && !isWs) {
      return {ok: false, error: `"${scheme}://" is not a broker address. Use wss://, `
          + 'ws://, mqtts:// or mqtt://.'};
    }

    // Credentials end at the LAST "@", not the first. A URL parser would insist a
    // password's own "@" be written %40, and nobody pasting a broker address has done
    // that; splitting at the first one turns the tail of the password into the host
    // and the failure into "connection failed", which sends people to check a port.
    // The cost is a path containing "@", which an MQTT listener does not have.
    let username = '';
    let password = '';
    const at = rest.lastIndexOf('@');
    if (at >= 0) {
      const info = rest.slice(0, at);
      rest = rest.slice(at + 1);
      const colon = info.indexOf(':');
      username = clean(unescapeUrl(colon < 0 ? info : info.slice(0, colon)), 64);
      password = colon < 0 ? '' : unescapeUrl(info.slice(colon + 1));
    }

    const cut = rest.search(/[/?#]/);
    const authority = cut < 0 ? rest : rest.slice(0, cut);
    const tail = cut < 0 ? '' : rest.slice(cut);
    let host = authority;
    let portText = '';
    if (authority.startsWith('[')) {
      // A bracketed IPv6 literal, whose own colons are not port separators.
      const end = authority.indexOf(']');
      const after = end < 0 ? '' : authority.slice(end + 1);
      if (end < 0 || (after && !after.startsWith(':'))) {
        return {ok: false, error: 'That IPv6 address is not closed with a "]".'};
      }
      host = authority.slice(0, end + 1);
      portText = after.slice(1);
    } else {
      const colon = authority.lastIndexOf(':');
      if (colon >= 0) {
        host = authority.slice(0, colon);
        portText = authority.slice(colon + 1);
      }
    }
    host = clean(host, 96);
    if (!host || /[\s\\]/.test(host)) {
      return {ok: false, error: 'There is no host name in that address.'};
    }
    let port = 0;
    if (portText !== '') {
      if (!/^\d{1,5}$/.test(portText) || Number(portText) < 1
          || Number(portText) > 65535) {
        return {ok: false, error: `"${clean(portText, 12)}" is not a port number.`};
      }
      port = Number(portText);
    }
    // The path only, never the query: a query string on a broker address is where a
    // token lives, and the path is one of the fields this page remembers.
    const path = isTcp ? '' : clean((/^\/[^?#]*/.exec(tail) || [''])[0], 64);

    return {
      ok: true,
      scheme: scheme,
      transport: isTcp ? 'tcp' : isWs ? 'ws' : '',
      // null when the address had no scheme to say: the Scheme field is left alone.
      secure: isTcp ? TCP_SCHEMES[scheme] : isWs ? WS_SCHEMES[scheme] : null,
      host: host,
      port: port,
      path: path,
      username: username,
      password: password,
      // What goes back in the box: everything that was understood, minus the
      // credentials. A password is not left on screen in a text field.
      display: (scheme ? scheme + '://' : '') + host + (port ? ':' + port : '') + path,
    };
  }

  // The only shape a bridge target may have: mqtt:// or mqtts://, a host made of
  // name characters or a bracketed IPv6 literal, and a port. It is this strict
  // because the target ends up inside a COMMAND the page asks somebody to copy into
  // a terminal. A host of `x;curl evil|sh` is a perfectly good string to paste into
  // an address box, and must never become part of that line.
  const BRIDGE_TARGET = /^mqtts?:\/\/([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\]):\d{1,5}$/;

  function bridgeTarget(text) {
    const t = typeof text === 'string' ? text : '';
    return t.length <= 128 && BRIDGE_TARGET.test(t) ? t : '';
  }

  // The line to run. Quoted only for an IPv6 literal, whose brackets a shell would
  // otherwise read as a pattern.
  function bridgeCommand(target) {
    return './plxy.sh fleet-bridge ' + (target.includes('[') ? `'${target}'` : target);
  }

  // Is this form aimed at the local bridge - loopback, plaintext, the bridge's port,
  // and a broker address on record for it to be relaying to?
  function viaBridge(s) {
    return Boolean(s.bridgeTarget) && isLoopbackHost(s.host) && !s.secure
        && s.port === BRIDGE.port;
  }

  // The broker a connection ends up at: the host in the form, or - through the
  // bridge - the host the bridge relays to. This is what "the same broker" means
  // when deciding whether a password already typed may be sent again.
  function destination(s) {
    if (!viaBridge(s)) return s.host;
    const m = /^mqtts?:\/\/(.+):\d+$/.exec(s.bridgeTarget);
    return m ? m[1] : s.host;
  }

  // Fill the form in from a pasted address. An mqtt:// address is accepted, because
  // that is the one people have - but its port is the broker's TCP listener, and the
  // only honest thing to do with it is carry it over and say it is the wrong one.
  function applyBrokerUrl(text) {
    const u = parseBrokerUrl(text);
    if (!u.ok) {
      setText('fleet-url-note', u.error);
      return u;
    }
    const portBox = $('fleet-port');
    $('fleet-host').value = u.host;
    if (u.secure !== null) $('fleet-secure').value = u.secure ? 'wss' : 'ws';
    const secure = $('fleet-secure').value !== 'ws';
    delete portBox.dataset.tcp;
    // A WebSocket address needs no bridge, so pasting one withdraws the offer.
    delete $('fleet-broker-url').dataset.device;

    let said = 'Filled in from that address.';
    if (u.transport === 'tcp') {
      const tcpPort = u.port || (u.secure ? 8883 : 1883);
      // Remembered as the address a bridge would be started with: the broker as the
      // DEVICE reaches it, rebuilt from the parsed parts and never from the pasted
      // text, and dropped altogether if the host is not plainly a host.
      const device = bridgeTarget(`${u.secure ? 'mqtts' : 'mqtt'}://${u.host}:${tcpPort}`);
      if (device) $('fleet-broker-url').dataset.device = device;
      said = `${u.scheme}:// is the broker's raw TCP listener - the one the device `
          + 'uses, and one a browser cannot open. ';
      if (tcpPort === 1883 || tcpPort === 8883) {
        // The conventional pair. EMQX's numbering, which is also what the device's
        // own modal offers, so it is right more often than it is wrong - and it is
        // said to be a guess.
        portBox.value = String(secure ? DEMO.wss : DEMO.ws);
        said += `The port is set to ${portBox.value}, the usual WebSocket listener `
            + `beside ${tcpPort}; change it if your broker uses another.`;
      } else {
        // An unconventional port says nothing about where the WebSocket listener is.
        // Carried over and marked, so the modal and any failure can both say so.
        portBox.value = String(tcpPort);
        portBox.dataset.tcp = String(tcpPort);
        said += `Replace port ${tcpPort} with the port of the broker's WebSocket `
            + 'listener.';
      }
      if (device) said += ' If the broker has none, use the local bridge below.';
    } else {
      if (u.port) portBox.value = String(u.port);
      // No port in a ws:// or wss:// address means the scheme's own default, exactly
      // as it would in a browser's address bar.
      else if (u.transport === 'ws') portBox.value = u.secure ? '443' : '80';
      if (u.path) $('fleet-path').value = u.path;
    }
    if (u.username) $('fleet-username').value = u.username;
    if (u.password) {
      $('fleet-password').value = u.password;
      $('fleet-auth-note').hidden = true;
      said += ' The password went into its own field and is not stored.';
    }
    $('fleet-broker-url').value = u.display;
    setText('fleet-url-note', said);
    refreshDerived();
    return u;
  }

  // ======================================================================== //
  // the connection
  // ======================================================================== //
  const CONNACK_TIMEOUT_MS = 10000;
  // How long a session has to last before the backoff starts again from one second.
  // See the close handler in openSocket().
  const STABLE_MS = 20000;

  const conn = {
    ws: null,
    buf: new Uint8Array(0),
    version: 4,
    packetId: 1,
    ping: null,
    awaitingPong: false,
    retry: 0,
    retryTimer: null,
    connackTimer: null,
    wanted: false,
    password: '',          // in memory only, and cleared on disconnect
    host: '',              // who that password was typed for
    username: '',
    // How far the current attempt got. A browser reports every WebSocket failure as
    // the same bare event, so this is the only evidence there is about the cause.
    opened: false,         // the WebSocket upgrade succeeded
    acked: false,          // the broker accepted CONNECT
    ackedAt: 0,
    why: '',               // set when this page closes the socket itself
    lastFailure: '',
    subs: new Map(),       // SUBSCRIBE packet id -> 'alerts' | 'status'
    alertsOk: false,
    statusRefused: false,
    drop: null,
    // Accepted, then closed by the broker within seconds - how many times running.
    flaps: 0,
    // A device whose Last Will arrived during the current session, and the one
    // remembered from the last session that ended that way.
    willFrom: '',
    suspect: '',
  };

  // A broker keeps one connection per client. When a second one arrives claiming to
  // be the same client, the first is closed without a word (MQTT 3.1.1 has no way to
  // say why) - and the client that was thrown off reconnects and returns the favour.
  // From here that looks like a login that works and a connection that will not
  // stay up, and every retry does the same to the OTHER client. When the other
  // client is a device, this page is what keeps knocking a drowsiness alarm off its
  // broker, and the reason its alerts never show up here: it is only ever connected
  // while this page is not. So it is given this many tries, and then it stops.
  const TAKEOVER_LIMIT = 3;

  // What to say, and it has to name both ways two clients end up being one. The
  // second is the one nobody finds by comparing client ids, because they differ.
  function sameClientText(s, lead) {
    let msg = lead + ' A broker does this when a second client connects as the SAME '
        + 'client: it keeps the newer one. Either something else is using the Client '
        + `ID "${s.clientId}" - a device, if its id was typed here; this field names `
        + 'this page, not the device to watch - ';
    msg += s.username
        ? `or the broker uses the username as the client id and a device logs in as "${s.username}" too. `
            + 'Give this page a Client ID of its own; if that changes nothing, a '
            + 'username of its own on the broker.'
        : 'or the broker identifies clients some other way. Give this page a Client '
            + 'ID of its own.';
    if (conn.suspect) {
      msg += ` Device ${conn.suspect} was reported offline by its Last Will as this `
          + 'page connected: if that device should be online, it is the other client.';
    }
    return msg;
  }

  function settings() {
    return {
      host: clean($('fleet-host').value, 96) || DEMO.host,
      port: num($('fleet-port').value, 1, 65535, DEMO.wss),
      // The port an mqtt:// address was pasted with, when it was not a conventional
      // one. While the Port field still holds it, the page knows the connection is
      // aimed at a TCP listener and says so instead of "connection failed".
      tcpPort: num($('fleet-port').dataset.tcp, 1, 65535, 0),
      // The broker as the device reaches it - what a local bridge would be started
      // with. Validated every time it is read, wherever it came from.
      bridgeTarget: bridgeTarget($('fleet-broker-url').dataset.device),
      path: clean($('fleet-path').value, 64) || DEMO.path,
      secure: $('fleet-secure').value !== 'ws',
      topic: clean($('fleet-topic').value, 200) || DEFAULT_TOPIC,
      statusTopic: clean($('fleet-status-topic').value, 200),
      clientId: clean($('fleet-client-id').value, 64)
          || 'drowsyguard-fleet-' + Math.random().toString(16).slice(2, 10),
      username: clean($('fleet-username').value, 64),
      password: $('fleet-password').value || '',
      version: $('fleet-version').value === '5' ? 5 : 4,
      qos: num($('fleet-qos').value, 0, 1, 1),
    };
  }

  // Everything except the password, which is held in memory for the life of the tab
  // and no longer. A documentation page that wrote broker credentials into a browser
  // profile would be a worse idea than the feature it documents.
  const STORE_KEY = 'drowsyguard.fleet.v1';
  const PERSISTED = ['host', 'port', 'tcpPort', 'bridgeTarget', 'path', 'secure',
                     'topic', 'statusTopic', 'clientId', 'username', 'version', 'qos'];

  function saveSettings(s) {
    try {
      const out = {};
      for (const k of PERSISTED) out[k] = s[k];
      localStorage.setItem(STORE_KEY, JSON.stringify(out));
    } catch (e) { /* private windows and blocked storage are both fine */ }
  }

  function loadSettings() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    } catch (e) { saved = null; }
    const s = saved && typeof saved === 'object' ? saved : {};
    $('fleet-host').value = clean(s.host, 96) || DEMO.host;
    $('fleet-secure').value = s.secure === false ? 'ws' : 'wss';
    $('fleet-port').value = num(s.port, 1, 65535, s.secure === false ? DEMO.ws : DEMO.wss);
    const tcp = num(s.tcpPort, 1, 65535, 0);
    if (tcp) $('fleet-port').dataset.tcp = String(tcp);
    else delete $('fleet-port').dataset.tcp;
    $('fleet-path').value = clean(s.path, 64) || DEMO.path;
    $('fleet-topic').value = clean(s.topic, 200) || DEFAULT_TOPIC;
    $('fleet-status-topic').value = clean(s.statusTopic, 200)
        || DEFAULT_TOPIC.replace(/\/alerts$/, '/status');
    $('fleet-client-id').value = clean(s.clientId, 64)
        || 'drowsyguard-fleet-' + Math.random().toString(16).slice(2, 10);
    $('fleet-username').value = clean(s.username, 64);
    $('fleet-version').value = s.version === 5 ? '5' : '4';
    $('fleet-qos').value = String(num(s.qos, 0, 1, 1));
    // Never restored. There is nothing to restore it from.
    $('fleet-password').value = '';
    $('fleet-broker-url').value = '';
    // Local storage is not a trusted source for something that is shown as a
    // command to run, so it goes back through the same check as a fresh paste.
    const device = bridgeTarget(s.bridgeTarget);
    if (device) $('fleet-broker-url').dataset.device = device;
    else delete $('fleet-broker-url').dataset.device;
    refreshDerived();
  }

  function wsUrl(s) {
    const scheme = s.secure ? 'wss' : 'ws';
    const path = s.path.startsWith('/') ? s.path : '/' + s.path;
    return `${scheme}://${s.host}:${s.port}${path}`;
  }

  function setState(name, error) {
    state.connection = name;
    state.error = error || '';
    render();
  }

  const MIXED_MESSAGE = 'This page is served over HTTPS, so the browser blocked the '
      + 'plaintext ws:// connection before it was attempted. Use WSS - or open the '
      + 'documentation from your own machine over http:// (./plxy.sh docs-preview), '
      + 'where ws:// is allowed.';

  // Why an attempt ended, from how far it got. `stage` is the furthest point reached:
  // 'socket' (the WebSocket never opened), 'handshake' (opened, no CONNACK), 'lost'
  // (accepted, then closed), or one of the reasons this page closes a socket itself.
  // None of these is a guess about what the browser will not say; each is a different
  // thing that observably happened.
  function explainFailure(stage, s, info) {
    const lived = info && info.lived > 0 ? info.lived : 0;
    if (stage === 'timeout') {
      return 'The socket opened, but nothing answered the MQTT CONNECT within '
          + `${CONNACK_TIMEOUT_MS / 1000} s. Whatever is listening on port ${s.port} `
          + 'accepts WebSocket and is not an MQTT broker - a reverse proxy pointed '
          + 'at the wrong backend looks like this.';
    }
    if (stage === 'silent') {
      return 'The broker stopped answering pings, so the connection was dropped as '
          + 'dead rather than left looking live.';
    }
    if (stage === 'garbled') {
      return 'The broker sent something this client could not parse.';
    }
    if (stage === 'lost') {
      if (lived < STABLE_MS) {
        return 'The broker accepted this connection and closed it '
            + `${Math.max(1, Math.round(lived / 1000))} s later. If that repeats, the `
            + 'broker is treating this page and another client as the same client, '
            + 'and each one connecting throws the other off - after '
            + `${TAKEOVER_LIMIT} in a row this page stops.`;
      }
      return 'The connection to the broker was lost.';
    }
    if (stage === 'upstream') {
      // The local bridge said so itself, with a close code of its own. The one
      // failure whose cause is known exactly rather than inferred.
      return 'The local bridge is running, but it could not reach the broker it was '
          + 'started for. Its own window says why - usually the address given to '
          + 'fleet-bridge, or this machine having no route to it.';
    }
    if (stage === 'handshake') {
      return 'The socket opened, then closed before the broker answered the MQTT '
          + 'CONNECT. Try the other protocol version; a broker also does this to a '
          + 'client id it will not accept.';
    }
    // 'socket': the WebSocket never opened at all.
    if (isMixedContent(s)) return MIXED_MESSAGE;
    if (s.tcpPort > 0 && s.port === s.tcpPort) {
      return `Nothing on port ${s.port} answered a WebSocket handshake. That port `
          + 'came from an mqtt:// address, which is the broker\'s raw TCP listener: '
          + 'the device can use it and a browser cannot. Set the port of the '
          + 'broker\'s WebSocket listener instead.';
    }
    if (isLoopbackHost(s.host)) {
      // This machine, so it is the local bridge or something like it - and there
      // are exactly two reasons it does not answer.
      let msg = `Nothing answered at ws://${s.host}:${s.port}, on this machine. If `
          + 'that is the local bridge, it is not running: start it with '
          + './plxy.sh fleet-bridge and leave its window open.';
      if (pageIsRemote()) {
        // A page from the internet reaching into the reader's own machine is
        // something browsers now ask about first, and a refusal looks identical to
        // nothing listening.
        msg += ' If it is running, the browser is not letting this page reach your '
            + 'own machine: allow the prompt asking whether this site may connect to '
            + 'apps on this device, or open the documentation with '
            + './plxy.sh docs-preview, which is never asked.';
      }
      return msg;
    }
    let msg = 'The WebSocket never opened. Check the host, the port and the path - '
        + 'the port has to be the broker\'s WebSocket listener, which is not the '
        + '1883 or 8883 one the device uses.';
    if (s.secure && isIpHost(s.host)) {
      msg += ' WSS to a bare IP address also needs a certificate issued for that '
          + 'address.';
    }
    return msg;
  }

  // `held` is a password already in memory for a connection that is being re-aimed -
  // see the Save and connect button. The field wins when it has something in it.
  function connect(held) {
    const s = settings();
    saveSettings(s);
    conn.password = s.password || held || '';
    conn.host = destination(s);
    conn.username = s.username;
    // Not carried in the settings object: that is captured by the socket handlers
    // for as long as they retry, and conn.password is the one place it is cleared.
    delete s.password;
    // Emptied immediately. The value lives in conn.password for the life of the tab
    // and the field stops being a place a screenshot can disclose it from.
    $('fleet-password').value = '';
    $('fleet-auth-note').hidden = true;
    askedAboutPassword = false;
    conn.version = s.version;
    conn.wanted = true;
    conn.retry = 0;
    conn.flaps = 0;
    conn.suspect = '';
    conn.lastFailure = '';
    clearTimeout(conn.retryTimer);
    openSocket(s);
  }

  function openSocket(s) {
    let ws;
    conn.opened = false;
    conn.acked = false;
    conn.why = '';
    conn.subs.clear();
    conn.alertsOk = false;
    conn.statusRefused = false;
    conn.willFrom = '';
    // On a retry the reason for the last failure stays on screen. An unreachable
    // host takes the browser twenty seconds to give up on, and a note that reads
    // "Opening the WebSocket…" for twenty seconds out of every twenty-one says
    // nothing about what is wrong.
    setState('connecting', conn.lastFailure ? conn.lastFailure + ' Trying again…' : '');
    try {
      // 'mqtt' is the subprotocol the MQTT-over-WebSocket binding requires. A broker
      // that does not see it will refuse the upgrade, which surfaces here as an
      // immediate close with no explanation - so it is not optional.
      ws = new WebSocket(wsUrl(s), 'mqtt');
    } catch (e) {
      // Thrown synchronously for two different things: a URL that cannot be parsed,
      // and - in most browsers - ws:// from an HTTPS page. Neither gets better by
      // being tried again.
      conn.wanted = false;
      conn.ws = null;
      conn.password = '';
      setState('error', isMixedContent(s) ? MIXED_MESSAGE
          : 'That address is not a valid WebSocket URL. Check the host and the path.');
      return;
    }
    ws.binaryType = 'arraybuffer';
    conn.ws = ws;
    conn.buf = new Uint8Array(0);

    const closed = (ev) => {
      // Every handler below starts with this test. A socket this page has already
      // let go of - by Disconnect, by a refusal, by the watchdog - still fires its
      // events later, and one that scheduled a retry then would open a second
      // connection beside the new one, with the same client id, each making the
      // broker throw the other off.
      if (conn.ws !== ws) return;
      conn.ws = null;
      stopPing();
      clearTimeout(conn.connackTimer);
      if (!conn.wanted) {
        // An 'error' state already carries the reason; "closed" would erase it.
        if (state.connection !== 'error') setState('closed');
        return;
      }
      // A close code is a number the far end chose, and only one value of it is
      // acted on: the local bridge's "I could not reach the broker". The reason
      // text that travels with it is never read, let alone shown.
      const stage = conn.why
          || (ev && ev.code === BRIDGE.upstreamFailed ? 'upstream'
              : conn.acked ? 'lost' : conn.opened ? 'handshake' : 'socket');
      const lived = conn.acked ? Date.now() - conn.ackedAt : 0;
      // Exponential backoff, capped, exactly as the firmware does it and for the
      // same reason: a broker that is down should not be dialled every second by
      // every dashboard watching it. It starts over only once a session has LASTED:
      // resetting it on every accepted CONNECT meant a client being thrown off as
      // fast as it connected - two tabs sharing a client id - redialled once a
      // second, for ever.
      if (lived >= STABLE_MS) {
        conn.retry = 0;
        conn.flaps = 0;
      }
      if (stage === 'lost' && lived < STABLE_MS) {
        conn.flaps++;
        if (conn.willFrom) conn.suspect = conn.willFrom;
        if (conn.flaps >= TAKEOVER_LIMIT) {
          fail(sameClientText(s, `Stopped after ${TAKEOVER_LIMIT} tries, so as not to `
              + 'keep knocking another client off the broker. Each time the broker '
              + 'accepted this page and closed the connection seconds later.'));
          return;
        }
      }
      conn.retry = Math.min(conn.retry + 1, 6);
      const wait = Math.min(30000, 1000 * Math.pow(2, conn.retry - 1));
      conn.lastFailure = explainFailure(stage, s, {lived: lived});
      setState('retrying',
          `${conn.lastFailure} Retrying in ${Math.round(wait / 1000)} s.`);
      clearTimeout(conn.retryTimer);
      conn.retryTimer = setTimeout(() => {
        if (conn.wanted && !conn.ws) openSocket(s);
      }, wait);
    };
    // Close from this side, for a stated reason, without waiting for the close
    // handshake: on a connection that has gone dead it would never complete, and the
    // retry would wait on the very thing that is broken.
    conn.drop = (why) => {
      if (conn.ws !== ws) return;
      conn.why = why;
      closed();
      try { ws.close(); } catch (e) { /* already gone */ }
    };

    ws.onopen = () => {
      if (conn.ws !== ws) return;
      conn.opened = true;
      setState('open');
      send(encodeConnect({
        clientId: s.clientId, username: s.username, password: conn.password,
        keepalive: 60, version: s.version,
      }));
      // An open socket proves a WebSocket server, not an MQTT one. Without this a
      // proxy that accepts the upgrade and forwards it nowhere leaves the page on
      // "handshaking…" until somebody closes the tab.
      clearTimeout(conn.connackTimer);
      conn.connackTimer = setTimeout(() => {
        if (conn.ws === ws && !conn.acked) conn.drop('timeout');
      }, CONNACK_TIMEOUT_MS);
    };
    ws.onmessage = (msg) => {
      if (conn.ws !== ws) return;
      let chunk;
      try {
        chunk = new Uint8Array(msg.data instanceof ArrayBuffer ? msg.data
            : new Uint8Array(0));
      } catch (e) {
        return;
      }
      // Any byte at all is proof of life, which is all the ping is asking for.
      conn.awaitingPong = false;
      // A WebSocket frame boundary has nothing to do with a packet boundary, so the
      // remainder is carried between messages rather than assumed away.
      const merged = new Uint8Array(conn.buf.length + chunk.length);
      merged.set(conn.buf, 0);
      merged.set(chunk, conn.buf.length);
      let out;
      try {
        out = decodePackets(merged, conn.version);
      } catch (e) {
        // A malformed stream is not something to keep parsing: the offsets are
        // already lost, and everything after would be noise presented as data.
        state.counters.rejected++;
        conn.buf = new Uint8Array(0);
        conn.drop('garbled');
        return;
      }
      conn.buf = merged.subarray(out.consumed);
      for (const p of out.packets) {
        handlePacket(p, s);
        if (conn.ws !== ws) break;       // that packet ended the connection
      }
    };
    // No onerror, on purpose. The browser deliberately puts nothing in that event -
    // a reason would be a cross-origin information leak - and a close always follows
    // it. The close handler knows how far the attempt got, which is the only thing
    // there is to report; an error handler that set a message first only had it
    // overwritten a moment later.
    ws.onclose = closed;
  }

  function send(bytes) {
    try {
      if (conn.ws && conn.ws.readyState === 1) conn.ws.send(bytes);
    } catch (e) { /* the close handler deals with it */ }
  }

  // Stop, and say why. For the failures that trying again cannot fix: a refused
  // password stays refused, and redialling with it is how an account gets locked.
  // The socket is let go of BEFORE it is closed, so its close event - which arrives
  // later - cannot replace the reason with "The connection closed", which is what
  // used to happen to every refused login.
  function fail(message) {
    const ws = conn.ws;
    conn.wanted = false;
    conn.ws = null;
    clearTimeout(conn.retryTimer);
    clearTimeout(conn.connackTimer);
    stopPing();
    try {
      if (ws) ws.close();
    } catch (e) { /* already going */ }
    // The password does not outlive the connection, however it ended.
    conn.password = '';
    setState('error', message);
  }

  const CONNACK_REASONS = {
    1: 'the broker refused this protocol version - try the other one',
    2: 'the broker rejected the client id',
    3: 'the broker is unavailable',
    4: 'bad username or password',
    5: 'not authorised',
    128: 'the broker gave no reason',
    132: 'the broker refused this protocol version - try the other one',
    133: 'the broker rejected the client id',
    134: 'bad username or password',
    135: 'not authorised',
    136: 'the broker is unavailable',
    137: 'the broker is busy',
    138: 'this client is banned',
    151: 'the broker applied a quota limit',
    159: 'the broker is limiting how fast clients may connect',
  };
  const AUTH_REFUSALS = [4, 5, 134, 135];

  // The refusal, plus the one thing this page knows that the broker does not: what
  // it actually sent. "Bad username or password" after a reconnect is nearly always
  // no password at all, because this page will not keep one.
  function refusal(code, s, sentPassword) {
    let msg = CONNACK_REASONS[code] || `reason code ${code}`;
    if (AUTH_REFUSALS.includes(code)) {
      if (!s.username) {
        msg += '. No username was sent; this broker wants one, and a password';
      } else if (!sentPassword) {
        msg += '. No password was sent - this page never stores one, so it has to '
            + 'be typed again in Configure MQTT';
      } else {
        msg += '. Check both, and that this user is allowed to connect';
      }
    }
    return 'Connection refused: ' + msg + '.';
  }

  const STATUS_REFUSED = 'Subscribed to alerts. The broker refused the status topic, '
      + 'so the online/offline dots will stay grey - this user is probably not '
      + 'allowed to read it.';

  function handlePacket(p, s) {
    if (p.type === T.CONNACK) {
      clearTimeout(conn.connackTimer);
      if (p.code !== 0) {
        const message = refusal(p.code, s, conn.password !== '');
        fail(message);
        // A refused login is always fixed in the same place, so take the reader
        // there with the reason, rather than leave it in a line of small print
        // under the toolbar while they go and read the broker's log instead.
        if (AUTH_REFUSALS.includes(p.code)) {
          askForPassword(message + ' Type them below, then press Save and connect.',
              !s.username);
        }
        return;
      }
      conn.acked = true;
      conn.ackedAt = Date.now();
      subscribe(s);
      startPing();
      return;
    }
    if (p.type === T.SUBACK) {
      const what = conn.subs.get(p.packetId) || 'alerts';
      conn.subs.delete(p.packetId);
      if (what === 'status') {
        // Not fatal. The alerts still arrive; only the dots lose their meaning, and
        // the note says so rather than leaving them grey without explanation.
        conn.statusRefused = !p.ok;
      } else if (!p.ok) {
        fail(`The broker refused the subscription to ${s.topic}. With a username `
            + 'that usually means its access rules do not allow reading that topic; '
            + 'on a shared broker, that the topic is restricted.');
        return;
      } else {
        conn.alertsOk = true;
      }
      // "Live" means the ALERT subscription was granted, and nothing less.
      if (conn.alertsOk) {
        conn.lastFailure = '';
        setState('subscribed', conn.statusRefused ? STATUS_REFUSED : '');
      }
      return;
    }
    if (p.type === T.PUBLISH) {
      // QoS 1 has to be acknowledged or the broker redelivers it forever, which on
      // this page would look like a device alerting in a loop.
      if (p.qos === 1) send(encodePuback(p.packetId));
      handleMessage(p);
      return;
    }
    if (p.type === T.DISCONNECT) {
      // MQTT 5 only. Two of the reasons mean "do not come back like this", and
      // without them the close that follows is retried in a loop.
      if (p.code === 0x8e) {
        fail(sameClientText(s, 'The broker ended this session and said why: another '
            + 'client took it over.'));
      } else if (p.code === 0x87) {
        fail('The broker ended the session: this user is not authorised.');
      }
      return;
    }
    if (p.type === T.PINGRESP) return;
  }

  function subscribe(s) {
    const topics = [[s.topic, 'alerts']];
    // The status topic is subscribed separately rather than folded into one wildcard:
    // they carry different documents, and a single filter broad enough for both would
    // also match anything else a shared broker has under that prefix.
    if (s.statusTopic && s.statusTopic !== s.topic) topics.push([s.statusTopic, 'status']);
    for (const [t, what] of topics) {
      const id = conn.packetId = (conn.packetId % 65535) + 1;
      conn.subs.set(id, what);
      send(encodeSubscribe(t, s.qos, id, conn.version));
    }
  }

  function handleMessage(p) {
    const isStatus = /status$/.test(p.topic);
    if (isStatus) {
      const st = parseStatus(p.topic, p.payload);
      if (!st) {
        state.counters.rejected++;
      } else {
        ingestStatus(st);
        // Remembered for one purpose: if this session is about to be closed by the
        // broker, a device that dropped by its Last Will just now is the likeliest
        // "other client" there is.
        if (st.online === false && st.reason === 'last-will') conn.willFrom = st.deviceId;
      }
      render();
      return;
    }
    const ev = parseAlert(p.topic, p.payload);
    if (!ev) {
      // Counted rather than hidden. On a shared broker a steady rejection rate is
      // information: it means somebody else is publishing to the topic being watched.
      state.counters.rejected++;
      render();
      return;
    }
    if (ingestAlert(ev)) notify(ev);
    render();
  }

  function startPing() {
    stopPing();
    conn.awaitingPong = false;
    // Half the 60 s keepalive announced in CONNECT. A broker disconnects a client
    // that has been silent for 1.5x the keepalive, and this page sends nothing else.
    conn.ping = setInterval(() => {
      // The other half of a keepalive, and the half that was missing: a ping nobody
      // answered. A connection through a NAT or a forwarded port can die without
      // either end being told - the socket stays "open" and the page stays "live",
      // receiving nothing, until the tab is reloaded. One whole interval with not a
      // byte back is that.
      if (conn.awaitingPong) {
        if (conn.drop) conn.drop('silent');
        return;
      }
      conn.awaitingPong = true;
      send(encodePingreq());
    }, 30000);
  }

  function stopPing() {
    if (conn.ping) clearInterval(conn.ping);
    conn.ping = null;
  }

  function disconnect() {
    conn.wanted = false;
    clearTimeout(conn.retryTimer);
    clearTimeout(conn.connackTimer);
    stopPing();
    send(encodeDisconnect());
    // Let go of before it is closed, so the socket's own close event - which comes
    // later, possibly after the next Connect - finds nothing of this page's to act on.
    const ws = conn.ws;
    conn.ws = null;
    try {
      if (ws) ws.close();
    } catch (e) { /* nothing to do */ }
    // The password does not outlive the connection.
    conn.password = '';
    conn.lastFailure = '';
    setState('closed');
  }

  // What the tests may know about the connection: how far it got, and never the
  // password it holds.
  function link() {
    return {wanted: conn.wanted, opened: conn.opened, acked: conn.acked,
            retry: conn.retry, socket: conn.ws !== null,
            hasPassword: conn.password !== ''};
  }

  // ======================================================================== //
  // wiring
  // ======================================================================== //
  function refreshDerived() {
    const s = settings();
    // .value, not textContent: this is an <input>, and text assigned to an input's
    // textContent becomes a child node that is never drawn. The box was empty in
    // every real browser, while the Copy button - which falls back to textContent -
    // went on working, so nothing looked broken enough to be noticed.
    $('fleet-url').value = wsUrl(s);
    // The status topic follows the alert topic unless it has been edited: they are
    // the same tree, and keeping them in step by hand is a step nobody remembers.
    const derived = s.topic.replace(/\/alerts$/, '/status');
    const box = $('fleet-status-topic');
    if (box && !box.dataset.touched) box.value = derived;
    const demo = s.host === DEMO.host;
    $('fleet-demo-note').hidden = !demo;
    // A page served over HTTPS may not open a plaintext WebSocket. Saying so here is
    // the difference between a five-second fix and an afternoon: the browser's own
    // error for it is a bare "connection failed".
    $('fleet-mixed-note').hidden = !isMixedContent(s);
    // Shown for as long as the Port field still holds the port an mqtt:// address
    // was pasted with, and gone the moment it is changed to anything else.
    const tcp = s.tcpPort > 0 && s.port === s.tcpPort;
    $('fleet-tcp-note').hidden = !tcp;
    if (tcp) {
      setText('fleet-tcp-note', `Port ${s.port} came from an mqtt:// address. That is `
          + 'the broker\'s raw TCP listener - what the device connects to - and a '
          + 'browser can only use the broker\'s WebSocket listener, which is a '
          + 'different port (8083 or 8084 on EMQX; whichever listener is set to '
          + '"protocol websockets" on Mosquitto). If the broker is behind a router, '
          + 'that port has to be forwarded as well. Put it in the Port field.');
    }
    $('fleet-ip-note').hidden = !(s.secure && isIpHost(s.host));

    // The local bridge: offered whenever the address that was pasted was a TCP one,
    // because that is the case where the broker may have no WebSocket listener to
    // point this page at, and nothing in this form can make up for that.
    const target = s.bridgeTarget;
    const bridged = viaBridge(s);
    $('fleet-bridge-note').hidden = !target;
    if (target) {
      $('fleet-bridge-cmd').value = bridgeCommand(target);
      let text = bridged
          ? 'This connection goes through the bridge on this machine, which relays it '
              + `to ${target}. The bridge has to be running - in the project folder:`
          : 'No WebSocket listener on that broker? A bridge on this machine can '
              + 'stand in for one. Run this in the project folder, leave it open, '
              + 'then press Use the local bridge:';
      if (bridged && pageIsRemote()) {
        text = 'The browser will ask whether this site may connect to apps on this '
            + 'device - allow it. ' + text;
      }
      setText('fleet-bridge-text', text);
      $('fleet-bridge-use').hidden = bridged;
    }
  }

  // Aim the form at the local bridge. The username, the password and the topics are
  // left exactly as they are: the bridge is a pipe, and everything MQTT still goes
  // to the broker.
  function useBridge() {
    $('fleet-host').value = BRIDGE.host;
    $('fleet-secure').value = 'ws';
    $('fleet-port').value = String(BRIDGE.port);
    $('fleet-path').value = BRIDGE.path;
    delete $('fleet-port').dataset.tcp;
    // The note under the address box was telling the reader to replace the port.
    // That has just been done for them, another way.
    setText('fleet-url-note', 'Aimed at the bridge on this machine. Start it with '
        + 'the command below, then press Save and connect.');
    refreshDerived();
  }

  function openModal() {
    $('fleet-modal').classList.add('is-open');
    $('fleet-modal').setAttribute('aria-hidden', 'false');
    $('fleet-auth-note').hidden = true;
    askedAboutPassword = false;
    refreshDerived();
  }

  // Whether the reader has just been asked about a username with no password. They
  // are asked once; pressing Save and connect again is taken as the answer.
  let askedAboutPassword = false;

  const NO_PASSWORD = 'This connection has a username and no password. The password '
      + 'is never stored, so it has to be typed again after every disconnect, refusal '
      + 'or reload. Type it below - or press Save and connect again to go without one.';

  // Put the reader in front of the field that needs filling, with the reason. Used
  // before a connect that would send a username alone, and after a login the broker
  // refused.
  function askForPassword(text, usernameIsMissing) {
    openModal();
    setText('fleet-auth-note', text);
    $('fleet-auth-note').hidden = false;
    $(usernameIsMissing ? 'fleet-username' : 'fleet-password').focus();
  }

  function closeModal() {
    $('fleet-modal').classList.remove('is-open');
    $('fleet-modal').setAttribute('aria-hidden', 'true');
  }

  function wire() {
    $('fleet-configure').addEventListener('click', openModal);
    $('fleet-modal-close').addEventListener('click', closeModal);
    $('fleet-modal').addEventListener('click', (e) => {
      if (e.target === $('fleet-modal')) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeModal();
    });

    $('fleet-connect').addEventListener('click', () => {
      if (conn.wanted) {
        disconnect();
        return;
      }
      // A username with no password is nearly always a password that was typed once
      // and - by design - not kept: after a Disconnect, a refusal or a reload the
      // field is empty again. Connecting anyway earns "bad username or password"
      // from the broker, which reads as a wrong password rather than a missing one.
      // So ask for it first. Pressing Save and connect again goes ahead without one,
      // for the broker that really does take a username alone.
      if (clean($('fleet-username').value, 64) && !$('fleet-password').value) {
        askForPassword(NO_PASSWORD);
        askedAboutPassword = true;
        return;
      }
      connect();
      closeModal();
    });
    $('fleet-modal-connect').addEventListener('click', () => {
      // "Save and connect": whatever is in the form now is what should be running.
      //
      // A password held for an attempt that is still going is carried across, when
      // the field is empty and it is still the same user at the same host. That is
      // the same connection being re-aimed - the port corrected, the path, the topic
      // - and the field was emptied by the first attempt, so without this, fixing a
      // wrong port is answered with "bad username or password". It is never carried
      // to a different host: a password goes where it was typed for and nowhere else.
      // Switching to the local bridge counts as the same host when the bridge relays
      // to that host - it is the same broker, reached the only way a browser can.
      const s = settings();
      const held = conn.wanted && !s.password && s.username === conn.username
          && destination(s) === conn.host ? conn.password : '';
      // This button used to go ahead with a username and no password without a word
      // - "for the broker that takes a username alone" - and that was the wrong way
      // round. The field is emptied by every attempt and forgotten after every
      // failure, so an empty one is nearly always a password that has to be typed
      // AGAIN, and the reader finds out from a broker log that says only that it
      // hung up. So it asks, once, here in the modal; the second press is the answer.
      if (s.username && !s.password && !held && !askedAboutPassword) {
        askForPassword(NO_PASSWORD);
        askedAboutPassword = true;
        return;
      }
      if (conn.wanted) disconnect();
      connect(held);
      closeModal();
    });
    $('fleet-password').addEventListener('input', () => {
      $('fleet-auth-note').hidden = true;
      askedAboutPassword = false;
    });

    const urlBox = $('fleet-broker-url');
    urlBox.addEventListener('paste', (e) => {
      const text = e && e.clipboardData && e.clipboardData.getData
          ? e.clipboardData.getData('text') : '';
      // Only a whole address is intercepted. That is the case where a password may
      // be in it, and taking it straight from the clipboard means it is never drawn
      // in a text box at all. Anything shorter is pasted normally and read when the
      // box loses focus or the button is pressed.
      if (!/:\/\/|@/.test(text)) return;
      e.preventDefault();
      applyBrokerUrl(text);
    });
    urlBox.addEventListener('change', () => {
      if (urlBox.value) applyBrokerUrl(urlBox.value);
    });
    urlBox.addEventListener('keydown', (e) => {
      if (e && e.key === 'Enter') {
        e.preventDefault();
        applyBrokerUrl(urlBox.value);
      }
    });
    $('fleet-broker-url-apply').addEventListener('click', () => {
      applyBrokerUrl(urlBox.value);
    });

    $('fleet-bridge-use').addEventListener('click', useBridge);

    $('fleet-demo-preset').addEventListener('click', () => {
      $('fleet-host').value = DEMO.host;
      $('fleet-secure').value = 'wss';
      $('fleet-port').value = String(DEMO.wss);
      delete $('fleet-port').dataset.tcp;
      delete urlBox.dataset.device;
      $('fleet-path').value = DEMO.path;
      $('fleet-username').value = '';
      $('fleet-password').value = '';
      urlBox.value = '';
      refreshDerived();
    });

    for (const id of ['fleet-host', 'fleet-port', 'fleet-path', 'fleet-secure',
                      'fleet-topic']) {
      $(id).addEventListener('input', refreshDerived);
      $(id).addEventListener('change', refreshDerived);
    }
    $('fleet-status-topic').addEventListener('input', (e) => {
      e.target.dataset.touched = '1';
    });
    $('fleet-secure').addEventListener('change', () => {
      const now = num($('fleet-port').value, 1, 65535, DEMO.wss);
      // Move the port with the scheme, but only from one default to the other: a
      // port somebody typed should survive.
      if (now === DEMO.wss || now === DEMO.ws) {
        $('fleet-port').value = String($('fleet-secure').value === 'ws' ? DEMO.ws
            : DEMO.wss);
      }
      refreshDerived();
    });

    $('fleet-search').addEventListener('input', (e) => {
      state.filterText = clean(e.target.value, 64);
      render();
    });
    $('fleet-severity').addEventListener('change', (e) => {
      state.filterSeverity = e.target.value;
      render();
    });
    $('fleet-clear').addEventListener('click', () => {
      state.devices.clear();
      state.events.length = 0;
      state.counters = {received: 0, rejected: 0, critical: 0, duplicates: 0};
      state.seenEventIds.clear();
      state.seenOrder.length = 0;
      render();
    });

    $('fleet-notify').addEventListener('change', async (e) => {
      if (!e.target.checked) { state.notify = false; return; }
      if (typeof Notification !== 'function') {
        state.notify = false;
        e.target.checked = false;
        setState(state.connection, 'This browser has no notification API.');
        return;
      }
      let granted = Notification.permission === 'granted';
      if (!granted && Notification.permission !== 'denied') {
        try {
          granted = (await Notification.requestPermission()) === 'granted';
        } catch (err) { granted = false; }
      }
      state.notify = granted;
      e.target.checked = granted;
    });
    $('fleet-sound').addEventListener('change', (e) => {
      state.sound = e.target.checked;
      // A first tone on the click, because most browsers only allow audio to start
      // from a user gesture - and a switch that silently does nothing until the next
      // alert is a switch people toggle twice and then distrust.
      if (state.sound) beep('info');
    });

    for (const btn of document.querySelectorAll('[data-fleet-copy]')) {
      btn.addEventListener('click', () => {
        const src = $(btn.getAttribute('data-fleet-copy'));
        copyToClipboard(src ? (src.value || src.textContent || '').trim() : '', btn);
      });
    }
  }

  // "Last seen" is a moving number, so it is repainted on a timer rather than only
  // when a message arrives - otherwise a fleet that has gone quiet keeps claiming
  // every device was seen "just now".
  function startClock() {
    setInterval(() => {
      if (state.devices.size) render();
    }, 5000);
  }

  loadSettings();
  wire();
  render();
  startClock();

  // Exported for tests/fleet_page_harness.mjs. Attached to the app element rather
  // than to window so that nothing else on the documentation site can reach it, and
  // so that a page without the app never gains the property at all.
  root.__fleet = {
    encodeVarInt, decodeVarInt, encodeString, decodeString, encodeConnect,
    encodeSubscribe, encodePuback, encodePingreq, encodeDisconnect, decodePackets,
    parsePacket, clean, num, parseAlert, parseStatus, deviceFromTopic, ingestAlert,
    ingestStatus, isDuplicate, state, render, ago, uptime, riskBand, wsUrl,
    settings, loadSettings, saveSettings, handleMessage, handlePacket, copyToClipboard,
    refreshDerived, T, parseBrokerUrl, applyBrokerUrl, explainFailure, isIpHost,
    isLoopbackHost, connect, disconnect, link, bridgeTarget, bridgeCommand,
    useBridge, BRIDGE,
  };
})();
