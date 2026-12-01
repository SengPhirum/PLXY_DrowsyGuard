"""The local MQTT bridge: `scripts/mqtt_ws_bridge.py`, `./plxy.sh fleet-bridge`.

The fleet monitor is a web page and cannot open `mqtt://`. The bridge is how it reaches
a broker that has no WebSocket listener: a relay on loopback that carries the page's
WebSocket frames to the broker's TCP port and back.

Three things about it are worth a test file of their own:

  * it is a hand-written WebSocket server, for the same reason the page has a
    hand-written MQTT client - so the handshake and the framing are checked against
    RFC 6455 here, byte for byte, rather than against "it worked with Chrome";
  * it is an access-control boundary. Any page open in the browser can try
    `ws://127.0.0.1:8765`, so which `Origin` it answers is the whole of its security,
    and the look-alike cases are the ones that matter;
  * it carries a password it must never see. The credentials travel inside the MQTT
    CONNECT, which is relayed as opaque bytes; one given on the command line is
    dropped. What is checked is that it never reaches the log or the error output.

The relay itself is exercised end to end, in-process: a fake broker on one loopback
port, the real bridge on another, and a client that speaks raw WebSocket - masking,
fragmentation and all - so that nothing in the path is a stub of the thing under test.
"""
import ast
import asyncio
import base64
import importlib.util
import os
import re
import socket
import ssl
import struct
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts' / 'mqtt_ws_bridge.py'
FLEET_JS = ROOT / 'docs/assets/js/fleet.js'

# Registered before it is executed: the dataclasses in it resolve their annotations
# through sys.modules, and a module that is not there yet makes that a crash.
_spec = importlib.util.spec_from_file_location('mqtt_ws_bridge', SCRIPT)
bridge = importlib.util.module_from_spec(_spec)
sys.modules['mqtt_ws_bridge'] = bridge
_spec.loader.exec_module(bridge)

LOCAL_PAGE = 'http://127.0.0.1:8001'          # ./plxy.sh docs-preview
CONNECT = bytes([0x10, 0x0f, 0x00, 0x04]) + b'MQTT' + bytes([0x04, 0x02, 0x00, 0x3c,
                                                             0x00, 0x03]) + b'abc'
CONNACK = bytes([0x20, 0x02, 0x00, 0x00])


# =================================================================================== #
# the broker address
# =================================================================================== #
def test_the_address_the_device_uses_is_understood():
    t = bridge.parse_target('mqtt://broker.example.com:1883')
    assert (t.host, t.port, t.tls) == ('broker.example.com', 1883, False)
    assert bridge.parse_target('mqtts://broker.example.com').port == 8883
    assert bridge.parse_target('mqtts://broker.example.com').tls is True
    assert bridge.parse_target('mqtt://broker.example.com').port == 1883
    # The Paho spellings, and no scheme at all.
    assert bridge.parse_target('tcp://h.example:1884').port == 1884
    assert bridge.parse_target('ssl://h.example:8883').tls is True
    assert bridge.parse_target('203.0.113.10:1884').host == '203.0.113.10'
    assert bridge.parse_target('MQTT://H.example:1883').tls is False
    # A bracketed IPv6 literal keeps its colons, and loses its brackets for the socket.
    t6 = bridge.parse_target('mqtt://[2001:db8::1]:1884')
    assert (t6.host, t6.port) == ('2001:db8::1', 1884)
    assert str(t6) == 'mqtt://[2001:db8::1]:1884'


def test_credentials_in_the_address_are_dropped_not_kept():
    """Same rule as the page: split at the LAST "@", so a password with an "@" in it
    does not turn its own tail into the host name. And then thrown away - the page
    sends the credentials itself, inside the CONNECT."""
    t = bridge.parse_target('mqtt://fleet:p@ss:w/rd@203.0.113.10:1884')
    assert (t.host, t.port, t.had_credentials) == ('203.0.113.10', 1884, True)
    assert 'p@ss' not in str(t) and 'fleet' not in str(t)
    assert 'p@ss' not in repr(t)
    assert bridge.parse_target('mqtt://h.example:1883').had_credentials is False


@pytest.mark.parametrize('text, expect', [
    ('', 'give the broker address'),
    ('ws://h.example:8083/mqtt', 'already a WebSocket address'),
    ('wss://h.example:8084/mqtt', 'already a WebSocket address'),
    ('https://example.com/', 'not a broker address'),
    ('mqtt://:1883', 'no host name'),
    ('mqtt://h.example:99999', 'not a port number'),
    ('mqtt://h.example:abc', 'not a port number'),
    ('mqtt://h.example:0', 'not a port number'),
    ('mqtt://[2001:db8::1', 'not closed'),
])
def test_addresses_that_are_refused_say_why(text, expect):
    with pytest.raises(ValueError) as e:
        bridge.parse_target(text)
    assert expect in str(e.value)


