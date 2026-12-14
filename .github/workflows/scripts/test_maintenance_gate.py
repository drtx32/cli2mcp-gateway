import io
import json
import os
import unittest
import zipfile
from unittest import mock

import maintenance_gate as gate
from maintenance_gate import decide, fresh_state

def item(key="pr:20", rev="a", updated=100):
    return dict(key=key, revision=rev, updated=updated, reason="review")

class GateTests(unittest.TestCase):
    def test_debounce(self):
        s = fresh_state()
        self.assertEqual(decide(s,[item()],100,True)[1],"no_eligible_candidates")
        self.assertEqual(decide(s,[item()],3699,True)[1],"no_eligible_candidates")
        self.assertEqual(decide(s,[item()],3700,True)[1],"reserved")
    def test_dry_run_does_not_reserve(self):
        s = fresh_state()
        decide(s,[item()],100,False)
        self.assertEqual(decide(s,[item()],3700,False)[1],"dry_run")
        self.assertEqual(s["sent"],{})
    def test_changed_revision_restarts_debounce(self):
        s = fresh_state()
        decide(s,[item()],100,True)
        self.assertEqual(decide(s,[item(rev="b")],3700,True)[1],"no_eligible_candidates")
    def test_sent_candidate_does_not_block_later_batch(self):
        s = fresh_state()
        decide(s,[item()],100,True)
        self.assertEqual(decide(s,[item(),item("issue:2")],3700,True)[1],"reserved")
        selected, reason = decide(s,[item(),item("issue:2")],7300,True)
        self.assertEqual(reason,"reserved")
        self.assertEqual([c["key"] for c in selected],["issue:2"])
    def test_cooldown(self):
        s = fresh_state()
        decide(s,[item(),item("issue:2")],100,True)
        decide(s,[item()],3700,True)
        self.assertEqual(decide(s,[item("issue:2")],3701,True)[1],"cooldown")
    def test_new_work_after_previous_disappears(self):
        s = fresh_state()
        decide(s,[item()],100,True)
        decide(s,[item()],3700,True)
        decide(s,[item("issue:2")],3800,True)
        self.assertEqual(decide(s,[item("issue:2")],7400,True)[1],"reserved")

class DiscoverTests(unittest.TestCase):
    def candidates_with_closing_repo(self, ref_repo):
        pr = {
            "number": 10, "state": "OPEN", "isDraft": True,
            "updatedAt": "2026-12-13T00:00:00Z", "headRefName": "x",
            "headRefOid": "a" * 40, "headRepository": {"nameWithOwner": gate.REPO},
            "mergeable": "MERGEABLE", "reviewDecision": None,
            "closingIssuesReferences": {"pageInfo": {"hasNextPage": False},
                                        "nodes": [{"number": 5, "repository": {"nameWithOwner": ref_repo}}]},
            "reviewThreads": {"pageInfo": {"hasNextPage": False}, "nodes": []},
        }
        issue = {"number": 5, "updated_at": "2026-12-13T00:00:00Z",
                 "state": "open", "labels": [], "assignees": []}
        prefix = f"repos/{gate.REPO}"
        def fake_gh(*args, **kwargs):
            path = args[0]
            if path == "graphql":
                return [{"data": {"repository": {"pullRequests": {"nodes": [pr]}}}}]
            if path == prefix:
                return {"default_branch": "trunk"}
            if path == prefix + "/issues?state=open&per_page=100":
                return [[issue]]
            if path == prefix + "/branches?per_page=100":
                return [[]]
            raise AssertionError(path)
        with mock.patch.object(gate, "gh", fake_gh):
            return gate.discover()

    def test_foreign_closing_reference_does_not_hide_local_issue(self):
        local = {c["key"] for c in self.candidates_with_closing_repo(gate.REPO)}
        foreign = {c["key"] for c in self.candidates_with_closing_repo("other/repo")}
        self.assertNotIn("issue:5", local)
        self.assertIn("issue:5", foreign)

class RestoreTests(unittest.TestCase):
    def test_rerun_restores_previous_attempt_of_same_run(self):
        run_id = 4242
        state = {"version": 1, "observed": {}, "sent": {"pr:20": "fp"}, "last_dispatch": 100}
        artifact = {"name": "maintenance-state", "expired": False, "id": 77,
                    "created_at": "2026-12-14T00:00:00Z"}
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr(gate.STATE.name, json.dumps(state))
        raw = buffer.getvalue()
        def fake_gh(*args, binary=False, **kwargs):
            path = args[0]
            if path == f"repos/{gate.REPO}":
                return {"default_branch": "trunk"}
            if path == f"repos/{gate.REPO}/actions/workflows/maintenance.yml/runs?branch=trunk&per_page=100":
                return {"workflow_runs": [{"id": run_id}]}
            if path == f"repos/{gate.REPO}/actions/runs/{run_id}/artifacts?per_page=100":
                return {"artifacts": [artifact]}
            if path == f"repos/{gate.REPO}/actions/artifacts/77/zip":
                self.assertTrue(binary)
                return raw
            raise AssertionError(path)
        with mock.patch.object(gate, "gh", fake_gh), mock.patch.dict(os.environ, {"GITHUB_RUN_ID": str(run_id)}):
            restored = gate.restore()
        self.assertEqual(restored["sent"], {"pr:20": "fp"})

if __name__ == "__main__":
    unittest.main()
