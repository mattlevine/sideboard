"""Capture IPv6 neighbor discovery on eth0 of a Fly fixture machine (S2 checks 2 and 9).

Run as root: python3 nd.py <seconds>
Prints one JSON line: ND packets seen on the wire, counted by direction, ICMPv6
type, source, destination and hop limit. An outgoing packet appears only if the
firewall let it out; drops are in the kernel log (`sb-out-drop`).
"""
import json
import socket
import sys
import time

TYPES = {133: "RS", 134: "RA", 135: "NS", 136: "NA", 137: "redirect"}
secs = float(sys.argv[1])
# ETH_P_ALL: only an all-protocols socket is shown outgoing frames (PACKET_OUTGOING).
s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.ntohs(0x0003))
s.bind(("eth0", 0))
s.settimeout(0.5)
counts = {}
end = time.time() + secs
while time.time() < end:
    try:
        frame, addr = s.recvfrom(65535)
    except socket.timeout:
        continue
    if frame[12:14] != b"\x86\xdd":
        continue
    ip = frame[14:]
    if len(ip) < 41 or ip[6] != 58 or ip[40] not in TYPES:
        continue
    key = "%s %s %s>%s hop%d" % (
        "out" if addr[2] == socket.PACKET_OUTGOING else "in",
        TYPES[ip[40]],
        socket.inet_ntop(socket.AF_INET6, ip[8:24]),
        socket.inet_ntop(socket.AF_INET6, ip[24:40]),
        ip[7],
    )
    counts[key] = counts.get(key, 0) + 1
print(json.dumps({"seconds": secs, "nd": counts}))
