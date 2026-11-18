# Trax

Browser-based Trax for two humans, a human against the computer, or the computer against itself. Open `index.html` in any modern browser — no build step or server needed.

## Features
- Each colour can be played by a human or the computer (Easy / Medium / Hard); White moves first. Choose in the New Game dialog (with *Swap colours* and *Random colours*), or change either side at any time with the selectors beside White and Red – e.g. hand a position to the computer, or take over from it.
- Computer-against-computer games can be paused and resumed; reviewing an earlier position pauses them automatically.
- Rules: Standard (unlimited board), 8×8, Loop Trax.
- Ghost-tile placement showing only legal orientations:
  - **Arrows mode** (default): click a space, rotate with ⟲ ⟳ or ← →, click the tile or press Enter to place; Esc cancels.
  - **Right-click mode**: left-click to show and cycle tiles, right-click to place.
- Forced plays resolved automatically, either one at a time or instantly.
- Move history in standard notation (forced tiles not listed). Click a move, or use ← → with nothing selected, to review earlier positions.
- **Play from here**: while reviewing, continue the game from that position instead. The moves you leave behind are kept as a separate *line*, so nothing is lost and no confirmation is needed. A selector above the move list switches between lines (labelled with where each branched, its length and result); ✕ discards a line (click twice). A line you branch but never play into is folded away automatically. Lines are saved with the game; Copy exports the current line.
- Undo (Ctrl+Z) takes back to before the last human move (one move when the computer plays both sides). Copy the game record, or load a pasted record.
- Placement sound plus win/lose chimes (synthesised, no audio files), with a mute toggle.
- The game in progress and your settings persist across reloads (browser localStorage).

## Files
| File | Purpose |
|---|---|
| `index.html` | Page layout and dialogs |
| `css/styles.css` | Styling |
| `js/engine.js` | Rules: placement, forced plays, loop/line detection, variants, notation |
| `js/ai.js` | Computer opponent (negamax + alpha-beta, transposition table, iterative deepening) |
| `js/sound.js` | Web Audio sound effects |
| `js/app.js` | UI, board rendering, input, history, settings |
| `js/opening-book.js` | Opening book for Hard (plain text; add lines here) |
| `js/vendor/trax-analyst.js` | Bundled threat-pattern analysis (third-party, Apache-2.0) |
| `dev/` | Test and tuning tools, not loaded by the game (see *Developing the AI* below) |
| `AI_IMPROVEMENT_PLAN.md` | The November 2026 plan for strengthening Hard, with its status |

The engine and AI are each wrapped in a single function so the page can ship their source into a Web Worker via a Blob. That keeps the AI off the UI thread even when the page is opened from disk (`file://`).

