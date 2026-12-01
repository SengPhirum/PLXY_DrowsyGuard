// Exercise docs/assets/js/fleet.js against real MQTT bytes and hostile payloads,
// with a stub DOM. Run by tests/test_fleet_page.py; also runnable directly:
//
//     node tests/fleet_page_harness.mjs
//
// The fleet monitor is a hand-written MQTT client and a renderer for strings a
// stranger chose, published on the project's own documentation site. Those are the two
// things this exists for:
//
//   * the codec. Every packet below is checked byte for byte against the MQTT 3.1.1
//     and MQTT 5 specifications rather than against "it worked once with EMQX". A
//     wrong reserved bit or a mis-skipped MQTT 5 property length produces a client
//     that connects and then silently receives nothing, which is indistinguishable
//     from a device that is not publishing;
//   * the sanitising. The default broker is shared with the entire internet, so every
//     field is attacker-controlled. What is tested is not "does it render" but that a
//     document which is not a DrowsyGuard alert is refused, that a remark cannot
//     escape into markup or reverse the page's text direction, and that a risk of
//     1e308 becomes a number.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const JS = fs.readFileSync(path.join(ROOT, 'docs/assets/js/fleet.js'), 'utf8');
const PAGE = fs.readFileSync(path.join(ROOT, 'docs/fleet-monitoring.md'), 'utf8');

// --- minimal DOM ---------------------------------------------------------- //
// Built from the ids the page actually contains, so a rename in the markdown breaks
// the harness rather than being papered over by a stub that answers every id.
const ids = [...PAGE.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
const copyTargets = [...PAGE.matchAll(/data-fleet-copy="([^"]+)"/g)].map((m) => m[1]);

let created = 0;
const mkEl = (id) => {
  const el = {
    id,
    tagName: 'DIV',
    className: '',
    title: '',
    placeholder: '',
    checked: false,
    hidden: false,
    readOnly: false,
    dataset: {},
    children: [],
    style: new Proxy({}, {set: () => true, get: () => ''}),
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); },
      contains(c) { return this._set.has(c); },
    },
    _listeners: {},
    addEventListener(ev, fn) { (this._listeners[ev] ||= []).push(fn); },
    // Tracked rather than ignored: the tests below count rendered cards and read
    // their text back, which is the only way to check that a hostile remark reached
    // the page as text.
    append(...kids) { for (const k of kids) this.children.push(k); },
    appendChild(k) { this.children.push(k); return k; },
    removeChild(k) { this.children = this.children.filter((c) => c !== k); },
    remove() {},
    setAttribute(k, v) { this['_attr_' + k] = v; if (k === 'hidden') this.hidden = true; },
    getAttribute(k) {
      if (k === 'data-fleet-copy') return this.dataset.copy ?? null;
      return this['_attr_' + k] ?? null;
    },
    removeAttribute() {},
    select() {}, setSelectionRange() {}, focus() {},
    fire(ev, arg) { for (const fn of this._listeners[ev] || []) fn(arg ?? {target: el}); },
  };
  // Two DOM behaviours the first version of this stub got wrong, and both of them
  // made a test pass that should have failed:
  //
  //   * `el.textContent = ''` REMOVES the children. renderDevices() clears the grid
  //     that way, so a plain property left every previous render's cards in place and
  //     the card counts below were the running total;
  //   * `input.value = 65535` stores the STRING "65535". loadSettings() assigns
  //     numbers, and code that reads them back has to see what a browser would.
  let _text = '';
  let _value = '';
  Object.defineProperty(el, 'textContent', {
    get() { return _text; },
    set(v) {
      _text = v === undefined || v === null ? '' : String(v);
      if (_text === '') el.children = [];
    },
    enumerable: true,
  });
  Object.defineProperty(el, 'value', {
    get() { return _value; },
    set(v) { _value = v === undefined || v === null ? '' : String(v); },
    enumerable: true,
  });
  return el;
};

const store = new Map(ids.map((i) => [i, mkEl(i)]));
const copyButtons = copyTargets.map((target) => {
  const b = mkEl('copy-' + target);
  b.dataset.copy = target;
  b.textContent = 'Copy';
  return b;
});

globalThis.document = {
  getElementById: (i) => store.get(i) ?? null,
  createElement: (tag) => {
    created++;
    const el = mkEl('created-' + created);
    el.tagName = String(tag).toUpperCase();
    return el;
  },
  querySelectorAll: (sel) =>
    String(sel).includes('data-fleet-copy') ? copyButtons : [],
  addEventListener() {},
  body: {appendChild() {}, removeChild() {}},
  execCommand: () => true,
};

globalThis.window = {isSecureContext: false};
globalThis.location = {protocol: 'https:', hostname: 'sengphirum.github.io'};
// Getter-only in Node, so it has to be defined rather than assigned. Left without a
// clipboard so the execCommand fallback - the path taken by `mkdocs serve` over plain
// HTTP - is the one exercised.
Object.defineProperty(globalThis, 'navigator', {value: {}, configurable: true});
const stored = new Map();
globalThis.localStorage = {
  getItem: (k) => (stored.has(k) ? stored.get(k) : null),
  setItem: (k, v) => stored.set(k, String(v)),
  removeItem: (k) => stored.delete(k),
};
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
globalThis.setTimeout = (fn) => { if (typeof fn === 'function') fn(); return 0; };
globalThis.clearTimeout = () => {};
// Deliberately absent, so render() takes its synchronous path and the assertions
// below can read the DOM immediately after the call that changed it.
delete globalThis.requestAnimationFrame;

// --- load the page's script ---------------------------------------------- //
new Function(JS)();
const F = store.get('fleet-app').__fleet;
if (!F) {
  console.log('  FAIL  fleet.js exported nothing - did #fleet-app change name?');
  process.exit(1);
}

let failures = 0;
const run = (label, fn) => {
  try { fn(); console.log('  ok   ', label); }
  catch (e) { failures++; console.log('  FAIL ', label, '->', e.message); }
};
const eq = (got, want, what) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a !== b) throw new Error(`${what}: got ${a}, want ${b}`);
};
const truthy = (v, what) => { if (!v) throw new Error(what); };
const bytes = (...v) => v;
const hex = (a) => [...a].map((b) => b.toString(16).padStart(2, '0')).join(' ');
const eqBytes = (got, want, what) => {
  const g = hex(got);
  const w = hex(want);
  if (g !== w) throw new Error(`${what}:\n         got  ${g}\n         want ${w}`);
};
const str = (s) => [...new TextEncoder().encode(s)];
const flatten = (el) => {
  let out = el.textContent || '';
  for (const k of el.children || []) out += ' ' + flatten(k);
  return out;
};

// ========================================================================== //
// the codec, against the specifications rather than against one broker
// ========================================================================== //
console.log('remaining-length varint:');
run('every boundary the spec names', () => {
  eq(F.encodeVarInt(0), [0x00], '0');
  eq(F.encodeVarInt(1), [0x01], '1');
  eq(F.encodeVarInt(127), [0x7f], '127');
  eq(F.encodeVarInt(128), [0x80, 0x01], '128');
  eq(F.encodeVarInt(16383), [0xff, 0x7f], '16383');
  eq(F.encodeVarInt(16384), [0x80, 0x80, 0x01], '16384');
  eq(F.encodeVarInt(2097151), [0xff, 0xff, 0x7f], '2097151');
  eq(F.encodeVarInt(2097152), [0x80, 0x80, 0x80, 0x01], '2097152');
  eq(F.encodeVarInt(268435455), [0xff, 0xff, 0xff, 0x7f], 'the maximum');
});
run('a value past the maximum is refused', () => {
  let threw = false;
  try { F.encodeVarInt(268435456); } catch (e) { threw = true; }
  truthy(threw, 'encodeVarInt accepted an out-of-range length');
});
run('decoding round-trips', () => {
  for (const n of [0, 1, 127, 128, 16383, 16384, 2097151, 268435455]) {
    const enc = new Uint8Array(F.encodeVarInt(n));
    eq(F.decodeVarInt(enc, 0), {value: n, bytes: enc.length}, `varint ${n}`);
  }
});
run('an incomplete varint returns null rather than guessing', () => {
  // Normal, not exceptional: a WebSocket frame boundary has nothing to do with a
  // packet boundary, so a partial header arrives regularly.
  eq(F.decodeVarInt(new Uint8Array([0x80]), 0), null, 'one continuation byte');
  eq(F.decodeVarInt(new Uint8Array([0x80, 0x80]), 0), null, 'two');
  eq(F.decodeVarInt(new Uint8Array([]), 0), null, 'empty');
});
run('a five-byte varint is malformed and says so', () => {
  let threw = false;
  try { F.decodeVarInt(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x01]), 0); }
  catch (e) { threw = true; }
  truthy(threw, 'a 5-byte length was accepted');
});

console.log('\nCONNECT:');
run('MQTT 3.1.1, no credentials', () => {
  eqBytes(F.encodeConnect({clientId: 'abc', keepalive: 60, version: 4}),
      bytes(0x10, 0x0f,
            0x00, 0x04, 0x4d, 0x51, 0x54, 0x54,   // "MQTT"
            0x04,                                  // level 4 = 3.1.1
            0x02,                                  // clean session
            0x00, 0x3c,                            // keepalive 60
            0x00, 0x03, 0x61, 0x62, 0x63),         // "abc"
      'CONNECT 3.1.1');
});
run('MQTT 5 adds exactly one property-length byte', () => {
  const v5 = F.encodeConnect({clientId: 'abc', keepalive: 60, version: 5});
  eqBytes(v5,
      bytes(0x10, 0x10,
            0x00, 0x04, 0x4d, 0x51, 0x54, 0x54,
            0x05,                                  // level 5
            0x02,
            0x00, 0x3c,
            0x00,                                  // no properties
            0x00, 0x03, 0x61, 0x62, 0x63),
      'CONNECT 5');
});
run('credentials set both flags and appear in order', () => {
  const p = F.encodeConnect({clientId: 'c', username: 'u', password: 'p',
                             keepalive: 60, version: 4});
  eqBytes(p,
      bytes(0x10, 0x13,
            0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, 0x04,
            0xc2,                                  // clean + user + password
            0x00, 0x3c,
            0x00, 0x01, 0x63,                      // "c"
            0x00, 0x01, 0x75,                      // "u"
            0x00, 0x01, 0x70),                     // "p"
      'CONNECT with credentials');
});
run('a password with no username is not sent', () => {
  // The MQTT 3.1.1 spec forbids it, and a broker's answer to it is a bare
  // "not authorized" that sends people looking at their credentials.
  const p = F.encodeConnect({clientId: 'c', password: 'p', keepalive: 60, version: 4});
  eq(p[9], 0x02, 'connect flags');
  eq(p.length, 15, 'no password in the payload');
});
run('the keepalive is clamped into the wire range', () => {
  // 0 means "no keepalive" in MQTT, so it becomes the default rather than being
  // clamped up: the ping timer is half of whatever is announced here, and a client
  // that announced 0 and then pinged anyway is a client relying on the broker's
  // patience.
  eq(F.encodeConnect({clientId: 'c', keepalive: 0, version: 4})[11], 60, 'default');
  eq(F.encodeConnect({clientId: 'c', keepalive: 5, version: 4})[11], 10, 'floor');
  const big = F.encodeConnect({clientId: 'c', keepalive: 999999, version: 4});
  eq([big[10], big[11]], [0xff, 0xff], 'ceiling');
});
run('a non-ASCII client id is length-prefixed in BYTES', () => {
  // The length field counts UTF-8 bytes, not characters. Getting this wrong makes
  // every packet after it unparseable, and only for people with non-ASCII names.
  const p = F.encodeConnect({clientId: 'vän', keepalive: 60, version: 4});
  eq([p[12], p[13]], [0x00, 0x04], 'four bytes for three characters');
});

