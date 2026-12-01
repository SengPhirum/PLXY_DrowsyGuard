#!/usr/bin/env python3
"""A WebSocket front door for an MQTT broker that only has a TCP one.

    python scripts/mqtt_ws_bridge.py mqtt://broker.example.com:1883
    ./plxy.sh fleet-bridge mqtt://broker.example.com:1883

WHY THIS EXISTS
---------------
The fleet monitor (docs/fleet-monitoring.md) is a web page, and a web page cannot
open a raw TCP socket. It can only speak MQTT *over WebSocket*. A broker that offers
`mqtt://host:1883` and nothing else - which is what a broker behind one forwarded
port usually is - cannot be reached from a browser at all, and no setting on the page
changes that.

This is the other way round it: a small relay on the machine the browser is on. The
page connects to `ws://127.0.0.1:8765`, and every byte is passed straight through to
the broker's TCP listener and back. MQTT over WebSocket is exactly MQTT packets
carried in binary frames, so nothing is translated; the broker sees an ordinary MQTT
client, and the page sees an ordinary WebSocket broker.

WHAT IT WILL AND WILL NOT DO
----------------------------
A relay to a broker, listening on a port any program can reach, is a thing worth
being careful with. So:

  * it listens on loopback only. There is no option to change that: the published
    documentation is served over HTTPS and may only open `ws://` to this machine, and
    the local preview is on this machine already, so a wider bind would serve nobody
    this was written for;
  * it relays to ONE broker, the one named on the command line. It is not a proxy a
    page can aim somewhere else;
  * it only answers pages it knows. Any web page open in the browser can try
    `ws://127.0.0.1:8765` - the same-origin policy does not cover WebSockets - so the
    `Origin` the browser attaches is checked: the published documentation, anything
    served from this machine, and whatever `--allow-origin` adds. A browser does not
    let a page forge that header;
  * it never reads a username or a password, and logs nothing it relays. They travel
    inside the MQTT CONNECT packet, which passes through here untouched. Two things
    are looked at so that the log can say whether a login worked: the flag bits in
    that packet's header that say a username and a password are PRESENT, and the
    broker's one-byte answer. See LoginWatch for how little that is. A credential
    given in the address on the command line is dropped, unprinted - the page sends
    its own;
  * it has no dependencies. The WebSocket side is written out below, in the same
    spirit as the MQTT client in docs/assets/js/fleet.js and for the same reason: it
    is a hundred lines, and it is tested byte for byte in tests/test_mqtt_ws_bridge.py
    rather than trusted.

It is a tool for testing and demonstration, like the page it serves. A fleet that
supervisors watch from their phones needs the broker's own WSS listener and a
certificate, not a relay on a developer's laptop.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import re
import ssl
import struct
import sys
import time
from dataclasses import dataclass, field

# --- what the page and this script have to agree on -------------------------------- #
# Both are pinned against docs/assets/js/fleet.js by tests/test_mqtt_ws_bridge.py.
DEFAULT_PORT = 8765
# A close code from the range RFC 6455 leaves to applications. It tells the page the
# one thing only this process knows: the WebSocket was fine, and the BROKER could not
# be reached. Without it that reads as "the broker hung up", which sends people to
# check a password.
CLOSE_UPSTREAM_FAILED = 4502

# The published documentation. Pinned against mkdocs.yml's site_url by the tests, so
# moving the site cannot silently lock the page out of its own bridge.
PUBLISHED_ORIGIN = 'https://sengphirum.github.io'

LISTEN_HOSTS = ('127.0.0.1', '::1')
HANDSHAKE_TIMEOUT_S = 10.0
CONNECT_TIMEOUT_S = 10.0
# Far more than an MQTT client of this page ever sends in one frame - its largest
# packet is a SUBSCRIBE - and small enough that a hostile page cannot make this
# process hold much.
MAX_FRAME = 1 << 20
WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

OP_CONT, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA

BROKER_CLOSED = 'the broker closed the connection'
# An accepted session the broker ends sooner than this is called what it nearly always
# is. The same threshold the page uses before it trusts a session (STABLE_MS).
TAKEOVER_S = 20.0

TCP_SCHEMES = {'mqtt': False, 'tcp': False, 'mqtts': True, 'ssl': True, 'tls': True}


# =================================================================================== #
# the broker address
# =================================================================================== #
@dataclass(frozen=True)
class Target:
    host: str
    port: int
    tls: bool
    # True when the address carried a username or password. Reported, never kept.
    had_credentials: bool = False

    def __str__(self) -> str:
        host = f'[{self.host}]' if ':' in self.host else self.host
        return f'{"mqtts" if self.tls else "mqtt"}://{host}:{self.port}'


def parse_target(text: str) -> Target:
    """`mqtt://host:port` into a Target, or ValueError with a sentence worth reading.

    The same forms the fleet monitor's address box takes for a TCP listener, parsed by
    the same rules - credentials end at the LAST "@", because nobody percent-encodes a
    password before pasting it - so one address can be pasted in both places.
    """
    raw = (text or '').strip()
    if not raw:
        raise ValueError('give the broker address, for example mqtt://broker.example.com:1883')

    scheme = ''
    rest = raw
    m = re.match(r'^([A-Za-z][A-Za-z0-9+.-]*)://', raw)
    if m:
        scheme = m.group(1).lower()
        rest = raw[m.end():]
    if scheme in ('ws', 'wss'):
        raise ValueError(
            f'{scheme}:// is already a WebSocket address - put it straight into the '
            'fleet monitor; there is nothing for a bridge to do')
    if scheme and scheme not in TCP_SCHEMES:
        raise ValueError(f'"{scheme}://" is not a broker address - use mqtt:// or mqtts://')
    tls = TCP_SCHEMES.get(scheme, False)

    had_credentials = False
    at = rest.rfind('@')
    if at >= 0:
        had_credentials = True
        rest = rest[at + 1:]
    rest = re.split(r'[/?#]', rest, maxsplit=1)[0]

    port_text = ''
    if rest.startswith('['):
        end = rest.find(']')
        if end < 0 or (rest[end + 1:] and not rest[end + 1:].startswith(':')):
            raise ValueError('that IPv6 address is not closed with a "]"')
        host = rest[1:end]
        port_text = rest[end + 2:]
    elif ':' in rest:
        host, port_text = rest.rsplit(':', 1)
    else:
        host = rest
    if not host or re.search(r'[\s\\]', host):
        raise ValueError('there is no host name in that address')

    if port_text:
        if not re.fullmatch(r'\d{1,5}', port_text) or not 1 <= int(port_text) <= 65535:
            raise ValueError(f'"{port_text[:12]}" is not a port number')
        port = int(port_text)
    else:
        port = 8883 if tls else 1883
    return Target(host=host, port=port, tls=tls, had_credentials=had_credentials)


# =================================================================================== #
# who may use it
# =================================================================================== #
_LOOPBACK_ORIGIN = re.compile(
    r'^https?://(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?$', re.IGNORECASE)


def origin_allowed(origin: str | None, extra: tuple[str, ...] = ()) -> bool:
    """Is this the `Origin` of a page that may use the bridge?

    The whole of the access control, so it is exact on purpose: an origin is compared
    as a whole string, never as a prefix or a suffix. `https://sengphirum.github.io.
    evil.example` and `http://127.0.0.1.evil.example` both begin correctly and are
    both somebody else's page.

    A missing origin is refused, and so is the literal `null`. A browser always sends
    one on a WebSocket handshake; `null` is what a sandboxed frame on ANY website
    presents, so accepting it would accept everyone.
    """
    if not origin:
        return False
    origin = origin.strip().rstrip('/')
    if origin.lower() == 'null':
        return False
    if _LOOPBACK_ORIGIN.match(origin):
        return True
    allowed = {PUBLISHED_ORIGIN.lower(), *(o.strip().rstrip('/').lower() for o in extra)}
    return origin.lower() in allowed


# =================================================================================== #
# WebSocket, the server half - RFC 6455, as much of it as a relay needs
# =================================================================================== #
class HandshakeError(Exception):
    """The opening request was not one this will upgrade. Carries the HTTP answer."""

    def __init__(self, status: int, reason: str, detail: str):
        super().__init__(detail)
        self.status, self.reason, self.detail = status, reason, detail


class ProtocolError(Exception):
    """A frame broke the protocol. Carries the close code to answer it with."""

    def __init__(self, code: int, detail: str):
        super().__init__(detail)
        self.code, self.detail = code, detail


@dataclass
class Request:
    path: str
    headers: dict[str, str] = field(default_factory=dict)

    @property
    def origin(self) -> str | None:
        return self.headers.get('origin')

    @property
    def protocols(self) -> list[str]:
        offered = self.headers.get('sec-websocket-protocol', '')
        return [p.strip() for p in offered.split(',') if p.strip()]


def accept_key(key: str) -> str:
    """The Sec-WebSocket-Accept for a Sec-WebSocket-Key (RFC 6455 section 4.2.2)."""
    digest = hashlib.sha1((key.strip() + WS_GUID).encode('ascii')).digest()
    return base64.b64encode(digest).decode('ascii')


def parse_handshake(raw: bytes) -> Request:
    """The opening HTTP request, or a HandshakeError saying what to answer instead."""
    try:
        head = raw.decode('iso-8859-1')
    except Exception as e:  # pragma: no cover - iso-8859-1 decodes anything
        raise HandshakeError(400, 'Bad Request', 'undecodable request') from e
    lines = head.split('\r\n')
    parts = lines[0].split(' ')
    if len(parts) != 3 or not parts[2].startswith('HTTP/1.'):
        raise HandshakeError(400, 'Bad Request', 'not an HTTP request')
    if parts[0] != 'GET':
        raise HandshakeError(405, 'Method Not Allowed', 'a WebSocket opens with GET')

    headers: dict[str, str] = {}
    for line in lines[1:]:
        if not line:
            continue
        name, sep, value = line.partition(':')
        if not sep:
            raise HandshakeError(400, 'Bad Request', 'malformed header')
        headers[name.strip().lower()] = value.strip()

    if headers.get('upgrade', '').lower() != 'websocket' \
            or 'upgrade' not in headers.get('connection', '').lower():
        # What a browser tab pointed at http://127.0.0.1:8765/ sends. Worth a real
        # sentence: it is the first thing anyone tries, to see whether it is running.
        raise HandshakeError(
            426, 'Upgrade Required',
            'This is the DrowsyGuard MQTT bridge. It is running, and it only speaks '
            'WebSocket: point the fleet monitor at ws://127.0.0.1 on this port.')
    if headers.get('sec-websocket-version') != '13':
        raise HandshakeError(426, 'Upgrade Required', 'only WebSocket version 13')
    key = headers.get('sec-websocket-key', '')
    try:
        if len(base64.b64decode(key, validate=True)) != 16:
            raise ValueError
    except Exception as e:
        raise HandshakeError(400, 'Bad Request', 'bad Sec-WebSocket-Key') from e
    return Request(path=parts[1], headers=headers)


def http_refusal(err: HandshakeError) -> bytes:
    body = (err.detail + '\n').encode('utf-8')
    extra = 'Sec-WebSocket-Version: 13\r\n' if err.status == 426 else ''
    return (f'HTTP/1.1 {err.status} {err.reason}\r\n'
            'Content-Type: text/plain; charset=utf-8\r\n'
            f'Content-Length: {len(body)}\r\n{extra}'
            'Connection: close\r\n\r\n').encode('ascii') + body


def upgrade_response(req: Request) -> bytes:
    lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket',
             'Connection: Upgrade',
             f'Sec-WebSocket-Accept: {accept_key(req.headers["sec-websocket-key"])}']
    # 'mqtt' is the subprotocol the MQTT-over-WebSocket binding names, and a browser
    # that offered one fails the connection if none comes back. Echoed only when it
    # was offered: answering with a protocol the client never asked for is an error
    # on its side too.
    for offered in req.protocols:
        if offered.lower() in ('mqtt', 'mqttv3.1'):
            lines.append(f'Sec-WebSocket-Protocol: {offered}')
            break
    return ('\r\n'.join(lines) + '\r\n\r\n').encode('ascii')


def encode_frame(opcode: int, payload: bytes = b'') -> bytes:
    """One unfragmented frame, server to client - which is never masked."""
    n = len(payload)
    if n < 126:
        head = struct.pack('!BB', 0x80 | opcode, n)
    elif n < 65536:
        head = struct.pack('!BBH', 0x80 | opcode, 126, n)
    else:
        head = struct.pack('!BBQ', 0x80 | opcode, 127, n)
    return head + payload


def close_frame(code: int, reason: str = '') -> bytes:
    return encode_frame(OP_CLOSE, struct.pack('!H', code) + reason.encode('utf-8')[:100])


async def read_frame(reader: asyncio.StreamReader, limit: int = MAX_FRAME):
    """One frame from the browser: (fin, opcode, payload), unmasked."""
    b0, b1 = await reader.readexactly(2)
    if b0 & 0x70:
        raise ProtocolError(1002, 'reserved bits set; no extension was negotiated')
    fin, opcode = bool(b0 & 0x80), b0 & 0x0F
    # A client MUST mask, and a server MUST fail one that does not (section 5.1). Not
    # pedantry here: an unmasked frame means whatever is on the other end is not a
    # browser, and the Origin check is only worth anything against browsers.
    if not b1 & 0x80:
        raise ProtocolError(1002, 'client frames must be masked')
    n = b1 & 0x7F
    if n == 126:
        (n,) = struct.unpack('!H', await reader.readexactly(2))
    elif n == 127:
        (n,) = struct.unpack('!Q', await reader.readexactly(8))
    if opcode >= 0x8 and (n > 125 or not fin):
        raise ProtocolError(1002, 'control frames are short and never fragmented')
    if n > limit:
        raise ProtocolError(1009, 'frame larger than this bridge will hold')
    mask = await reader.readexactly(4)
    data = await reader.readexactly(n)
    # XOR against the mask repeated to length, as one big-integer operation rather
    # than a Python loop over every byte.
    if n:
        key = (mask * (n // 4 + 1))[:n]
        data = (int.from_bytes(data, 'big') ^ int.from_bytes(key, 'big')).to_bytes(n, 'big')
    return fin, opcode, data


# =================================================================================== #
# what the log may say about a login
# =================================================================================== #
# The first version of this logged byte counts and nothing else, on the principle
# that a relay should not read what it carries. Its first real use ended with
#
#     closed  the broker closed the connection; 35 B to the broker, 4 B back, 0 s
#
# which is a complete description of a refused login - the 4 bytes are the broker's
# answer, and 35 are too few to hold the password - readable only by somebody who
# already knows the MQTT wire format. The person looking at it concluded the bridge
# did not work.
#
# So it now reads exactly two things, both from fixed positions and neither a secret:
#
#   * from the page's CONNECT, the protocol level and the two FLAG BITS that say a
#     username and a password are present. Not the values. At most the first 16 bytes
#     of the stream are looked at, and a username or password cannot begin before
#     byte 16: twelve bytes of header come first, then the client id's length;
#   * from the broker's CONNACK, the one-byte return code.
#
# That is enough to print "REFUSED: not authorised - the page sent a username and NO
# password", which is the sentence that was needed.
CONNACK_V3 = {1: 'unacceptable protocol version', 2: 'client id rejected',
              3: 'server unavailable', 4: 'bad username or password',
              5: 'not authorised'}
CONNACK_V5 = {128: 'unspecified error', 129: 'malformed packet', 130: 'protocol error',
              132: 'unsupported protocol version', 133: 'client id not valid',
              134: 'bad username or password', 135: 'not authorised',
              136: 'server unavailable', 137: 'server busy', 138: 'banned',
              151: 'quota exceeded', 159: 'connection rate exceeded'}
AUTH_CODES = frozenset({4, 5, 134, 135})


def _varint(buf: bytes, at: int):
    """MQTT's remaining-length integer: (value, bytes used); None if `buf` ends first;
    False if it is not one."""
    value, mult = 0, 1
    for i in range(4):
        if at + i >= len(buf):
            return None
        byte = buf[at + i]
        value += (byte & 0x7F) * mult
        if not byte & 0x80:
            return value, i + 1
        mult *= 128
    return False


def connect_facts(buf: bytes):
    """From the start of a stream: (level, has_username, has_password) for a CONNECT,
    () if it is not one, None if there are not enough bytes yet to tell."""
    if not buf:
        return None
    if buf[0] != 0x10:
        return ()
    length = _varint(buf, 1)
    if length is None:
        return None
    if length is False:
        return ()
    at = 1 + length[1]
    if len(buf) < at + 2:
        return None
    name_len = (buf[at] << 8) | buf[at + 1]
    if name_len not in (4, 6):               # "MQTT", or 3.1's "MQIsdp"
        return ()
    at += 2 + name_len
    if len(buf) < at + 2:
        return None
    level, flags = buf[at], buf[at + 1]
    return level, bool(flags & 0x80), bool(flags & 0x40)


def connack_code(buf: bytes):
    """From the start of the broker's reply: (code,) for a CONNACK, () if it is not
    one, None if there are not enough bytes yet."""
    if not buf:
        return None
    if buf[0] != 0x20:
        return ()
    length = _varint(buf, 1)
    if length is None:
        return None
    if length is False or length[0] < 2:
        return ()
    at = 1 + length[1]
    if len(buf) < at + 2:
        return None
    return (buf[at + 1],)


class LoginWatch:
    """The two facts above, gathered as the bytes go past and then let go of."""

    KEEP_UP = 16        # see the note above: a credential cannot start before here
    KEEP_DOWN = 8

    def __init__(self):
        self._up = bytearray()
        self._down = bytearray()
        self._up_done = self._down_done = False
        self.level = None
        self.has_username = None
        self.has_password = None
        self.code = None

    def browser_sent(self, data: bytes) -> None:
        if self._up_done:
            return
        self._up += data[:self.KEEP_UP - len(self._up)]
        facts = connect_facts(bytes(self._up))
        if facts is None and len(self._up) < self.KEEP_UP:
            return
        if facts:
            self.level, self.has_username, self.has_password = facts
        self._up_done = True
        self._up = bytearray()

    def broker_sent(self, data: bytes) -> bool:
        """True on the call that learns the broker's answer, and only that one."""
        if self._down_done:
            return False
        self._down += data[:self.KEEP_DOWN - len(self._down)]
        answer = connack_code(bytes(self._down))
        if answer is None and len(self._down) < self.KEEP_DOWN:
            return False
        self._down_done = True
        self._down = bytearray()
        if answer:
            self.code = answer[0]
            return True
        return False

    @property
    def refused(self) -> bool:
        return self.code is not None and self.code != 0

    def describe(self) -> str:
        if self.code == 0:
            return 'accepted by the broker'
        names = CONNACK_V5 if self.level == 5 else CONNACK_V3
        text = f'REFUSED by the broker: {names.get(self.code, "refused")} (code {self.code})'
        if self.code in AUTH_CODES and self.has_username is not None:
            if not self.has_username:
                text += ' - the page sent no username and no password'
            elif not self.has_password:
                text += (' - the page sent a username and NO password. Type it in '
                         'Configure MQTT, then press Save and connect')
            else:
                text += (' - the page sent a username and a password, so one of them '
                         'is wrong or that user may not connect')
        return text