def test_a_refused_address_never_echoes_its_password(capsys):
    """The error path prints. A password in an address that turns out to be malformed
    must not be what it prints."""
    for bad in ('https://fleet:hunter2-secret@h.example', 'mqtt://fleet:hunter2-secret@:1883',
                'mqtt://fleet:hunter2-secret@h.example:99999'):
        assert bridge.main([bad]) == 2
    out = capsys.readouterr()
    assert 'hunter2-secret' not in out.out + out.err


# =================================================================================== #
# who may use it
# =================================================================================== #
@pytest.mark.parametrize('origin', [
    bridge.PUBLISHED_ORIGIN,
    bridge.PUBLISHED_ORIGIN + '/',
    bridge.PUBLISHED_ORIGIN.upper().replace('HTTPS', 'https'),
    'http://127.0.0.1:8001',
    'http://127.0.0.1',
    'http://localhost:8001',
    'http://LOCALHOST:8000',
    'http://[::1]:8001',
    'https://localhost:8443',
    'http://127.1.2.3:9000',                # all of 127/8 is loopback
])
def test_pages_that_may_use_the_bridge(origin):
    assert bridge.origin_allowed(origin)


@pytest.mark.parametrize('origin', [
    None,
    '',
    'null',                                  # a sandboxed frame on ANY website
    'https://example.com',
    'http://example.com:8001',
    # The look-alikes: each begins or ends like an allowed origin and is not one.
    bridge.PUBLISHED_ORIGIN + '.evil.example',
    bridge.PUBLISHED_ORIGIN.replace('https://', 'https://evil.example.'),
    bridge.PUBLISHED_ORIGIN.replace('https://', 'http://'),     # not over TLS
    'http://127.0.0.1.evil.example',
    'http://127.0.0.1:8001.evil.example',
    'http://localhost.evil.example:8001',
    'http://evil.example/http://127.0.0.1:8001',
    'http://127.0.0.1:8001@evil.example',
    'http://192.168.1.10:8001',              # the LAN is not this machine
    'file://',
])
def test_pages_that_may_not(origin):
    assert not bridge.origin_allowed(origin)


def test_an_extra_origin_is_exact_too():
    extra = ('https://docs.example.org',)
    assert bridge.origin_allowed('https://docs.example.org', extra)
    assert bridge.origin_allowed('https://DOCS.example.org/', extra)
    assert not bridge.origin_allowed('https://docs.example.org.evil.example', extra)
    assert not bridge.origin_allowed('https://docs.example.org')        # not without it


def test_the_published_origin_is_the_one_the_site_is_published_at():
    """Pinned against mkdocs.yml, so moving the site cannot silently lock the page out
    of its own bridge - the failure would be a 403 nobody could explain."""
    conf = (ROOT / 'mkdocs.yml').read_text(encoding='utf-8')
    m = re.search(r'^site_url:.*?"(https?://[^/"]+)', conf, flags=re.M)
    assert m, 'site_url has changed shape'
    assert m.group(1) == bridge.PUBLISHED_ORIGIN


# =================================================================================== #
# the handshake, against RFC 6455
# =================================================================================== #
def _request(**over):
    headers = {'Host': '127.0.0.1:8765', 'Upgrade': 'websocket', 'Connection': 'Upgrade',
               'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
               'Sec-WebSocket-Version': '13', 'Origin': LOCAL_PAGE,
               'Sec-WebSocket-Protocol': 'mqtt'}
    headers.update(over)
    lines = ['GET /mqtt HTTP/1.1'] + [f'{k}: {v}' for k, v in headers.items()
                                      if v is not None]
    return ('\r\n'.join(lines) + '\r\n\r\n').encode('ascii')


def test_the_accept_key_is_the_one_in_the_rfc():
    # Section 1.3, the worked example.
    assert bridge.accept_key('dGhlIHNhbXBsZSBub25jZQ==') == 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='


def test_a_browser_handshake_parses():
    req = bridge.parse_handshake(_request())
    assert req.path == '/mqtt'
    assert req.origin == LOCAL_PAGE
    assert req.protocols == ['mqtt']
    answer = bridge.upgrade_response(req).decode('ascii')
    assert answer.startswith('HTTP/1.1 101 ')
    assert 'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n' in answer
    assert 'Sec-WebSocket-Protocol: mqtt\r\n' in answer
    assert answer.endswith('\r\n\r\n')


def test_the_subprotocol_is_echoed_only_when_it_was_offered():
    """A browser that offered `mqtt` fails the connection if none comes back, and one
    that offered nothing fails it if one does."""
    none = bridge.upgrade_response(bridge.parse_handshake(
        _request(**{'Sec-WebSocket-Protocol': None})))
    assert b'Sec-WebSocket-Protocol' not in none
    two = bridge.upgrade_response(bridge.parse_handshake(
        _request(**{'Sec-WebSocket-Protocol': 'chat, mqtt'})))
    assert b'Sec-WebSocket-Protocol: mqtt\r\n' in two
    other = bridge.upgrade_response(bridge.parse_handshake(
        _request(**{'Sec-WebSocket-Protocol': 'chat'})))
    assert b'Sec-WebSocket-Protocol' not in other


