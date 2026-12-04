---
title: Troubleshooting
---

# Troubleshooting

Start here, then follow the link. The exhaustive symptom table for the hardware
build lives in [Toolchain and firmware install §9](HARDWARE_SETUP.md#9-troubleshooting),
and the tutorial has its own at
[Hardware setup §13](tutorials/hardware-setup/README.md#13-troubleshooting).

```bash
./plxy.sh doctor      # toolchain, serial port, built binary, and the live device
```

`doctor` answers most "which half is broken" questions in one pass.

## Toolchain

### `idf.py` is not found, or works in one terminal but not another

`export.ps1` is per-session, not permanent. Re-run it in each new terminal — and
do not add it to your PowerShell profile. Better: use `./plxy.sh`, which sets up
the environment itself.

### "ESP-IDF Python virtual environment not found"

`export.ps1` derives the virtualenv name from whichever `python` is first on
`PATH`. This project ships a `.venv` on Python 3.13, so export computes
`idf5.5_py3.13_env` — an environment that was never installed — and reports a
missing virtualenv rather than a shadowing problem.

`./plxy.sh` works around this by scrubbing the project tree off `PATH` and asking
`idf_tools.py` for the real environment. Use it instead of calling `idf.py`
directly.

### "MSys/Mingw is not supported"

ESP-IDF refuses to run under Git Bash, and the guard is correct: MSYS rewrites
path-shaped arguments as they cross into native processes. `./plxy.sh` keeps the
bash front end and hands the build to PowerShell.

## Flashing and boot

### `Failed to connect ... Wrong boot mode detected (0x28)`

This board's UART bridge drives EN but not GPIO0, so no reset sequence can put
the chip into download mode on its own. `./plxy.sh flash` drives the lines
directly via `scripts/board_reset.py`. If that still fails: hold **BOOT**, tap
**RESET**, release **BOOT**, and reflash.

### The monitor shows nothing but `waiting for download`

You are on the **native USB-Serial/JTAG** interface, which re-enters the ROM
loader after every reset on this board — `rst:0x15 (USB_UART_CHIP_RESET)`,
`boot:0x22 (DOWNLOAD(USB/UART0))`.

Two traps compound it:

- pyserial raises DTR and RTS on `open()` under Windows. DTR drives GPIO0 and RTS
  drives EN, so simply opening the port reboots the chip into the loader. The
  port must be opened with `dtr=False`/`rts=False` set **before** `open()` —
  which `idf.py monitor` does not do.
- A raw `setRTS()` is not enough on `usbser.sys`: the set-control-line-state
  request only goes out when DTR is written too, so hand-rolled reset pulses
  silently do nothing.

`./plxy.sh port` says which interface the cable is in. Prefer the CH343 bridge.

### The saved Wi-Fi network vanished after using a serial monitor

Attaching a serial listener to the CH343 port **while the application is running**
can register as a BOOT press: the bridge drives GPIO0, and depending on how the
port is opened the line can sit in the "pressed" state for as long as the port is
held. After five seconds that is exactly the deliberate BOOT-hold gesture, and the
board clears its stored station credentials — the log says so
(`BOOT held 5 s - clearing the Wi-Fi credentials`). Observed from software on
2026-09-05; only Wi-Fi is cleared, never MQTT settings, identity, or captures.

The protection in the button watcher covers a monitor attached *at boot* (the pin
never rises, so no press is believed) but not one attached mid-run. Until that
changes: read logs by resetting first (`python scripts/board_reset.py COM9` boots
the app and prints the banner), keep passive listening sessions short, and if the
board drops off your network after a serial session, re-enter the credentials on
the Wi-Fi card at `http://192.168.4.1/`.

### `ov3660: Mismatch PID=0x5640` in the boot log

**Expected, not a fault.** The board is sold with an OV3660 but ships an OV5640;
that line is the OV3660 driver declining the part, immediately followed by
`camera: Detected OV5640 camera`. Both drivers are pinned in
`sdkconfig.defaults` so a component default change cannot turn this into what
looks like a dead sensor.

### `esp_camera_init failed`

| Code | Cause |
| --- | --- |
| `0x105` `ESP_ERR_NOT_FOUND` | ribbon half-seated, PSRAM off, or the wrong pin map |
| `0x101` `ESP_ERR_NO_MEM` | PSRAM not enabled — needs `CONFIG_SPIRAM=y` **and** `CONFIG_SPIRAM_MODE_OCT=y` |

After a `fullclean`, also check the three `CONFIG_OV*_SUPPORT` entries: a
sensor-support regression reads exactly like a bad ribbon.

## Flashing from the browser

### The board does not appear in the browser's port picker

In order of how often it is the cause:

1. **A charge-only USB cable.** No data pins, so nothing enumerates anywhere — check
   whether the board shows up in Device Manager or `ls /dev/tty*` at all before
   blaming the page.
2. **The wrong USB socket.** These boards have two. Use the one wired to the
   ESP32-S3's native USB, not the UART bridge, if the picker stays empty.
3. **Not in download mode.** Hold **BOOT**, tap **RESET**, release **BOOT**, then click
   Install again. On this board a normal reset can leave the chip in the ROM loader
   anyway, which is harmless here — the loader is what the installer wants.
4. **Linux permissions.** `sudo usermod -aG dialout $USER`, then log out and back in.

### The Install button never appears

The page fetched no manifest. Two possibilities, and the status line above the button
says which:

- *No published build (http 404)* — there is no GitHub release to serve. This is the
  expected state until somebody pushes a `v*` tag: the release workflow only publishes
  on a tag, and the documentation deployment copies the assets out of the **latest
  release** into `site/firmware/`. A green firmware run on a pull request builds and
  verifies but deliberately publishes nothing. Until then, use
  [flash it yourself](getting-started/install-esp32.md#flash-it-yourself-instead).
- *Web Serial unsupported* — you are on Firefox or Safari. There is no extension or
  flag that adds it; use Chrome or Edge, or flash manually.

!!! note "Publishing a build"
    Either route runs *Build and publish firmware*, which builds in Espressif's
    container at the pinned IDF, checks the app fits its partition, verifies the merged
    image byte-for-byte against its parts, validates the manifest, and creates the
    release. Finishing that run re-triggers the documentation deployment, which picks
    the assets up — so the install page starts working a few minutes later without
    anyone editing a page.

    - **Push a tag:** `git tag -a v0.1.0 -m "…" && git push origin v0.1.0` on `main`.
    - **Or from the Actions tab**, when you cannot push a tag — a fine-grained token
      without that permission, a protected-tag ruleset, an automation environment
      scoped to branches: *Actions → Build and publish firmware → Run workflow*, pick
      `main`, set **version** to `v0.1.0` and tick **publish**. The release step
      creates the tag itself at the commit it built, with the workflow's own token.

    A run with **publish** ticked but **version** left blank builds a `dev-<sha>`
    **prerelease**. That is deliberate: GitHub excludes prereleases from "latest", and
    the documentation site serves the latest release — so an unnamed build can be
    downloaded from the Releases page but is never offered to a visitor's board.

### The install fails part way through

Try a shorter or better-quality cable first, then a different USB port, and prefer a
port on the machine over one on a hub. The merged image is 3.4 MB and a marginal
cable that survives enumeration can still drop a bulk transfer.

If it consistently fails at the same point, the board's flash may be smaller than the
16 MB the partition table assumes. `python -m esptool --chip esp32s3 flash_id` prints
the real size.

### It flashed, but the board does nothing

Expect a three-note rising chime within a couple of seconds of the reboot. If there
is no chime and no `DrowsyGuard-` SSID, connect a serial monitor and read the boot
log — `./plxy.sh monitor`, or any terminal at 115200 baud. A board that flashed
successfully and boots into nothing usually means the image landed at the wrong
offset, which the browser installer cannot do (it writes one merged image at 0) but a
hand-typed `esptool` command can.

## The device

### The page says "no driver" while somebody is sitting there

The gate refused every candidate. The **driver** pill and the `face.reject` field name
which check failed, and each one has a different fix:

| Reject | What it means | What to do |
| --- | --- | --- |
| `score-too-low` | The detector's own confidence is under 0.55. | Almost always light. Check the `light` pill: below about 40 the frame is too dark for the detector, whatever the geometry looks like. |
| `face-too-small` | The face box is under 10% of the frame's short side. | The driver is too far from the camera for the eye crop to contain an eye. Move the board closer or reduce the field of view. |
| `face-too-large` | Over 95%. | Something is up against the lens. |
| `box-not-head-shaped` | The box aspect ratio is outside 0.55–1.80. | Usually a hand or a forearm. If it happens to a real face, it is at the frame edge and half cropped. |
| `nose-outside-eye-pair`, `mouth-too-narrow`, `mouth-too-wide` | The five landmarks do not describe a face. | Expected on hands, headrests and phones. On a real face it means the landmarks are badly fitted — check the overlay on the preview. |
| `roll-too-steep` | Head tilt past 45°. | A genuinely extreme pose, or the mirror bug returning; see `behavior_orient_landmarks()`. |
| `moved-too-far` | Plausible, but not where the tracked face was. | Correct behaviour when a passenger leans in. If it fires on the driver, the frame rate has collapsed far enough that a head moves more than a box width between detections. |

If every candidate reads `ok` and the driver still is not present, the track has not
confirmed yet — presence needs two consecutive agreeing detections, which is about
0.4 s at 15 fps.

### "No driver detected" fires while someone is driving

The driver is present but not *confirmed* for at least three seconds at a stretch.
Check the **driver** pill: if it flickers between `driver present` and `empty Ns`, the
detector is dropping the face repeatedly rather than the gate rejecting it. Raise the
threshold, or turn the alert off, from the dashboard's `/config` endpoint
(`no_driver_after`, `no_driver_alert`) — see
[Configuration](configuration/index.md#the-no-driver-alert).

### "No driver detected" never fires on an empty seat

Three things suppress it deliberately, and the status page says which:

- `presence.health` is not `ok` — the camera or the models are down, and a fault is
  never reported as an absence.
- `presence.state` is `warmup` — the first five healthy seconds after boot or after a
  fault clears are not trusted.
- Something in the frame is being confirmed as a driver. Check `face.reject`; a
  headrest that passes the gate is a real bug and worth reporting with a snapshot.

### A microsleep is announced late when the mouth is open

By design. A closure that begins with the mouth flung wide has to outlast
`REFLEX_MAX_S` (1.2 s) rather than `MICROSLEEP_MIN_S` (1.0 s) before it counts,
because an involuntary reflex shuts the eyes and opens the mouth in one movement
and duration alone cannot tell the two apart. If the extra 200 ms matters more to
you than the false alarms it prevents, lower `REFLEX_JAW_DELTA` toward
`JAW_OPEN_DELTA` in `behavior.h` — but expect a yawn with the eyes shut, and any
sudden reflex, to start announcing itself as a microsleep.

### No `DrowsyGuard-` SSID anywhere

The radio never started. Look for `wifi: SoftAP ... up` in the log — if PSRAM
failed first, fix that, because the Wi-Fi stack allocates from it.

### The SSID is visible but the phone refuses to join

`WIFI_AP_PASSWORD` is shorter than 8 characters. WPA2 requires 8+.

### Joined, but the page times out

The address is `http://192.168.4.1/` — not `https`, and not a `.local` name.

### The preview is stuck on "opening live stream"

Another viewer holds the single stream slot. Close the other tab, or switch the
page to **Use still photos**.

### The board is silent

Work down in this order:

1. `./plxy.sh alert drowsy` — read the JSON it returns. `"played": false` means
   the firmware never started playback; `"source"` tells you whether it used an
   SD-card clip or the embedded English fallback.
2. `./plxy.sh status` and check `alert.muted`.
3. If the log says `output=buzzer`, the I²S channel failed to initialise — check
   `AUDIO_PIN_*` against the reserved pins.
4. If the log says `output=I2S/MAX98357A`, it is wiring: check GND and VIN, then
   measure the amplifier's `SD` pin — below 0.16 V is shutdown.
5. A loud hiss instead of a tone means there is no common ground between the
   board and the amplifier. Very quiet output usually means `VIN` is on 3V3
   rather than 5V.

Full detail: [Voice alert hardware](VOICE_ALERT_HARDWARE.md).

### `fps` is far below 15

Check `CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_240`, and lower the stream rate on the
page — re-encoding frames the camera has not replaced only burns CPU.

### The alarm is twitchier (or lazier) than it was

Frame rate changed. `required` and `cooldown` are counted in frames but were
chosen as durations, so `main.cpp` re-derives them from the measured rate once a
second. If you bypassed `retune_for_fps()`, that coupling is back. See
[Configuration](configuration/index.md#risk-and-timing-mainmaincpp).

## Wi-Fi { #wi-fi }

### The scan finds nothing

The ESP32-S3 radio is **2.4 GHz only**, so a 5 GHz network is invisible to it — check
the phone or router is not offering only 5 GHz. A hidden network is also absent by
design: it does not broadcast its name, so type the SSID in by hand instead of picking
it from the list.

If the list is empty *and* the page said "The device did not answer", the scan buffer
could not be allocated at boot. The log says so
(`wi-fi scan buffer unavailable`); typing the SSID in still works.

### The page freezes for a couple of seconds when scanning

Expected. One radio, one antenna, and a scan walks every channel — so the access point
this page is served over stalls while it does. It resumes on its own, disconnects
nobody, and does not touch the camera, the detector or the alerts: those run on the
other core and never wait on the radio.

### It says "the password was refused" and keeps retrying

That is 802.11 reason 15 or 2, and it means what it says. Reopen **Wi-Fi settings**
and retype the password — the box opens empty because the device never hands a stored
passphrase back, so an empty box means "keep the wrong one". Watch for a network that
is WPA3-only: this radio negotiates WPA2, and some routers reject rather than fall
back.

The backoff doubles from 2 s to a minute, so a device that looks idle is usually just
waiting. **Reconnect now** skips the wait.

### It says "no access point with that name is in range"

Reason 201: the SSID is not being heard at all. Either the network is gone, or it is
5 GHz, or the SSID has a typo — scan again and pick it from the list rather than
retyping it. Note that an SSID is 32 **bytes**, so a name in Khmer or with an accent
runs out sooner than it looks.

### It joined, but the tooling still cannot reach it

Read the address from the Wi-Fi card or `net.sta_ip`, and point the tooling at it with
`PLXY_HOST=10.0.0.42 ./plxy.sh watch`. On a guest network with client isolation the
device is joined and reachable by nothing — that is the router's setting, not the
board's. The access point is still up either way, so `192.168.4.1` keeps working.

### The Wi-Fi card says the reset button is "not armed"

Something is holding GPIO0 low, and it is almost always a serial monitor: this board's
auto-reset lines are inverted, so opening a port pulls BOOT down. Close the monitor,
or press and release BOOT once — the watcher arms on the first clean release. It
refuses to act on a press it never saw begin, which is the whole reason a plugged-in
cable cannot erase your credentials.

### I held BOOT for five seconds and nothing was erased

Check the serial log. `BOOT released - nothing was changed` means the hold was short —
the warning fires at two seconds and the erase at five. `GPIO0 has been low since
boot` is the case above. And nothing happens at all in the first three seconds after
a reset, so a hold started during boot has to be released and repeated.

### The device forgot its network after a reboot

Check `nvs` in `GET /api/wifi`. `false` means the settings partition is unusable, so
nothing saved there survives a power cycle — erase and reflash
(`./plxy.sh flash`) and check the partition table. If `nvs` is `true` and the record
still vanished, the stored blob failed its checksum on the way back in and the device
came up provisioning on purpose: a half-read passphrase is a device that will not join
and cannot say why.

## MQTT and the fleet monitor { #mqtt-and-the-fleet-monitor }

### Saving the MQTT settings reboots the board

Fixed on 2026-09-05 — update the firmware. On builds before that date the control
web server ran on a 6 kB task stack and the `/api/mqtt` handler chain needs ~7 kB,
so every save (and occasionally just opening the settings) overflowed it and
panicked the board. The confusing half of the symptom is that the settings *stick*:
they reach NVS before the crash, so after the reboot the new configuration is in
force even though the page never showed success. The stack is 8 kB now.

### The MQTT card says "off" and nothing publishes

Publishing is off until it is switched on — that is the default, and deliberately so.
Open **Configure MQTT**, tick *Publish alerts to a broker*, and save. The card then
shows a connection state instead of "off".

### It never leaves `connecting`, or the state flips between `connecting` and `backoff`

The device cannot reach the broker. Check in this order, because each answer rules out
the ones below it:

1. **Is there a route at all?** The board's own access point has no path to the
   internet. `net.sta` in `/api/status` must be `true` for a broker that is not on the
   same Wi-Fi. Fill in **Wi-Fi station** at the bottom of the same modal.
2. **Did the station side actually join?** `net.sta_ip` should not be `0.0.0.0`. A
   wrong passphrase looks identical to a wrong SSID from here; the serial log names the
   SSID it is trying.
3. **Is the port right for the transport?** TLS on 1883 fails with a transport error
   that names TLS rather than the port. EMQX: 1883 TCP, 8883 TLS, 8083 WS, 8084 WSS.
4. **Read `mqtt.error`.** `broker refused the connection (return code 5)` is *not
   authorised* — wrong credentials, or a broker that requires them. `return code 4` is
   a bad username or password. A `transport error` with an `esp-tls` code is the
   handshake, not the credentials.

### `transport error (esp-tls 0x8010, ...)` on a private broker

Certificate verification failed. With no certificate pasted, TLS verifies against the
Mozilla root bundle in flash, which will not have signed a self-signed or internal CA.
Paste that broker's **CA certificate** into the modal. To confirm that is the cause
first, tick *Skip TLS certificate verification* — if it connects, the certificate is
the problem. Untick it afterwards; that setting is
[encrypted but unauthenticated](security.md#mqtt-alerting-leaves-the-vehicle).

### "that is a private key, not a certificate"

You pasted a key into the CA box. It is refused rather than stored, because a stored
key is useless and would leave you believing the broker was authenticated. Paste the
broker's CA certificate — the `-----BEGIN CERTIFICATE-----` block.

### `buffered: N waiting` and the number keeps growing

The device is queuing alerts because it cannot publish. Everything local still works —
the speaker sounds, captures are written. When the count reaches 16 the **oldest**
alert is discarded and `dropped` starts climbing; that is the designed behaviour, not
a fault. Fix the connection and the buffer flushes on the next successful connect.

### `dropped / dup` is non-zero

`dropped` counts alerts evicted from a full outbox: the broker has been unreachable for
long enough to fill sixteen slots. `dup` counts duplicates suppressed by event ID,
which is normal after a reconnect — QoS 1 is at-least-once by definition.

A non-zero `rejected` (shown in brackets) means the capture loop could not hand an
alert over because the outbox lock was busy. It should be zero always; the critical
section is a 96-byte copy. If it is not, something is holding that mutex far longer
than it should.

### The fleet monitor will not connect { #the-fleet-monitor-will-not-connect }

A browser deliberately says nothing about why a WebSocket failed — a reason would be a
cross-origin information leak. So the page reports **how far the attempt got**, which
it can observe, and each stage has a different cause.

**"The WebSocket never opened"**, or **"Nothing on port *n* answered a WebSocket
handshake"** — nothing at that host, port and path speaks WebSocket. In order of
likelihood:

1. **The port is the broker's TCP listener.** `mqtt://host:1883` is the address the
   *device* uses; a browser cannot open a raw MQTT socket and needs the broker's
   WebSocket listener, which is a different port. EMQX: 8083 for WS, 8084 for WSS, at
   `/mqtt`. Mosquitto: whichever `listener` is set to `protocol websockets`. When the
   port came from a pasted `mqtt://` address, the page says so in as many words.
2. **The WebSocket port is not reachable.** A broker behind a router or a port-forward
   needs that port forwarded too. Forwarding only the TCP listener is why a device
   connects and the page does not.
3. **WSS to a bare IP address.** The certificate has to be issued for that address, and
   most are issued for a name. Use the broker's host name.
4. **The broker does not offer WebSocket at all.** A broker with only 1883 and 8883
   open cannot be reached from a browser directly. The
   [local bridge](#the-local-bridge) is for exactly this.

**"the browser blocked the plaintext ws:// connection"** — the published documentation
is served over HTTPS, so a plaintext WebSocket is refused before it is attempted. Use
**WSS**, or run `./plxy.sh docs-preview` and open the page from
`http://127.0.0.1:8001/`, where `ws://` is allowed. That second route is the practical
one for a broker with no certificate.

**"The socket opened, then closed before the broker answered"** — a WebSocket server
is there, and it did not accept the MQTT CONNECT. Switch between MQTT 3.1.1 and MQTT 5.

**"nothing answered the MQTT CONNECT within 10 s"** — the port accepts WebSocket and is
not an MQTT broker. A reverse proxy pointed at the wrong backend looks like this.

**"Connection refused: bad username or password"** — what it says, with one addition
worth reading: when it ends "No password was sent", the password was not wrong, it was
missing. The page never stores one, so it has to be typed again after a disconnect or a
reload. **Connect** asks for it in that case rather than sending none.

### The broker logs "using TLS to connect to a non-TLS listener"

Mosquitto writes this pair when the fleet monitor is given `wss://` and the port of
the broker's plain MQTT listener:

```text
Client from 192.0.2.1:57021 appears to be using TLS to connect to a non-TLS listener.
Client 192.0.2.1 [192.0.2.1:57021] disconnected: protocol error.
```

It is not a wrong setting on the page. `wss://` is TLS *and* WebSocket, and that
listener is neither — it is the one the device uses with `mqtt://`. Switching the page
to `ws://` only changes the log to a bare `protocol error`, because the listener still
is not a WebSocket one.

Two ways out:

1. **Give the broker a WebSocket listener.** Two lines in `mosquitto.conf` and a
   restart — and, behind a router, a second forwarded port:

    ```text
    listener 9001
    protocol websockets
    ```

    Then point the page at `ws://` and that port, from `./plxy.sh docs-preview`. The
    published page needs `wss://`, which needs a certificate on that listener issued
    for the broker's host name.

2. **Leave the broker alone and use the local bridge.**
   `./plxy.sh fleet-bridge mqtt://host:port` relays `ws://127.0.0.1:8765` to the
   listener the broker already has. See
   [A broker with no WebSocket listener](fleet-monitoring.md#the-local-bridge).

### The local bridge { #the-local-bridge }

**"Nothing answered at ws://127.0.0.1:8765, on this machine"** — the bridge is not
running. Start it with `./plxy.sh fleet-bridge mqtt://host:port` and leave that window
open; it runs until <kbd>Ctrl</kbd>+<kbd>C</kbd>. From the *published* page there is a
second cause that looks identical: the browser asks whether the site may connect to
apps on your device, and a refusal — or a prompt that was dismissed — blocks the
connection. Allow it in the site's permissions, or open the page from
`./plxy.sh docs-preview`, which is never asked.

**"The local bridge is running, but it could not reach the broker"** — the WebSocket
side is fine and the TCP side is not. The bridge's window has the reason on the line
that starts `could not reach`: a mistyped address, no route from this machine, or — for
`mqtts://` — a certificate that did not verify (`--cafile` takes a private CA).

**The bridge prints `refused a page from ...`** — a page that is not this documentation
tried to use it, and was turned away before the broker was contacted. If that page is
yours, start the bridge with `--allow-origin https://your.site`.

**`cannot listen on 127.0.0.1:8765`** — something else has that port. Start the bridge
with `--port` and another number, and put the same number in the page's **Port** field.

**The bridge prints `login REFUSED by the broker`** — the bridge worked. The page
reached it, it reached the broker, and the broker turned the login down; the line says
why, and whether the page sent a username and a password at all:

```text
#3 login   REFUSED by the broker: not authorised (code 5) - the page sent a username
           and NO password. Type it in Configure MQTT, then press Save and connect
```

"NO password" is the common one and is not a wrong password. The page never stores it:
the field is emptied by every attempt and the password is forgotten after any failure,
so it has to be typed again. **Configure MQTT**, type it, **Save and connect**. With "a
username and a password", one of the two is wrong or that user may not connect — the
broker's own log will say which.

**The bridge prints only `closed ... the broker closed the connection; 35 B to the
broker, 4 B back`** — an older copy of the bridge, saying the same thing in numbers.
Four bytes back is the broker's answer to a login, and it hung up straight after, so
the login was refused. A login that carries a username and a password is longer than
that: 12 bytes of header, plus each of the client id, the username and the password
with two bytes of length in front.

**`closed ... without answering the login`** — the broker hung up on the CONNECT
without replying. Switch the page between MQTT 3.1.1 and MQTT 5.

### The fleet monitor connects, then drops

**"The broker accepted this connection and closed it *n* s later"**, then
**"Stopped after 3 tries"** — the login works and the connection will not stay up. In
the bridge's window the same thing reads `login accepted by the broker` followed by
`closed an ACCEPTED session after 7 s`, over and over.

A broker keeps **one connection per client**. When a second connection arrives claiming
to be the same client, it closes the first without saying why, and the client that was
thrown off reconnects and returns the favour. So the broker is seeing this page and
something else as the same client — and when the something else is a device, **the page
is knocking the device off the broker** every time it reconnects. That is also why the
device's alerts and its **Test publish** never show up here: the device is only
connected while the page is not. The page stops after three in a row for that reason.

Two ways it happens, and the broker's own log tells them apart. Mosquitto writes
`Client NAME already connected, closing old connection.` each time:

1. **`NAME` is a client id** — the page and the other client were given the same one.
   The usual way is typing a device's id into the page's **Client ID** field. That
   field names *the page*, not the device to watch; the device to watch is chosen by
   the **topic**. Put back a client id of the page's own — clear the field and reload,
   and it generates one. A second tab of the fleet monitor in the same browser shares
   its client id too, so close one.

2. **`NAME` is the username** — the broker is configured to use the username as the
   client id (Mosquitto: `use_username_as_clientid true`), so *every* client that logs
   in as that user is the same client, whatever client id it sends. The device and the
   page cannot share a login on such a broker. Create a second user for the page — it
   needs only to *read* the alert and status topics:

    ```bash
    mosquitto_passwd /etc/mosquitto/passwd fleetmonitor
    ```

    and, if the broker has an ACL file, give it read access and nothing else:

    ```text
    user fleetmonitor
    topic read plxy/drowsyguard/#
    ```

    Reload Mosquitto, then log the page in as that user. Turning
    `use_username_as_clientid` off works as well, but separate users are the better
    arrangement regardless: a dashboard should not hold credentials that can publish.

With MQTT 5 selected on the page the broker says "session taken over" outright, and the
page stops at once instead of after three tries.

**"The broker stopped answering pings"** — the connection died without either end
being told, which a NAT or a forwarded port does to an idle link. The page notices
within a minute, drops the dead socket and reconnects by itself.

### The fleet monitor connects, but no cards appear

The topic does not match. Copy it from the device's modal rather than retyping — the
middle of the three, with a `+` where the device id goes. A `+` in the wrong level
matches nothing, silently, which is exactly what this looks like.

Then press **Test publish** on the device. If a card appears, the device is fine and
the earlier silence was simply no alerts firing.

### "The broker refused the subscription"

The broker allowed the connection but not that topic. With a username, that user's
access rules do not let it read the topic — it needs permission to *subscribe* to the
alert topic and the status topic, and nothing else. On a shared broker it is a topic
restriction; use your own.

The page tells the two topics apart. A refused **alert** topic stops the connection and
names the topic. A refused **status** topic leaves the page live and says the
online/offline dots will stay grey.

### "messages rejected" is climbing on the fleet monitor

Something is publishing to that topic that is not a DrowsyGuard alert. On the public
broker, that is somebody else's project — the topics are guessable and the tree is
shared. It is counted rather than hidden precisely so that it is visible.

### A device card is stuck at "no status message seen"

The grey dot means no status document has arrived. Either the device's **Last Will** is
switched off, or the page's status topic is not the one the device publishes to. The
device's modal shows all three topics; the third is the status one.

### Alerts arrive but `ts` is empty and the timeline shows an uptime

Expected. There is no real-time clock on the board, so unless something has set the
clock the device publishes `"ts": ""` and `"ts_source": "uptime"` rather than a
timestamp in 1970. `uptime_ms` is always present and is what to order events by.

### Browser notifications do nothing

The switch asks for permission the first time. If it snaps back off, the browser has
already denied notifications for the site — that has to be reset in the browser's own
site settings; a page cannot re-ask. Sound is independent and needs no permission,
but most browsers only allow audio to start from a click, which is why toggling it
plays one tone immediately.

## The desktop toolkit

### The webcam runs at 1 fps

On Windows, the installed `drowsyguard` console-script launcher can throttle
capture. Use the module form instead:

```bash
python -m drowsyguard.cli live
drowsyguard camera-test --index 0 --frames 20   # benchmark the backends
```

The dashboard also warns when capture is abnormally slow.

### `prepare` refuses to run

Splitting into a non-empty output would leave the previous split's files in place
and put one subject in two splits. Pass `--overwrite` if that is what you mean.

### Accuracy looks impossibly good

You probably split over DDD's flat class folders. That puts the same face — and
adjacent frames of one video — in both train and test. Use `import-ddd`, then
`prepare`. See [Datasets](guide/datasets.md#driver-drowsiness-dataset-ddd).

### `esp_ppq: OPTIONAL/MISSING`

Expected until you need `.espdl` quantization. Nothing else requires it.

### `./plxy.sh test` skips `test_mqtt_config.py`

It needs a host C++ compiler to build `mqtt_config.cpp` and `device_config.cpp`. Same
cause and same fix as the parity tests below: install a compiler, or
`pip install -e ".[dev]"` for `ziglang`.

### `./plxy.sh test` skips the firmware tests

`no host C++ compiler`. Several tests compile `firmware/esp32s3/main/*.cpp` on the
host and drive it against the Python implementations; without a compiler they skip,
which for a parity check is the same as not having one. `pip install -e ".[dev]"`
installs `ziglang`, a C++ compiler shipped as a wheel, which is enough.

`esptool is not installed` skips the web-installer merge tests for the same reason and
the same fix.

### `./plxy.sh test` fails in `test_firmware_parity.py`

The `RiskFilter` defaults in `firmware/esp32s3/main/risk_filter.h` and
`src/drowsyguard/risk.py` disagree. That test parses the C++ constructor
signature on purpose — change both, or neither.

## The documentation build

### `docs-check` fails on a link

The strict build treats an unresolvable link, a missing anchor and a missing
image as errors. The message names the source file and the target. Links to
files **outside** `docs/` — source files, `PROJECT_STATE.md` — must be absolute
GitHub URLs, because they do not exist in the published site.

### `docs-preview` will not start

Port 8001 is already in use. Pass another: `./plxy.sh docs-preview 8010`.

### The docs toolchain will not install

The docs commands build their own environment in `.venv-docs` from
`requirements-docs.txt`, which is deliberately independent of the project
`.venv`. Delete `.venv-docs` and re-run, or point `PLXY_DOCS_PYTHON` at a working
interpreter. Full detail: [Documentation pipeline](operations/documentation.md).