# =================================================================================== #
# the relay
# =================================================================================== #
@dataclass
class Config:
    target: Target
    port: int = DEFAULT_PORT
    allow_origins: tuple[str, ...] = ()
    cafile: str | None = None
    quiet: bool = False


class Bridge:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.count = 0
        self.ssl_context = None
        if cfg.target.tls:
            # The default context verifies the certificate and the host name. There
            # is deliberately no switch to turn that off: a relay that will hand a
            # password to whoever answers is worse than one that refuses to start.
            self.ssl_context = ssl.create_default_context(cafile=cfg.cafile)

    def log(self, text: str) -> None:
        if not self.cfg.quiet:
            print(f'  {time.strftime("%H:%M:%S")}  {text}', flush=True)

    async def handle(self, reader: asyncio.StreamReader,
                     writer: asyncio.StreamWriter) -> None:
        self.count += 1
        tag = f'#{self.count}'
        try:
            await self._handle(tag, reader, writer)
        except (ConnectionError, asyncio.IncompleteReadError, OSError):
            pass                      # the browser went away mid-sentence; nothing to do
        finally:
            await _close(writer)

    async def _handle(self, tag: str, reader, writer) -> None:
        try:
            raw = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), HANDSHAKE_TIMEOUT_S)
            req = parse_handshake(raw)
        except HandshakeError as e:
            writer.write(http_refusal(e))
            await writer.drain()
            return
        except (asyncio.TimeoutError, asyncio.LimitOverrunError):
            return

        if not origin_allowed(req.origin, self.cfg.allow_origins):
            # 403 before the upgrade, and before the broker is touched at all: a page
            # that may not use the bridge learns nothing about what is behind it.
            self.log(f'{tag} refused a page from {_show(req.origin)} - not an allowed '
                     'origin (see --allow-origin)')
            writer.write(http_refusal(HandshakeError(
                403, 'Forbidden', 'This page may not use the bridge.')))
            await writer.drain()
            return

        writer.write(upgrade_response(req))
        await writer.drain()

        t = self.cfg.target
        try:
            up_reader, up_writer = await asyncio.wait_for(
                asyncio.open_connection(t.host, t.port, ssl=self.ssl_context,
                                        server_hostname=t.host if t.tls else None),
                CONNECT_TIMEOUT_S)
        except (OSError, asyncio.TimeoutError, ssl.SSLError) as e:
            why = 'timed out' if isinstance(e, asyncio.TimeoutError) else str(e) or type(e).__name__
            self.log(f'{tag} could not reach {t}: {why}')
            writer.write(close_frame(CLOSE_UPSTREAM_FAILED, 'broker unreachable'))
            await writer.drain()
            return

        self.log(f'{tag} open    {_show(req.origin)} -> {t}')
        started = time.monotonic()
        sent = [0, 0]                 # bytes to the broker, bytes to the browser
        watch = LoginWatch()
        up = asyncio.ensure_future(
            self._browser_to_broker(reader, writer, up_writer, sent, watch))
        down = asyncio.ensure_future(
            self._broker_to_browser(tag, up_reader, writer, sent, watch))
        done, pending = await asyncio.wait({up, down}, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)

        code, why = 1000, 'closed'
        for task in done:
            try:
                why = task.result()
            except ProtocolError as e:
                code, why = e.code, e.detail
            except (ConnectionError, asyncio.IncompleteReadError, OSError):
                why = 'connection lost'
        # "The broker closed the connection" is true of three different events, and
        # the one it is decides what somebody does next.
        lived = time.monotonic() - started
        if why == BROKER_CLOSED:
            if watch.refused:
                why = 'the broker closed the connection after refusing the login'
            elif watch.level is not None and watch.code is None:
                why = ('the broker closed the connection without answering the login '
                       '- try the other protocol version on the page')
            elif watch.code == 0 and lived < TAKEOVER_S:
                # The second real use: "accepted", then "closed" a few seconds later,
                # over and over. A broker keeps one connection per client, and closes
                # the old one without a word when a new one claims to be the same
                # client - so this is what the page and a device look like when the
                # broker cannot tell them apart.
                why = (f'the broker closed an ACCEPTED session after {lived:.0f} s. It '
                       'does that when another client connects as the same client: '
                       'the same client id, or a broker that uses the username as '
                       'the client id while a device logs in as the same user')
        try:
            writer.write(close_frame(code))
            await writer.drain()
        except (ConnectionError, OSError):
            pass
        await _close(up_writer)
        self.log(f'{tag} closed  {why}; {sent[0]} B to the broker, {sent[1]} B back, '
                 f'{lived:.0f} s')

    async def _browser_to_broker(self, reader, writer, up_writer, sent, watch) -> str:
        while True:
            _fin, opcode, data = await read_frame(reader)
            if opcode in (OP_BINARY, OP_CONT):
                watch.browser_sent(data)
                # A frame boundary means nothing to MQTT - the binding says a receiver
                # must not assume packets line up with frames - so fragments are
                # simply forwarded in order, which is what reassembling them would
                # produce anyway.
                up_writer.write(data)
                await up_writer.drain()
                sent[0] += len(data)
            elif opcode == OP_TEXT:
                raise ProtocolError(1003, 'MQTT over WebSocket is binary frames only')
            elif opcode == OP_PING:
                writer.write(encode_frame(OP_PONG, data))
                await writer.drain()
            elif opcode == OP_PONG:
                continue
            elif opcode == OP_CLOSE:
                return 'the page disconnected'
            else:
                raise ProtocolError(1002, f'unknown opcode {opcode}')

    async def _broker_to_browser(self, tag, up_reader, writer, sent, watch) -> str:
        while True:
            data = await up_reader.read(65536)
            if not data:
                return BROKER_CLOSED
            if watch.broker_sent(data):
                self.log(f'{tag} login   {watch.describe()}')
            writer.write(encode_frame(OP_BINARY, data))
            await writer.drain()
            sent[1] += len(data)

    async def start(self) -> asyncio.base_events.Server:
        """Listen on loopback - IPv4, and IPv6 when the machine has it."""
        if self.cfg.port == 0:
            # "Any free port", which the tests ask for. One address only: asked for
            # port 0 on two, the system hands back two different ports.
            return await asyncio.start_server(self.handle, LISTEN_HOSTS[0], 0)
        try:
            return await asyncio.start_server(self.handle, list(LISTEN_HOSTS), self.cfg.port)
        except OSError:
            # No ::1 on this machine, or the port is taken. Trying IPv4 alone tells
            # the two apart: the second failure is the real one and is left to raise.
            return await asyncio.start_server(self.handle, LISTEN_HOSTS[0], self.cfg.port)