console.log('\nSUBSCRIBE, PUBACK, PING, DISCONNECT:');
run('SUBSCRIBE sets the reserved bits the spec requires', () => {
  const s = F.encodeSubscribe('a/b', 1, 1, 4);
  eqBytes(s,
      bytes(0x82,                                  // SUBSCRIBE | 0010, not 0x80
            0x08,
            0x00, 0x01,                            // packet id
            0x00, 0x03, 0x61, 0x2f, 0x62,          // "a/b"
            0x01),                                 // qos 1
      'SUBSCRIBE 3.1.1');
});
run('SUBSCRIBE in MQTT 5 carries a property length', () => {
  eqBytes(F.encodeSubscribe('a/b', 1, 1, 5),
      bytes(0x82, 0x09, 0x00, 0x01, 0x00, 0x00, 0x03, 0x61, 0x2f, 0x62, 0x01),
      'SUBSCRIBE 5');
});
run('a wildcard subscription encodes unchanged', () => {
  const topic = 'plxy/drowsyguard/demo-fleet/+/alerts';
  const s = F.encodeSubscribe(topic, 1, 42, 4);
  eq([...s.subarray(6, 6 + topic.length)], str(topic), 'the topic bytes');
});
run('PUBACK is the two bytes both versions accept', () => {
  eqBytes(F.encodePuback(7), bytes(0x40, 0x02, 0x00, 0x07), 'PUBACK');
  eqBytes(F.encodePuback(65535), bytes(0x40, 0x02, 0xff, 0xff), 'PUBACK max id');
});
run('PINGREQ and DISCONNECT', () => {
  eqBytes(F.encodePingreq(), bytes(0xc0, 0x00), 'PINGREQ');
  eqBytes(F.encodeDisconnect(), bytes(0xe0, 0x00), 'DISCONNECT');
});

console.log('\nincoming packets:');
run('CONNACK accepted', () => {
  const out = F.decodePackets(new Uint8Array([0x20, 0x02, 0x00, 0x00]), 4);
  eq(out.consumed, 4, 'consumed');
  eq(out.packets[0], {type: F.T.CONNACK, code: 0, sessionPresent: false}, 'CONNACK');
});
run('CONNACK refused, with the code', () => {
  const out = F.decodePackets(new Uint8Array([0x20, 0x02, 0x00, 0x05]), 4);
  eq(out.packets[0].code, 5, 'not authorised');
});
run('CONNACK with a session already present', () => {
  const out = F.decodePackets(new Uint8Array([0x20, 0x02, 0x01, 0x00]), 4);
  eq(out.packets[0].sessionPresent, true, 'session present');
});
run('SUBACK granted', () => {
  const out = F.decodePackets(new Uint8Array([0x90, 0x03, 0x00, 0x01, 0x01]), 4);
  eq(out.packets[0], {type: F.T.SUBACK, packetId: 1, granted: 1, ok: true}, 'SUBACK');
});
run('SUBACK reports WHICH subscription it answers', () => {
  // The page makes two, alerts and status. Without the packet id their answers are
  // interchangeable, and a granted status topic paints over a refused alert one.
  const out = F.decodePackets(new Uint8Array([0x90, 0x03, 0x12, 0x34, 0x80]), 4);
  eq(out.packets[0].packetId, 0x1234, 'packet id');
  eq(out.packets[0].ok, false, 'refused');
  // MQTT 5 puts a property length between the id and the reason code.
  const v5 = F.decodePackets(new Uint8Array([0x90, 0x04, 0x00, 0x07, 0x00, 0x01]), 5);
  eq([v5.packets[0].packetId, v5.packets[0].ok], [7, true], 'MQTT 5');
  // A SUBACK with an id and no reason code is not a grant.
  const short = F.decodePackets(new Uint8Array([0x90, 0x02, 0x00, 0x01]), 4);
  eq(short.packets[0].ok, false, 'no reason code');
});
run('a broker DISCONNECT carries its reason (MQTT 5)', () => {
  const out = F.decodePackets(new Uint8Array([0xe0, 0x02, 0x8e, 0x00]), 5);
  eq(out.packets[0], {type: F.T.DISCONNECT, code: 0x8e}, 'session taken over');
  eq(F.decodePackets(new Uint8Array([0xe0, 0x00]), 5).packets[0].code, 0, 'normal');
});
run('SUBACK refused - 0x80 in 3.1.1, and anything above it in 5', () => {
  // A broker that refuses a subscription answers here rather than by closing the
  // socket. A client that ignored it would sit there looking connected and receiving
  // nothing, which is the failure this whole page would then be blamed for.
  for (const code of [0x80, 0x87, 0x8f, 0x9f]) {
    const out = F.decodePackets(new Uint8Array([0x90, 0x03, 0x00, 0x01, code]), 4);
    eq(out.packets[0].ok, false, `code 0x${code.toString(16)}`);
  }
});
run('PINGRESP', () => {
  const out = F.decodePackets(new Uint8Array([0xd0, 0x00]), 4);
  eq(out.packets[0].type, F.T.PINGRESP, 'PINGRESP');
});
run('PUBLISH at QoS 1 in MQTT 3.1.1', () => {
  const body = [...str('t').length ? [] : []];
  void body;
  const pkt = new Uint8Array([
    0x32, 0x07,               // PUBLISH, qos 1
    0x00, 0x01, 0x74,         // topic "t"
    0x00, 0x05,               // packet id 5
    0x7b, 0x7d,               // "{}"
  ]);
  const out = F.decodePackets(pkt, 4);
  eq(out.packets[0].topic, 't', 'topic');
  eq(out.packets[0].qos, 1, 'qos');
  eq(out.packets[0].packetId, 5, 'packet id');
  eq(out.packets[0].payload, '{}', 'payload');
});
run('PUBLISH at QoS 0 has no packet id to skip', () => {
  const out = F.decodePackets(new Uint8Array([
    0x30, 0x05, 0x00, 0x01, 0x74, 0x7b, 0x7d]), 4);
  eq(out.packets[0].packetId, 0, 'no packet id');
  eq(out.packets[0].payload, '{}', 'payload');
});
run('PUBLISH in MQTT 5 skips the property block exactly', () => {
  // The failure this catches is silent and total: one byte of drift turns the first
  // byte of the payload into a property and the rest into a document that will not
  // parse, on every message.
  const out = F.decodePackets(new Uint8Array([
    0x30, 0x06, 0x00, 0x01, 0x74,
    0x00,                       // property length 0
    0x7b, 0x7d]), 5);
  eq(out.packets[0].payload, '{}', 'no properties');

  const withProps = F.decodePackets(new Uint8Array([
    0x30, 0x0a, 0x00, 0x01, 0x74,
    0x04,                       // property length 4
    0x01, 0x01, 0x23, 0x00,     // payload-format-indicator + a byte we ignore
    0x7b, 0x7d]), 5);
  eq(withProps.packets[0].payload, '{}', 'with properties');
});
run('retain and dup flags are reported', () => {
  const out = F.decodePackets(new Uint8Array([
    0x3b, 0x05, 0x00, 0x01, 0x74, 0x7b, 0x7d]), 4);
  eq(out.packets[0].retain, true, 'retain');
  eq(out.packets[0].dup, true, 'dup');
  eq(out.packets[0].qos, 1, 'qos');
});
run('a long payload uses a multi-byte remaining length', () => {
  const payload = 'x'.repeat(300);
  const topic = str('t');
  const body = [0x00, 0x01, ...topic, ...str(payload)];
  const pkt = new Uint8Array([0x30, ...F.encodeVarInt(body.length), ...body]);
  const out = F.decodePackets(pkt, 4);
  eq(out.packets[0].payload.length, 300, 'payload length');
  eq(out.consumed, pkt.length, 'consumed');
});

console.log('\nframing:');
run('a packet split across three WebSocket frames', () => {
  const whole = new Uint8Array([0x20, 0x02, 0x00, 0x00, 0xd0, 0x00]);
  for (const cut of [1, 2, 3, 4, 5]) {
    const first = F.decodePackets(whole.subarray(0, cut), 4);
    const rest = whole.subarray(first.consumed);
    const second = F.decodePackets(rest, 4);
    const total = first.packets.length + second.packets.length;
    if (total !== 2) throw new Error(`cut at ${cut}: got ${total} packets`);
  }
});
run('two packets in one frame', () => {
  const out = F.decodePackets(new Uint8Array([
    0x20, 0x02, 0x00, 0x00, 0x90, 0x03, 0x00, 0x01, 0x01]), 4);
  eq(out.packets.length, 2, 'both packets');
  eq(out.consumed, 9, 'consumed everything');
});
run('a trailing partial packet is left in the buffer', () => {
  const out = F.decodePackets(new Uint8Array([
    0x20, 0x02, 0x00, 0x00, 0x30, 0x20, 0x00]), 4);
  eq(out.packets.length, 1, 'one whole packet');
  eq(out.consumed, 4, 'the partial one is not consumed');
});
run('a truncated string inside a complete packet throws', () => {
  // The offsets are lost at that point, so continuing would present noise as data.
  let threw = false;
  try {
    F.decodePackets(new Uint8Array([0x30, 0x02, 0x00, 0x09]), 4);
  } catch (e) { threw = true; }
  truthy(threw, 'a lying string length was accepted');
});
run('invalid UTF-8 in a topic becomes U+FFFD rather than throwing', () => {
  const out = F.decodePackets(new Uint8Array([
    0x30, 0x04, 0x00, 0x02, 0xff, 0xfe]), 4);
  truthy(out.packets[0].topic.length > 0, 'the topic was dropped entirely');
});

// ========================================================================== //
// sanitising - the default broker is shared with the entire internet
// ========================================================================== //
console.log('\nclean():');
run('control characters, C1 codes and bidi overrides are removed', () => {
  eq(F.clean('Driver A', 48), 'Driver A', 'plain');
  eq(F.clean('Driver A', 48), 'DriverA', 'NUL');
  eq(F.clean('line1\nline2', 48), 'line1line2', 'newline');
  eq(F.clean('tab\there', 48), 'tabhere', 'tab');
  eq(F.clean('ab', 48), 'ab', 'C1');
  // The one worth naming: U+202E reverses the rendering of everything after it, so a
  // remark containing one rewrites the rest of the card.
  eq(F.clean('Driver‮A', 48), 'DriverA', 'right-to-left override');
  eq(F.clean('a⁦b⁩c', 48), 'abc', 'bidi isolates');
  eq(F.clean('a​b', 48), 'ab', 'zero-width space');
  eq(F.clean('  padded  ', 48), 'padded', 'trimmed');
  eq(F.clean(undefined, 48), '', 'undefined');
  eq(F.clean(null, 48), '', 'null');
  eq(F.clean(42, 48), '', 'a number is not a string');
  eq(F.clean({}, 48), '', 'an object is not a string');
});
run('length is capped', () => {
  eq(F.clean('x'.repeat(500), 10).length, 10, 'capped');
});
run('markup survives as text, because it is only ever rendered as text', () => {
  // It is NOT stripped, and that is deliberate: stripping is a blocklist and
  // textContent is a structural guarantee. What matters is that it stays a string.
  eq(F.clean('<script>alert(1)</script>', 48), '<script>alert(1)</script>', 'kept');
  eq(F.clean('"><img src=x onerror=alert(1)>', 48), '"><img src=x onerror=alert(1)>',
     'kept');
});

console.log('\nnum():');
run('numbers are coerced and clamped', () => {
  eq(F.num(0.5, 0, 1, 0), 0.5, 'in range');
  eq(F.num('0.5', 0, 1, 0), 0.5, 'a numeric string');
  eq(F.num(1e308, 0, 1, 0), 1, 'clamped high');
  eq(F.num(-5, 0, 1, 0), 0, 'clamped low');
  eq(F.num(NaN, 0, 1, -1), -1, 'NaN falls back');
  // Non-finite falls back rather than clamping, matching the firmware's own
  // json_num(): an infinity in a risk field is not a confident reading to clamp, it
  // is arithmetic that produced nothing. (JSON cannot carry one anyway - this
  // matters for the direct callers.)
  eq(F.num(Infinity, 0, 1, -1), -1, 'infinity falls back');
  eq(F.num(-Infinity, 0, 1, -1), -1, 'negative infinity falls back');
  eq(F.num('not a number', 0, 1, -1), -1, 'garbage falls back');
  eq(F.num(null, 0, 1, -1), -1, 'null falls back');
  eq(F.num([], 0, 1, -1), -1, 'an array falls back');
});

