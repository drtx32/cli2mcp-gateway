#!/usr/bin/env python3
"""Read-only GitHub maintenance gate. State is a reservation, not a delivery receipt."""
import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.request
import zipfile
import io
from pathlib import Path

HOUR = 3600
STATE = Path("maintenance-state.json")
PLAN = Path("maintenance-plan.json")
REPO = os.environ.get("GITHUB_REPOSITORY", "drtx32/cli2mcp-gateway")
HOLD = {"blocked", "on hold", "on-hold", "wontfix", "invalid", "duplicate", "needs decision", "needs-decision", "human-review"}
QUERY = """query($owner:String!,$repo:String!,$endCursor:String){
 repository(owner:$owner,name:$repo){
 pullRequests(first:20,after:$endCursor,states:[OPEN,MERGED],orderBy:{field:UPDATED_AT,direction:DESC}){
 pageInfo{hasNextPage endCursor}
 nodes{number state isDraft updatedAt headRefName headRefOid headRepository{nameWithOwner}
 mergeable reviewDecision closingIssuesReferences(first:100){pageInfo{hasNextPage} nodes{number repository{nameWithOwner}}}
 reviewThreads(first:100){pageInfo{hasNextPage} nodes{id isResolved comments(first:20){pageInfo{hasNextPage} nodes{body updatedAt}}}}}
 }}}"""

def gh(*args, binary=False):
    raw = subprocess.check_output(["gh", "api", *args], timeout=120)
    return raw if binary else json.loads(raw)

def pages(path):
    return [x for page in gh(path, "--paginate", "--slurp") for x in page]

def ts(value):
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()