@pytest.mark.parametrize('over, status', [
    ({'Upgrade': None}, 426),
    ({'Connection': 'keep-alive'}, 426),
    ({'Sec-WebSocket-Version': '8'}, 426),
    ({'Sec-WebSocket-Key': None}, 400),
    ({'Sec-WebSocket-Key': 'too-short'}, 400),
    ({'Sec-WebSocket-Key': '!!!not base64!!!'}, 400),
])
def test_handshakes_that_are_refused(over, status):
    with pytest.raises(bridge.HandshakeError) as e:
        bridge.parse_handshake(_request(**over))
    assert e.value.status == status


def test_requests_that_are_not_a_handshake_at_all():
    for raw, status in ((b'POST /mqtt HTTP/1.1\r\nHost: x\r\n\r\n', 405),
                        (b'\x10\x0f\x00\x04MQTT\r\n\r\n', 400),      # raw MQTT, no WebSocket
                        (b'GET /mqtt HTTP/1.1\r\nno colon here\r\n\r\n', 400)):
        with pytest.raises(bridge.HandshakeError) as e:
            bridge.parse_handshake(raw)
        assert e.value.status == status


def test_a_browser_tab_pointed_at_the_port_is_told_what_it_is():
    """The first thing anyone does to see whether it is running."""
    with pytest.raises(bridge.HandshakeError) as e:
        bridge.parse_handshake(b'GET / HTTP/1.1\r\nHost: 127.0.0.1:8765\r\n\r\n')
    answer = bridge.http_refusal(e.value).decode('utf-8')
    assert answer.startswith('HTTP/1.1 426 ')
    assert 'DrowsyGuard MQTT bridge' in answer
    assert 'Sec-WebSocket-Version: 13' in answer
    body = answer.split('\r\n\r\n', 1)[1]
    assert f'Content-Length: {len(body.encode())}' in answer


# =================================================================================== #
# frames
# =================================================================================== #
def _masked(opcode, payload=b'', fin=True, mask=b'\x37\xfa\x21\x3d', masked=True, rsv=0):
    n = len(payload)
    b0 = (0x80 if fin else 0) | rsv | opcode
    m = 0x80 if masked else 0
    if n < 126:
        head = struct.pack('!BB', b0, m | n)
    elif n < 65536:
        head = struct.pack('!BBH', b0, m | 126, n)
    else:
        head = struct.pack('!BBQ', b0, m | 127, n)
    if not masked:
        return head + payload
    return head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload))


def _read(frame, limit=bridge.MAX_FRAME):
    async def go():
        reader = asyncio.StreamReader()
        reader.feed_data(frame)
        reader.feed_eof()
        return await bridge.read_frame(reader, limit)
    return asyncio.run(go())


def test_the_masked_hello_from_the_rfc():
    # Section 5.7: a single-frame masked text message, "Hello".
    frame = bytes([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58])
    assert _read(frame) == (True, bridge.OP_TEXT, b'Hello')


def test_every_length_encoding_round_trips():
    for n in (0, 1, 125, 126, 127, 65535, 65536, 70000):
        payload = bytes((i * 7) & 0xff for i in range(n))
        assert _read(_masked(bridge.OP_BINARY, payload)) == (True, bridge.OP_BINARY, payload)
        out = bridge.encode_frame(bridge.OP_BINARY, payload)
        # Server frames are FIN, unmasked, and use the shortest length form.
        assert out[0] == 0x82
        if n < 126:
            assert out[1] == n and len(out) == 2 + n
        elif n < 65536:
            assert out[1] == 126 and len(out) == 4 + n
        else:
            assert out[1] == 127 and len(out) == 10 + n
        assert out.endswith(payload)


def test_a_fragment_reports_that_it_is_one():
    assert _read(_masked(bridge.OP_BINARY, b'ab', fin=False)) == (False, bridge.OP_BINARY, b'ab')
    assert _read(_masked(bridge.OP_CONT, b'cd')) == (True, bridge.OP_CONT, b'cd')


@pytest.mark.parametrize('frame, code', [
    (_masked(bridge.OP_BINARY, b'x', masked=False), 1002),       # a client MUST mask
    (_masked(bridge.OP_BINARY, b'x', rsv=0x40), 1002),           # no extension negotiated
    (_masked(bridge.OP_PING, b'x' * 126), 1002),                 # control frames are short
    (_masked(bridge.OP_CLOSE, b'', fin=False), 1002),            # and never fragmented
])
def test_frames_that_break_the_protocol(frame, code):
    with pytest.raises(bridge.ProtocolError) as e:
        _read(frame)
    assert e.value.code == code


def test_an_oversized_frame_is_refused_before_it_is_read():
    """The length is checked from the header. A hostile page cannot make the bridge
    allocate what it merely claims to be about to send."""
    header_only = struct.pack('!BBQ', 0x82, 0x80 | 127, 1 << 40) + b'\x00\x00\x00\x00'
    with pytest.raises(bridge.ProtocolError) as e:
        _read(header_only)
    assert e.value.code == 1009


def test_a_close_frame_carries_its_code():
    frame = bridge.close_frame(bridge.CLOSE_UPSTREAM_FAILED, 'broker unreachable')
    assert frame[0] == 0x88
    assert struct.unpack('!H', frame[2:4])[0] == 4502
    assert frame[4:] == b'broker unreachable'