console.log('\nparseAlert():');
const ALERT = {
  schema: 'drowsyguard.alert.v1',
  event_id: 'drowsyguard-c5e019-9f1c2ab3-000042',
  seq: 42,
  device_id: 'drowsyguard-c5e019',
  fleet_id: 'demo-fleet',
  remark: 'Driver A',
  alert: 'microsleep',
  severity: 'critical',
  risk: 0.712,
  perclos: 0.421,
  alert_count: 12,
  uptime_ms: 3723456,
  ts: '2026-09-01T11:15:03Z',
  ts_source: 'sntp',
};
const TOPIC = 'plxy/drowsyguard/demo-fleet/drowsyguard-c5e019/alerts';
const parse = (over) => F.parseAlert(TOPIC, JSON.stringify({...ALERT, ...over}));

run('the firmware payload parses to every field', () => {
  const ev = parse();
  eq(ev.deviceId, 'drowsyguard-c5e019', 'device id');
  eq(ev.remark, 'Driver A', 'remark');
  eq(ev.alert, 'microsleep', 'alert');
  eq(ev.severity, 'critical', 'severity');
  eq(ev.risk, 0.712, 'risk');
  eq(ev.perclos, 0.421, 'perclos');
  eq(ev.alertCount, 12, 'alert count');
  eq(ev.uptimeMs, 3723456, 'uptime');
  eq(ev.ts, '2026-09-01T11:15:03Z', 'timestamp');
  eq(ev.eventId, ALERT.event_id, 'event id');
  truthy(ev.seenAt > 0, 'seenAt was not set');
});
run('a device with no clock reports uptime instead of a timestamp', () => {
  const ev = parse({ts: '', ts_source: 'uptime'});
  eq(ev.ts, '', 'empty timestamp');
  eq(ev.tsSource, 'uptime', 'source');
});
run('a payload with no device_id falls back to the topic', () => {
  // What a hand-crafted `mosquitto_pub` test message usually is.
  const ev = F.parseAlert(TOPIC, JSON.stringify({alert: 'drowsy', risk: 0.6}));
  eq(ev.deviceId, 'drowsyguard-c5e019', 'from the topic');
});
run('an unknown alert type passes through as text', () => {
  eq(parse({alert: 'something-new'}).alert, 'something-new', 'kept');
});
run('an unknown severity becomes info rather than being trusted', () => {
  eq(parse({severity: 'apocalyptic'}).severity, 'info', 'coerced');
  eq(parse({severity: 42}).severity, 'info', 'not even a string');
});

console.log('\nparseAlert() rejects:');
const rejects = [
  ['not JSON at all', 'hello'],
  ['empty', ''],
  ['a bare number', '42'],
  ['a bare string', '"hello"'],
  ['null', 'null'],
  ['an array', '[{"device_id":"a"}]'],
  ['a foreign schema', JSON.stringify({schema: 'someone.else.v1', device_id: 'a'})],
  ['a future major schema', JSON.stringify({schema: 'drowsyguardX.alert.v1',
                                            device_id: 'a'})],
  ['no device id and a topic with no device level',
   null],
];
for (const [label, text] of rejects) {
  run(label, () => {
    const got = text === null
        ? F.parseAlert('alerts', JSON.stringify({alert: 'drowsy'}))
        : F.parseAlert(TOPIC, text);
    truthy(got === null, 'it was accepted');
  });
}
run('a v2 schema is accepted - the prefix is what is checked', () => {
  // Deliberate: a minor schema bump should keep rendering the fields it still has,
  // rather than blanking a fleet because one field was added.
  truthy(F.parseAlert(TOPIC, JSON.stringify({...ALERT, schema: 'drowsyguard.alert.v2'}))
      !== null, 'v2 was rejected');
});