def keyhash(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

def fresh_state():
    return {"version": 1, "observed": {}, "sent": {}, "last_dispatch": 0}

def restore():
    run_id = os.environ.get("GITHUB_RUN_ID")
    if not run_id:
        return fresh_state()
    default_branch = gh(f"repos/{REPO}")["default_branch"]
    runs = gh(f"repos/{REPO}/actions/workflows/maintenance.yml/runs?branch={default_branch}&per_page=100")["workflow_runs"]
    # A rerun keeps the same run id but starts from a fresh runner. Include the
    # current run's earlier attempt so its reservation is restored instead of
    # resending a batch that was already reserved.
    available = []
    for run in runs:
        artifacts = gh(f"repos/{REPO}/actions/runs/{run['id']}/artifacts?per_page=100")["artifacts"]
        for artifact in artifacts:
            if artifact["name"] == "maintenance-state" and not artifact["expired"]:
                available.append((artifact.get("created_at", ""), artifact["id"], artifact))
    if available:
        available.sort(key=lambda item: (item[0], item[1]), reverse=True)
        artifact = available[0][2]
        raw = gh(f"repos/{REPO}/actions/artifacts/{artifact['id']}/zip", binary=True)
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            state = json.loads(z.read(STATE.name))
        if state.get("version") != 1:
            raise RuntimeError("Unknown state version")
        return state
    if any(str(r["id"]) != run_id for r in runs):
        raise RuntimeError("Previous run exists but state unavailable; fail closed, reconcile manually")
    return fresh_state()

def discover():
    prefix = f"repos/{REPO}"
    meta = gh(prefix)
    default = meta["default_branch"]
    owner, repo = REPO.split("/")
    prs = [n for p in gh("graphql", "--paginate", "--slurp", "-f", "query="+QUERY, "-f", "owner="+owner, "-f", "repo="+repo)
           for n in p["data"]["repository"]["pullRequests"]["nodes"]]
    opened = {p["headRefName"] for p in prs if p["state"] == "OPEN" and (p["headRepository"] or {}).get("nameWithOwner") == REPO}
    linked = set()
    merged = {}
    candidates = []
    for p in prs:
        refs = p["closingIssuesReferences"]
        threads = p["reviewThreads"]
        if refs["pageInfo"]["hasNextPage"] or threads["pageInfo"]["hasNextPage"]:
            raise RuntimeError("Incomplete review or linked-issue data; fail closed")
        if p["state"] == "OPEN":
            # Same-numbered issues in other repositories must not hide this repo's issue.
            linked.update(x["number"] for x in refs["nodes"]
                          if (x.get("repository") or {}).get("nameWithOwner") == REPO)
        if p["state"] == "MERGED" and (p["headRepository"] or {}).get("nameWithOwner") == REPO:
            merged.setdefault(p["headRefName"], set()).add(p["headRefOid"])
        unresolved = []
        latest = ts(p["updatedAt"])
        for thread in threads["nodes"]:
            if thread["isResolved"]:
                continue
            comments = thread["comments"]
            if comments["pageInfo"]["hasNextPage"]:
                raise RuntimeError("Incomplete unresolved thread; fail closed")
            for c in comments["nodes"]:
                latest = max(latest, ts(c["updatedAt"]))
            # Merged PRs: only high/medium actionable review findings, not generic discussion.
            if p["state"] == "OPEN" or any(re.search(r"\bP[12]\b", c["body"], re.I) for c in comments["nodes"]):
                unresolved.append(thread["id"])
        reason = None
        if p["state"] == "MERGED" and unresolved:
            reason = "merged_review_findings"
        elif p["state"] == "OPEN" and not p["isDraft"]:
            if unresolved or p["mergeable"] == "CONFLICTING" or p["reviewDecision"] == "CHANGES_REQUESTED":
                reason = "open_review_or_conflict"
        if reason:
            candidates.append({"key": f"pr:{p['number']}", "revision": keyhash([p["headRefOid"], sorted(unresolved), p["mergeable"], p["reviewDecision"], reason]), "updated": latest, "reason": reason})
    for issue in pages(prefix+"/issues?state=open&per_page=100"):
        if "pull_request" in issue or issue["number"] in linked or issue["assignees"]:
            continue
        if {l["name"].lower() for l in issue["labels"]} & HOLD:
            continue
        candidates.append({"key": f"issue:{issue['number']}", "revision": keyhash([issue["updated_at"], issue["state"]]), "updated": ts(issue["updated_at"]), "reason": "unassigned_open_issue"})
    for branch in pages(prefix+"/branches?per_page=100"):
        name, sha = branch["name"], branch["commit"]["sha"]
        if name == default or branch["protected"] or name in opened:
            continue
        # First observation of a ref SHA must age for an hour; commit time alone is not ref update time.
        if sha in merged.get(name, set()):
            reason = "merged_branch_cleanup_review"
        else:
            reason = "unlinked_branch_review"  # never infer safe deletion from ahead/behind alone
        candidates.append({"key": "branch:"+name, "revision": sha, "updated": 0, "reason": reason})
    return candidates

def decide(state, candidates, now, enabled):
    observed, sent = state["observed"], state["sent"]
    current = {c["key"] for c in candidates}
    for key in list(observed):
        if key not in current:
            del observed[key]
    eligible = []
    for c in candidates:
        key, rev = c["key"], c["revision"]
        fingerprint = keyhash([rev, c["updated"]])
        old = observed.get(key)
        if not old or old["fingerprint"] != fingerprint:
            old = observed[key] = {"fingerprint": fingerprint, "first_seen": now}
        if now - max(c["updated"], old["first_seen"]) < HOUR:
            continue
        if sent.get(key) == fingerprint:
            continue
        eligible.append({**c, "fingerprint": fingerprint})
    # A sent fingerprint already suppresses resending that exact revision. Do not
    # let a still-present, unchanged candidate block unrelated later batches forever.
    eligible.sort(key=lambda c: c["key"])
    if state["last_dispatch"] and now - state["last_dispatch"] < HOUR:
        return [], "cooldown"
    if not eligible:
        return [], "no_eligible_candidates"
    if not enabled:
        return eligible, "dry_run"
    for c in eligible:
        sent[c["key"]] = c["fingerprint"]
    state["last_dispatch"] = now
    return eligible, "reserved"

def plan():
    state = restore()
    candidates = discover()
    enabled = os.environ.get("DISPATCH_ENABLED") == "true"
    selected, reason = decide(state, candidates, dt.datetime.now(dt.timezone.utc).timestamp(), enabled)
    STATE.write_text(json.dumps(state, sort_keys=True))
    PLAN.write_text(json.dumps({"repository": REPO, "event": "github.maintenance", "decision": reason,
                                "candidates": selected, "candidate_count": len(candidates)}, sort_keys=True))
    print(json.dumps({"decision": reason, "candidate_count": len(candidates), "eligible": len(selected)}))

def send():
    payload = json.loads(PLAN.read_text())
    if payload["decision"] != "reserved":
        print("No dispatch:", payload["decision"])
        return
    if os.environ.get("DISPATCH_ENABLED") != "true":
        raise RuntimeError("Dispatch not enabled")
    url = os.environ.get("MULTICA_WEBHOOK_URL", "")
    if not url.startswith("https://"):
        raise RuntimeError("Missing HTTPS webhook secret")
    payload["idempotency_key"] = keyhash([(x["key"], x["fingerprint"]) for x in payload["candidates"]])
    request = urllib.request.Request(url, data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"}, method="POST")
    try:
        # Avoid leaking credential in exceptions. No blind retry after uncertain delivery.
        with urllib.request.urlopen(request, timeout=30) as response:
            if not 200 <= response.status < 300:
                raise RuntimeError("Unexpected webhook status")
            print("Webhook HTTP", response.status, "(reservation already persisted)")
    except Exception as exc:
        raise RuntimeError("Webhook delivery uncertain; reservation retained; reconcile manually") from None

if __name__ == "__main__":
    {"plan": plan, "send": send}[sys.argv[1]]()
