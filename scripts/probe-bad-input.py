#!/usr/bin/env python3
"""Send malformed requests (bad ids, empty and broken JSON bodies) to every endpoint in docs/openapi.yaml and list any
that answer 5xx. Every one should answer 4xx with a reason.

    python3 scripts/probe-bad-input.py                                   # local, http://localhost:8080
    python3 scripts/probe-bad-input.py https://20-219-78-87.sslip.io     # live
"""
import base64, collections, json, sys, urllib.error, urllib.request
import yaml  # pip install pyyaml

base = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8080"
spec = yaml.safe_load(open("docs/openapi.yaml"))
auth = "Basic " + base64.b64encode(b"operator:ph-operator-demo").decode()
fill = {"cycleId": "probe-cycle", "candidateId": "not-a-uuid", "applicantId": "not-a-uuid", "runId": "not-a-uuid",
        "centreId": "X", "hubId": "HUB-PROBE", "batchId": "B-PROBE", "sheetRef": "S0", "version": "abc", "revision": "abc",
        "code": "ZZZ", "sheetId": "not-a-uuid", "itemId": "not-a-uuid", "token": "garbage", "shift": "9"}
# Operator actions that create large data or delete things are left out.
skip = ("rebuild", "/centres/generate", "/candidates/generate", "synthetic", "/admit-cards/release", "invariants")
counts, failures = collections.Counter(), []
for path, ops in spec["paths"].items():
    for method in ops:
        if method not in ("get", "post", "put") or any(s in path for s in skip):
            continue
        url = base + path
        for k, v in fill.items():
            url = url.replace("{" + k + "}", v)
        for body in ([None] if method == "get" else [b"{}", b"{not json"]):
            req = urllib.request.Request(url, data=body, method=method.upper(), headers={"authorization": auth, "content-type": "application/json"})
            try:
                code, text = urllib.request.urlopen(req, timeout=30).status, ""
            except urllib.error.HTTPError as e:
                code, text = e.code, e.read()[:120].decode(errors="replace")
            except Exception as e:  # noqa: BLE001
                code, text = 0, str(e)
            counts[f"{code // 100}xx" if code else "no answer"] += 1
            if not 0 < code < 500:
                failures.append((method.upper(), path, body.decode() if body else "", code, text))
print(dict(counts))
for f in failures:
    print("FAIL", *f)
sys.exit(1 if failures else 0)