# =================================================================================== #
# the relay, end to end
# =================================================================================== #
class FakeBroker:
    """A TCP listener that answers CONNECT and PINGREQ, and remembers what it was sent."""

    def __init__(self, hang_up_after_connack=False, refuse_with=0, answer=True):
        self.seen = bytearray()
        self.connections = 0
        # A broker that refuses a login says so and then hangs up, always.
        self.hang_up = hang_up_after_connack or refuse_with != 0
        self.connack = bytes([0x20, 0x02, 0x00, refuse_with])
        self.answer = answer
        self.server = None
        self.port = 0

    async def start(self):
        self.server = await asyncio.start_server(self._handle, '127.0.0.1', 0)
        self.port = self.server.sockets[0].getsockname()[1]
        return self

    async def _handle(self, reader, writer):
        self.connections += 1
        first = True                  # per connection: every client gets its CONNACK
        try:
            while True:
                data = await reader.read(65536)
                if not data:
                    break
                self.seen += data
                answer_connect, first = first, False
                if answer_connect and data[0] == 0x10:
                    if not self.answer:
                        break                 # hang up without a word
                    writer.write(self.connack)
                    await writer.drain()
                    if self.hang_up:
                        break
                elif data[0] == 0xC0:
                    writer.write(b'\xd0\x00')
                    await writer.drain()
        except ConnectionError:
            pass
        finally:
            writer.close()

    async def saw(self, n, timeout=3.0):
        end = asyncio.get_running_loop().time() + timeout
        while len(self.seen) < n and asyncio.get_running_loop().time() < end:
            await asyncio.sleep(0.01)
        return bytes(self.seen)


class Rig:
    """A fake broker, the real bridge in front of it, both on free loopback ports."""

    def __init__(self, broker=None, target_port=None, allow=()):
        self.broker = broker or FakeBroker()
        self.target_port = target_port
        self.allow = allow
        self.clients = []

    async def __aenter__(self):
        await self.broker.start()
        target = bridge.Target('127.0.0.1', self.target_port or self.broker.port, False)
        self.bridge = bridge.Bridge(bridge.Config(target=target, port=0, quiet=True,
                                                  allow_origins=tuple(self.allow)))
        # Everything the bridge would have printed, for the tests that are about what
        # the log says - and, more to the point, what it must never say.
        self.lines = []
        self.bridge.log = self.lines.append
        self.server = await self.bridge.start()
        self.port = self.server.sockets[0].getsockname()[1]
        return self

    async def __aexit__(self, *exc):
        # Clients first, and with a bound on the wait. Since Python 3.12 a server's
        # wait_closed() waits for every connection it ever accepted, so a test that
        # FAILED with a socket still open would otherwise hang here instead of
        # reporting - which is the one thing a test must never do.
        for writer in self.clients:
            writer.close()
        for s in (self.server, self.broker.server):
            s.close()
            try:
                await asyncio.wait_for(s.wait_closed(), 5)
            except asyncio.TimeoutError:
                pass

    async def dial(self, origin=LOCAL_PAGE, protocol='mqtt', raw=None):
        reader, writer = await asyncio.open_connection('127.0.0.1', self.port)
        self.clients.append(writer)
        if raw is None:
            key = base64.b64encode(os.urandom(16)).decode('ascii')
            raw = _request(**{'Sec-WebSocket-Key': key, 'Origin': origin,
                              'Sec-WebSocket-Protocol': protocol,
                              'Host': f'127.0.0.1:{self.port}'})
        writer.write(raw)
        await writer.drain()
        head = (await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 5)).decode('iso-8859-1')
        return reader, writer, head


async def _frame_from_server(reader, timeout=8.0):
    b0, b1 = await asyncio.wait_for(reader.readexactly(2), timeout)
    assert not b1 & 0x80, 'a server frame was masked'
    n = b1 & 0x7f
    if n == 126:
        (n,) = struct.unpack('!H', await reader.readexactly(2))
    elif n == 127:
        (n,) = struct.unpack('!Q', await reader.readexactly(8))
    return b0 & 0x0f, await reader.readexactly(n)


def _free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def test_bytes_go_through_both_ways_unchanged():
    async def go():
        async with Rig() as rig:
            reader, writer, head = await rig.dial()
            assert head.startswith('HTTP/1.1 101 '), head
            assert 'Sec-WebSocket-Protocol: mqtt' in head
            writer.write(_masked(bridge.OP_BINARY, CONNECT))
            await writer.drain()
            assert await rig.broker.saw(len(CONNECT)) == CONNECT
            assert await _frame_from_server(reader) == (bridge.OP_BINARY, CONNACK)
            # And again on the same connection, the other packet the page sends.
            writer.write(_masked(bridge.OP_BINARY, b'\xc0\x00'))
            await writer.drain()
            assert await _frame_from_server(reader) == (bridge.OP_BINARY, b'\xd0\x00')
            writer.close()
    asyncio.run(go())