async def _close(writer: asyncio.StreamWriter) -> None:
    try:
        writer.close()
        await writer.wait_closed()
    except (ConnectionError, OSError, ssl.SSLError):
        pass


def _show(origin: str | None) -> str:
    """An Origin header for the log: a stranger chose it, so it is cut and cleaned."""
    if not origin:
        return 'a client that sent no Origin'
    return re.sub(r'[^\x21-\x7e]', '?', origin)[:80]


async def reachable(target: Target, ssl_context=None, timeout: float = 5.0) -> str:
    """'' when the broker's port answers, otherwise why not. One TCP connect - no MQTT
    is spoken - so that a mistyped address is found at start-up rather than at the
    first Connect."""
    try:
        _r, w = await asyncio.wait_for(
            asyncio.open_connection(target.host, target.port, ssl=ssl_context,
                                    server_hostname=target.host if target.tls else None),
            timeout)
    except asyncio.TimeoutError:
        return 'no answer'
    except (OSError, ssl.SSLError) as e:
        return str(e) or type(e).__name__
    await _close(w)
    return ''


# =================================================================================== #
# command line
# =================================================================================== #
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog='mqtt_ws_bridge.py',
        description='Let the fleet monitor reach an MQTT broker that has no WebSocket '
                    'listener, by relaying ws://127.0.0.1 to its TCP one.')
    p.add_argument('target', help='the broker, as the device is given it: '
                                  'mqtt://host:1883 or mqtts://host:8883')
    p.add_argument('--port', type=int, default=DEFAULT_PORT,
                   help=f'local port to listen on (default {DEFAULT_PORT}); the fleet '
                        'monitor has to be given the same one')
    p.add_argument('--allow-origin', action='append', default=[], metavar='ORIGIN',
                   help='another page allowed to use the bridge, as scheme://host[:port]. '
                        f'{PUBLISHED_ORIGIN} and pages served from this machine always are')
    p.add_argument('--cafile', metavar='PEM',
                   help='CA certificate for an mqtts:// broker with a private CA')
    return p


