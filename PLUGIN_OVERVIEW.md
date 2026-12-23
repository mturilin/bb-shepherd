Watches your GitHub pull requests, fixes the easy problems itself, and asks
you about the rest in a conversation per PR.

## What you get

- A **Shepherd** page in the left rail (the dog) listing every watched PR,
  grouped into Needs you, Shepherd at work, Waiting and Done, with a badge
  counting the PRs that need you.
- Every PR an agent opens is listed automatically, with shepherding off
  until you flip its switch: agents are told to call
  `shepherd_add_pr`, and PR links in their replies are picked up as a
  fallback.
- **Scan GitHub** lists your open PRs that are not watched yet, to add old
  ones in one click.
- One shepherd thread per PR, in the PR's project. When CI fails, a
  conflict appears, or reviewers comment, the shepherd fixes what is on the
  allowed list (lint, typos, comments, exact reviewer suggestions…) and
  pushes; anything else becomes a question to you in that thread.

## How it works

The plugin polls GitHub with the `gh` CLI on the bb server host (every 10
minutes by default). Only a change the shepherd can act on wakes an agent, so
quiet PRs cost nothing.

## Limits

Each PR needs a bb project: matched by the PR's repo or fork, mapped in settings, or picked per PR. The shepherd runs on the machine that holds the project and waits while it is offline. The shepherd never merges, force-pushes or
closes PRs. Turn off "Push easy fixes without asking" to make it ask about
everything.
