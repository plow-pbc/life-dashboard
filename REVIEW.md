# Review instructions — life-dashboard

## Cause-first bug fixes

Fix at the cause; never with a workaround that leaves the cause in place. A guard or check at the boundary where the cause lives is a cause-level fix. If a fix adds a maintained path or net complexity, explain why removing the cause directly is insufficient. No stopgaps: they promote brittle, confusing, unreliable code. Ship the fix at the cause. Required rollout sequencing (staged removals, compatibility windows) and authorized incident containment, labeled with when it's removed, are not stopgaps. When the bug comes from a duplicated source or identity, remove the duplicate rather than bridging the two. Limits a REVIEW.md already records as accepted stay out of review unless the diff widens them.

Repo-specific reviewer policy. The universal review policy is prepended by the
reviewer and is not restated here.

## What this repo is

Template for a household wall kiosk: a React/Vite calendar-and-cards dashboard
served by `server.js` on a Raspberry Pi, plus the Pi-side `updater/` that turns
a git push into a health-checked, auto-rolling-back deploy. Households deploy
from their own (often public) copy; agents post cards over the protocol in
`docs/kiosk-protocol.md`.

**Stage:** user-facing. Runs on household walls.

Ideal customer: a household running its own wall kiosk; current household count
unknown, Sam to fill.

## #1 priority: keep code complexity down

Cut feature creep and over-engineering, keep code DRY, and avoid conditionals
wherever possible. For low-user products, prefer reusable model judgment over
brittle regex, even at extra cost or latency. The goal is rapid iteration to
PMF.

## Review bar

Report **Critical** and **Important** findings only. Nits and style go
unmentioned.

- **No security against coworkers.** Everyone with push access, and our own
  agents, are trusted. Don't propose guards against them.
- **Simplest code wins.** Shorter is better when it does the same thing.

## Where the real risks are

- **Privacy.** The repo holds the frame, never the data, and copies are often
  public. Flag personal detail in code, fixtures, or docs.
- **Protocol drift.** `docs/kiosk-protocol.md` is canonical for producers; flag
  a server change that breaks it without updating it.
- **Bricked kiosk.** Flag an updater change that weakens the health check or
  rollback, since a bad deploy otherwise leaves a dark screen.