console.log('\nhostile payloads:');
run('a remark full of markup arrives as text and renders as text', () => {
  const nasty = '<img src=x onerror="alert(1)">';
  const ev = parse({remark: nasty});
  eq(ev.remark, nasty, 'preserved as a string');
  F.state.devices.clear();
  F.state.events.length = 0;
  F.state.seenEventIds.clear();
  F.ingestAlert(ev);
  F.render();
  const text = flatten(store.get('fleet-devices'));
  truthy(text.includes(nasty), 'the remark did not reach the card');
  // The structural guarantee, not a filter: every node was made with createElement
  // and filled with textContent, so there is no parse step for markup to survive.
  // A property ACCESS, not the word: the file's own comments say "there is no
  // innerHTML in this file", and a check that matched those would be a check nobody
  // could keep green.
  truthy(!/\.\s*innerHTML\s*=/.test(JS), 'fleet.js assigns innerHTML');
  truthy(!/\.\s*outerHTML\s*=/.test(JS), 'fleet.js assigns outerHTML');
  truthy(!/insertAdjacentHTML\s*\(/.test(JS), 'fleet.js calls insertAdjacentHTML');
  truthy(!/document\.write/.test(JS), 'fleet.js calls document.write');
});
run('a risk of 1e308 becomes 1 and a NaN becomes 0', () => {
  eq(parse({risk: 1e308}).risk, 1, 'clamped');
  eq(F.parseAlert(TOPIC, '{"device_id":"a","risk":"nope"}').risk, 0, 'coerced');
});
run('a kilometre-long device id is capped', () => {
  eq(parse({device_id: 'd'.repeat(5000)}).deviceId.length, 32, 'capped');
});
run('a deeply nested payload does not crash the parser', () => {
  let deep = '1';
  for (let i = 0; i < 200; i++) deep = `[${deep}]`;
  truthy(F.parseAlert(TOPIC, deep) === null, 'it was accepted');
});
run('a payload whose fields are objects', () => {
  const got = F.parseAlert(TOPIC, JSON.stringify({
    device_id: {}, remark: [], risk: {}, alert: null, severity: {}}));
  // device_id is unusable, so the topic supplies it; everything else degrades.
  eq(got.deviceId, 'drowsyguard-c5e019', 'device id from the topic');
  eq(got.remark, '', 'remark');
  eq(got.risk, 0, 'risk');
});

console.log('\nparseStatus():');
run('the online document', () => {
  const st = F.parseStatus('plxy/drowsyguard/demo-fleet/dev-1/status', JSON.stringify({
    schema: 'drowsyguard.status.v1', device_id: 'dev-1', fleet_id: 'demo-fleet',
    remark: 'Driver A', online: true, reason: 'connected', uptime_ms: 100,
    alert_count: 3}));
  eq(st.online, true, 'online');
  eq(st.reason, 'connected', 'reason');
});
run('the will document', () => {
  const st = F.parseStatus('plxy/drowsyguard/demo-fleet/dev-1/status', JSON.stringify({
    schema: 'drowsyguard.status.v1', device_id: 'dev-1', online: false,
    reason: 'last-will', uptime_ms: 0, alert_count: 0}));
  eq(st.online, false, 'offline');
  eq(st.reason, 'last-will', 'reason');
});
run('online is only true when it is literally true', () => {
  // A truthy string would otherwise mark a vanished device as present, which is the
  // exact confusion the Last Will exists to remove.
  for (const v of ['true', 1, 'yes', {}]) {
    const st = F.parseStatus('a/b/status', JSON.stringify({device_id: 'd', online: v}));
    eq(st.online, false, `online: ${JSON.stringify(v)}`);
  }
});
run('a foreign status schema is rejected', () => {
  truthy(F.parseStatus('a/b/status',
      JSON.stringify({schema: 'other.status.v1', device_id: 'd'})) === null,
      'accepted');
});

// ========================================================================== //
// state, de-duplication, filters, rendering
// ========================================================================== //
const reset = () => {
  F.state.devices.clear();
  F.state.events.length = 0;
  F.state.seenEventIds.clear();
  F.state.seenOrder.length = 0;
  F.state.counters.received = 0;
  F.state.counters.rejected = 0;
  F.state.counters.critical = 0;
  F.state.counters.duplicates = 0;
  F.state.filterText = '';
  F.state.filterSeverity = 'all';
};

console.log('\nde-duplication:');
run('the same event_id is counted once', () => {
  reset();
  const ev = parse();
  truthy(F.ingestAlert(ev) === true, 'the first was rejected');
  truthy(F.ingestAlert(ev) === false, 'the duplicate was accepted');
  truthy(F.ingestAlert({...ev}) === false, 'a copy was accepted');
  eq(F.state.counters.received, 1, 'received');
  eq(F.state.counters.duplicates, 2, 'duplicates');
  eq(F.state.events.length, 1, 'timeline entries');
});
run('an event with no id is never treated as a duplicate', () => {
  // Two different alerts published without ids are two alerts, and collapsing them
  // would hide one.
  reset();
  const a = parse({event_id: ''});
  truthy(F.ingestAlert(a), 'first');
  truthy(F.ingestAlert({...a, alert: 'drowsy'}), 'second');
  eq(F.state.counters.received, 2, 'received');
});
run('the dedup set is bounded', () => {
  reset();
  for (let i = 0; i < 700; i++) F.ingestAlert(parse({event_id: 'e-' + i}));
  truthy(F.state.seenEventIds.size <= 500, `set grew to ${F.state.seenEventIds.size}`);
  // The oldest id has been forgotten, so it counts as new again - which is the cost
  // of the bound and is stated rather than hidden.
  truthy(F.ingestAlert(parse({event_id: 'e-0'})), 'the oldest id was still remembered');
});
run('the timeline is capped', () => {
  reset();
  for (let i = 0; i < 400; i++) F.ingestAlert(parse({event_id: 'x-' + i}));
  truthy(F.state.events.length <= 200, `timeline grew to ${F.state.events.length}`);
  eq(F.state.events[0].eventId, 'x-399', 'newest first');
});

console.log('\ndevice state:');
run('a fleet of devices, worst first', () => {
  reset();
  F.ingestAlert(parse({event_id: 'a1', device_id: 'van-1', remark: 'Driver A',
                       risk: 0.31, severity: 'medium', alert: 'yawning'}));
  F.ingestAlert(parse({event_id: 'b1', device_id: 'van-2', remark: 'Driver B',
                       risk: 0.88, severity: 'critical', alert: 'microsleep'}));
  F.ingestAlert(parse({event_id: 'c1', device_id: 'van-3', remark: 'Driver C',
                       risk: 0.61, severity: 'high', alert: 'drowsy'}));
  F.render();
  eq(F.state.devices.size, 3, 'devices');
  const grid = store.get('fleet-devices');
  eq(grid.children.length, 3, 'cards');
  const first = flatten(grid.children[0]);
  truthy(first.includes('Driver B'), `the worst driver is not first: ${first}`);
  eq(store.get('fleet-count-devices').textContent, '3', 'device counter');
  eq(store.get('fleet-count-critical').textContent, '1', 'critical counter');
});
run('a status message marks a device offline without inventing an alert', () => {
  reset();
  F.ingestStatus(F.parseStatus('plxy/drowsyguard/demo-fleet/van-9/status',
      JSON.stringify({schema: 'drowsyguard.status.v1', device_id: 'van-9',
                      remark: 'Driver Z', online: false, reason: 'last-will'})));
  F.render();
  eq(F.state.devices.size, 1, 'the device appeared');
  eq(F.state.counters.received, 0, 'no alert was counted');
  truthy(flatten(store.get('fleet-devices')).includes('Driver Z'), 'not rendered');
});
run('the device count and this page count are both shown', () => {
  reset();
  F.ingestAlert(parse({event_id: 'p1', alert_count: 57}));
  F.render();
  const text = flatten(store.get('fleet-devices'));
  truthy(text.includes('1 here / 57 on device'), `counts not rendered: ${text}`);
});

console.log('\nfilters:');
run('search matches the remark, the device id and the alert', () => {
  reset();
  F.ingestAlert(parse({event_id: 'f1', device_id: 'van-1', remark: 'Alice',
                       alert: 'drowsy', severity: 'high'}));
  F.ingestAlert(parse({event_id: 'f2', device_id: 'lorry-7', remark: 'Bob',
                       alert: 'microsleep', severity: 'critical'}));
  const shown = () => { F.render(); return store.get('fleet-devices').children.length; };
  F.state.filterText = '';
  eq(shown(), 2, 'no filter');
  F.state.filterText = 'alice';
  eq(shown(), 1, 'by remark, case-insensitively');
  F.state.filterText = 'lorry';
  eq(shown(), 1, 'by device id');
  F.state.filterText = 'microsleep';
  eq(shown(), 1, 'by alert');
  F.state.filterText = 'nobody';
  eq(shown(), 0, 'no match');
  truthy(store.get('fleet-devices-empty').hidden === false, 'the empty note is hidden');
  F.state.filterText = '';
});
run('the severity filter applies to cards and to the timeline', () => {
  reset();
  F.ingestAlert(parse({event_id: 'g1', device_id: 'v1', severity: 'critical'}));
  F.ingestAlert(parse({event_id: 'g2', device_id: 'v2', severity: 'medium'}));
  F.state.filterSeverity = 'critical';
  F.render();
  eq(store.get('fleet-devices').children.length, 1, 'cards');
  eq(store.get('fleet-timeline').children.length, 1, 'timeline');
  F.state.filterSeverity = 'all';
  F.render();
  eq(store.get('fleet-devices').children.length, 2, 'cards, unfiltered');
});

console.log('\nrendering edges:');
run('an empty fleet renders the empty note', () => {
  reset();
  F.render();
  eq(store.get('fleet-devices').children.length, 0, 'no cards');
  eq(store.get('fleet-devices-empty').hidden, false, 'note shown');
  eq(store.get('fleet-timeline-empty').hidden, false, 'timeline note shown');
});
run('twenty devices and two hundred alerts', () => {
  reset();
  for (let i = 0; i < 200; i++) {
    F.ingestAlert(parse({
      event_id: 'load-' + i,
      device_id: 'van-' + (i % 20),
      remark: 'Driver ' + (i % 20),
      risk: (i % 100) / 100,
      severity: ['critical', 'high', 'medium', 'info'][i % 4],
      alert: ['drowsy', 'microsleep', 'yawning', 'sneeze'][i % 4],
    }));
  }
  F.render();
  eq(F.state.devices.size, 20, 'devices');
  eq(store.get('fleet-devices').children.length, 20, 'cards');
  truthy(store.get('fleet-timeline').children.length <= 60, 'the timeline is capped');
});
run('risk banding', () => {
  eq(F.riskBand(0.1, 'info'), 'ok', 'low');
  eq(F.riskBand(0.6, 'high'), 'warn', 'middling');
  eq(F.riskBand(0.9, 'critical'), 'bad', 'high');
  // Severity escalates the band even when the score is low: a microsleep is critical
  // whatever the fused score says, and the card has to look like it.
  eq(F.riskBand(0.1, 'critical'), 'bad', 'critical at a low score');
});
run('relative times', () => {
  eq(F.ago(0), 'never', 'never');
  eq(F.ago(Date.now()), 'just now', 'now');
  eq(F.ago(Date.now() - 65000), '1m ago', 'a minute');
  eq(F.ago(Date.now() - 3700000), '1h ago', 'an hour');
  eq(F.ago(Date.now() - 90000000), '1d ago', 'a day');
});
run('uptime formatting', () => {
  eq(F.uptime(0), '—', 'zero');
  eq(F.uptime(3723456), '01:02:03', 'an hour and change');
  eq(F.uptime(1000), '00:00:01', 'a second');
});

console.log('\nsettings:');
run('the URL is built from the fields', () => {
  eq(F.wsUrl({secure: true, host: 'broker.emqx.io', port: 8084, path: '/mqtt'}),
     'wss://broker.emqx.io:8084/mqtt', 'wss');
  eq(F.wsUrl({secure: false, host: 'localhost', port: 8083, path: '/mqtt'}),
     'ws://localhost:8083/mqtt', 'ws');
  eq(F.wsUrl({secure: true, host: 'h', port: 1, path: 'mqtt'}),
     'wss://h:1/mqtt', 'a missing leading slash is added');
});
run('nothing writes a password to storage', () => {
  stored.clear();
  store.get('fleet-password').value = 'super-secret-value';
  store.get('fleet-username').value = 'fleet-reader';
  const s = F.settings();
  eq(s.password, 'super-secret-value', 'read from the field');
  F.saveSettings(s);
  const blob = [...stored.values()].join('|');
  truthy(!blob.includes('super-secret-value'),
      `the password reached localStorage: ${blob}`);
  truthy(blob.includes('fleet-reader'), 'the username was not persisted');
  // And a reload does not put one back.
  F.loadSettings();
  eq(store.get('fleet-password').value, '', 'the field was repopulated');
});
run('corrupt stored settings fall back to the defaults', () => {
  stored.set('drowsyguard.fleet.v1', 'not json at all');
  F.loadSettings();
  eq(store.get('fleet-host').value, 'broker.emqx.io', 'host');
  stored.set('drowsyguard.fleet.v1', '[1,2,3]');
  F.loadSettings();
  eq(store.get('fleet-host').value, 'broker.emqx.io', 'host from an array');
  stored.set('drowsyguard.fleet.v1', JSON.stringify({host: 'a b', port: 1e9}));
  F.loadSettings();
  eq(store.get('fleet-host').value, 'ab', 'host sanitised');
  eq(store.get('fleet-port').value, '65535', 'port clamped');
  stored.clear();
  F.loadSettings();
});
run('the mixed-content warning follows the scheme', () => {
  store.get('fleet-secure').value = 'ws';
  F.refreshDerived();
  eq(store.get('fleet-mixed-note').hidden, false, 'shown for ws on an https page');
  store.get('fleet-secure').value = 'wss';
  F.refreshDerived();
  eq(store.get('fleet-mixed-note').hidden, true, 'hidden for wss');
});
run('the public-broker warning follows the host', () => {
  store.get('fleet-host').value = 'broker.emqx.io';
  F.refreshDerived();
  eq(store.get('fleet-demo-note').hidden, false, 'shown');
  store.get('fleet-host').value = 'mqtt.example.internal';
  F.refreshDerived();
  eq(store.get('fleet-demo-note').hidden, true, 'hidden for a private broker');
  store.get('fleet-host').value = 'broker.emqx.io';
});

console.log('\nmessage routing:');
run('an alert topic and a status topic go different ways', () => {
  reset();
  F.handleMessage({topic: TOPIC, payload: JSON.stringify(ALERT), qos: 1, packetId: 1});
  eq(F.state.counters.received, 1, 'the alert counted');
  F.handleMessage({
    topic: 'plxy/drowsyguard/demo-fleet/drowsyguard-c5e019/status',
    payload: JSON.stringify({schema: 'drowsyguard.status.v1',
                             device_id: 'drowsyguard-c5e019', online: false,
                             reason: 'last-will'}),
    qos: 1, packetId: 2});
  eq(F.state.counters.received, 1, 'the status did not count as an alert');
  eq(F.state.devices.get('drowsyguard-c5e019').online, false, 'marked offline');
});
run('a rejected message is counted rather than hidden', () => {
  reset();
  F.handleMessage({topic: TOPIC, payload: 'not json', qos: 0, packetId: 0});
  F.handleMessage({topic: TOPIC, payload: '{"schema":"other.v1"}', qos: 0, packetId: 0});
  eq(F.state.counters.rejected, 2, 'rejected');
  eq(store.get('fleet-count-rejected').textContent, '2', 'shown on the page');
});

// ========================================================================== //
// the broker address - what people paste, and what a browser can do with it
// ========================================================================== //
// Every address below is a documentation one: example.com, and 203.0.113.0/24 and
// 2001:db8::/32, which are reserved for exactly this. Nothing here is a real broker.
const field = (id) => store.get(id);
const P = F.parseBrokerUrl;

console.log('\nbroker address:');
run('the address the device uses is understood, and marked as TCP', () => {
  const u = P('mqtt://broker.example.com:1883');
  eq([u.ok, u.transport, u.secure, u.host, u.port],
     [true, 'tcp', false, 'broker.example.com', 1883], 'mqtt');
  const t = P('mqtts://broker.example.com');
  eq([t.transport, t.secure, t.port], ['tcp', true, 0], 'mqtts with no port');
  eq(P('tcp://h.example:1883').transport, 'tcp', 'the Paho spelling');
  eq(P('ssl://h.example:8883').secure, true, 'the Paho TLS spelling');
  eq(P('MQTT://H.example:1883').scheme, 'mqtt', 'schemes are case-insensitive');
});
run('a WebSocket address keeps its path', () => {
  const u = P('wss://broker.example.com:8084/mqtt');
  eq([u.transport, u.secure, u.host, u.port, u.path],
     ['ws', true, 'broker.example.com', 8084, '/mqtt'], 'wss');
  eq(P('ws://localhost:9001').path, '', 'no path means leave the field alone');
  eq(P('ws://localhost:9001').secure, false, 'ws is plaintext');
});
run('an address with no scheme leaves the scheme undecided', () => {
  const u = P('broker.example.com:8084/mqtt');
  eq([u.ok, u.secure, u.host, u.port, u.path],
     [true, null, 'broker.example.com', 8084, '/mqtt'], 'bare host');
  eq(P('broker.example.com').port, 0, 'no port');
});
run('credentials are split off and never shown back', () => {
  const u = P('mqtt://fleet-reader:s3cret@broker.example.com:1883');
  eq([u.username, u.password, u.host, u.port],
     ['fleet-reader', 's3cret', 'broker.example.com', 1883], 'user and password');
  eq(u.display, 'mqtt://broker.example.com:1883', 'what goes back in the box');
  truthy(!u.display.includes('s3cret') && !u.display.includes('fleet-reader'),
      'the credentials are in the display form');
  eq(P('mqtt://fleet-reader@h.example').password, '', 'a username alone');
});
run('a password containing "@", ":", "/" and "#" survives', () => {
  // The case a URL parser gets wrong, and the common one: nobody percent-encodes a
  // password before pasting it. Split at the first "@" and the rest of the password
  // becomes the host; the failure is then "connection failed", about the wrong thing.
  const u = P('mqtt://fleet:p@ss:w/rd#1@203.0.113.10:1884');
  eq([u.username, u.password, u.host, u.port],
     ['fleet', 'p@ss:w/rd#1', '203.0.113.10', 1884], 'split at the last @');
  eq(u.display, 'mqtt://203.0.113.10:1884', 'display');
});
run('percent-encoding is decoded when it is one', () => {
  eq(P('mqtt://fleet:p%40ss@h.example').password, 'p@ss', 'an encoded @');
  eq(P('mqtt://a%2Fb:x@h.example').username, 'a/b', 'in the username too');
  // A stray "%" is not an escape, and decodeURIComponent throws on it.
  eq(P('mqtt://fleet:100%@h.example').password, '100%', 'a literal percent sign');
});
run('a bracketed IPv6 literal keeps its colons', () => {
  const u = P('wss://[2001:db8::1]:8084/mqtt');
  eq([u.host, u.port, u.path], ['[2001:db8::1]', 8084, '/mqtt'], 'with a port');
  eq(P('ws://[::1]').host, '[::1]', 'without one');
});
run('a query string is dropped, because that is where a token lives', () => {
  const u = P('wss://h.example/mqtt?token=abcdef');
  eq(u.path, '/mqtt', 'path only');
  truthy(!u.display.includes('abcdef'), 'the token is in the display form');
});
run('whitespace from a careless paste is trimmed', () => {
  eq(P('  mqtt://h.example:1883\r\n').host, 'h.example', 'trimmed');
});
for (const [label, text, expect] of [
  ['nothing at all', '', 'first'],
  ['not a string', null, 'first'],
  ['a web address', 'https://example.com/', 'not a broker address'],
  ['no host', 'mqtt://:1883', 'no host name'],
  ['a host with a space in it', 'hello world', 'no host name'],
  ['a port past 65535', 'mqtt://h.example:99999', 'not a port number'],
  ['a port that is not a number', 'mqtt://h.example:abc', 'not a port number'],
  ['port zero', 'mqtt://h.example:0', 'not a port number'],
  ['an unclosed IPv6 literal', 'wss://[2001:db8::1', 'not closed'],
]) {
  run(`refused: ${label}`, () => {
    const u = P(text);
    eq(u.ok, false, 'accepted');
    truthy(u.error.includes(expect), `error was: ${u.error}`);
  });
}
run('host classes that change a message', () => {
  eq(F.isIpHost('203.0.113.10'), true, 'IPv4');
  eq(F.isIpHost('[2001:db8::1]'), true, 'IPv6');
  eq(F.isIpHost('broker.example.com'), false, 'a name');
  eq(F.isIpHost('10.example.com'), false, 'a name that starts with digits');
  eq(F.isLoopbackHost('localhost'), true, 'localhost');
  eq(F.isLoopbackHost('127.0.0.1'), true, '127/8');
  eq(F.isLoopbackHost('[::1]'), true, '::1');
  eq(F.isLoopbackHost('203.0.113.10'), false, 'a routable address');
});

console.log('\nfilling the form in:');
const blankForm = () => {
  stored.clear();
  F.loadSettings();
};
run('a WSS address fills every field it names', () => {
  blankForm();
  F.applyBrokerUrl('wss://broker.example.com:9443/ws');
  eq([field('fleet-host').value, field('fleet-secure').value,
      field('fleet-port').value, field('fleet-path').value],
     ['broker.example.com', 'wss', '9443', '/ws'], 'fields');
  eq(field('fleet-url').value, 'wss://broker.example.com:9443/ws', 'the URL box');
  eq(field('fleet-tcp-note').hidden, true, 'no TCP warning for a WebSocket address');
});
run('the URL box is filled through .value, which is what an input draws', () => {
  // It was assigned to textContent, which on an <input> draws nothing: the box was
  // empty in every real browser while this stub, which cannot tell, said otherwise.
  blankForm();
  eq(field('fleet-url').value, 'wss://broker.emqx.io:8084/mqtt', 'value');
});
run('no port in a WebSocket address means the scheme default', () => {
  blankForm();
  F.applyBrokerUrl('wss://broker.example.com/mqtt');
  eq(field('fleet-port').value, '443', 'wss');
  F.applyBrokerUrl('ws://broker.example.com/mqtt');
  eq(field('fleet-port').value, '80', 'ws');
});
run('mqtt:// on a conventional port moves to the WebSocket port beside it', () => {
  blankForm();
  F.applyBrokerUrl('mqtt://broker.example.com:1883');
  eq([field('fleet-secure').value, field('fleet-port').value], ['ws', '8083'], '1883');
  truthy(field('fleet-url-note').textContent.includes('raw TCP listener'),
      'it did not say what mqtt:// is');
  eq(field('fleet-tcp-note').hidden, true, 'the port was moved, so no warning');
  F.applyBrokerUrl('mqtts://broker.example.com');
  eq([field('fleet-secure').value, field('fleet-port').value], ['wss', '8084'],
     'mqtts with no port');
});
run('mqtt:// on any other port is carried over and marked as the wrong one', () => {
  // The honest case. A forwarded or remapped port says nothing about where the
  // WebSocket listener is, so there is nothing to move it to - only something to say.
  blankForm();
  F.applyBrokerUrl('mqtt://fleet:pw-123@203.0.113.10:1884');
  eq([field('fleet-host').value, field('fleet-secure').value, field('fleet-port').value],
     ['203.0.113.10', 'ws', '1884'], 'fields');
  eq(field('fleet-tcp-note').hidden, false, 'the TCP warning');
  truthy(field('fleet-tcp-note').textContent.includes('Port 1884'), 'names the port');
  eq(F.settings().tcpPort, 1884, 'remembered');
  // And it follows the Port field rather than sticking.
  field('fleet-port').value = '8083';
  F.refreshDerived();
  eq(field('fleet-tcp-note').hidden, true, 'gone once the port is changed');
  field('fleet-port').value = '1884';
  F.refreshDerived();
  eq(field('fleet-tcp-note').hidden, false, 'back if it is changed back');
});
run('credentials go to their fields and out of the address box', () => {
  blankForm();
  F.applyBrokerUrl('mqtt://fleet-reader:pw@with@signs@203.0.113.10:1884');
  eq(field('fleet-username').value, 'fleet-reader', 'username');
  eq(field('fleet-password').value, 'pw@with@signs', 'password');
  eq(field('fleet-broker-url').value, 'mqtt://203.0.113.10:1884', 'the address box');
  truthy(!field('fleet-url').value.includes('pw@with'), 'the password is in the URL');
  truthy(!field('fleet-url-note').textContent.includes('pw@with'),
      'the password is in the note');
});
run('a pasted password still never reaches storage', () => {
  blankForm();
  F.applyBrokerUrl('mqtt://fleet-reader:only-in-memory@203.0.113.10:1884');
  F.saveSettings(F.settings());
  const blob = [...stored.values()].join('|');
  truthy(!blob.includes('only-in-memory'), `the password reached localStorage: ${blob}`);
  // The mark that the port is a TCP one is remembered - it is not a secret, and
  // without it a reload forgets why the connection cannot work.
  F.loadSettings();
  eq(field('fleet-tcp-note').hidden, false, 'the TCP warning survives a reload');
  eq(field('fleet-password').value, '', 'the password did not');
  eq(field('fleet-broker-url').value, '', 'nor the address box');
});
run('a bad address changes nothing and says why', () => {
  blankForm();
  field('fleet-host').value = 'keep.example.com';
  const u = F.applyBrokerUrl('https://example.com/');
  eq(u.ok, false, 'accepted');
  eq(field('fleet-host').value, 'keep.example.com', 'the host was overwritten');
  truthy(field('fleet-url-note').textContent.includes('not a broker address'),
      field('fleet-url-note').textContent);
});
run('a whole pasted address is taken from the clipboard, not from the box', () => {
  // So a password inside it is never drawn in a text field at all.
  blankForm();
  let prevented = false;
  field('fleet-broker-url').fire('paste', {
    clipboardData: {getData: () => 'mqtt://fleet:clipboard-pw@203.0.113.10:1884'},
    preventDefault() { prevented = true; },
  });
  eq(prevented, true, 'the default paste went ahead');
  eq(field('fleet-password').value, 'clipboard-pw', 'password');
  truthy(!field('fleet-broker-url').value.includes('clipboard-pw'), 'it is in the box');
  // A fragment is not an address, and is left to paste normally.
  prevented = false;
  field('fleet-broker-url').fire('paste', {
    clipboardData: {getData: () => 'broker.example.com'},
    preventDefault() { prevented = true; },
  });
  eq(prevented, false, 'a bare host name was intercepted');
});
run('the certificate warning is for WSS to a bare IP address only', () => {
  blankForm();
  F.applyBrokerUrl('wss://203.0.113.10:8084/mqtt');
  eq(field('fleet-ip-note').hidden, false, 'wss to an address');
  F.applyBrokerUrl('wss://broker.example.com:8084/mqtt');
  eq(field('fleet-ip-note').hidden, true, 'wss to a name');
  F.applyBrokerUrl('ws://203.0.113.10:8083/mqtt');
  eq(field('fleet-ip-note').hidden, true, 'ws has no certificate to mismatch');
});
run('loopback is not mixed content', () => {
  // Browsers treat it as trustworthy, so an HTTPS page may open ws:// to it.
  blankForm();
  F.applyBrokerUrl('ws://localhost:8083/mqtt');
  eq(field('fleet-mixed-note').hidden, true, 'ws to localhost');
  F.applyBrokerUrl('ws://203.0.113.10:8083/mqtt');
  eq(field('fleet-mixed-note').hidden, false, 'ws to anything else');
});
run('Load EMQX demo clears the TCP mark with everything else', () => {
  blankForm();
  F.applyBrokerUrl('mqtt://203.0.113.10:1884');
  field('fleet-demo-preset').fire('click');
  eq(F.settings().tcpPort, 0, 'the mark');
  eq(field('fleet-tcp-note').hidden, true, 'the warning');
  eq(field('fleet-host').value, 'broker.emqx.io', 'the host');
});

// ========================================================================== //
// saying why - the browser reports every failure as the same bare event
// ========================================================================== //
console.log('\nwhy it failed:');
const HTTPS_PAGE = globalThis.location;
const HTTP_PAGE = {protocol: 'http:', hostname: '127.0.0.1'};
const cfg = (over) => ({host: 'broker.example.com', port: 8084, tcpPort: 0,
                        secure: true, path: '/mqtt', ...over});
run('never opened: the generic case names the listener, not just "failed"', () => {
  const msg = F.explainFailure('socket', cfg());
  truthy(msg.includes('never opened') && msg.includes('WebSocket listener'), msg);
  truthy(!msg.includes('certificate'), 'the IP caveat leaked into a named host');
});
run('never opened, on a port pasted from mqtt://, is named as exactly that', () => {
  globalThis.location = HTTP_PAGE;
  const msg = F.explainFailure('socket', cfg({secure: false, port: 1884, tcpPort: 1884}));
  globalThis.location = HTTPS_PAGE;
  truthy(msg.includes('port 1884') && msg.includes('raw TCP listener'), msg);
});
run('never opened, WSS to a bare IP, mentions the certificate', () => {
  const msg = F.explainFailure('socket', cfg({host: '203.0.113.10'}));
  truthy(msg.includes('certificate'), msg);
});
run('never opened, ws:// from an HTTPS page, is the browser blocking it', () => {
  // Checked before the TCP-port case: nothing was sent at all, so there is nothing
  // yet to say about the port.
  const msg = F.explainFailure('socket', cfg({secure: false, port: 1884, tcpPort: 1884}));
  truthy(msg.includes('blocked'), msg);
  truthy(msg.includes('docs-preview'), 'it does not say how to get an http:// page');
});
run('each later stage reads differently, because it is a different event', () => {
  const seen = new Set();
  for (const stage of ['socket', 'handshake', 'timeout', 'lost', 'silent', 'garbled']) {
    const msg = F.explainFailure(stage, cfg(), {lived: 60000});
    truthy(msg.length > 20, `${stage} has no message`);
    seen.add(msg);
  }
  eq(seen.size, 6, 'distinct messages');
  truthy(F.explainFailure('handshake', cfg()).includes('protocol version'), 'handshake');
  truthy(F.explainFailure('timeout', cfg()).includes('not an MQTT broker'), 'timeout');
});
run('a session that ended at once points at two clients being one', () => {
  const quick = F.explainFailure('lost', cfg(), {lived: 900});
  truthy(quick.includes('the same client'), quick);
  truthy(quick.includes('closed it 1 s later'), quick);
  truthy(quick.includes('this page stops'), 'it does not say that it will give up');
  const late = F.explainFailure('lost', cfg(), {lived: 3600000});
  truthy(!late.includes('same client'), late);
});

// ========================================================================== //
// the connection, against a socket that does what it is told
// ========================================================================== //
// Everything above tests pure functions. These drive the real connect path - the
// buttons, the timers, the handlers - against a WebSocket whose events are fired by
// hand, which is the only way to see what the page does in the half second between
// "the broker refused" and "the socket closed".
const timers = [];
globalThis.setTimeout = (fn, ms) => {
  const t = {fn, ms, dead: false, every: false};
  timers.push(t);
  return t;
};
globalThis.setInterval = (fn, ms) => {
  const t = {fn, ms, dead: false, every: true};
  timers.push(t);
  return t;
};
globalThis.clearTimeout = globalThis.clearInterval = (t) => {
  if (t && typeof t === 'object') t.dead = true;
};
const fire = (pick) => {
  let n = 0;
  for (const t of [...timers]) {
    if (t.dead || !pick(t)) continue;
    if (!t.every) t.dead = true;
    t.fn();
    n++;
  }
  return n;
};
const pending = (pick) => timers.filter((t) => !t.dead && pick(t)).length;

class FakeWS {
  constructor(url, proto) {
    if (FakeWS.refuse) throw new Error('SecurityError');
    this.url = url;
    this.proto = proto;
    this.readyState = 0;
    this.sent = [];
    this.closeCalls = 0;
    FakeWS.made.push(this);
  }
  send(b) { this.sent.push([...b]); }
  close() { this.closeCalls++; this.readyState = 3; }
  // The events a browser would deliver, fired by the test.
  open() { this.readyState = 1; this.onopen(); }
  recv(...b) { this.onmessage({data: new Uint8Array(b).buffer}); }
  end(code = 1006) { this.readyState = 3; this.onclose({code}); }
}
FakeWS.made = [];
FakeWS.refuse = false;
globalThis.WebSocket = FakeWS;

const last = () => FakeWS.made[FakeWS.made.length - 1];
const note = () => field('fleet-conn-note').textContent;
const press = (id) => field(id).fire('click');
const CONNACK_OK = [0x20, 0x02, 0x00, 0x00];
const suback = (id, code) => [0x90, 0x03, id >> 8, id & 0xff, code];
const subIds = (ws) => ws.sent.filter((b) => b[0] === 0x82)
    .map((b) => (b[2] << 8) | b[3]);
const sentType = (ws, type) => ws.sent.filter((b) => (b[0] >> 4) === type).length;
const form = (over = {}) => {
  if (F.link().wanted) F.disconnect();
  timers.length = 0;
  FakeWS.made.length = 0;
  FakeWS.refuse = false;
  globalThis.location = HTTPS_PAGE;
  stored.clear();
  F.loadSettings();
  const all = {host: 'broker.example.com', secure: 'wss', port: '8084', version: '4',
               username: '', password: '', ...over};
  for (const [k, v] of Object.entries(all)) field('fleet-' + k).value = v;
  F.refreshDerived();
};
const goLive = () => {
  press('fleet-connect');
  const ws = last();
  ws.open();
  ws.recv(...CONNACK_OK);
  const [alerts, status] = subIds(ws);
  ws.recv(...suback(alerts, 1));
  ws.recv(...suback(status, 1));
  return ws;
};

console.log('\nconnection lifecycle:');
run('Connect opens one socket, with the mqtt subprotocol, and logs in', () => {
  form({username: 'fleet-reader', password: 'pw'});
  press('fleet-connect');
  eq(FakeWS.made.length, 1, 'sockets');
  eq([last().url, last().proto], ['wss://broker.example.com:8084/mqtt', 'mqtt'], 'url');
  eq(field('fleet-password').value, '', 'the password field was not emptied');
  eq(F.state.connection, 'connecting', 'state');
  last().open();
  eq(F.state.connection, 'open', 'state after the upgrade');
  const connect = last().sent[0];
  eq(connect[0], 0x10, 'CONNECT');
  eq(connect[9], 0xc2, 'clean session + username + password');
  eq(field('fleet-connect').textContent, 'Disconnect', 'button');
});
run('live means the ALERT subscription was granted, and nothing less', () => {
  form();
  press('fleet-connect');
  const ws = last();
  ws.open();
  ws.recv(...CONNACK_OK);
  const [alerts, status] = subIds(ws);
  truthy(alerts && status && alerts !== status, 'two subscriptions, two ids');
  ws.recv(...suback(status, 1));
  truthy(F.state.connection !== 'subscribed', 'the status grant alone read as live');
  ws.recv(...suback(alerts, 1));
  eq(F.state.connection, 'subscribed', 'state');
  eq(field('fleet-state').textContent, 'live', 'pill');
});
run('a refused alert topic is an error even when the status topic is granted', () => {
  // The order that used to go wrong: the refusal first, then a grant for the other
  // topic, which set the page to "live" with nothing to receive.
  form({username: 'fleet-reader', password: 'pw'});
  press('fleet-connect');
  const ws = last();
  ws.open();
  ws.recv(...CONNACK_OK);
  const [alerts, status] = subIds(ws);
  ws.recv(...suback(alerts, 0x80));
  ws.recv(...suback(status, 1));
  eq(F.state.connection, 'error', 'state');
  truthy(note().includes('refused the subscription'), note());
  truthy(note().includes('plxy/drowsyguard/demo-fleet/+/alerts'), 'names the topic');
  eq(F.link().wanted, false, 'it will redial a subscription that stays refused');
});
run('a refused status topic leaves the page live, and says what is lost', () => {
  form();
  press('fleet-connect');
  const ws = last();
  ws.open();
  ws.recv(...CONNACK_OK);
  const [alerts, status] = subIds(ws);
  ws.recv(...suback(status, 0x80));
  ws.recv(...suback(alerts, 1));
  eq(F.state.connection, 'subscribed', 'state');
  truthy(note().includes('refused the status topic'), note());
  // And in the other order.
  form();
  press('fleet-connect');
  const again = last();
  again.open();
  again.recv(...CONNACK_OK);
  const [a2, s2] = subIds(again);
  again.recv(...suback(a2, 1));
  again.recv(...suback(s2, 0x80));
  eq(F.state.connection, 'subscribed', 'state, alerts first');
  truthy(note().includes('refused the status topic'), note());
});
run('a refused login keeps its reason after the socket closes', () => {
  // The close event arrives a moment after the CONNACK, and it used to replace
  // "bad username or password" with "The connection closed".
  form({username: 'fleet-reader', password: 'wrong'});
  press('fleet-connect');
  const ws = last();
  ws.open();
  ws.recv(0x20, 0x02, 0x00, 0x04);
  eq(F.state.connection, 'error', 'state');
  truthy(note().includes('bad username or password'), note());
  ws.end();
  eq(F.state.connection, 'error', 'state after the close event');
  truthy(note().includes('bad username or password'), `the reason was erased: ${note()}`);
  fire(() => true);
  eq(FakeWS.made.length, 1, 'it redialled with a refused password');
  eq(F.link().hasPassword, false, 'the refused password was kept in memory');
  eq(field('fleet-connect').textContent, 'Connect', 'button');
});
run('Connect asks for a missing password instead of sending none', () => {
  form({username: 'fleet-reader'});
  press('fleet-connect');
  eq(FakeWS.made.length, 0, 'it connected without one');
  eq(field('fleet-modal').classList.contains('is-open'), true, 'the modal');
  eq(field('fleet-auth-note').hidden, false, 'the prompt');
  field('fleet-password').value = 'typed';
  field('fleet-password').fire('input');
  eq(field('fleet-auth-note').hidden, true, 'the prompt after typing');
  press('fleet-connect');
  eq(FakeWS.made.length, 1, 'it did not connect once there was one');
});
run('Save and connect asks once before sending a username with no password', () => {
  // The way this was found: the field is emptied by every attempt and forgotten
  // after every failure, the button in the modal went ahead regardless, and the only
  // thing anyone saw was a broker log saying it had hung up on a 35-byte login.
  form({username: 'fleet-reader'});
  press('fleet-modal-connect');
  eq(FakeWS.made.length, 0, 'it sent a username with no password, unasked');
  eq(field('fleet-modal').classList.contains('is-open'), true, 'the modal');
  eq(field('fleet-auth-note').hidden, false, 'the prompt');
  truthy(field('fleet-auth-note').textContent.includes('no password'),
      field('fleet-auth-note').textContent);
  // Typing one is the usual answer, and it is used.
  field('fleet-password').value = 'typed-now';
  field('fleet-password').fire('input');
  eq(field('fleet-auth-note').hidden, true, 'the prompt after typing');
  press('fleet-modal-connect');
  eq(FakeWS.made.length, 1, 'sockets');
  last().open();
  eq(last().sent[0][9], 0xc2, 'username and password flags');
});
run('pressing it again goes without one, and a refusal then says exactly that', () => {
  // For the broker that really does take a username alone - and for everyone else,
  // the refusal names the actual cause rather than implying a wrong password.
  form({username: 'fleet-reader'});
  press('fleet-modal-connect');
  press('fleet-modal-connect');
  eq(FakeWS.made.length, 1, 'the second press did not go ahead');
  last().open();
  eq(last().sent[0][9], 0x82, 'username flag only');
  last().recv(0x20, 0x02, 0x00, 0x05);
  truthy(note().includes('No password was sent'), note());
  // And having been refused, it asks again rather than remembering the answer.
  press('fleet-modal-connect');
  eq(FakeWS.made.length, 1, 'it went without a password a second time, unasked');
});
run('a refused login brings the form back, with the reason in it', () => {
  // The reason used to live only in a line of small print under the toolbar.
  form({username: 'fleet-reader', password: 'wrong'});
  press('fleet-connect');
  eq(field('fleet-modal').classList.contains('is-open'), false, 'closed on connect');
  last().open();
  last().recv(0x20, 0x02, 0x00, 0x05);
  eq(field('fleet-modal').classList.contains('is-open'), true, 'the modal');
  eq(field('fleet-auth-note').hidden, false, 'the note');
  const said = field('fleet-auth-note').textContent;
  truthy(said.includes('not authorised') && said.includes('Check both'), said);
  eq(field('fleet-password').value, '', 'the refused password was put back');
  // No username at all is a different sentence.
  form();
  press('fleet-connect');
  last().open();
  last().recv(0x20, 0x02, 0x00, 0x05);
  truthy(note().includes('No username was sent'), note());
  truthy(field('fleet-auth-note').textContent.includes('No username was sent'),
      field('fleet-auth-note').textContent);
  // A refusal that is not about credentials does not send anyone to that field.
  form();
  press('fleet-connect');
  last().open();
  last().recv(0x20, 0x02, 0x00, 0x02);
  eq(field('fleet-modal').classList.contains('is-open'), false, 'opened for a client id');
});
run('Save and connect replaces a running connection rather than adding one', () => {
  form();
  const first = goLive();
  field('fleet-host').value = 'other.example.com';
  press('fleet-modal-connect');
  eq(FakeWS.made.length, 2, 'sockets');
  truthy(first.closeCalls > 0, 'the old socket was left open');
  eq(last().url, 'wss://other.example.com:8084/mqtt', 'the new address');
});
run('fixing the port does not cost the password, and changing the host does', () => {
  // Paste an mqtt:// address, watch it fail on the TCP port, correct the port, press
  // Save and connect. The field was emptied by the first attempt; without carrying
  // the held password across, the fix is answered with "bad username or password".
  form();
  globalThis.location = HTTP_PAGE;
  F.applyBrokerUrl('mqtt://fleet-reader:held-pw@203.0.113.10:1884');
  press('fleet-modal-connect');
  last().end();
  eq(F.state.connection, 'retrying', 'still trying');
  field('fleet-port').value = '8083';
  press('fleet-modal-connect');
  eq(last().url, 'ws://203.0.113.10:8083/mqtt', 're-aimed');
  last().open();
  eq(last().sent[0][9], 0xc2, 'username and password flags');
  const text = String.fromCharCode(...last().sent[0]);
  truthy(text.includes('held-pw'), 'the held password was not sent');
  // The same user at a DIFFERENT host gets nothing: a password goes where it was
  // typed for and nowhere else. The reader is asked for one instead; pressing again
  // goes without.
  const before = FakeWS.made.length;
  field('fleet-host').value = 'elsewhere.example.com';
  press('fleet-modal-connect');
  eq(FakeWS.made.length, before, 'it connected to another host without asking');
  eq(field('fleet-auth-note').hidden, false, 'the prompt');
  press('fleet-modal-connect');
  last().open();
  eq(last().url, 'ws://elsewhere.example.com:8083/mqtt', 'the other host');
  eq(last().sent[0][9], 0x82, 'the password followed the user to another host');
  truthy(!String.fromCharCode(...last().sent[0]).includes('held-pw'), 'it was sent');
  // And once stopped, there is nothing left to carry.
  form({username: 'fleet-reader', password: 'pw'});
  goLive();
  press('fleet-connect');
  press('fleet-modal-connect');
  press('fleet-modal-connect');
  last().open();
  eq(last().sent[0][9], 0x82, 'a password survived Disconnect');
});
run('never opened, on a port pasted from mqtt://, says so and keeps saying so', () => {
  form();
  globalThis.location = HTTP_PAGE;
  F.applyBrokerUrl('mqtt://203.0.113.10:1884');
  press('fleet-connect');
  eq(last().url, 'ws://203.0.113.10:1884/mqtt', 'url');
  last().end();
  eq(F.state.connection, 'retrying', 'state');
  truthy(note().includes('raw TCP listener'), note());
  truthy(note().includes('Retrying in 1 s'), note());
  // The page is still trying, so the button has to be the way to make it stop.
  eq(field('fleet-connect').textContent, 'Disconnect', 'button while retrying');
  eq(fire((t) => t.ms === 1000), 1, 'the retry timer');
  eq(FakeWS.made.length, 2, 'the second attempt');
  eq(F.state.connection, 'connecting', 'state');
  truthy(note().includes('raw TCP listener'), `the reason vanished mid-retry: ${note()}`);
  last().end();
  truthy(note().includes('Retrying in 2 s'), note());
  press('fleet-connect');
  eq(F.state.connection, 'closed', 'Disconnect stops it');
  fire(() => true);
  eq(FakeWS.made.length, 2, 'a retry fired after Disconnect');
});
run('ws:// from an HTTPS page is "blocked", not "not a valid URL"', () => {
  // Most browsers throw from the constructor for this, and the catch around it
  // used to report every throw as a malformed address.
  form({secure: 'ws', port: '8083'});
  FakeWS.refuse = true;
  press('fleet-connect');
  eq(F.state.connection, 'error', 'state');
  truthy(note().includes('blocked'), note());
  eq(F.link().wanted, false, 'it is retrying something the browser forbids');
  // The browsers that fail it asynchronously instead get the same explanation.
  form({secure: 'ws', port: '8083'});
  press('fleet-connect');
  last().end();
  truthy(note().includes('blocked'), note());
});
run('opened and then closed is not the same message as never opened', () => {
  form();
  press('fleet-connect');
  last().open();
  last().end();
  eq(F.state.connection, 'retrying', 'state');
  truthy(note().includes('before the broker answered'), note());
});
run('an open socket that never answers CONNECT is dropped after ten seconds', () => {
  form();
  press('fleet-connect');
  const ws = last();
  ws.open();
  eq(pending((t) => t.ms === 10000), 1, 'the CONNACK timer');
  fire((t) => t.ms === 10000);
  eq(F.state.connection, 'retrying', 'state');
  truthy(note().includes('nothing answered the MQTT CONNECT'), note());
  truthy(ws.closeCalls > 0, 'the socket was left open');
  // And an answer in time disarms it.
  form();
  press('fleet-connect');
  last().open();
  last().recv(...CONNACK_OK);
  eq(pending((t) => t.ms === 10000), 0, 'the timer survived the CONNACK');
});
run('a ping nobody answers ends a connection that only looks alive', () => {
  // A connection through a NAT or a forwarded port can die without either end being
  // told. The socket stays open and the page stays "live", receiving nothing.
  form();
  const ws = goLive();
  eq(fire((t) => t.every && t.ms === 30000), 1, 'the ping timer');
  eq(sentType(ws, F.T.PINGREQ), 1, 'PINGREQ');
  ws.recv(0xd0, 0x00);
  fire((t) => t.every && t.ms === 30000);
  eq(sentType(ws, F.T.PINGREQ), 2, 'answered, so it pings again');
  eq(F.state.connection, 'subscribed', 'still live');
  // No answer this time.
  fire((t) => t.every && t.ms === 30000);
  eq(F.state.connection, 'retrying', 'state');
  truthy(note().includes('stopped answering pings'), note());
  truthy(ws.closeCalls > 0, 'the dead socket was left open');
  eq(pending((t) => t.every), 0, 'the ping timer is still running');
});
run('any traffic counts as proof of life, not only PINGRESP', () => {
  form();
  const ws = goLive();
  fire((t) => t.every && t.ms === 30000);
  ws.recv(0x30, 0x05, 0x00, 0x01, 0x74, 0x7b, 0x7d);      // a PUBLISH
  fire((t) => t.every && t.ms === 30000);
  eq(F.state.connection, 'subscribed', 'a busy connection was dropped as dead');
});
run('a socket already let go of cannot start a second connection', () => {
  // Disconnect, then Connect, before the first socket's close event has arrived.
  // That late event used to see "wanted" and schedule a retry - a second connection
  // beside the new one, same client id, each making the broker throw the other off.
  form();
  const first = goLive();
  press('fleet-connect');
  eq(F.state.connection, 'closed', 'disconnected');
  eq(sentType(first, F.T.DISCONNECT), 1, 'DISCONNECT was sent');
  press('fleet-connect');
  eq(FakeWS.made.length, 2, 'the new connection');
  first.end();
  eq(F.state.connection, 'connecting', 'the late close changed the state');
  fire((t) => !t.every);
  eq(FakeWS.made.length, 2, 'the late close opened a third socket');
});
run('the backoff only starts over once a session has lasted', () => {
  const realNow = Date.now;
  let now = 1000000;
  Date.now = () => now;
  try {
    form();
    press('fleet-connect');
    last().end();
    truthy(note().includes('Retrying in 1 s'), note());
    fire((t) => !t.every);
    last().end();
    truthy(note().includes('Retrying in 2 s'), note());
    // Accepted, then thrown off two seconds later: what two tabs sharing a client
    // id look like. Resetting the backoff here redialled once a second, for ever.
    fire((t) => !t.every);
    last().open();
    last().recv(...CONNACK_OK);
    now += 2000;
    last().end();
    truthy(note().includes('Retrying in 4 s'), `the backoff reset: ${note()}`);
    truthy(note().includes('the same client'), note());
    // Accepted and held for a minute: a real session, so a fresh start.
    fire((t) => !t.every);
    last().open();
    last().recv(...CONNACK_OK);
    now += 60000;
    last().end();
    truthy(note().includes('Retrying in 1 s'), `no fresh start: ${note()}`);
    truthy(note().includes('was lost'), note());
  } finally {
    Date.now = realNow;
  }
});
// Three sessions the broker accepts and then closes within seconds, with a clock the
// test controls. `before` runs once, on the first session, while it is still live.
const kickedThreeTimes = (now, before) => {
  goLive();
  if (before) before(last());
  for (let i = 0; i < 3; i++) {
    now.t += 3000;
    last().end();
    if (i < 2) {
      fire((t) => !t.every);
      last().open();
      last().recv(...CONNACK_OK);
    }
  }
};
const withClock = (start, fn) => {
  const realNow = Date.now;
  const now = {t: start};
  Date.now = () => now.t;
  try { fn(now); } finally { Date.now = realNow; }
};

run('accepted and then closed, three times running, and the page stops', () => {
  // The log this came from: "login accepted by the broker", then "the broker closed
  // the connection" 1 to 7 seconds later, for ever. The broker was seeing this page
  // and the DEVICE as one client and keeping whichever connected last - so every
  // retry here knocked a drowsiness alarm off its broker, and the alerts it was
  // sending never arrived because it was only connected while this page was not.
  withClock(5000000, (now) => {
    form({username: 'fleet-reader', password: 'pw', 'client-id': 'van-1'});
    goLive();
    now.t += 4000;
    last().end();
    eq(F.state.connection, 'retrying', 'after one');
    truthy(note().includes('the same client'), note());
    fire((t) => !t.every);
    last().open();
    last().recv(...CONNACK_OK);
    now.t += 4000;
    last().end();
    eq(F.state.connection, 'retrying', 'after two');
    fire((t) => !t.every);
    last().open();
    last().recv(...CONNACK_OK);
    now.t += 4000;
    last().end();
    eq(F.state.connection, 'error', 'after three');
    eq(F.link().wanted, false, 'it is still redialling');
    const said = note();
    truthy(said.startsWith('Stopped after 3 tries'), said);
    truthy(said.includes('knocking another client off'), said);
    // Both ways two clients end up being one. The second is the one nobody finds by
    // comparing client ids, because the ids are different.
    truthy(said.includes('Client ID "van-1"') && said.includes('names this page'), said);
    truthy(said.includes('uses the username as the client id')
        && said.includes('logs in as "fleet-reader"'), said);
    const made = FakeWS.made.length;
    fire(() => true);
    eq(FakeWS.made.length, made, 'a retry fired after it stopped');
    eq(F.link().hasPassword, false, 'the password outlived the connection');
    eq(field('fleet-connect').textContent, 'Connect', 'button');
  });
});
run('a device that fell off as the page connected is named as the likely other one', () => {
  withClock(6000000, (now) => {
    const will = JSON.stringify({schema: 'drowsyguard.status.v1', device_id: 'van-7',
                                 online: false, reason: 'last-will'});
    const topic = 'plxy/drowsyguard/demo-fleet/van-7/status';
    form({username: 'fleet-reader', password: 'pw'});
    kickedThreeTimes(now, (ws) => {
      const body = [0x00, topic.length, ...str(topic), ...str(will)];
      ws.recv(0x31, ...F.encodeVarInt(body.length), ...body);
    });
    eq(F.state.connection, 'error', 'state');
    truthy(note().includes('Device van-7 was reported offline by its Last Will'), note());
    truthy(note().includes('if that device should be online'), 'stated as a certainty');
    // Without one, no device is named: there is no suspect to make up.
    form({username: 'fleet-reader', password: 'pw'});
    kickedThreeTimes(now);
    eq(F.state.connection, 'error', 'state, second time');
    truthy(!note().includes('Last Will'), `a suspect from nowhere: ${note()}`);
  });
});
run('one session that lasts wipes the count, and so does pressing Connect', () => {
  withClock(7000000, (now) => {
    form();
    const cycle = (ms) => {
      now.t += ms;
      last().end();
      fire((t) => !t.every);
      last().open();
      last().recv(...CONNACK_OK);
    };
    goLive();
    cycle(3000);
    cycle(3000);
    cycle(60000);            // a real session: a broker restart is not a takeover
    cycle(3000);
    cycle(3000);
    truthy(F.state.connection !== 'error', 'it stopped although one session lasted');
    now.t += 3000;
    last().end();
    eq(F.state.connection, 'error', 'three more in a row');
    // And a person pressing Connect has changed something, or wants another look.
    press('fleet-connect');
    last().open();
    last().recv(...CONNACK_OK);
    now.t += 3000;
    last().end();
    eq(F.state.connection, 'retrying', 'the count carried over a deliberate Connect');
  });
});
run('with no username there is one cause to name, not two', () => {
  withClock(8000000, (now) => {
    form();
    kickedThreeTimes(now);
    truthy(note().startsWith('Stopped after 3 tries'), note());
    truthy(!note().includes('logs in as'), note());
  });
});
run('MQTT 5: "session taken over" stops instead of redialling', () => {
  form({version: '5'});
  const ws = goLive();
  eq(F.state.connection, 'subscribed', 'live');
  ws.recv(0xe0, 0x02, 0x8e, 0x00);
  eq(F.state.connection, 'error', 'state');
  truthy(note().includes('took it over') && note().includes('Client ID'), note());
  ws.end();
  fire(() => true);
  eq(FakeWS.made.length, 1, 'it took the session back, and so on for ever');
});
run('a stream that cannot be parsed ends the connection with a reason', () => {
  form();
  const ws = goLive();
  ws.recv(0x30, 0x02, 0x00, 0x09);          // a string length that lies
  eq(F.state.connection, 'retrying', 'state');
  truthy(note().includes('could not parse'), note());
  eq(F.state.counters.rejected > 0, true, 'counted');
});
run('Disconnect forgets the password', () => {
  form({username: 'fleet-reader', password: 'pw'});
  goLive();
  eq(F.link().hasPassword, true, 'held while connected');
  press('fleet-connect');
  eq(F.link().hasPassword, false, 'held after Disconnect');
  eq(F.state.connection, 'closed', 'state');
});

// ========================================================================== //
// the local bridge - for a broker with no WebSocket listener at all
// ========================================================================== //
// scripts/mqtt_ws_bridge.py relays ws://127.0.0.1:8765 to the broker's TCP port. The
// page's part is to offer it when the pasted address was a TCP one, to show the exact
// command, and to aim the form at it - and the command is the dangerous part, because
// it is text this page asks somebody to paste into a terminal.
const bridgeText = () => field('fleet-bridge-text').textContent;

console.log('\nthe local bridge:');
run('it is not offered until a TCP address has been pasted', () => {
  blankForm();
  eq(field('fleet-bridge-note').hidden, true, 'offered on a blank form');
  F.applyBrokerUrl('wss://broker.example.com:8084/mqtt');
  eq(field('fleet-bridge-note').hidden, true, 'offered for a WebSocket address');
});
run('pasting an mqtt:// address offers it, with the command to start it', () => {
  blankForm();
  F.applyBrokerUrl('mqtt://fleet-reader:pw-123@203.0.113.10:1884');
  eq(field('fleet-bridge-note').hidden, false, 'the offer');
  eq(field('fleet-bridge-cmd').value,
     './plxy.sh fleet-bridge mqtt://203.0.113.10:1884', 'the command');
  eq(field('fleet-bridge-use').hidden, false, 'the button');
  truthy(field('fleet-url-note').textContent.includes('local bridge'),
      'the note under the address box does not mention it');
  truthy(!field('fleet-bridge-cmd').value.includes('pw-123')
      && !field('fleet-bridge-cmd').value.includes('fleet-reader'),
      'the credentials are in the command');
});
run('the command names the broker as the DEVICE reaches it', () => {
  // Rebuilt from the parsed parts: default ports filled in, Paho spellings
  // normalised, an IPv6 literal quoted so a shell does not read it as a pattern.
  blankForm();
  for (const [pasted, cmd] of [
    ['mqtt://broker.example.com', './plxy.sh fleet-bridge mqtt://broker.example.com:1883'],
    ['mqtts://broker.example.com', './plxy.sh fleet-bridge mqtts://broker.example.com:8883'],
    ['tcp://broker.example.com:1884', './plxy.sh fleet-bridge mqtt://broker.example.com:1884'],
    ['ssl://broker.example.com:8884', './plxy.sh fleet-bridge mqtts://broker.example.com:8884'],
    ['mqtt://[2001:db8::1]:1884', "./plxy.sh fleet-bridge 'mqtt://[2001:db8::1]:1884'"],
  ]) {
    F.applyBrokerUrl(pasted);
    eq(field('fleet-bridge-cmd').value, cmd, pasted);
  }
});
run('the command can never carry anything but an address', () => {
  // The address box takes whatever is pasted into it. The command line must not.
  for (const bad of [
    'mqtt://x;id:1883', 'mqtt://$(id):1883', 'mqtt://`id`:1883', "mqtt://a'b:1883",
    'mqtt://a"b:1883', 'mqtt://a&b:1883', 'mqtt://a|b:1883', 'mqtt://a>b:1883',
    'mqtt://a<b:1883', 'mqtt://a*b:1883', 'mqtt://a(b):1883', 'mqtt://a{b}:1883',
    'mqtt://a!b:1883', 'mqtt://a~b:1883', 'mqtt://a=b:1883', 'mqtt://a,b:1883',
  ]) {
    blankForm();
    F.applyBrokerUrl(bad);
    eq(F.settings().bridgeTarget, '', `kept: ${bad}`);
    eq(field('fleet-bridge-note').hidden, true, `offered: ${bad}`);
    eq(F.bridgeTarget(bad), '', `bridgeTarget() passed: ${bad}`);
  }
  // And the validator on its own, for the shapes the parser would not produce.
  for (const bad of ['', null, undefined, 42, 'mqtt://h.example', 'mqtt://h.example:',
                     'mqtt://h.example:1883 && id', 'mqtt://h.example:1883\nid',
                     ' mqtt://h.example:1883', 'ws://h.example:8083',
                     'MQTT://h.example:1883', 'mqtt://h.example:188388',
                     'mqtt://u:p@h.example:1883', 'mqtt://' + 'h'.repeat(200) + ':1883']) {
    eq(F.bridgeTarget(bad), '', `passed: ${JSON.stringify(bad)}`);
  }
  eq(F.bridgeTarget('mqtts://broker-1.example_x.com:8883'),
     'mqtts://broker-1.example_x.com:8883', 'a real one');
});
run('a tampered stored target is dropped, not shown as a command', () => {
  stored.set('drowsyguard.fleet.v1', JSON.stringify({bridgeTarget: 'mqtt://x;id:1883'}));
  F.loadSettings();
  eq(field('fleet-bridge-note').hidden, true, 'offered');
  eq(F.settings().bridgeTarget, '', 'kept');
  stored.clear();
});
run('Use the local bridge aims the form at loopback and keeps the rest', () => {
  blankForm();
  F.applyBrokerUrl('mqtt://fleet-reader:pw-123@203.0.113.10:1884');
  field('fleet-topic').value = 'plxy/drowsyguard/vans/+/alerts';
  press('fleet-bridge-use');
  eq([field('fleet-host').value, field('fleet-secure').value,
      field('fleet-port').value, field('fleet-path').value],
     ['127.0.0.1', 'ws', '8765', '/mqtt'], 'aimed at the bridge');
  eq(field('fleet-url').value, 'ws://127.0.0.1:8765/mqtt', 'the URL box');
  eq([field('fleet-username').value, field('fleet-password').value,
      field('fleet-topic').value],
     ['fleet-reader', 'pw-123', 'plxy/drowsyguard/vans/+/alerts'], 'kept');
  eq(field('fleet-tcp-note').hidden, true, 'the TCP-port warning is still up');
  // Loopback is the one place an HTTPS page may use ws://.
  eq(field('fleet-mixed-note').hidden, true, 'a mixed-content warning for loopback');
  eq(field('fleet-bridge-use').hidden, true, 'the button, once used');
  truthy(bridgeText().includes('relays it to mqtt://203.0.113.10:1884'), bridgeText());
  truthy(bridgeText().includes('has to be running'), bridgeText());
  eq(field('fleet-bridge-cmd').value,
     './plxy.sh fleet-bridge mqtt://203.0.113.10:1884', 'the command is still shown');
});
run('the published page warns about the browser prompt; the local one has none', () => {
  blankForm();
  F.applyBrokerUrl('mqtt://203.0.113.10:1884');
  press('fleet-bridge-use');
  truthy(bridgeText().includes('allow it'), `no mention of the prompt: ${bridgeText()}`);
  globalThis.location = HTTP_PAGE;
  F.refreshDerived();
  truthy(!bridgeText().includes('allow it'), `a prompt that will never come: ${bridgeText()}`);
  globalThis.location = HTTPS_PAGE;
});
run('the offer survives a reload, and still without a password', () => {
  blankForm();
  F.applyBrokerUrl('mqtt://fleet-reader:only-in-memory@203.0.113.10:1884');
  press('fleet-bridge-use');
  F.saveSettings(F.settings());
  const blob = [...stored.values()].join('|');
  truthy(!blob.includes('only-in-memory'), `the password reached localStorage: ${blob}`);
  F.loadSettings();
  eq(field('fleet-bridge-note').hidden, false, 'the offer');
  eq(field('fleet-bridge-cmd').value,
     './plxy.sh fleet-bridge mqtt://203.0.113.10:1884', 'the command');
  eq(field('fleet-host').value, '127.0.0.1', 'still aimed at the bridge');
  eq(field('fleet-password').value, '', 'the password');
});
run('Load EMQX demo withdraws it', () => {
  blankForm();
  F.applyBrokerUrl('mqtt://203.0.113.10:1884');
  press('fleet-bridge-use');
  press('fleet-demo-preset');
  eq(field('fleet-bridge-note').hidden, true, 'the offer');
  eq(F.settings().bridgeTarget, '', 'the target');
});
run('nothing on loopback is the bridge not running - or the browser saying no', () => {
  const s = cfg({host: '127.0.0.1', port: 8765, secure: false});
  const remote = F.explainFailure('socket', s);
  truthy(remote.includes('not running') && remote.includes('fleet-bridge'), remote);
  truthy(remote.includes('apps on this device'), remote);
  // Not the mixed-content message: loopback is not blocked for being plaintext.
  truthy(!remote.includes('blocked the plaintext'), remote);
  globalThis.location = HTTP_PAGE;
  const local = F.explainFailure('socket', s);
  globalThis.location = HTTPS_PAGE;
  truthy(local.includes('not running'), local);
  truthy(!local.includes('apps on this device'), `a prompt the preview never shows: ${local}`);
});
run('a broker the bridge cannot reach is reported as exactly that', () => {
  // The WebSocket opened - the bridge is there - and closed with the bridge's own
  // code. Without it this reads as the broker hanging up on a bad login.
  form();
  F.applyBrokerUrl('mqtt://fleet-reader:pw@203.0.113.10:1884');
  press('fleet-bridge-use');
  press('fleet-modal-connect');
  eq(last().url, 'ws://127.0.0.1:8765/mqtt', 'url');
  last().open();
  last().end(F.BRIDGE.upstreamFailed);
  eq(F.state.connection, 'retrying', 'state');
  truthy(note().includes('could not reach the broker'), note());
  truthy(!note().includes('protocol version'), `blamed on the handshake: ${note()}`);
});
run('switching to the bridge keeps a password typed for that same broker', () => {
  // Paste, try it directly, watch it fail on the TCP port, press Use the local
  // bridge. The host in the form is now 127.0.0.1 - but it is the same broker.
  form();
  globalThis.location = HTTP_PAGE;
  F.applyBrokerUrl('mqtt://fleet-reader:held-pw@203.0.113.10:1884');
  press('fleet-modal-connect');
  last().end();
  press('fleet-bridge-use');
  press('fleet-modal-connect');
  eq(last().url, 'ws://127.0.0.1:8765/mqtt', 'through the bridge');
  last().open();
  eq(last().sent[0][9], 0xc2, 'username and password flags');
  truthy(String.fromCharCode(...last().sent[0]).includes('held-pw'), 'not sent');
  // A bridge started for a DIFFERENT broker does not get it.
  form();
  globalThis.location = HTTP_PAGE;
  F.applyBrokerUrl('mqtt://fleet-reader:held-pw@203.0.113.10:1884');
  press('fleet-modal-connect');
  last().end();
  F.applyBrokerUrl('mqtt://fleet-reader@198.51.100.7:1884');
  press('fleet-bridge-use');
  const before = FakeWS.made.length;
  press('fleet-modal-connect');
  eq(FakeWS.made.length, before, 'it went to another broker without asking');
  press('fleet-modal-connect');
  last().open();
  eq(last().sent[0][9], 0x82, 'the password followed the user to another broker');
});
run('through the bridge the whole session works as it does direct', () => {
  form({username: 'fleet-reader', password: 'pw'});
  F.applyBrokerUrl('mqtt://203.0.113.10:1884');
  press('fleet-bridge-use');
  field('fleet-password').value = 'pw';
  const ws = goLive();
  eq(ws.url, 'ws://127.0.0.1:8765/mqtt', 'url');
  eq(ws.proto, 'mqtt', 'subprotocol');
  eq(F.state.connection, 'subscribed', 'live');
});

// Back to timers that run at once, for the clipboard's button label below.
form();
globalThis.setTimeout = (fn) => { if (typeof fn === 'function') fn(); return 0; };
globalThis.clearTimeout = () => {};

console.log('\nclipboard:');
run('the execCommand fallback runs when there is no secure context', async () => {
  const btn = {textContent: 'Copy'};
  const ok = await F.copyToClipboard('plxy/drowsyguard/demo-fleet/+/alerts', btn);
  truthy(ok, 'copy reported failure');
});
run('an empty or placeholder value is not copied', async () => {
  truthy((await F.copyToClipboard('', null)) === false, 'empty was copied');
  truthy((await F.copyToClipboard('—', null)) === false, 'the em dash was copied');
});

console.log(failures ? `\n${failures} failure(s)` : '\nall paths clean');
process.exit(failures ? 1 : 0);
