import unittest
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
    def test_outstanding_blocks_new_batch(self):
        s = fresh_state()
        decide(s,[item()],100,True)
        decide(s,[item()],3700,True)
        self.assertEqual(decide(s,[item(),item("issue:2")],11000,True)[1],"previous_batch_still_present")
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

if __name__ == "__main__":
    unittest.main()