def test_a_packet_split_across_frames_and_fragments_arrives_whole():
    """A frame boundary means nothing to MQTT. Whatever way the bytes are cut up on
    the WebSocket side, the broker has to receive the same byte stream."""
    async def go():
        async with Rig() as rig:
            _reader, writer, _head = await rig.dial()
            writer.write(_masked(bridge.OP_BINARY, CONNECT[:3], fin=False))
            writer.write(_masked(bridge.OP_CONT, CONNECT[3:9], fin=False))
            writer.write(_masked(bridge.OP_CONT, CONNECT[9:]))
            writer.write(_masked(bridge.OP_BINARY, b'\xc0'))          # two packets,
            writer.write(_masked(bridge.OP_BINARY, b'\x00'))          # cut mid-packet
            await writer.drain()
            want = CONNECT + b'\xc0\x00'
            assert await rig.broker.saw(len(want)) == want
            writer.close()
    asyncio.run(go())


def test_a_large_payload_from_the_broker_survives():
    class Chatty(FakeBroker):
        async def _handle(self, reader, writer):
            self.connections += 1
            await reader.read(64)
            writer.write(bytes(range(256)) * 600)           # 153 600 bytes
            await writer.drain()
            await reader.read(64)
            writer.close()

    async def go():
        async with Rig(broker=Chatty()) as rig:
            reader, writer, _head = await rig.dial()
            writer.write(_masked(bridge.OP_BINARY, CONNECT))
            await writer.drain()
            got = bytearray()
            while len(got) < 153600:
                opcode, data = await _frame_from_server(reader)
                assert opcode == bridge.OP_BINARY
                got += data
            assert bytes(got) == bytes(range(256)) * 600
            writer.close()
    asyncio.run(go())


@pytest.mark.parametrize('origin', ['https://example.com', 'null', None,
                                    'http://127.0.0.1.evil.example'])
def test_a_page_that_may_not_use_it_gets_403_and_the_broker_is_never_touched(origin):
    async def go():
        async with Rig() as rig:
            reader, writer, head = await rig.dial(origin=origin)
            assert head.startswith('HTTP/1.1 403 '), head
            assert 'Upgrade: websocket' not in head
            await asyncio.sleep(0.2)
            assert rig.broker.connections == 0, 'the broker was dialled for a refused page'
            assert await reader.read() is not None
            writer.close()
    asyncio.run(go())


def test_the_published_page_and_an_allowed_extra_origin_get_through():
    async def go():
        async with Rig(allow=('https://docs.example.org',)) as rig:
            for origin in (bridge.PUBLISHED_ORIGIN, 'https://docs.example.org',
                           'http://localhost:8001'):
                _r, writer, head = await rig.dial(origin=origin)
                assert head.startswith('HTTP/1.1 101 '), (origin, head)
                writer.close()
    asyncio.run(go())


def test_an_unreachable_broker_is_reported_with_its_own_close_code():
    """The WebSocket is fine and the broker is not. Only the bridge knows that, so it
    says so in a close code the page can read - otherwise it looks like the broker
    hanging up, and people go and check a password."""
    async def go():
        async with Rig(target_port=_free_port()) as rig:
            reader, writer, head = await rig.dial()
            assert head.startswith('HTTP/1.1 101 '), head
            opcode, data = await _frame_from_server(reader, timeout=15)
            assert opcode == bridge.OP_CLOSE
            assert struct.unpack('!H', data[:2])[0] == bridge.CLOSE_UPSTREAM_FAILED
            writer.close()
    asyncio.run(go())


def test_the_broker_hanging_up_closes_the_websocket():
    async def go():
        async with Rig(broker=FakeBroker(hang_up_after_connack=True)) as rig:
            reader, writer, _head = await rig.dial()
            writer.write(_masked(bridge.OP_BINARY, CONNECT))
            await writer.drain()
            assert await _frame_from_server(reader) == (bridge.OP_BINARY, CONNACK)
            opcode, data = await _frame_from_server(reader)
            assert opcode == bridge.OP_CLOSE
            assert struct.unpack('!H', data[:2])[0] == 1000
            writer.close()
    asyncio.run(go())


@pytest.mark.parametrize('frame, code', [
    (_masked(bridge.OP_TEXT, b'hello'), 1003),                   # MQTT is binary only
    (_masked(bridge.OP_BINARY, CONNECT, masked=False), 1002),    # not a browser
    (_masked(0x3, b''), 1002),                                   # a reserved opcode
])
def test_a_frame_the_bridge_will_not_relay_ends_the_connection(frame, code):
    async def go():
        async with Rig() as rig:
            reader, writer, _head = await rig.dial()
            writer.write(frame)
            await writer.drain()
            opcode, data = await _frame_from_server(reader)
            assert opcode == bridge.OP_CLOSE
            assert struct.unpack('!H', data[:2])[0] == code
            assert bytes(rig.broker.seen) == b'', 'it was relayed anyway'
            writer.close()
    asyncio.run(go())