## AI levels
- **Easy** – two-ply search (its move and your best reply).
- **Medium** – iterative-deepening alpha-beta for about 3 seconds per move.
- **Hard** – 5, 7 or 10 seconds per move (Options; default 7), built around threats (moves that set up a win):
  1. takes any immediate win; if you threaten one, considers only moves that block it. In the opening it consults the *opening book* (below): it never plays a move the book marks as a mistake, and plays a recommended move if the safety check passes;
  2. *threat-space search*: looks for a forced win by a sequence of threats, so it follows attacks well beyond the normal search depth. For speed it only tries defences near each threat, so any win it finds is then re-checked against every possible defence (a block far away can work through forced plays) before Hard commits to it;
  3. ranks the remaining moves with Medium's alpha-beta search (it usually reaches 2 plies, sometimes 3–5). Its evaluation treats an *open line* (both ends on the board's outer edges, pointing outward) as a countdown – 7 long is a double threat, 6 is won for whoever moves next – so 5- and 4-long open lines already carry real weight and it won't extend yours (Medium shares this evaluation). Once the board has 12 tiles, Hard also adds the *threat-pattern* score (below) at the end of each line of play, so the search itself sees corners, L threats, caves and multi-stage attacks, not just the position after its own move;
  4. *threat patterns*: re-ranks the top 20 with the full, validated pattern analysis, from a catalogue of standard Trax threat shapes (corners, connectable pairs, L threats, caves, multi-stage attacks) – see *Third-party code* below. Quiet moves are scored straight after the move. An *attack* (a move threatening to win next turn) is scored by what the exchange gains – the position after the opponent's best block compared with the position now – and must gain at least `MARGIN` (3 points, about three corners) to beat the best quiet move, so Hard doesn't spend threats that don't improve its position;
  5. *safety check*: walks down that ranking and rejects any move that lets you start a forced attack. At least a third of the time is kept for this step, most of it for the first-choice move.

  Until November 2026 these levels were called Medium, Hard and Expert, and there was a weaker Easy level (half random moves), now removed. Saved settings and games from that version are converted automatically.

  Test history: the threat-based level beat the 3-second search 14–2 at standard rules, 3–1 at Loop Trax and 3–0 (one draw) at 8×8; adding threat patterns made it stronger again (14–4). In November 2026 attack scoring was reworked (step 4 above, plus excluding weak attacks from Hard's random choice among equally rated moves): on quiet positions taken from Hard-vs-Hard games, unforced attacks fell from 42% to 17% of its moves, and it played the previous version evenly (6–6 over 12 games). The November 2026 improvement pass added the test harness, the opening book and the think-time setting; Hard scored 55% against the previous version over 80 equal-effort games (the book lines are the main gain; more thinking time is the proven lever, about +60 Elo per doubling). A new time split and skipping threat validation looked better at first but lost once the test budget charged them fairly, so the search itself is unchanged. On 16 November, after the owner's game 4, Hard got one more change: when every move it checks loses, it plays the one whose refutation is deepest rather than its top-ranked move (61% over 100 games against the previous version). On 17 November the threat search was made about 25% faster (it no longer rescans for threats where the answer is already known; same results, less time), and the Hard thinking-time setting gained 15, 20 and 30 seconds. The same night the threat search learned to work out each position's threats from the previous position's instead of rescanning the board (2.5× faster in all; checked against the full scan on about 400,000 positions); at equal thinking time the new Hard beat the previous one 80% over 45 games. `node dev/test-threats.js` re-runs that check. On 17 November Hard also started checking for the opponent's quiet setups (moves that threaten nothing yet leave no defence), 55% over 100 games; using leftover time for a deeper main search lost (43%) and is off. Later that night (plan Phase 3) the threat-pattern analysis was rewritten to run on this project's own board instead of replaying each position through the library: identical scores (checked against the library on about 3,400 positions), 25× faster when validated. That alone scored 62% against the previous Hard over 100 games at 1 s a move, because the re-ranking no longer ran out of time. With the pattern score also added at the end of every line the main search examines, it scored 59% over 300 games against that (1 s and 3 s a move). Because the pattern scan costs the search some depth, it is used only once the board has 12 tiles; on the small opening board the deeper plain search judges lines better (that version: 57% over 200 games). It also fixed two of the owner's games at the default 7 s: Hard now avoids the losing moves of game 4 (move 11) and game 5 (move 10), which the previous version still played. Against the previous Hard at 3 s a move the whole change scored 61% over 100 games. `node dev/test-patterns.js` re-runs the comparison with the library. Every experiment is logged in `dev/RESULTS.md`, including the ones that didn't help.

Hard's thinking time is set in Options (5, 7 or 10 seconds); Medium's is `THINK_MS` in `js/app.js`. Hard's settings are the `CFG` object in `js/ai.js`, and evaluation weights are near the top of that file.

### Opening book
`js/opening-book.js` holds opening lines in standard notation, one per line, with tags after moves: `!` good, `!!` best, `?` avoid, `??` blunder (Hard then plays the untagged punishing moves that follow). Text after `--` is a comment. Hard matches positions in any rotation or reflection of the board, plays a recommended move if its safety check passes, and never plays a move the book marks as a mistake. The book is used for standard rules only. Add lines and run `node dev/regress.js` to check they parse and behave.

## Performance notes
The engine's `apply()` and the AI's `winChecker()` avoid allocation in their inner loops. `winChecker` records the two ends of every open path once per position, so testing a move for a win only steps through the newly placed tiles and jumps across existing paths end-to-end. Both are verified against the straightforward implementations (`Board.winFlags` / `checkWins`) on hundreds of thousands of moves.

## Notation
Column letters `@ A B C …` and row numbers `0 1 2 …` count from the empty column and row just outside the tiles, as in the official notation. `+` is a straight tile, `/` and `\` are curves. The board's coordinate labels follow the same scheme, so you can read moves straight off the edges.

## Third-party code
`js/vendor/trax-analyst.js` is a bundled copy of [@slugbugblue/trax](https://www.npmjs.com/package/@slugbugblue/trax) and [@slugbugblue/trax-analyst](https://www.npmjs.com/package/@slugbugblue/trax-analyst) (with their small dependencies `@slugbugblue/point` and `@slugbugblue/lru`) by Chad Transtrum, licensed under the Apache License 2.0 – see `js/vendor/LICENSE-trax-analyst.txt`. It was bundled with esbuild into a single function so it can run in the AI's Web Worker; Node's `util.inspect` is stubbed and an `Iterator.prototype.toArray` polyfill added. Hard uses only its position analysis, and since November 2026 it uses that through a port in `js/ai.js` (marked there): the same edge trace, threat patterns, scoring and validation, rewritten to work on this project's board without replaying the game, and with the patterns matched by one trie walk instead of 341 regular expressions. The bundle itself is unmodified and serves as the reference that `dev/test-patterns.js` checks the port against (the game still loads it, but Hard no longer needs it). All move search is this project's own.

To rebuild the bundle: install the two packages plus esbuild, then bundle an entry file that re-exports `Trax` and `analyze` as an IIFE (aliasing `node:util` to a stub that exports `inspect.custom`), and wrap the output in `function TraxAnalystModule() { … return TraxAnalystBundle; }`.

## Developing the AI
Tools in `dev/` run with Node (no dependencies); the browser smoke test needs Python Playwright.

| Tool | What it does |
|---|---|
| `node dev/match.js --a FILE --b FILE --pairs N --nodes 200000 --sprt` | Plays two versions of `ai.js` against each other in parallel, each opening twice with colours swapped; reports score, 95% interval and Elo, and stops early once the result is clear |
| `node dev/variant.js OUT.js key=value …` | Writes a copy of `js/ai.js` with different `CFG` settings, for matches |
| `node dev/regress.js` | Regression positions from the owner's games and the opening book |
| `node dev/test-engine.js` | Engine checks: the 1994 championship game, wins, and the fast win/threat code against the plain versions |
| `node dev/test-threats.js` | The incremental threat scan against the full scan, on random play and real game positions in all three rule sets |
| `node dev/test-patterns.js` | The threat-pattern port in `js/ai.js` against the vendor library (edge strings, threat counts, validated scores) on random games in all three rule sets, with timings |
| `node dev/pool.js A.jsonl B.jsonl …` | Pools several match records into one score and interval |
| `node dev/postmortem.js FILE.jsonl` | Classifies lost games: allowed attack, quiet setup, missed win, or drift |
| `node dev/holds.js "MOVES" PLIES` | Which moves in a position hold and which lose |
| `node dev/calibrate.js` | Work units per millisecond, the pattern-library cost, and a determinism check |
| `python3 dev/smoke.py` | Opens the game in a browser, plays against Hard and checks for errors |

Matches use a *work budget* (`--nodes`) rather than wall time, so results are reproducible: the same seed and budget always give the same moves. About 200 units take a millisecond on a 2-core test machine. `dev/baselines/` holds frozen versions to test against, and `dev/RESULTS.md` logs every experiment and decision.

