#!/usr/bin/env python3
"""Inventory exact npm versions, verify advisory coverage, and emit a single gate decision."""

import argparse
import concurrent.futures
import datetime as dt
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

NPM = "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk"
OSV = "https://api.osv.dev/v1"
GITHUB = "https://api.github.com/advisories"
SEVERITY = {"low", "moderate", "medium", "high", "critical"}
VERSION = re.compile(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?")
PACKAGE = re.compile(r"(?:@[a-z0-9_.-]+/)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*")
GHSA = re.compile(r"GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def load(path):
    return json.loads(path.read_bytes())


def pair(name, version):
    require(isinstance(name, str) and PACKAGE.fullmatch(name) and isinstance(version, str)
            and VERSION.fullmatch(version), "invalid package or non-exact version")
    return name, version


def label(path, explicit=None):
    return explicit or path.parent.name


def lock_graph(path, installed=None):
    groups = {"runtime": set(), "dev": set()}
    data = load(path)
    require(data.get("lockfileVersion") in (2, 3) and isinstance(data.get("packages"), dict)
            and "" in data["packages"], f"invalid npm lock: {path}")
    packages = data["packages"]
    manifest = path.with_name("package.json")
    if manifest.is_file():
        direct = load(manifest)
        for field in ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies"):
            require(direct.get(field, {}) == packages[""].get(field, {}), f"manifest/lock mismatch: {path}")
    ignored = set()
    nested_absent = False
    for key, entry in packages.items():
        if not key:
            continue
        require(key.startswith("node_modules/") and ".." not in Path(key).parts and not entry.get("link"),
                f"untracked package origin in {path}")
        name, version = pair(entry.get("name") or key.split("node_modules/")[-1], entry.get("version"))
        if installed is not None:
            manifest = installed / key / "package.json"
            if not manifest.is_file() and (entry.get("optional") or entry.get("dev")):
                ignored.add(key)
                continue
            if not manifest.is_file() and key.count("node_modules/") > 1:
                ignored.add(key)
                nested_absent = True
                continue
            require(manifest.is_file(), f"required installed package missing: {key}")
            desc = load(manifest)
            require(pair(desc.get("name"), desc.get("version")) == (name, version),
                    f"installed version differs from lock: {key}")
        groups["dev" if entry.get("dev") else "runtime"].add((name, version))
    if installed is not None:
        if nested_absent:
            # Consumer locks can retain non-installed entries from published shrinkwraps.
            # npm must still prove that the effective runtime has no missing required dependency.
            result = subprocess.run(["npm", "ls", "--all", "--omit=dev", "--json"],
                                    cwd=installed, capture_output=True, timeout=45, check=False)
            require(result.returncode == 0, "npm reports an incomplete or invalid runtime tree")
        actual = set()
        for m in (installed / "node_modules").rglob("package.json"):
            key = str(m.parent.relative_to(installed))
            tail = key.split("node_modules/")[-1]
            if PACKAGE.fullmatch(tail):
                actual.add(key)
        require(actual == set(packages) - {""} - ignored, "installed package graph is incomplete or unexpected")
    groups["dev"] -= groups["runtime"]
    return groups


def dependency_free(path):
    data = load(path)
    require(not any(data.get(k) for k in ("dependencies", "optionalDependencies", "peerDependencies",
                                         "devDependencies", "bundledDependencies", "bundleDependencies")),
            f"expected a dependency-free package: {path}")
    return {"runtime": set(), "dev": set()}


def action_graph(path):
    files = subprocess.check_output(["git", "-C", str(path), "ls-files"], text=True).splitlines()
    require("action.yml" in files and "check.mjs" in files, "missing Action entry points")
    valid = {"action.yml", "check.mjs", "coverage-gate.mjs", "README.md", "LICENSE"}
    require(all(f in valid or f.startswith((".github/", "test/")) for f in files),
            "Action has new files; inventory its runtime before release")
    require(not any(Path(f).name in ("package.json", "package-lock.json", "npm-shrinkwrap.json")
                    or "node_modules" in Path(f).parts for f in files), "Action npm graph now requires an inventory")
    steps = (path / "action.yml").read_text().split("\nruns:", 1)[-1]
    require(re.findall(r"(?m)^\s*run:\s*(.+)$", steps) == ['node "$GITHUB_ACTION_PATH/check.mjs"']
            and not re.search(r"(?m)^\s*(?:-\s*)?uses:", steps), "Action execution model changed")
    for file in ("check.mjs", "coverage-gate.mjs"):
        source = (path / file).read_text()
        imports = re.findall(r"""\bfrom\s+["']([^"']+)["']""", source)
        require(all(x.startswith("node:") for x in imports) and
                not re.search(r"\b(?:import|require)\s*\(", source), "Action has an uninventoried dependency")
    return {"runtime": set(), "dev": set()}


def request(url, body=None, headers=None):
    request = urllib.request.Request(url, None if body is None else json.dumps(body).encode(),
                                     {"Accept": "application/json", "Content-Type": "application/json",
                                      "User-Agent": "PulseFeed-dependency-gate/1", **(headers or {})})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=12) as response:
                data = response.read(12_000_001)
                require(len(data) <= 12_000_000, "advisory response exceeds size limit")
                return json.loads(data)
        except (OSError, ValueError) as error:
            if attempt == 2:
                raise ValueError(f"advisory source unavailable: {url} ({type(error).__name__})") from None
            time.sleep(1 + attempt)


def chunks(items, n):
    return [items[i:i+n] for i in range(0, len(items), n)]


def npm_batch(items):
    packages = {}
    for name, version in items:
        packages.setdefault(name, []).append(version)
    result = request(NPM, packages)
    require(isinstance(result, dict) and set(result) <= set(packages), "invalid npm advisory response")
    checks, records = [], []
    for name, advisories in result.items():
        require(isinstance(advisories, list), "invalid npm advisory list")
        for a in advisories:
            severity, url, interval = a["severity"], a["url"], a["vulnerable_versions"]
            require(severity in SEVERITY and isinstance(url, str) and bool(url)
                    and isinstance(interval, str) and bool(interval), "incomplete npm advisory")
            match = GHSA.search(url)
            identity = match.group(0) if match else f"npm-{a['id']}"
            for version in packages[name]:
                checks.append([version, interval])
                records.append((name, version, identity, severity, "npm", url))
    if not checks:
        return []
    npm = shutil.which("npm")
    require(npm, "npm's bundled semver is unavailable")
    matched = json.loads(subprocess.check_output(
        ["node", str(Path(__file__).with_name("ranges.cjs")), npm],
        input=json.dumps(checks).encode(), timeout=20))
    require(len(matched) == len(records) and all(type(x) is bool for x in matched), "semver check was incomplete")
    return [record for record, match in zip(records, matched) if match]


def osv_batch(items):
    queries = [{"package": {"ecosystem": "npm", "name": n}, "version": v} for n, v in items]
    result = request(f"{OSV}/querybatch", {"queries": queries})
    rows = result["results"]
    require(isinstance(rows, list) and len(rows) == len(items), "OSV returned incomplete batch")
    found = []
    for (name, version), row in zip(items, rows):
        require(isinstance(row, dict) and set(row) <= {"vulns", "next_page_token"}
                and not row.get("next_page_token"), "OSV coverage is incomplete")
        for finding in row.get("vulns", []):
            identity = finding["id"]
            require(re.fullmatch(r"[A-Za-z0-9_.-]{1,120}", identity), "invalid OSV advisory ID")
            found.append((name, version, identity))
    return found


def osv_details(identity):
    record = request(f"{OSV}/vulns/{identity}")
    require(record.get("id") == identity, "OSV advisory identity mismatch")
    if record.get("withdrawn"):
        return None
    canonical = next((a for a in [identity, *record.get("aliases", [])] if GHSA.fullmatch(a)), None)
    severity = str(record.get("database_specific", {}).get("severity", "")).lower()
    url = f"https://osv.dev/vulnerability/{identity}"
    if canonical:
        # OSV mirrors the reviewed GHSA record. This avoids depending on the low
        # anonymous GitHub API quota for data already supplied by that record.
        if identity != canonical:
            record = request(f"{OSV}/vulns/{canonical}")
            require(record.get("id") == canonical, "GitHub advisory mirror identity mismatch")
            if record.get("withdrawn"):
                return None
            severity = str(record.get("database_specific", {}).get("severity", "")).lower()
        if not record.get("database_specific", {}).get("github_reviewed") or severity not in SEVERITY:
            advisory = request(f"{GITHUB}/{canonical}")
            require(advisory.get("ghsa_id") == canonical, "GitHub advisory identity mismatch")
            if advisory.get("withdrawn_at"):
                return None
            severity = advisory.get("severity")
        url = f"https://github.com/advisories/{canonical}"
    require(severity in SEVERITY, f"severity unavailable: {identity}")
    return canonical or identity, severity, url


def scan(pairs):
    pairs = sorted(pairs)
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        npm_f = [pool.submit(npm_batch, b) for b in chunks(pairs, 15)]
        osv_f = [pool.submit(osv_batch, b) for b in chunks(pairs, 35)]
        npm = [x for f in npm_f for x in f.result()]
        osv = [x for f in osv_f for x in f.result()]
        identities = sorted({v for _, _, v in osv})
        details = dict(zip(identities, pool.map(osv_details, identities)))
    found = list(npm)
    for name, version, identity in osv:
        if details[identity]:
            canonical, severity, url = details[identity]
            found.append((name, version, canonical, severity, "OSV", url))
    return found


def report(graphs, findings, exceptions, today):
    ranks = dict(low=0, moderate=1, medium=1, high=2, critical=3)
    require(isinstance(exceptions, list), "invalid advisory exception list")
    allowed = {}
    for rule in exceptions:
        name, version = pair(rule["package"], rule["version"])
        expires = dt.date.fromisoformat(rule["expires_utc"])
        require(all(isinstance(rule.get(k), str) and rule[k].strip() for k in ("advisory", "owner", "reason")),
                "invalid advisory exception")
        key = name, version, rule["advisory"]
        require(key not in allowed, "duplicate advisory exception")
        allowed[key] = (rule, expires)
    merged = {}
    for name, version, advisory, severity, source, url in findings:
        key = name, version, advisory
        found = merged.setdefault(key, {"name": name, "version": version, "advisory": advisory,
                                       "severity": severity, "url": url, "sources": set()})
        if ranks[severity] > ranks[found["severity"]]:
            found["severity"] = severity
        found["sources"].add(source)
    for key, entry in merged.items():
        entry["scopes"] = sorted(f"{group}/{kind}" for group, scopes in graphs.items()
                                  for kind, versions in scopes.items() if key[:2] in versions)
        entry["sources"] = sorted(entry["sources"])
        rule, expires = allowed.get(key, (None, today))
        entry["waiver"] = rule if rule is not None and today < expires else None
        entry["blocking"] = ranks[entry["severity"]] >= 2 and not entry["waiver"]
    results = [merged[k] for k in sorted(merged)]
    return {"state": "BLOCK" if any(e["blocking"] for e in results) else "PASS",
            "graphs": {k: {s: len(v) for s, v in graph.items()} for k, graph in graphs.items()},
            "pairs": len(set().union(*(v for g in graphs.values() for v in g.values()))),
            "findings": results, "sources_complete": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("lock", "installed", "empty", "action", "inventory"):
        parser.add_argument("--" + name, action="append", default=[], metavar="NAME=PATH")
    parser.add_argument("--exceptions", type=Path)
    parser.add_argument("--output", type=Path)
    ns = parser.parse_args()
    graphs = {}
    try:
        for field in ("lock", "installed", "empty", "action", "inventory"):
            for value in getattr(ns, field):
                name, path = value.split("=", 1)
                require(name and name not in graphs, "missing or duplicate graph label")
                p = Path(path)
                if field == "lock":
                    graphs[name] = lock_graph(p)
                elif field == "installed":
                    graphs[name] = lock_graph(p / "package-lock.json", p)
                elif field == "empty":
                    graphs[name] = dependency_free(p)
                elif field == "action":
                    graphs[name] = action_graph(p)
                else:
                    j = load(p)
                    require(j.get("complete") is True and j.get("packages"), "incomplete runtime inventory")
                    graphs[name] = {"runtime": {pair(*entry) for entry in j["packages"]}, "dev": set()}
        require(graphs, "no graphs configured")
        groups = set().union(*(v for g in graphs.values() for v in g.values()))
        result = report(graphs, scan(groups), load(ns.exceptions) if ns.exceptions else [],
                        dt.datetime.now(dt.timezone.utc).date())
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        result = {"state": "UNKNOWN", "sources_complete": False, "error": str(error)[:400]}
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if ns.output:
        ns.output.write_text(text + "\n")
    print(text)
    return {"PASS": 0, "BLOCK": 1, "UNKNOWN": 2}[result["state"]]


if __name__ == "__main__":
    sys.exit(main())