async def run(cfg: Config) -> int:
    bridge = Bridge(cfg)
    t = cfg.target
    try:
        server = await bridge.start()
    except OSError as e:
        print(f'  xx  cannot listen on 127.0.0.1:{cfg.port}: {e}\n'
              '      something else is using that port - pick another with --port, and '
              'give the fleet monitor the same number', file=sys.stderr)
        return 1

    print('DrowsyGuard MQTT bridge')
    print(f'  listening    ws://127.0.0.1:{cfg.port}    this machine only')
    print(f'  relaying to  {t}    {"TLS" if t.tls else "plain TCP"}')
    extra = ''.join(f', {o}' for o in cfg.allow_origins)
    print(f'  pages        {PUBLISHED_ORIGIN}, anything served from this machine{extra}')
    if t.had_credentials:
        print('  !!  the username/password in that address were ignored and not kept -\n'
              '      type them into the fleet monitor, which sends them itself')
    problem = await reachable(t, bridge.ssl_context)
    if problem:
        print(f'  !!  {t} is not answering right now ({problem}).\n'
              '      Still listening - it is tried again on every connection.')
    else:
        print('  ok  the broker\'s port answers')
    print()
    print('  In the fleet monitor: Configure MQTT -> paste the broker address ->')
    print('  "Use the local bridge" -> username and password -> Save and connect.')
    print('  Ctrl+C stops the bridge.')
    print()
    async with server:
        await server.serve_forever()
    return 0


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        target = parse_target(args.target)
    except ValueError as e:
        print(f'  xx  {e}', file=sys.stderr)
        return 2
    # 0 would mean "any free port", which is no use here: the page has to be told.
    if not 1 <= args.port <= 65535:
        print('  xx  --port has to be between 1 and 65535', file=sys.stderr)
        return 2
    cfg = Config(target=target, port=args.port,
                 allow_origins=tuple(args.allow_origin), cafile=args.cafile)
    try:
        return asyncio.run(run(cfg))
    except KeyboardInterrupt:
        print('\n  bridge stopped')
        return 0
    except ssl.SSLError as e:
        print(f'  xx  TLS: {e}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
