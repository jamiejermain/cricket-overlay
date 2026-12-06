# cricket-overlay

Live cricket score overlay for streaming, plus a ball-by-ball scorer and a public
match centre. Built for youth/club cricket in New Zealand.

Read `README.md` first — it is the architecture document and it is kept current.
This file only covers how the project is *worked on*, which the README doesn't say.

## Shape of the code

No build step, no bundler, no root `package.json`. The pages are plain HTML files
with their CSS and JS inline, served as-is by GitHub Pages. Shared logic sits in a
few top-level scripts (`engine.js`, `phq.js`, `sync.js`, `config.js`). Only the
Lambda has dependencies (`backend/package.json` → `web-push`).

Each page is one self-contained surface:

| File | Surface |
|---|---|
| `score.html` | the scorer (phone / iPad) |
| `overlay.html` | the stream graphic, loaded by PRISM as a Web widget |
| `card.html` | the public match centre |
| `relay.html` | the PlayHQ relay, opened by the bookmarklet |
| `backend/index.mjs` | the whole API |

**There are two separate worm renderers** and they do not share code:
`wormSVG()` in `card.html` (420×230, smoothed path, score tags in a right-hand
column) and `wormCard()` in `overlay.html` (1320×390, straight polyline, drawn-on
animation, FOW strip underneath). A change to "the worm" usually means deciding
which of the two it applies to. Same split applies to runs-by-phase.

Graphics are SVG assembled as template strings inside the render function. Local
names are terse on purpose (`W`,`H`,`L`,`R`,`T`,`B` for box metrics, `x()`/`y()`
for scales, `g` for accumulated markup). Keep that style rather than expanding it.

## Comments

Comments say *why*, in plain English, aimed at a reader who knows cricket but not
this file. They often carry the reason a thing looks the way it does, because that
reason is the part that gets lost:

```js
const W = 420, H = 230, L = 34, R = 58;   // R: a column on the right for the score tags
inn.fow.forEach((f, i) => {   // numbered wicket dots, matching the FOW strip below
```

When a visual decision is deliberate, record what it must *not* look like. Several
of these exist already and they are load-bearing — they stop the next change
undoing a fix.

## Commits

Plain sentence-case prose describing the user-visible outcome, with the reason in
parentheses when it isn't obvious. No conventional-commit prefixes, no `feat:`/`fix:`.
An area prefix when it narrows things (`Worm:`, `Relay:`, `Scorer:`, `Overlay:`,
`Score bar:`, `Over cards:`):

```
Worm: score tags in a column beside the chart so they never cover the lines
Relay: find the bowler even when PlayHQ writes the name differently
Over cards grow to fit every ball (no cut-off on long overs)
```

Write the subject for someone reading the history to find when a behaviour changed.

## Branching and release

Single `main` branch. Every commit so far is a direct commit to `main` — no
develop branch, no pull requests, no merge commits, no CI. Pushing to `main`
publishes the front end immediately via GitHub Pages, so **a push is a release**.

> This is the opposite of the develop→main flow used on other projects. Don't
> apply that here.

Backend changes need `infra/deploy.sh` as well; it rewrites `backend.js` with the
API address, so commit that file after deploying.

## Secrets

None are committed, and it should stay that way. The PlayHQ webhook secret and the
VAPID keys are CloudFormation `NoEcho` parameters held in Lambda environment
variables; `infra/deploy.sh` generates the webhook secret on first deploy and
preserves it afterwards. Read values with the AWS CLI, never by adding them to a file.

Real player and team names are **not** in the repo. Rosters live in the channel's
`library` document in DynamoDB, which needs the scorer key to read. `config.js`
holds sample teams only. The repo is public, so keep real rosters out of it —
this is youth cricket and the names are children's.

## Not established

Deliberately not recorded here, because the repo gives no evidence either way:
how changes are tested before a push (there are no tests and no test tooling), and
whether anyone other than Jamie ever commits. Ask rather than assume.
