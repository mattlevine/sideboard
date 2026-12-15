"""Capture on every non-loopback interface of a Fly fixture machine (S2 check 9).

Run as root: python3 sniff.py <seconds> <needle> [<needle> ...]
Prints one JSON line: frames seen per interface, and per needle the frames that
contained it (a DNS name's labels appear in the query as length-prefixed bytes,
so each needle is a single label).
"""
import json
import socket
import sys
import time

secs = float(sys.argv[1])
needles = sys.argv[2:]
s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.ntohs(0x0003))
s.settimeout(0.5)
seen = {}
hits = {n: [] for n in needles}
end = time.time() + secs
while time.time() < end:
    try:
        frame, addr = s.recvfrom(65535)
    except socket.timeout:
        continue
    iface = addr[0]
    if iface == "lo":
        continue
    seen[iface] = seen.get(iface, 0) + 1
    for n in needles:
        if n.encode() in frame:
            hits[n].append(iface)
print(json.dumps({"frames": seen, "hits": {n: len(v) for n, v in hits.items()}}))
