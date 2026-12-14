# Repository maintenance gate

This workflow is deliberately separate from CI and publishing. It is a
read-only discovery and dispatch gate, not a branch-deletion or merge bot.
It checks every 15 minutes in the existing 09:00–22:59 Asia/Taipei window.
An item must be unchanged for at least one hour from both its GitHub update
and its first observed revision. A reserved candidate revision is not sent
again; unrelated findings may form a later batch after the one-hour cooldown.
Draft PRs, assigned/blocked issues, protected branches and branches with open
PRs are excluded. Merged P1/P2 threads are advisory until independently verified.
Branch candidates require evidence review; never delete on an ahead/behind count.

The gate stores only candidate keys, hashes and timestamps in a public Actions
artifact (no secrets or comment bodies). The reservation is uploaded BEFORE
sending the webhook, so an uncertain delivery is not blindly retried. A
missing previous state fails closed; reconcile explicitly if artifacts expire.
Reservations are per candidate revision; an earlier batch does not block later
unrelated findings. Closed-issue references only suppress issues in this
repository, not same-numbered issues elsewhere. This is not a direct
read of Multica live Runs; the Squad must recheck existing work and SHA before
delegating. A live Multica pre-dispatch gate is not available with the webhook
credential alone.

## Activation

1. Copy `.github/workflows/maintenance.yml`, `.github/workflows/scripts/`, and
   this guide into the target repository. The gate discovers the target repository
   and its default branch at runtime; scheduled runs therefore work across repos.
   Manual runs are allowed only from that repository’s default branch.
2. Keep repository variable `MULTICA_MAINTENANCE_ENABLED` unset or `false`
   during dry-run.
3. Confirm Actions can actually run and upload/restore state. Observe a dry-run
   across at least two scheduled ticks separated by the one-hour gate.
4. Confirm current Multica work has settled and the existing Cron has been
   disabled; only then explicitly set the variable to `true`.
5. Verify one real webhook delivery, generated Issue and leader Run; pause the
   variable on any unexpected duplicates. For rollback set it to `false`.
   Do not re-enable Cron simultaneously. The webhook address is stored only as
   Actions Secret `MULTICA_WEBHOOK_URL`.

Local tests: `python3 -m unittest discover -s .github/workflows/scripts -p test_maintenance_gate.py`.
A local read-only probe: `python3 .github/workflows/scripts/maintenance_gate.py plan` with
authenticated gh, no dispatch environment variable. Do not commit generated
state/plan files.


## Reuse configuration

The workflow expects the target repository to define the same optional
`MULTICA_MAINTENANCE_ENABLED` variable and `MULTICA_WEBHOOK_URL` secret. Keep
`maintenance.yml` as the workflow filename because state restoration locates its
runs by that path. The GitHub token needs read access to contents, pull requests,
issues, and Actions artifacts; no personal access token is required.
