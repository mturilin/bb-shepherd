# Shepherd 🐕

A [bb](https://getbb.app) plugin that watches your GitHub pull requests, fixes
the easy problems itself, and asks you about the rest, in one conversation
per PR.

![The Shepherd panel: PRs grouped into Needs you and Shepherd at work, each with a shepherding switch, a project picker and a Chat button](assets/screenshots/panel.png)

## What it does

- **Lists every PR an agent opens.** Agents get a `shepherd_add_pr` tool and
  an instruction to call it after opening a PR. PR links in their replies are
  picked up as a fallback. **Scan GitHub** finds your older open PRs.
- **Shepherding is opt-in per PR.** A listed PR starts with shepherding off;
  flip its switch in the panel (or `bb shepherd on <url>`).
- **Checks GitHub every 10 minutes** with the `gh` CLI on the bb server host.
  A shepherd agent is woken only when there is something to act on: failing
  CI, a merge conflict, requested changes, unresolved review threads, or new
  comments from people (bots are ignored).
- **One shepherd thread per PR**, in the PR's bb project, on the machine that
  holds it, in a fresh worktree. It pushes fixes from the allowed list (lint,
  typos, comments, exact reviewer suggestions…) to the PR's own branch —
  including forks — and asks you about everything else. It never merges,
  force-pushes or closes.
- **History per PR**: expand a row to see what the shepherd did, merged with
  the PR's GitHub timeline (cached, refreshed when the PR changes). Commits
  the shepherd pushed are marked.

## Install

```sh
bb plugin install git:https://github.com/mturilin/bb-shepherd
```

Requires the `gh` CLI signed in on the bb server host (for polling) and on
the machines your projects live on (for the shepherd's pushes and replies).

## Use

- Open **Shepherd** (the dog) in the left rail. The left sidebar becomes your
  PRs, grouped as Needs you, Shepherd at work, Waiting, Not shepherded and
  Done; the main area shows the selected PR's shepherd conversation, live, so
  you read and answer it there.
- Each PR row has its options in the **⋯** menu and on right-click:
  shepherding on/off, re-check now, project, open on GitHub, remove.
- **+** adds a PR by URL; the search button lists your open PRs on GitHub that
  are not listed yet.
- Shepherd threads stay out of bb's main thread list unless they need you
  (setting: "Shepherd threads in the main thread list").
- `bb shepherd list | add | remove | on | off | project | scan | import-all | check`.

## Settings

| Setting | Default |
| --- | --- |
| Push easy fixes without asking | on |
| Fixes the shepherd may push without asking | a list, one per line |
| Check GitHub every (minutes) | 10 |
| Shepherd provider / model | project default |
| Pick up PR links from conversations | on |
| Archive the shepherd thread when its PR is merged or closed | on |
| Repo → project | empty |
| gh command | `gh` |

## Develop

```sh
npm install
npm test            # unit tests (node --test)
bb plugin build     # dist/
bb plugin install . # or `bb plugin reload shepherd` after changes
```

Layout: `server.ts` (wiring: settings, tools, CLI, RPC, events, poller),
`server/core.ts` (pure rules: links, fingerprints, statuses, project
matching), `server/github.ts` (`gh` GraphQL), `server/shepherd.ts` (engine),
`server/history.ts` (per-PR history and GitHub timeline cache),
`server/prompt.ts` (what the shepherd agent is told), `app.tsx` (panel).

## License

GPL-3.0-only. See [LICENSE](LICENSE); third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
