---
title: Fleet monitor
description: >-
  A live MQTT dashboard for DrowsyGuard devices - connection status, device cards,
  risk, alerts and an event timeline - running entirely in this page.
---

# Fleet monitor

This page is a working MQTT dashboard. It connects from your browser to a broker over
**WSS**, subscribes to a DrowsyGuard alert topic, and shows one card per device with
the driver's current risk, when it was last seen, and what it last alerted about -
plus a live timeline, counters and filters.

It exists for two jobs: **testing**, because the alternative way to check that a board
is publishing is to fall asleep in front of it, and **demonstration**, because a
supervisor with a phone can watch the device work without installing anything.

!!! warning "The default broker is public, and so is everything on it"
    `broker.emqx.io` is the [official EMQX public broker][emqx]. It is preconfigured
    here and on the device so that a demonstration works in a room with no broker in
    it, and it is **demonstration and testing only**: there is no authentication and
    no isolation, so anyone who subscribes to the topic - which they can guess - reads
    every alert your device publishes, including the driver remark. Point both ends at
    your own broker before any real vehicle. See
    [Security](security.md#mqtt-alerting-leaves-the-vehicle).

[emqx]: https://www.emqx.com/en/mqtt/public-mqtt5-broker

<div id="fleet-app">

<div class="fleet-bar-top">
  <span class="fleet-pill state-idle" id="fleet-state">not connected</span>
  <button type="button" class="fleet-btn is-primary" id="fleet-configure">Configure MQTT</button>
  <button type="button" class="fleet-btn" id="fleet-connect">Connect</button>
  <span class="fleet-spacer"></span>
  <label class="fleet-toggle"><input type="checkbox" id="fleet-notify">
    browser notifications</label>
  <label class="fleet-toggle"><input type="checkbox" id="fleet-sound">
    sound</label>
</div>

<p class="fleet-note" id="fleet-conn-note">Press Configure MQTT, then Connect.
Nothing is sent anywhere until you do.</p>

<div class="fleet-counters">
  <div class="fleet-counter"><b id="fleet-count-devices">0</b><span>devices</span></div>
  <div class="fleet-counter"><b id="fleet-count-active">0</b><span>active alerts</span></div>
  <div class="fleet-counter"><b id="fleet-count-alerts">0</b><span>alerts received</span></div>
  <div class="fleet-counter"><b id="fleet-count-critical">0</b><span>critical</span></div>
  <div class="fleet-counter"><b id="fleet-count-duplicates">0</b><span>duplicates dropped</span></div>
  <div class="fleet-counter"><b id="fleet-count-rejected">0</b><span>messages rejected</span></div>
</div>

<div class="fleet-filters">
  <input type="search" id="fleet-search" placeholder="Search a driver, device or fleet id"
         autocomplete="off" spellcheck="false">
  <select id="fleet-severity" aria-label="Filter by severity">
    <option value="all">every severity</option>
    <option value="critical">critical only</option>
    <option value="high">high only</option>
    <option value="medium">medium only</option>
    <option value="info">info only</option>
  </select>
  <span class="fleet-note">showing <b id="fleet-count-shown">0</b></span>
  <span class="fleet-spacer"></span>
  <button type="button" class="fleet-btn" id="fleet-clear">Clear</button>
</div>

<h2>Drivers and devices</h2>

<div class="fleet-grid" id="fleet-devices"></div>
<p class="fleet-empty" id="fleet-devices-empty">No devices yet. Nothing has published
to this topic since you connected.</p>

<h2>Event timeline</h2>

<ul class="fleet-timeline" id="fleet-timeline"></ul>
<p class="fleet-empty" id="fleet-timeline-empty">No alerts yet.</p>

<div class="fleet-modal" id="fleet-modal" role="dialog" aria-modal="true"
     aria-hidden="true" aria-label="MQTT connection settings">
  <div class="fleet-sheet">
    <h2>MQTT connection</h2>
    <p class="fleet-note">A browser cannot open a raw MQTT socket, so this connects
    over WebSocket. A page served over HTTPS - which this one is - may only use
    <b>WSS</b>.</p>

    <p class="fleet-warn-box" id="fleet-demo-note">You are pointed at the public EMQX
    broker. Anyone can read and publish to any topic on it, so treat everything you
    see here as public and never send real driver data through it.</p>

    <p class="fleet-bad-box" id="fleet-mixed-note" hidden>This page is served over
    HTTPS, so a plaintext <code>ws://</code> connection will be blocked by your
    browser before it is attempted. Use WSS - or open the documentation from your
    own machine over <code>http://</code>, where <code>ws://</code> is allowed.</p>

    <p class="fleet-bad-box" id="fleet-tcp-note" hidden>That port came from an
    <code>mqtt://</code> address, which is the broker's raw TCP listener. A browser
    can only use the broker's WebSocket listener, which is a different port.</p>

    <p class="fleet-warn-box" id="fleet-ip-note" hidden>WSS to a bare IP address only
    works if the broker's certificate was issued for that address. Most are issued
    for a name, and the browser reports the mismatch as a plain connection failure.
    Use the broker's host name if it has one.</p>

    <div class="fleet-field"><span>Broker address</span>
      <div class="fleet-inline">
        <input id="fleet-broker-url" aria-label="Broker address" autocomplete="off"
               autocapitalize="off" spellcheck="false"
               placeholder="wss://broker.example.com:8084/mqtt">
        <button type="button" class="fleet-btn" id="fleet-broker-url-apply">Fill in</button>
      </div>
      <span class="fleet-hint" id="fleet-url-note">Optional. Paste a broker address
      and the fields below are filled in from it - <code>wss://</code> or
      <code>ws://</code>, or the <code>mqtt://</code> / <code>mqtts://</code> one the
      device uses.</span>
    </div>

    <div class="fleet-info-box" id="fleet-bridge-note" hidden>
      <span id="fleet-bridge-text">No WebSocket listener on that broker? A bridge on
      this machine can stand in for one.</span>
      <div class="fleet-inline">
        <input id="fleet-bridge-cmd" readonly spellcheck="false"
               aria-label="Command that starts the local bridge">
        <button type="button" class="fleet-btn" data-fleet-copy="fleet-bridge-cmd">Copy</button>
        <button type="button" class="fleet-btn is-primary" id="fleet-bridge-use">Use the local bridge</button>
      </div>
    </div>

    <div class="fleet-row">
      <label class="fleet-field"><span>Scheme</span>
        <select id="fleet-secure">
          <option value="wss">WSS (encrypted)</option>
          <option value="ws">WS (plaintext)</option>
        </select>
      </label>
      <label class="fleet-field"><span>Port</span>
        <input id="fleet-port" type="number" min="1" max="65535" inputmode="numeric">
        <span class="fleet-hint">EMQX: 8084 for WSS, 8083 for WS.</span>
      </label>
    </div>

    <label class="fleet-field"><span>Broker host</span>
      <input id="fleet-host" autocomplete="off" spellcheck="false"
             placeholder="broker.emqx.io"></label>

    <label class="fleet-field"><span>WebSocket path</span>
      <input id="fleet-path" autocomplete="off" spellcheck="false" placeholder="/mqtt">
      <span class="fleet-hint">EMQX serves <code>/mqtt</code>.</span></label>

    <label class="fleet-field"><span>Alert topic</span>
      <input id="fleet-topic" autocomplete="off" spellcheck="false">
      <span class="fleet-hint">Copy this from the device's MQTT modal - it offers a
      fleet-wide form with a <code>+</code> where the device id goes, so one
      subscription covers every board.</span></label>

    <label class="fleet-field"><span>Status topic</span>
      <input id="fleet-status-topic" autocomplete="off" spellcheck="false">
      <span class="fleet-hint">The retained online/offline document. Follows the alert
      topic until you edit it.</span></label>

    <div class="fleet-row">
      <label class="fleet-field"><span>Protocol</span>
        <select id="fleet-version">
          <option value="4">MQTT 3.1.1</option>
          <option value="5">MQTT 5</option>
        </select>
      </label>
      <label class="fleet-field"><span>Subscribe QoS</span>
        <select id="fleet-qos">
          <option value="1">1 - at least once</option>
          <option value="0">0 - fire and forget</option>
        </select>
      </label>
    </div>

    <label class="fleet-field"><span>Client ID</span>
      <input id="fleet-client-id" autocomplete="off" spellcheck="false">
      <span class="fleet-hint">Names <b>this page</b> to the broker - not the device
      to watch, which the topic chooses. It must be unlike every device's: two clients
      sharing one throw each other off in turn. The generated one is safe.</span></label>

    <p class="fleet-warn-box" id="fleet-auth-note" hidden>This connection has a
    username and no password. The password is never stored, so it has to be typed
    again after every disconnect, refusal or reload. Type it below - or press
    <b>Save and connect</b> again to go without one.</p>

    <div class="fleet-row">
      <label class="fleet-field"><span>Username</span>
        <input id="fleet-username" autocomplete="off" autocapitalize="off"
               spellcheck="false"></label>
      <label class="fleet-field"><span>Password</span>
        <input id="fleet-password" type="password" autocomplete="new-password">
        <span class="fleet-hint">Kept in memory for this tab only. It is never
        written to browser storage and the box is emptied when you connect.</span>
      </label>
    </div>

    <label class="fleet-field"><span>WebSocket URL this page will open</span>
      <input id="fleet-url" readonly>
      <span class="fleet-hint">Built from the fields above. It never contains the
      username or the password.</span></label>
    <div class="fleet-actions">
      <button type="button" class="fleet-btn" data-fleet-copy="fleet-url">Copy URL</button>
      <button type="button" class="fleet-btn" data-fleet-copy="fleet-topic">Copy topic</button>
      <button type="button" class="fleet-btn" id="fleet-demo-preset">Load EMQX demo</button>
      <span class="fleet-spacer"></span>
      <button type="button" class="fleet-btn" id="fleet-modal-close">Close</button>
      <button type="button" class="fleet-btn is-primary" id="fleet-modal-connect">Save and connect</button>
    </div>
  </div>
</div>

</div>

## Using it

1. **On the device**, open `http://192.168.4.1/`, press **Configure MQTT**, fill in
   the broker and switch publishing on. Copy the **fleet subscription topic** - the
   middle one of the three, with a `+` where the device id goes.
2. **Here**, press **Configure MQTT**, paste that topic, check the host and port, and
   press **Connect**.
3. **On the device**, press **Test publish**. A card should appear within a second or
   two.

If the device is on its own access point with no route to the internet, it cannot
reach a broker at all - give it station credentials in the same modal, or point both
ends at a broker on the same network.

## Connecting to your own broker

The address you have is usually the one the **device** uses - `mqtt://host:1883` or
`mqtts://host:8883`. That is the broker's raw TCP listener, and a browser cannot open
it: a web page can only speak MQTT **over WebSocket**, which the same broker serves on
a different listener and nearly always a different port.

Paste whatever address you have into **Broker address** and the page fills in what
carries over, and says plainly what does not:

| You paste | What happens |
| --- | --- |
| `wss://host:8084/mqtt` or `ws://host:8083/mqtt` | host, scheme, port and path are filled in as written. No port means 443 or 80, as it would in an address bar |
| `mqtt://host:1883` or `mqtts://host:8883` | the port moves to 8083 or 8084, the usual WebSocket listeners beside those. It is a convention, not a fact about your broker - check it |
| `mqtt://host:` and any other port | the port is carried over and **flagged**. It is a TCP listener, and nothing in the address says where the broker's WebSocket listener is |
| `mqtt://user:password@host:port` | the username and password go to their own fields, and the address box is rewritten without them |

A password may contain `@`, `:` or `/` without being percent-encoded - the address is
split at the last `@`, because nobody encodes a password before pasting it.

### What the broker has to offer

* **A WebSocket listener.** EMQX has one out of the box: 8083 for WS and 8084 for WSS,
  at the path `/mqtt`. Mosquitto needs one added - a `listener` with
  `protocol websockets`. If the broker sits behind a router or a port-forward, that
  port has to be forwarded as well. Forwarding only the TCP listener is the usual
  reason a device connects and this page does not.
* **WSS, if you use the published page.** This site is served over HTTPS, and a browser
  will not open a plaintext `ws://` socket from an HTTPS page. WSS in turn needs a
  certificate the browser trusts for the name in the address, so a broker reached by a
  bare IP address rarely works over WSS.
* **Or plain WS, from a copy of this page served over HTTP.** `./plxy.sh docs-preview`
  serves the documentation on `http://127.0.0.1:8001/`, where `ws://` to any host is
  allowed. That is the practical route for a broker with no certificate.

On Mosquitto the listener is two lines in `mosquitto.conf`, beside the one the device
uses, and a restart:

```text
listener 9001
protocol websockets
```

None of that possible - a broker you do not administer, or one forwarded port and no
more? Then the page cannot reach it directly, and the next section is the way round.

### A broker with no WebSocket listener { #the-local-bridge }

Pointing this page at a TCP listener fails whichever scheme you choose, and the
broker's own log says why. On Mosquitto, `wss://` to the plain MQTT port is logged as
*"Client ... appears to be using TLS to connect to a non-TLS listener"*, and `ws://` as
a bare *"protocol error"*. Neither is a setting to correct: that listener speaks
neither TLS nor WebSocket.

The way round is a relay on your own machine, which needs Python and nothing else:

```bash
./plxy.sh fleet-bridge mqtt://broker.example.com:1883
```

It listens on `ws://127.0.0.1:8765` and passes every byte straight through to the
broker's TCP port and back. Leave it running, then here:

1. Press **Configure MQTT** and paste the same `mqtt://` address into **Broker
   address**. A box appears under it with the exact command to run.
2. Press **Use the local bridge**. The form is aimed at `127.0.0.1:8765`; the topics,
   the username and the password are left as they are.
3. Type the username and password, and press **Save and connect**.

It works from this published page and from `./plxy.sh docs-preview`. From the published
page the browser first asks whether this site may connect to apps on your device -
that is the page reaching the bridge - and it has to be allowed. The local preview is
never asked, so use it if a browser will not allow it at all.

What the bridge will and will not do:

* it listens on **this machine only**, and relays to the **one broker** it was started
  with. It is not a proxy a page can aim somewhere else;
* it answers only this documentation - the published site, and pages served from your
  own machine. Any other website open in your browser is refused before the broker is
  contacted. `--allow-origin` adds another origin;
* it never reads a username or a password, and logs nothing it relays. They travel
  inside MQTT's own CONNECT packet, which passes through untouched. To be able to say
  whether a login worked, it looks at two things only: the flag bits that say a
  username and a password are *present*, and the broker's one-byte answer. Credentials
  in the address given on the command line are dropped;
* an `mqtts://` broker is reached over TLS with the certificate **verified** - give
  `--cafile` for a private CA. There is no switch to skip verification;
* it is for **testing and demonstration**, like this page. A supervisor's phone cannot
  reach a relay on your laptop; for that the broker needs its own WSS listener.

Its window says what happened to each login, which is the quickest way to tell a
bridge problem from a broker one:

```text
21:18:06  #3 open    https://sengphirum.github.io -> mqtt://broker.example.com:1883
21:18:06  #3 login   REFUSED by the broker: not authorised (code 5) - the page sent a
                     username and NO password. Type it in Configure MQTT, then press
                     Save and connect
21:18:06  #3 closed  the broker closed the connection after refusing the login; 35 B
                     to the broker, 4 B back, 0 s
```

`open` means the page reached the bridge and the bridge reached the broker. Anything
after that is the broker's own answer, relayed.

More in [Security](security.md#the-local-bridge-stays-on-your-machine).

### Username and password

Fill them in under **Configure MQTT** and press **Save and connect**. The password is
held in memory only: the field is emptied by every attempt, and after a disconnect, a
refusal or a reload the password is gone. So an empty field next to a username nearly
always means it has to be typed *again* - and both **Connect** and **Save and connect**
stop and ask for it rather than send a username alone. Press **Save and connect** a
second time to go without one, for a broker that really does take a username only.

A login the broker refuses brings this form back with the reason at the top of it,
including whether a password was sent at all.

Give the page **its own user** on the broker where you can, rather than the device's.
Some brokers treat the username as the client identity, and then the page and the
device logging in as one user throw each other off the broker in turn - the page will
not stay connected and the device's alerts never arrive. A user that can only read is
also all a dashboard should have.

If the broker restricts topics per user, that user needs permission to *subscribe* to
the alert topic and to the status topic. It needs nothing else: this page never
publishes. A refused alert topic stops the connection and names the topic; a refused
status topic leaves the page live and says the online/offline dots will stay grey.

## What each card shows

| Field | Meaning |
| --- | --- |
| the name | the device's **remark** - "Driver A", "Van 3" - or its device id when it has no remark |
| the dot | green online, red offline, grey no status message seen yet. Offline comes from the Last Will: the broker publishes it when the device stops answering, so it distinguishes "no alerts because the driver is fine" from "no alerts because the device fell off the network" |
| the number | the fused drowsiness risk from the device's last alert, `0.00`-`1.00` |
| last alert | the alert type and its severity |
| last seen | when **this page** last received something from that device |
| PERCLOS | share of the measurement window the eyes were closed for, at the moment of the alert |
| alerts | how many this page has seen, and the device's own running total since its last boot. The second number is larger because it counts alerts nobody was watching for |
| uptime | the device's uptime at the moment of the alert |

The **event timeline** is the same information in arrival order, with the device's own
timestamp when it had one. It usually does not: there is no real-time clock on the
board, so unless something has set the clock the device publishes an empty `ts` and
the page shows the uptime instead. This is deliberate - see the
[payload schema](reference/device-api.md#the-alert-payload).

## What it does not do

* **It never publishes.** This page subscribes and acknowledges; it sends no commands
  to any device. A drowsiness alarm a dashboard can reconfigure - or mute - is a much
  larger safety argument than anything here needs.
* **It stores nothing on a server.** Everything is in the tab. Closing it loses the
  history; there is no backend to lose it from. The optional
  [local bridge](#the-local-bridge) is a relay on your own machine, not a server of
  this project's: it stores nothing either, and nothing passes through anywhere else.
* **It never stores a password.** The host, port, path, topic and client id are
  remembered in your browser's local storage so you do not retype them at every
  demonstration. The password is held in a variable for the life of the tab, the field
  is emptied when you connect, and nothing writes it anywhere. One that arrives inside
  a pasted address is treated the same way, and the address box is rewritten without
  it. It is also forgotten when you disconnect and when the broker refuses it.

## How it works, and why there is no MQTT library in it

A browser cannot open a raw MQTT socket, so this speaks MQTT over WebSocket - and it
speaks it itself, in about two hundred lines of `docs/assets/js/fleet.js`, rather than
loading a client library from a CDN. Three reasons:

1. This page is published under the project's own domain and its only job is to
   display a driver's alertness state. A third-party script on that page means a third
   party can change what it does, for every reader, forever.
2. It has to be testable. `tests/fleet_page_harness.mjs` drives the codec against byte
   sequences from the MQTT 3.1.1 and 5 specifications; a wrapped library would have
   moved that test to "we called the library correctly".
3. The subset needed is small and closed: CONNECT, SUBSCRIBE, receive PUBLISH,
   acknowledge it, PINGREQ, DISCONNECT. This page never publishes, which is most of
   what an MQTT client is for.

### Everything from the broker is treated as hostile

On the default broker, anyone can publish anything to the topic you are watching. So:

* every string is length-capped and stripped of control characters, C1 codes,
  zero-width characters and the bidirectional overrides that would otherwise let a
  remark reverse the rendering of the rest of the page;
* every number is coerced and clamped - a `risk` of `1e308` becomes `1`, a `NaN`
  becomes `0`;
* a payload that is not a JSON object, or whose `schema` is not
  `drowsyguard.alert.*`, is **rejected and counted** rather than rendered. A steady
  rejection rate is information: it means somebody else is publishing to that topic;
* every value reaches the page through `textContent`. There is no `innerHTML` in
  `fleet.js`, which is the only structural guarantee available against a page whose
  job is to render strings a stranger chose;
* duplicates are dropped by `event_id`. QoS 1 is at-least-once, and a reconnect
  redelivers whatever the broker still holds, so the same alert arrives more than once
  as a matter of course.

### Troubleshooting

A browser reports every WebSocket failure as the same empty event - a reason would be
a cross-origin information leak. So the page reports the one thing it can observe,
which is **how far the attempt got**, and that is usually enough to name the cause.

| The page says | Cause |
| --- | --- |
| "The WebSocket never opened" | nothing answered a WebSocket handshake at that host, port and path. A wrong port is the usual one - it has to be the broker's WebSocket listener, not the 1883 or 8883 the device uses |
| "Nothing on port *n* answered a WebSocket handshake" | the same, and the page knows why: the port came from a pasted `mqtt://` address. Put the WebSocket listener's port in the **Port** field |
| "the browser blocked the plaintext ws:// connection" | `ws://` from an HTTPS page. Use WSS, or open the page from `./plxy.sh docs-preview` |
| "The socket opened, then closed before the broker answered" | a WebSocket server is there and did not accept the MQTT CONNECT. Try the other protocol version |
| "nothing answered the MQTT CONNECT within 10 s" | the port accepts WebSocket and is not an MQTT broker - typically a reverse proxy pointed at the wrong backend |
| "Connection refused: bad username or password" | what it says. When it adds "No password was sent", the password was simply not typed again - it is never stored |
| "The broker refused the subscription to ..." | the user may connect but may not read that topic. On a shared broker, the topic is restricted |
| live, with "The broker refused the status topic" | alerts will arrive; the online/offline dots will not, until that user may read the status topic |
| "The broker accepted this connection and closed it *n* s later", then "Stopped after 3 tries" | the broker sees this page and another client as the **same client** and keeps only the newer one - so each reconnect also knocks the other off, which is why a device's alerts never arrive. Either they share a client id, or the broker uses the *username* as the client id and both log in as one user. See [Troubleshooting](troubleshooting.md#the-fleet-monitor-connects-then-drops) |
| "The broker stopped answering pings" | the connection died without either end being told, which a NAT or a forwarded port does to an idle link. The page reconnects by itself |
| "Nothing answered at ws://127.0.0.1:8765, on this machine" | the [local bridge](#the-local-bridge) is not running - or, from the published page, the browser was not allowed to reach it |
| "The local bridge is running, but it could not reach the broker" | the bridge itself said so. Its window gives the reason: the address it was started with, or no route from this machine |
| connects, then nothing arrives | the topic does not match. Copy it from the device rather than retyping it; a `+` in the wrong level matches nothing |
| "messages rejected" climbing | something else is publishing to that topic. On the public broker, that is somebody else's project |
| a device stuck at "no status message seen" | its Last Will is off, or its status topic is not the one this page subscribed to |

More in [Troubleshooting](troubleshooting.md#mqtt-and-the-fleet-monitor).