def test_ping_is_answered_and_close_is_honoured():
    async def go():
        async with Rig() as rig:
            reader, writer, _head = await rig.dial()
            writer.write(_masked(bridge.OP_PING, b'still there?'))
            await writer.drain()
            assert await _frame_from_server(reader) == (bridge.OP_PONG, b'still there?')
            writer.write(_masked(bridge.OP_CLOSE, struct.pack('!H', 1000)))
            await writer.drain()
            opcode, _data = await _frame_from_server(reader)
            assert opcode == bridge.OP_CLOSE
            writer.close()
    asyncio.run(go())


def test_two_pages_get_two_separate_broker_connections():
    async def go():
        async with Rig() as rig:
            a = await rig.dial()
            b = await rig.dial()
            for _reader, writer, _head in (a, b):
                writer.write(_masked(bridge.OP_BINARY, CONNECT))
                await writer.drain()
            for reader, _writer, _head in (a, b):
                assert await _frame_from_server(reader) == (bridge.OP_BINARY, CONNACK)
            assert rig.broker.connections == 2
            for _reader, writer, _head in (a, b):
                writer.close()
    asyncio.run(go())


def test_a_plain_http_request_gets_an_answer_not_a_hang():
    async def go():
        async with Rig() as rig:
            _reader, writer, head = await rig.dial(
                raw=b'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
            assert head.startswith('HTTP/1.1 426 '), head
            writer.close()
    asyncio.run(go())


# =================================================================================== #
# what the log says about a login - and what it never can
# =================================================================================== #
def _connect(client_id='abc', username=None, password=None, level=4):
    """A CONNECT as the fleet page builds one."""
    def s(text):
        raw = text.encode('utf-8')
        return struct.pack('!H', len(raw)) + raw
    flags = 0x02 | (0x80 if username is not None else 0) | (0x40 if password is not None else 0)
    body = s('MQTT') + bytes([level, flags, 0x00, 0x3c]) + (b'\x00' if level == 5 else b'')
    body += s(client_id)
    if username is not None:
        body += s(username)
    if password is not None:
        body += s(password)
    length = len(body)
    head = bytearray([0x10])
    while True:
        byte, length = length % 128, length // 128
        head.append(byte | (0x80 if length else 0))
        if not length:
            break
    return bytes(head) + body


def test_the_login_that_started_this_is_35_bytes_and_now_reads_as_what_it_was():
    """The bridge's first real use logged "the broker closed the connection; 35 B to
    the broker, 4 B back" and was taken to mean the bridge did not work. It was a
    refused login: 4 bytes is a CONNACK, and 35 cannot hold a username and a
    15-character password - a 13-character client id and a 6-character username make
    exactly 35. This is that packet, and the sentence the log should have printed."""
    packet = _connect(client_id='x' * 13, username='u' * 6)
    assert len(packet) == 35
    with_password = _connect(client_id='', username='u' * 6, password='p' * 15)
    assert len(with_password) > 35, 'so the password was not in it, whatever the client id'

    watch = bridge.LoginWatch()
    watch.browser_sent(packet)
    assert watch.broker_sent(bytes([0x20, 0x02, 0x00, 0x05])) is True
    said = watch.describe()
    assert 'REFUSED' in said and 'not authorised (code 5)' in said
    assert 'a username and NO password' in said
    assert 'Save and connect' in said


@pytest.mark.parametrize('kwargs, facts', [
    ({}, (4, False, False)),
    ({'username': 'fleet-reader'}, (4, True, False)),
    ({'username': 'fleet-reader', 'password': 'pw'}, (4, True, True)),
    ({'username': 'fleet-reader', 'password': 'pw', 'level': 5}, (5, True, True)),
    ({'client_id': '', 'username': 'u', 'password': 'p'}, (4, True, True)),
    # Long enough that the remaining length needs two bytes, which moves everything.
    ({'client_id': 'c' * 200, 'username': 'u', 'password': 'p'}, (4, True, True)),
])
def test_what_is_read_from_a_connect(kwargs, facts):
    packet = _connect(**kwargs)
    assert bridge.connect_facts(packet) == facts
    # However the bytes are cut up on the way in - a frame boundary means nothing.
    for step in (1, 3, 7):
        watch = bridge.LoginWatch()
        for i in range(0, len(packet), step):
            watch.browser_sent(packet[i:i + step])
        assert (watch.level, watch.has_username, watch.has_password) == facts, step


def test_what_is_not_a_connect_is_left_alone():
    assert bridge.connect_facts(b'') is None
    assert bridge.connect_facts(b'\x10') is None                    # not enough yet
    assert bridge.connect_facts(b'\x10\x0f\x00\x04MQT') is None
    assert bridge.connect_facts(b'\xc0\x00') == ()                   # a PINGREQ
    assert bridge.connect_facts(b'GET / HTTP/1.1\r\n') == ()
    assert bridge.connect_facts(b'\x10\xff\xff\xff\xff\x01') == ()   # a length that is not one
    assert bridge.connect_facts(b'\x10\x0f\x00\x09') == ()           # no such protocol name
    watch = bridge.LoginWatch()
    watch.browser_sent(b'\xc0\x00' * 20)
    assert (watch.level, watch.has_username, watch.has_password) == (None, None, None)
    assert watch.broker_sent(b'\xd0\x00') is False
    assert watch.code is None and not watch.refused


@pytest.mark.parametrize('reply, code', [
    (bytes([0x20, 0x02, 0x00, 0x00]), 0),
    (bytes([0x20, 0x02, 0x00, 0x05]), 5),
    (bytes([0x20, 0x02, 0x01, 0x00]), 0),                            # session present
    (bytes([0x20, 0x03, 0x00, 0x87, 0x00]), 0x87),                   # MQTT 5, no properties
    (bytes([0x20, 0x06, 0x00, 0x86, 0x03, 0x21, 0x00, 0x14]), 0x86),  # MQTT 5, with some
])
def test_what_is_read_from_a_connack(reply, code):
    assert bridge.connack_code(reply) == (code,)
    watch = bridge.LoginWatch()
    learned = [watch.broker_sent(reply[i:i + 1]) for i in range(len(reply))]
    assert learned.count(True) == 1, 'the answer is reported once, when it is known'
    assert watch.code == code
    assert watch.broker_sent(reply) is False, 'and never again'


def test_each_outcome_reads_differently():
    def said(code, level=4, **kwargs):
        watch = bridge.LoginWatch()
        watch.browser_sent(_connect(level=level, **kwargs))
        watch.broker_sent(bytes([0x20, 0x02, 0x00, code]))
        return watch.describe()

    assert said(0, username='u', password='p') == 'accepted by the broker'
    assert 'no username and no password' in said(5)
    assert 'NO password' in said(5, username='u')
    assert 'one of them is wrong' in said(5, username='u', password='p')
    assert 'bad username or password (code 4)' in said(4, username='u', password='p')
    # Not about credentials, so nothing is said about them.
    assert said(2, username='u') == 'REFUSED by the broker: client id rejected (code 2)'
    # The same number means different things in the two protocol versions.
    assert 'not authorised (code 135)' in said(135, level=5, username='u', password='p')
    assert 'refused (code 200)' in said(200)


def test_a_credential_cannot_be_among_the_bytes_that_are_looked_at():
    """The claim the whole thing rests on, checked on the worst case: no client id, no
    will, so the username starts as early as a username can. Its first byte is still
    outside the window - and the window is emptied the moment the flags are read."""
    assert bridge.LoginWatch.KEEP_UP == 16
    packet = _connect(client_id='', username='SECRETUSER', password='SECRETPASS')
    window = packet[:bridge.LoginWatch.KEEP_UP]
    assert b'S' not in window, window
    assert packet.index(b'SECRETUSER') == 16

    watch = bridge.LoginWatch()
    watch.browser_sent(packet)
    watch.broker_sent(bytes([0x20, 0x02, 0x00, 0x05]))
    kept = b''.join(bytes(v) for v in vars(watch).values() if isinstance(v, (bytes, bytearray)))
    assert kept == b'', 'the watch held on to stream bytes after reading the flags'
    assert 'SECRET' not in watch.describe()


def _login_through_the_bridge(broker, **connect_kwargs):
    async def go():
        async with Rig(broker=broker) as rig:
            reader, writer, _head = await rig.dial()
            writer.write(_masked(bridge.OP_BINARY, _connect(**connect_kwargs)))
            await writer.drain()
            frames = []
            try:
                while True:
                    frame = await _frame_from_server(reader, timeout=3)
                    frames.append(frame)
                    if frame[0] == bridge.OP_CLOSE or broker.hang_up is False:
                        break
            except (asyncio.TimeoutError, asyncio.IncompleteReadError):
                pass
            writer.close()
            await asyncio.sleep(0.2)                # let the bridge write its last line
            return frames, list(rig.lines)
    return asyncio.run(go())


def test_a_refused_login_is_logged_as_a_refused_login():
    frames, lines = _login_through_the_bridge(
        FakeBroker(refuse_with=5), client_id='fleet-monitor', username='fleet-reader')
    # The page still gets the broker's own answer, byte for byte.
    assert frames[0] == (bridge.OP_BINARY, bytes([0x20, 0x02, 0x00, 0x05]))
    log = '\n'.join(lines)
    assert 'login   REFUSED by the broker: not authorised (code 5)' in log
    assert 'a username and NO password' in log
    assert 'after refusing the login' in log, log


def test_an_accepted_login_is_logged_as_one():
    _frames, lines = _login_through_the_bridge(
        FakeBroker(), username='fleet-reader', password='pw-123')
    assert any('login   accepted by the broker' in line for line in lines), lines


def test_an_accepted_session_the_broker_then_closes_is_named_for_what_it_is():
    """The second real log: "login accepted", then "the broker closed the connection"
    a few seconds later, again and again - which reads as an unstable bridge. It is a
    broker keeping one connection per client and being shown two that it takes for
    the same one: the page and a device. The line has to say so, because nothing
    else on screen will."""
    _frames, lines = _login_through_the_bridge(
        FakeBroker(hang_up_after_connack=True), username='fleet-reader', password='pw-123')
    log = '\n'.join(lines)
    assert 'login   accepted by the broker' in log
    assert 'closed an ACCEPTED session after' in log, log
    assert 'the same client id' in log
    assert 'uses the username as the client id' in log
    assert 'refusing the login' not in log


def test_the_bridge_and_the_page_agree_on_how_short_is_too_short():
    js = FLEET_JS.read_text(encoding='utf-8')
    m = re.search(r'const STABLE_MS = (\d+);', js)
    assert m, 'STABLE_MS in fleet.js has been renamed or removed'
    assert int(m.group(1)) == int(bridge.TAKEOVER_S * 1000)


def test_a_broker_that_hangs_up_without_answering_is_a_third_thing():
    _frames, lines = _login_through_the_bridge(
        FakeBroker(answer=False), username='fleet-reader', password='pw-123')
    log = '\n'.join(lines)
    assert 'without answering the login' in log, log
    assert 'REFUSED' not in log and 'accepted' not in log


def test_no_credential_ever_reaches_the_log():
    """Whatever the outcome. The log names the page, the broker, the byte counts and
    the outcome of the login - and nothing that was inside it."""
    for broker in (FakeBroker(), FakeBroker(refuse_with=5), FakeBroker(refuse_with=4),
                   FakeBroker(answer=False)):
        _frames, lines = _login_through_the_bridge(
            broker, client_id='the-client-id', username='the-user-name',
            password='the-pass-word')
        log = '\n'.join(lines)
        assert lines, 'nothing was logged at all'
        for secret in ('the-pass-word', 'the-user-name', 'the-client-id'):
            assert secret not in log, f'{secret!r} is in the log:\n{log}'


# =================================================================================== #
# properties of the file, and of the files it has to agree with
# =================================================================================== #
def test_it_has_no_dependencies():
    """It is run by whatever Python is on PATH, on a machine that may never have seen
    the project's virtual environment. One third-party import and it does not start."""
    tree = ast.parse(SCRIPT.read_text(encoding='utf-8'))
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported |= {a.name.split('.')[0] for a in node.names}
        elif isinstance(node, ast.ImportFrom) and node.level == 0:
            imported.add((node.module or '').split('.')[0])
    foreign = sorted(m for m in imported if m not in sys.stdlib_module_names)
    assert not foreign, f'the bridge imports outside the standard library: {foreign}'


def test_it_listens_on_loopback_and_cannot_be_told_otherwise():
    assert bridge.LISTEN_HOSTS == ('127.0.0.1', '::1')
    options = {a for action in bridge.build_parser()._actions for a in action.option_strings}
    for forbidden in ('--host', '--listen', '--bind', '--insecure', '--no-verify'):
        assert forbidden not in options, f'{forbidden} would undo what the bridge promises'
    assert '0.0.0.0' not in SCRIPT.read_text(encoding='utf-8')


def test_tls_to_the_broker_verifies_the_certificate_and_the_name():
    b = bridge.Bridge(bridge.Config(target=bridge.parse_target('mqtts://broker.example.com')))
    assert b.ssl_context.verify_mode == ssl.CERT_REQUIRED
    assert b.ssl_context.check_hostname is True
    assert bridge.Bridge(bridge.Config(
        target=bridge.parse_target('mqtt://broker.example.com'))).ssl_context is None


def test_the_page_and_the_bridge_agree_on_the_port_and_the_close_code():
    """Two files, two languages, two numbers that have to match. If the port drifts
    the button on the page points at nothing; if the close code drifts the page goes
    back to reporting an unreachable broker as a refused login."""
    js = FLEET_JS.read_text(encoding='utf-8')
    m = re.search(r"const BRIDGE = \{host: '([^']+)', port: (\d+), path: '[^']*',\s*"
                  r"upstreamFailed: (\d+)\}", js)
    assert m, 'the BRIDGE constant in fleet.js has changed shape'
    assert m.group(1) == '127.0.0.1'
    assert int(m.group(2)) == bridge.DEFAULT_PORT
    assert int(m.group(3)) == bridge.CLOSE_UPSTREAM_FAILED
    assert 4000 <= bridge.CLOSE_UPSTREAM_FAILED <= 4999, 'outside the application range'


def test_the_command_exists_everywhere_it_is_promised():
    """The page tells people to run `./plxy.sh fleet-bridge`. That has to be a real
    command, in the help, and in the reference."""
    sh = (ROOT / 'plxy.sh').read_text(encoding='utf-8')
    assert re.search(r'^\s*fleet-bridge\)\s+shift; cmd_fleet_bridge', sh, flags=re.M)
    assert 'scripts/mqtt_ws_bridge.py' in sh
    assert re.search(r'^\s*fleet-bridge ', sh, flags=re.M), 'missing from ./plxy.sh help'
    assert './plxy.sh fleet-bridge' in FLEET_JS.read_text(encoding='utf-8')
    for page in ('docs/fleet-monitoring.md', 'docs/reference/cli.md',
                 'docs/troubleshooting.md', 'docs/security.md'):
        assert 'fleet-bridge' in (ROOT / page).read_text(encoding='utf-8'), page
