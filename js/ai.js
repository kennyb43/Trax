/*
 * Trax computer opponent: negamax with alpha-beta pruning, a transposition table,
 * killer moves and a path-shape heuristic.
 * Like engine.js, everything lives in one function so it can be shipped to a Worker as source.
 *
 *   Easy   – fixed two-ply search (its move + your reply).
 *   Medium – iterative deepening until the time budget runs out.
 *   Hard   – threat-based play (see chooseExpert): forced-win search, Medium's search with
 *            threat patterns at its leaves (hardEval), threat-pattern re-ranking and a safety
 *            check against your attacks.
 * (Before November 2026 these were called Medium, Hard and Expert, and there was a weaker
 * Easy level that has been removed.)
 */
function TraxAIModule(E) {
  'use strict';

  const WIN = 1e6;
  const MATE = WIN - 1000;
  const ABORT = { abort: true };
  const LOOP_W = [0, 40, 14, 5, 2];  // value of an open path whose two ends are d cells apart
  const { TILES, EXIT, COLOR_EDGES, DX, DY, OPP } = E;
  const KX = 4096, OFF = 2048;

  /*
   * Budget clock and random source. In play, budgets are milliseconds of wall time and choices
   * use Math.random. For testing, chooseMove(..., { nodes, rng }) switches to a node budget and a
   * seeded generator, so the same position and seed always give the same move on any machine.
   * The node budget counts work: one unit per move played and tested (search nodes, threat
   * scans, move ordering), and ANALYST_COST units per call into the threat-pattern library,
   * calibrated so units track wall time on the test machine (dev/calibrate.js).
   */
  const ANALYST_COST = 1700;               // ≈ 8 ms at ≈ 200 units per ms (2-core test container)
  const CLOCK = {
    n: 0, byNodes: false,
    now() { return this.byNodes ? this.n : Date.now(); },
    tick(k) { this.n += k || 1; },
  };
  let RNG = Math.random;
  // Small, fast seeded generator (mulberry32) for reproducible tests.
  function seededRandom(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * Value of a path as a potential line. A line wins once it spans `lim` (8) rows or columns
   * with both ends on opposite edges of the board. An *open* line – both ends already on the
   * board's outer edges, pointing outward – is a countdown: at lim-1 its owner has two ways to
   * finish (a double threat), at lim-2 the owner wins if it's their move, and even lim-3 is one
   * quiet move from that. So the value climbs steeply as the gap closes. A line with only one
   * end on the edge is worth much less (the other end must still be steered out), and one
   * with neither end on the edge less again.
   */
  const OPEN2 = [0, 5000, 1500, 150, 30, 8];      // by gap = lim - span, both ends open
  const OPEN1 = [0, 300, 100, 30, 8, 2];          // one end open
  function lineValue(board, ends, sx, sy, lim) {
    const ax = ends[0], ay = ends[1], ae = ends[2], bx = ends[3], by = ends[4], be = ends[5];
    let s, open;
    if ((ae === 1 && be === 3) || (ae === 3 && be === 1)) {
      s = sx;
      open = ((ae === 3 && ax === board.minX) || (ae === 1 && ax === board.maxX) ? 1 : 0) +
             ((be === 3 && bx === board.minX) || (be === 1 && bx === board.maxX) ? 1 : 0);
    } else if ((ae === 0 && be === 2) || (ae === 2 && be === 0)) {
      s = sy;
      open = ((ae === 0 && ay === board.minY) || (ae === 2 && ay === board.maxY) ? 1 : 0) +
             ((be === 0 && by === board.minY) || (be === 2 && by === board.maxY) ? 1 : 0);
    } else return 0;
    if (s < 3) return 0;
    const gap = lim - s;
    if (gap <= 0) return OPEN2[1];
    if (open === 2) return gap < OPEN2.length ? OPEN2[gap] : 0;
    if (open === 1) return gap < OPEN1.length ? OPEN1[gap] : 0;
    return (s - 2) * (s - 2) * (s >= lim - 2 ? 4 : 2);
  }

  /**
   * Positional value of each colour's tracks, without allocating path arrays.
   * Rewards open paths whose ends are close together (loop threats) and long
   * paths whose ends point away from each other (line threats).
   * Returns [white, red].
   */
  function pathValues(board) {
    const cells = board.cells;
    const visited = new Set();
    const lines = board.rules.lines;
    const lim = board.rules.limit || 8;
    const out = [0, 0];
    for (const [k, t] of cells) {
      const x0 = Math.floor(k / KX) - OFF, y0 = (k % KX) - OFF;
      for (let c = 0; c < 2; c++) {
        const vk = k * 2 + c;
        if (visited.has(vk)) continue;
        visited.add(vk);
        let minX = x0, maxX = x0, minY = y0, maxY = y0;
        const ends = [];
        let loop = false;
        for (let side = 0; side < 2 && !loop; side++) {
          let x = x0, y = y0, e = COLOR_EDGES[t][c][side];
          for (;;) {
            const nx = x + DX[e], ny = y + DY[e];
            const nk = (nx + OFF) * KX + (ny + OFF);
            const nt = cells.get(nk);
            if (nt === undefined) { ends.push(x, y, e); break; }
            if (nk === k) { loop = true; break; }
            visited.add(nk * 2 + c);
            if (nx < minX) minX = nx; else if (nx > maxX) maxX = nx;
            if (ny < minY) minY = ny; else if (ny > maxY) maxY = ny;
            e = EXIT[nt][OPP[e]];
            x = nx; y = ny;
          }
        }
        if (loop) continue;
        const ae = ends[2], be = ends[5];
        const d = Math.abs(ends[0] + DX[ae] - ends[3] - DX[be]) + Math.abs(ends[1] + DY[ae] - ends[4] - DY[be]);
        let v = d < LOOP_W.length ? LOOP_W[d] : 0;
        if (lines) v += lineValue(board, ends, maxX - minX + 1, maxY - minY + 1, lim);
        out[c] += v;
      }
    }
    return out;
  }

  // Score for `color`, who has just moved (the opponent is to move, so their threats weigh more).
  function evaluate(board, color) {
    CLOCK.n++;                               // work units: one per evaluation (dev/RESULTS.md #11)
    const v = pathValues(board);
    return v[color] - 1.3 * v[1 - color];
  }

  const mkey = m => (m[0] + OFF) * KX * 8 + (m[1] + OFF) * 8 + m[2];
  const EXACT = 0, LOWER = 1, UPPER = 2;

  class Searcher {
    constructor(board, deadline, tt, history) {
      this.board = board;
      this.deadline = deadline;
      this.nodes = 0;
      this.killers = [];
      this.tt = tt || new Map();
      this.history = history || null;    // move -> cutoff credit, shared across iterations (Hard)
      this.ev = evaluate;                 // leaf evaluation (Hard may use hardEval)
    }

    timeCheck() {
      this.nodes++;
      CLOCK.tick();
      if (this.deadline && CLOCK.now() > this.deadline) throw ABORT;
    }

    // Apply m, report a terminal score from the mover's view or null, and leave it applied.
    terminal(rec, color, ply, wc) {
      const wins = wc ? wc.flags(rec.placed) : this.board.winFlags(rec.placed);
      if (wins[color]) return WIN - ply;
      if (wins[1 - color]) return -(WIN - ply);
      const lim = this.board.rules.limit;
      if (lim && this.board.count >= lim * lim) return 0;
      return null;
    }

    // Order moves: TT move, killer, then (for deep nodes) by one-ply evaluation.
    order(moves, color, depth, ply, ttMove) {
      if (depth >= 3) {
        const board = this.board;
        const scored = [];
        const wc = winChecker(board);
        CLOCK.n += moves.length;
        for (const m of moves) {
          const rec = board.apply(m[0], m[1], m[2]);
          if (!rec) continue;
          let s = this.terminal(rec, color, ply, wc);
          if (s === null) s = evaluate(board, color);
          board.undo(rec);
          scored.push([s, m]);
        }
        scored.sort((a, b) => b[0] - a[0]);
        moves = scored.map(x => x[1]);
      } else if (this.history) {
        const h = this.history;
        moves = moves.map(m => [h.get(mkey(m)) || 0, m]).sort((a, b) => b[0] - a[0]).map(x => x[1]);
      }
      const front = [ttMove, this.killers[ply]];
      for (let j = front.length - 1; j >= 0; j--) {
        if (front[j] === undefined) continue;
        const i = moves.findIndex(m => mkey(m) === front[j]);
        if (i > 0) { const m = moves[i]; moves.splice(i, 1); moves.unshift(m); }
      }
      return moves;
    }

    search(color, depth, alpha, beta, ply) {
      this.timeCheck();
      const board = this.board;
      const ttKey = (board.h1 ^ (color ? 0x9e3779b9 : 0)) >>> 0;
      const hit = this.tt.get(ttKey);
      let ttMove;
      if (hit && hit.h2 === board.h2) {
        ttMove = hit.best;
        if (hit.depth >= depth) {
          let s = hit.score;
          if (s > MATE) s -= ply; else if (s < -MATE) s += ply;
          if (hit.flag === EXACT) return s;
          if (hit.flag === LOWER && s >= beta) return s;
          if (hit.flag === UPPER && s <= alpha) return s;
        }
      }
      const alpha0 = alpha;
      const moves = this.order(board.candidateMoves(), color, depth, ply, ttMove);
      let best = -Infinity, bestMove, any = false;
      const wc = winChecker(board);
      for (const m of moves) {
        const rec = board.apply(m[0], m[1], m[2]);
        if (!rec) continue;
        any = true;
        let score = this.terminal(rec, color, ply, wc);
        if (score === null) {
          if (depth <= 1) score = this.ev(board, color);
          else {
            try { score = -this.search(1 - color, depth - 1, -beta, -alpha, ply + 1); }
            catch (e) { board.undo(rec); throw e; }
          }
        }
        board.undo(rec);
        if (score > best) { best = score; bestMove = m; }
        if (score > alpha) alpha = score;
        if (alpha >= beta) {
          const k = mkey(m);
          this.killers[ply] = k;
          if (this.history) this.history.set(k, (this.history.get(k) || 0) + depth * depth);
          break;
        }
      }
      if (!any) return 0;
      let stored = best;
      if (stored > MATE) stored += ply; else if (stored < -MATE) stored -= ply;
      this.tt.set(ttKey, {
        h2: board.h2, depth, score: stored, best: mkey(bestMove),
        flag: best <= alpha0 ? UPPER : best >= beta ? LOWER : EXACT,
      });
      return best;
    }

    // Score each root move at `depth`. Moves that can't beat the best so far get upper bounds only.
    root(color, moves, depth) {
      const board = this.board;
      const out = [];
      let alpha = -Infinity;
      const wc = winChecker(board);
      for (const m of moves) {
        const rec = board.apply(m[0], m[1], m[2]);
        let score = this.terminal(rec, color, 0, wc);
        if (score === null) {
          if (depth <= 1) score = this.ev(board, color);
          else {
            try { score = -this.search(1 - color, depth - 1, -Infinity, -(alpha - 1), 1); }
            catch (e) { board.undo(rec); throw e; }
          }
        }
        board.undo(rec);
        out.push({ m, score });
        if (score > alpha) alpha = score;
      }
      return out;
    }
  }

  function pickBest(scored, jitter) {
    let bestScore = -Infinity;
    for (const s of scored) if (s.score > bestScore) bestScore = s.score;
    const top = scored.filter(s => s.score >= bestScore - jitter);
    return top[Math.floor(RNG() * top.length)];
  }

  /**
   * Choose a move for `color` on `board`.
   * level: 'easy' | 'medium' | 'hard'.  timeMs: budget for medium and hard.
   * Returns {move:[x,y,t], depth, score, nodes}.
   */
  function chooseMove(board, color, level, timeMs = 3000, opts = {}) {
    CLOCK.byNodes = opts.nodes > 0;
    RNG = opts.rng || Math.random;
    if (CLOCK.byNodes) timeMs = opts.nodes;
    if (level === 'hard') {
      const withAnalyst = CFG.patterns === 'port' || (opts.analyst && opts.notations)
        ? { rerank: analystRerank(opts.analyst, opts.notations, board.variant), searchEnd: 0.45, searchStop: 0.25, rerankEnd: 0.75 }
        : {};
      withAnalyst.book = opts.book;
      return chooseExpert(board, color, timeMs, withAnalyst);
    }
    const moves = board.legalMoves();
    if (!moves.length) return null;
    if (board.count === 0) return { move: moves[Math.floor(RNG() * moves.length)], depth: 0, score: 0 };

    const s1 = new Searcher(board, 0);
    const ply1 = s1.root(color, moves, 1);
    const win = ply1.find(s => s.score >= MATE);
    if (win) return { move: win.m, depth: 1, score: win.score };

    ply1.sort((a, b) => b.score - a.score);
    if (level === 'easy') {
      const s = new Searcher(board, 0);
      const scored = s.root(color, ply1.map(x => x.m), 2);
      const best = pickBest(scored, 2);
      return { move: best.m, depth: 2, score: best.score, nodes: s.nodes };
    }

    // Medium: iterative deepening; each pass reuses the transposition table and the previous ordering.
    const start = CLOCK.now(), deadline = start + timeMs;
    const tt = new Map();
    let order = ply1, best = ply1[0], reached = 1, nodes = 0;
    for (let depth = 2; depth <= 16; depth++) {
      const s = new Searcher(board, deadline, tt);
      let scored;
      try { scored = s.root(color, order.map(x => x.m), depth); }
      catch (e) { if (e !== ABORT) throw e; nodes += s.nodes; break; }
      nodes += s.nodes;
      scored.sort((a, b) => b.score - a.score);
      order = scored;
      reached = depth;
      best = pickBest(scored, 0.5);
      if (scored[0].score >= MATE) { best = scored[0]; break; }       // forced win found
      if (scored[0].score <= -MATE) break;                             // every move loses; keep slowest loss
      if (CLOCK.now() - start > timeMs * 0.45) break;                   // next pass won't finish in time
    }
    return { move: best.m, depth: reached, score: best.score, nodes };
  }

  // =====================================================================================
  // Hard (called "Expert" in the code, its name until November 2026): threat-based play.
  //
  // A "winning move" for colour c is a move that, played by c, completes a c loop or line.
  // A "threat" is having at least one. Hard:
  //   1. finds forced wins with a threat-space search (attack, every defence, attack again…),
  //   2. ranks moves with Medium's alpha-beta search and re-ranks the best with threat patterns,
  //   3. before committing, checks the chosen move doesn't hand the opponent a forced win.
  // The Expert class below holds the threat-space search used by steps 1 and 3.
  // =====================================================================================

  /** One pass over all tracks: shape values per colour plus a record for every open path. */
  function analyzePaths(board) {
    const cells = board.cells;
    const visited = new Set();
    const lines = board.rules.lines;
    const lim = board.rules.limit || 8;
    const vals = [0, 0];
    const paths = [];
    const { minX, maxX, minY, maxY } = board;
    for (const [k, t] of cells) {
      const x0 = Math.floor(k / KX) - OFF, y0 = (k % KX) - OFF;
      for (let c = 0; c < 2; c++) {
        const vk = k * 2 + c;
        if (visited.has(vk)) continue;
        visited.add(vk);
        let pMinX = x0, pMaxX = x0, pMinY = y0, pMaxY = y0;
        const ends = [];
        let loop = false;
        for (let side = 0; side < 2 && !loop; side++) {
          let x = x0, y = y0, e = COLOR_EDGES[t][c][side];
          for (;;) {
            const nx = x + DX[e], ny = y + DY[e];
            const nk = (nx + OFF) * KX + (ny + OFF);
            const nt = cells.get(nk);
            if (nt === undefined) { ends.push(x, y, e); break; }
            if (nk === k) { loop = true; break; }
            visited.add(nk * 2 + c);
            if (nx < pMinX) pMinX = nx; else if (nx > pMaxX) pMaxX = nx;
            if (ny < pMinY) pMinY = ny; else if (ny > pMaxY) pMaxY = ny;
            e = EXIT[nt][OPP[e]];
            x = nx; y = ny;
          }
        }
        if (loop) continue;
        const ae = ends[2], be = ends[5];
        const ax = ends[0] + DX[ae], ay = ends[1] + DY[ae];
        const bx = ends[3] + DX[be], by = ends[4] + DY[be];
        const d = Math.abs(ax - bx) + Math.abs(ay - by);
        const sx = pMaxX - pMinX + 1, sy = pMaxY - pMinY + 1;
        const horiz = (ae === 1 && be === 3) || (ae === 3 && be === 1);
        const vert = (ae === 0 && be === 2) || (ae === 2 && be === 0);
        const atEdge = (tx, ty, e) => (e === 3 && tx === minX) || (e === 1 && tx === maxX) || (e === 0 && ty === minY) || (e === 2 && ty === maxY);
        const edge = atEdge(ends[0], ends[1], ae) || atEdge(ends[3], ends[4], be);
        let v = d < LOOP_W.length ? LOOP_W[d] : 0;
        if (lines) v += lineValue(board, ends, sx, sy, lim);
        vals[c] += v;
        paths.push({ c, ax, ay, bx, by, d, sx, sy, horiz, vert, edge });
      }
    }
    return { vals, paths };
  }

  /**
   * Empty cells worth examining for colour c (or both if c < 0): the cells at and around the
   * open ends of paths that are "live" – ends close enough to close a loop soon, or long
   * enough / anchored at the board edge to become a line.
   */
  function liveCells(board, paths, c, loopD, lineSlack, radius) {
    const out = new Set();
    const lines = board.rules.lines;
    const lim = board.rules.limit || 8;
    for (const p of paths) {
      if (c >= 0 && p.c !== c) continue;
      const hot = p.d <= loopD || (lines && (
        (p.horiz && p.sx >= lim - lineSlack) || (p.vert && p.sy >= lim - lineSlack) ||
        (p.edge && Math.max(p.sx, p.sy) >= 3)));
      if (!hot) continue;
      for (const [ex, ey] of [[p.ax, p.ay], [p.bx, p.by]]) {
        for (let dx = -radius; dx <= radius; dx++) {
          const r = radius - Math.abs(dx);
          for (let dy = -r; dy <= r; dy++) {
            const k = (ex + dx + OFF) * KX + (ey + dy + OFF);
            if (!board.cells.has(k)) out.add(k);
          }
        }
      }
    }
    return out;
  }

  // Moves (with every fitting tile) at the given empty cells.
  function movesAt(board, cellKeys) {
    const out = [];
    for (const k of cellKeys) {
      const x = Math.floor(k / KX) - OFF, y = (k % KX) - OFF;
      const c = board.constraints(x, y);
      if (c[0] < 0 && c[1] < 0 && c[2] < 0 && c[3] < 0) continue;
      for (let t = 0; t < 6; t++) if (E.Board.fits(t, c)) out.push([x, y, t]);
    }
    return out;
  }

  /**
   * Winning moves for each colour among `moves`. Returns [white, red], each a list of
   * {m, placed}. Moves are colourless; a move wins for c if it completes a c path
   * (when both complete, the mover wins, so it counts for whichever colour plays it).
   */
  function scanWins(board, moves) {
    const res = [[], []];
    const wc = winChecker(board);
    CLOCK.n += moves.length;                     // work counter: one unit per move tried
    for (const m of moves) {
      const rec = board.apply(m[0], m[1], m[2]);
      if (!rec) continue;
      const w = wc.flags(rec.placed);
      board.undo(rec);
      if (w[0]) res[0].push({ m, placed: rec.placed });
      if (w[1]) res[1].push({ m, placed: rec.placed });
    }
    return res;
  }

  /**
   * Could tile t at (x,y) possibly win for anyone? Exact pre-filter, no move played:
   *  - a loop can only close through a forced play (two ends of one path can never enter the
   *    same empty space), so the tile must give some empty neighbour two same-coloured entries;
   *  - without a forced play, a line can only complete if the tile sits on the board's outer
   *    row/column and the board is already at least 8 long in that direction.
   */
  function mayWin(board, x, y, t) {
    const ed = TILES[t].edges;
    for (let e = 0; e < 4; e++) {
      const qx = x + DX[e], qy = y + DY[e];
      if (board.has(qx, qy)) continue;
      const col = ed[e];
      for (let f = 0; f < 4; f++) {
        if (f === OPP[e]) continue;                         // that side of Q is our new tile
        const nt = board.get(qx + DX[f], qy + DY[f]);
        if (nt >= 0 && TILES[nt].edges[OPP[f]] === col) return true;
      }
    }
    if (board.rules.lines) {
      const lim = board.rules.limit || 8;
      const nminX = Math.min(board.minX, x), nmaxX = Math.max(board.maxX, x);
      const nminY = Math.min(board.minY, y), nmaxY = Math.max(board.maxY, y);
      if (nmaxX - nminX + 1 >= lim && (x === nminX || x === nmaxX)) return true;
      if (nmaxY - nminY + 1 >= lim && (y === nminY || y === nmaxY)) return true;
    }
    return false;
  }

  // All winning moves for both colours in the current position (exact; see mayWin).
  // The result also carries `info`: every candidate move with the cells its forced plays fill,
  // so the next position's scan can be worked out from this one (threatsAfter).
  const STATS = { threats: 0, threatMoves: 0, attacks: 0, defences: 0, tssNodes: 0, deltas: 0, rechecked: 0 };
  const TCFG = { delta: true, verify: false };
  function threats(board) {
    STATS.threats++;
    const map = new Map();
    const res = [[], []];
    let wc = null;
    for (const m of board.candidateMoves()) {
      const e = { m, cells: null, w0: false, w1: false, bad: false };
      map.set(moveKey(m), e);
      if (!mayWin(board, m[0], m[1], m[2])) { e.cells = [m[0], m[1]]; continue; }
      STATS.threatMoves++; CLOCK.n++;
      testMove(board, e, wc || (wc = winChecker(board)));
      if (e.w0) res[0].push({ m, placed: e.placed });
      if (e.w1) res[1].push({ m, placed: e.placed });
    }
    res.info = { map, bounds: boundsOf(board) };
    return res;
  }

  const moveKey = m => ((m[0] + OFF) * KX + (m[1] + OFF)) * 8 + m[2];
  const boundsOf = b => [b.minX, b.maxX, b.minY, b.maxY];

  // Play candidate e.m, note the cells it fills (forced plays included) and whether it wins.
  function testMove(board, e, wc) {
    const m = e.m;
    const rec = board.apply(m[0], m[1], m[2]);
    if (!rec) { e.bad = true; e.cells = null; e.w0 = e.w1 = false; return; }
    const pl = rec.placed, cells = new Array(pl.length * 2);
    for (let i = 0; i < pl.length; i++) { cells[2 * i] = pl[i][0]; cells[2 * i + 1] = pl[i][1]; }
    const w = wc.flags(pl);
    board.undo(rec);
    e.bad = false; e.cells = cells; e.placed = pl; e.w0 = w[0]; e.w1 = w[1];
  }

  /**
   * threats() for the position reached from `prev`'s position by a move that filled `placed`,
   * re-testing only the candidates the move can have affected. Exact, because a candidate's
   * result depends only on (1) the empty cells its forced plays fill and their neighbours, and
   * (2) the far ends of the existing paths those plays join, plus (3) the board's extent, for
   * lines. So a candidate keeps its old result unless one of its filled cells is within two
   * steps of a new tile (its forced plays or their neighbours may differ), or is an open end of
   * a path running through a new tile (that path's far end has moved), or the board grew (see
   * below). Illegal candidates are always re-tested. Checked against the full scan by
   * dev/test-threats.js.
   */
  function threatsAfter(board, prev, placed) {
    const info = prev && prev.info;
    if (!TCFG.delta || !info) return threats(board);
    const b = info.bounds;
    // If the board grew, line results can change, but only through the side that moved: re-test
    // every move that used to win, and every move whose plays reach the new edge on that side.
    // (A path that newly reaches that edge runs through a new tile, so the open-end test covers
    // moves that join it; the far edge and the other direction are unchanged.)
    const grew = b[0] !== board.minX || b[1] !== board.maxX || b[2] !== board.minY || b[3] !== board.maxY;
    const lines = board.rules.lines, lim = board.rules.limit;
    const gW = board.minX !== b[0], gE = board.maxX !== b[1], gN = board.minY !== b[2], gS = board.maxY !== b[3];
    STATS.threats++; STATS.deltas++;
    const cells = board.cells;
    const ck = (x, y) => (x + OFF) * KX + (y + OFF);
    // Cells within two steps of a new tile; and empty cells next to a new tile.
    const near = new Set(), touched = new Set();
    for (const [x, y] of placed) {
      for (let dx = -2; dx <= 2; dx++) {
        const r = 2 - Math.abs(dx);
        for (let dy = -r; dy <= r; dy++) near.add(ck(x + dx, y + dy));
      }
      for (let e = 0; e < 4; e++) { const k = ck(x + DX[e], y + DY[e]); if (!cells.has(k)) touched.add(k); }
    }
    // Open ends (the empty cell just beyond) of every path through a new tile.
    const ends = new Set();
    for (const [x0, y0, t0] of placed) {
      for (let c = 0; c < 2; c++) for (let side = 0; side < 2; side++) {
        let x = x0, y = y0, e = COLOR_EDGES[t0][c][side];
        for (let guard = 0; guard < 100000; guard++) {
          const nx = x + DX[e], ny = y + DY[e], nk = ck(nx, ny);
          const nt = cells.get(nk);
          if (nt === undefined) { ends.add(nk); break; }
          if (nx === x0 && ny === y0) break;                       // loop
          e = EXIT[nt][OPP[e]]; x = nx; y = ny;
        }
      }
    }
    const map = new Map(), res = [[], []];
    let wc = null;
    const test = e => {
      STATS.rechecked++; CLOCK.n++;
      const m = e.m;
      if (!mayWin(board, m[0], m[1], m[2])) { e.cells = [m[0], m[1]]; e.bad = false; e.w0 = e.w1 = false; return; }
      testMove(board, e, wc || (wc = winChecker(board)));
    };
    // Old candidates away from the new tiles keep their tile options; re-test if affected.
    for (const [k, old] of info.map) {
      const cell = (k - old.m[2]) / 8;
      if (cells.has(cell) || touched.has(cell)) continue;           // filled, or options changed
      let redo = old.bad;
      const cs = old.cells;
      if (grew) {
        if (lim) {                                                  // 8×8: the cell may now be out of bounds
          const x = old.m[0], y = old.m[1];
          if (Math.max(board.maxX, x) - Math.min(board.minX, x) >= lim || Math.max(board.maxY, y) - Math.min(board.minY, y) >= lim) continue;
        }
        if (lines && (old.w0 || old.w1)) redo = true;
        for (let i = 0; !redo && i < cs.length; i += 2) {
          const x = cs[i], y = cs[i + 1];
          if ((gW && x <= board.minX) || (gE && x >= board.maxX) || (gN && y <= board.minY) || (gS && y >= board.maxY)) redo = true;
        }
      }
      for (let i = 0; !redo && i < cs.length; i += 2) { const q = ck(cs[i], cs[i + 1]); if (near.has(q) || ends.has(q)) redo = true; }
      let e = old;
      if (redo) { e = { m: old.m, cells: null, w0: false, w1: false, bad: false }; test(e); }
      map.set(k, e);
      if (e.w0) res[0].push({ m: e.m, placed: e.placed });
      if (e.w1) res[1].push({ m: e.m, placed: e.placed });
    }
    // Empty cells next to the new tiles: fresh candidates.
    for (const cell of touched) {
      const x = Math.floor(cell / KX) - OFF, y = (cell % KX) - OFF;
      if (lim) {
        const w = Math.max(board.maxX, x) - Math.min(board.minX, x), h = Math.max(board.maxY, y) - Math.min(board.minY, y);
        if (w >= lim || h >= lim) continue;
      }
      const c = board.constraints(x, y);
      for (let t = 0; t < 6; t++) if (E.Board.fits(t, c)) {
        const e = { m: [x, y, t], cells: null, w0: false, w1: false, bad: false };
        test(e);
        map.set(cell * 8 + t, e);
        if (e.w0) res[0].push({ m: e.m, placed: e.placed });
        if (e.w1) res[1].push({ m: e.m, placed: e.placed });
      }
    }
    res.info = { map, bounds: boundsOf(board) };
    if (TCFG.verify) verifyThreats(board, res);
    return res;
  }

  // Test aid: the delta result must name exactly the winning moves a full scan finds.
  function verifyThreats(board, res) {
    const full = threats(board);
    for (let c = 0; c < 2; c++) {
      const a = res[c].map(w => moveKey(w.m)).sort(), f = full[c].map(w => moveKey(w.m)).sort();
      if (a.join() !== f.join()) throw new Error('threatsAfter mismatch for colour ' + c);
    }
  }

  /**
   * Fast win detection for many moves from one position. Built once per position: maps each
   * open path end (tile, exit edge) to the path's other end. After a move, following a track
   * only steps through the new tiles and jumps across existing paths end-to-end, instead of
   * walking every tile of every path.
   */
  function winChecker(board) {
    const cells = board.cells;
    const ends = new Map();        // (tileKey*4 + exitEdge) -> [x, y, exitEdge] of the other end
    const visited = new Set();
    for (const [k, t] of cells) {
      const x0 = Math.floor(k / KX) - OFF, y0 = (k % KX) - OFF;
      for (let c = 0; c < 2; c++) {
        if (visited.has(k * 2 + c)) continue;
        visited.add(k * 2 + c);
        const found = [];
        let loop = false;
        for (let side = 0; side < 2 && !loop; side++) {
          let x = x0, y = y0, e = COLOR_EDGES[t][c][side];
          for (;;) {
            const nx = x + DX[e], ny = y + DY[e];
            const nk = (nx + OFF) * KX + (ny + OFF);
            const nt = cells.get(nk);
            if (nt === undefined) { found.push(x, y, e); break; }
            if (nk === k) { loop = true; break; }
            visited.add(nk * 2 + c);
            e = EXIT[nt][OPP[e]]; x = nx; y = ny;
          }
        }
        if (loop) continue;
        ends.set(((found[0] + OFF) * KX + (found[1] + OFF)) * 4 + found[2], [found[3], found[4], found[5]]);
        ends.set(((found[3] + OFF) * KX + (found[4] + OFF)) * 4 + found[5], [found[0], found[1], found[2]]);
      }
    }

    // After board.apply() produced `placed`: [whiteWon, redWon].
    const PX = new Int32Array(256), PY = new Int32Array(256), SEEN = new Uint8Array(256);
    function flags(placed) {
      const n = placed.length;
      if (n > 256) return board.winFlags(placed);
      for (let i = 0; i < n; i++) { PX[i] = placed[i][0]; PY[i] = placed[i][1]; }
      const indexOf = (x, y) => { for (let j = 0; j < n; j++) if (PX[j] === x && PY[j] === y) return j; return -1; };
      const lines = board.rules.lines;
      const lim = board.rules.limit || 8;
      const res = [false, false];
      for (let c = 0; c < 2; c++) {
        SEEN.fill(0, 0, n);
        for (let i = 0; i < n && !res[c]; i++) {
          if (SEEN[i]) continue;                               // already on a path we traced
          SEEN[i] = 1;
          const sx = PX[i], sy = PY[i];
          const ce = COLOR_EDGES[placed[i][2]][c];
          let ax = 0, ay = 0, ae = 0, bx = 0, by = 0, be = 0;
          let loop = false;
          for (let side = 0; side < 2 && !loop; side++) {
            let x = sx, y = sy, e = ce[side];
            for (let guard = 0; guard < 100000; guard++) {
              const nx = x + DX[e], ny = y + DY[e];
              const nk = (nx + OFF) * KX + (ny + OFF);
              const nt = cells.get(nk);
              if (nt === undefined) break;
              if (nx === sx && ny === sy) { loop = true; break; }
              const j = indexOf(nx, ny);
              if (j >= 0) { SEEN[j] = 1; e = EXIT[nt][OPP[e]]; x = nx; y = ny; continue; }
              const far = ends.get(nk * 4 + OPP[e]);           // entered an old path at one end: jump to the other
              if (!far) return board.winFlags(placed);          // shouldn't happen; fall back to a full trace
              x = far[0]; y = far[1]; e = far[2];
            }
            if (side === 0) { ax = x; ay = y; ae = e; } else { bx = x; by = y; be = e; }
            if (!lines) break;                                  // loop-only rules: one direction suffices
          }
          if (loop) { res[c] = true; break; }
          if (!lines) continue;
          if (board.maxX - board.minX + 1 >= lim &&
              ((ae === 3 && ax === board.minX && be === 1 && bx === board.maxX) ||
               (ae === 1 && ax === board.maxX && be === 3 && bx === board.minX))) res[c] = true;
          else if (board.maxY - board.minY + 1 >= lim &&
              ((ae === 0 && ay === board.minY && be === 2 && by === board.maxY) ||
               (ae === 2 && ay === board.maxY && be === 0 && by === board.minY))) res[c] = true;
        }
      }
      return res;
    }
    return { flags };
  }

  // True if one of A's winning moves `aw` (from threats()) still wins for A on this board.
  // Exact shortcut for "threats(board)[A] is not empty" when it holds.
  function stillWins(board, aw, A) {
    for (const w of aw) {
      const m = w.m;
      if (board.has(m[0], m[1])) continue;
      const rec = board.apply(m[0], m[1], m[2]);
      if (!rec) continue;
      const f = board.winFlags(rec.placed);
      board.undo(rec);
      if (f[A]) return true;
    }
    return false;
  }

  // =====================================================================================
  // Threat patterns (plan Phase 3), ported from @slugbugblue/trax-analyst, Copyright 2022-2026
  // Chad Transtrum, licensed under the Apache License 2.0 (js/vendor/LICENSE-trax-analyst.txt;
  // the original is bundled unmodified in js/vendor/trax-analyst.js). The edge
  // trace, the pattern list and the scoring rules below follow that library's analyst.js and
  // threats.js; what changed is that they work directly on our Board (apply/undo) instead of
  // replaying the game into a second engine for every position, which made one library call
  // cost ≈ 6–10 ms. dev/test-patterns.js checks this port against the library on random games.
  //
  // How it works: walk once round the outside of the tiles. Each empty space on that edge gets
  // a letter per colour (a = pairs with the next space of that colour along the same path,
  // c = a connectable pair, w = plain, b = other colour, r = convex corner, l/m/p = the same in
  // a hollow, x = unplayable), giving one string per colour. Threat shapes are regular
  // expressions over that string, grouped by "depth": 0 = corners and connectable pairs,
  // 1 = attacks (win next move), 2+ = threats that become attacks after that many moves.
  // =====================================================================================
  const PAT = (() => {
    const REGEX = { A: '[am]', C: '[cp]', l: '[lmp]', w: '[acw]', W: '[aclmpw]', '!': '(?:b[acw])*?',
      '¡': '(?:[acw]b)*?', '*': 'b*?', '?': 'b?' };
    const list = [], seen = new Set();
    let maxDepth = 0;
    const add = (depth, pattern) => {
      if (seen.has(pattern)) throw new Error('Duplicate pattern: ' + pattern);
      seen.add(pattern);
      maxDepth = Math.max(maxDepth, depth);
      let rx = '';
      for (const ch of pattern) rx += REGEX[ch] || ch;
      list.push({ depth, pattern, rx: new RegExp('(?=(' + rx + '))', 'g') });
    };
    const compose = (depth, p) => add(depth, p.replace(/(?<=.)A/g, 'a').replace(/W(?=.)/g, 'w'));
    const pre = 'pre', post = 'post';
    const corners = { ArW: { pre, post }, AbrW: { post }, ArbW: { pre }, AbrbW: {}, 'ab?bW': { pre, post }, CW: { pre, post }, CbW: {} };
    for (const c of Object.keys(corners)) add(0, c);
    for (const a of ['a?W', 'm?W']) add(1, a);
    for (const a of ['rm?lr', 'rbm?lbr', 'ral?mrW', 'arl?mwr']) add(1, a);
    for (const t of ['rp?lr', 'rbp?lbr', 'rmbb???w', 'abb???lr', 'a?rl?mrw', 'arl?mrbw']) add(2, t);
    for (const [one, oneCorner] of Object.entries(corners)) {
      const start = one.replace('W', 'l');
      let end = one.replace(/a/i, 'm').replace('C', 'p');
      const preFiller = oneCorner.post ? '?' : '';
      let postFiller = oneCorner.pre ? '?' : '';
      compose(3, start + preFiller + '¡rm?W');
      compose(3, 'a?lr!' + postFiller + end);
      compose(3, one + '¡ab*bwr');
      compose(3, 'rab*bw!' + one);
      compose(3, one + '!brm*bW');
      compose(3, one + '!bbrmW');
      compose(3, 'ab*lrb¡' + one);
      compose(3, 'alrbb¡' + one);
      compose(4, one + '!b*b¡ra?lr');
      compose(4, 'rm?wr!b*b¡' + one);
      for (const [two, twoCorner] of Object.entries(corners)) {
        end = two.replace(/a/i, 'm').replace('C', 'p');
        postFiller = twoCorner.pre ? '?' : '';
        if (preFiller) {
          compose(2, start + preFiller + '¡' + two);
          compose(3, start + preFiller + 'rb¡' + two);
          compose(3, start + '?!rb¡' + two);
        }
        if (postFiller) {
          compose(2, one + postFiller + '!' + end);
          compose(3, one + postFiller + '!br' + end);
          compose(3, one + '!br¡?' + end);
        }
        if (preFiller && postFiller) compose(3, start + 'r' + end);
        compose(3, one + '!b*b¡' + two);
      }
    }
    for (const [d, p] of [[3, 'Arl?¡rmrW'], [3, 'ralbmrW'], [3, 'Arlbmwr'], [3, 'arlrbwmrw'], [3, 'arlbbarw'],
      [4, 'wbrblrbabrw'], [4, 'rb¡c?w!br'], [4, 'ArlbmrW'], [5, 'A?rwarlrar?W'], [4, 'A?rlr!bralrar?W'],
      [4, 'A?rlrbrmrwar?W'], [4, 'A?rlr!bramrar?W'], [3, 'A?rlr!brm?wr!brmrW'], [6, 'Arw!b?rarlr'],
      [5, 'Arw!b?brbralr'], [4, 'Arw!b?brb¡arbW'], [5, 'Arw!b?brb¡rmrW'], [4, 'Arw!b?brb¡rmwr'],
      [4, 'A?r?w!b?¡brb¡a?r?W']]) add(d, p);
    return { list, maxDepth, byDepth: list.reduce((a, p) => { a[p.depth] = (a[p.depth] || 0) + 1; return a; }, {}) };
  })();

  // Library colour letters: 'w' = White (0), 'b' = Black = our Red (1).
  const PCOL = ['w', 'b'];

  /**
   * The edge of the playing area, as the library traces it: { w, b, edge }, where w and b are
   * the per-colour letter strings and edge the list of edge spaces (with x, y and labels).
   */
  function patternEdge(board) {
    if (board.count === 0) return { w: '', b: '', edge: [] };
    const cells = board.cells;
    const L = board.minX, R = board.maxX, T = board.minY, B = board.maxY;
    const ck = (x, y) => (x + OFF) * KX + (y + OFF);
    const has = (x, y) => cells.has(ck(x, y));
    const lim = board.rules.limit;
    const inCave = (x, y) => {
      if (has(x, y)) return false;
      let count = 0;
      for (let e = 0; e < 4; e++) {
        let lx = x + DX[e], ly = y + DY[e];
        while (lx >= L && lx <= R && ly >= T && ly <= B && !has(lx, ly)) { lx += DX[e]; ly += DY[e]; }
        if (has(lx, ly)) count++;
      }
      return count > 2;
    };
    const validLocation = (x, y) => {
      if (has(x, y)) return false;
      if (lim && ((R - L + 1 > lim - 1 && (x < L || x > R)) || (B - T + 1 > lim - 1 && (y < T || y > B)))) return false;
      for (let e = 0; e < 4; e++) if (has(x + DX[e], y + DY[e])) return true;
      return false;
    };
    const spaceType = (x, y) => {
      if (!validLocation(x, y)) return 'x';
      if (!inCave(x, y)) return 'n';
      const c = board.constraints(x, y);
      let someValid = false, someInvalid = false;
      for (let t = 0; t < 6; t++) {
        if (!E.Board.fits(t, c)) continue;
        const rec = board.apply(x, y, t);
        if (rec) { board.undo(rec); someValid = true; } else someInvalid = true;
      }
      if (!someValid) return 'x';
      return someInvalid ? 'C' : 'c';
    };
    // Far end (the empty cell beyond) of the c-coloured track leaving tile (x,y) by edge e.
    const follow = (x, y, from) => {
      let t = cells.get(ck(x, y)), e = EXIT[t][from];
      for (let guard = 0; guard < 100000; guard++) {
        const nx = x + DX[e], ny = y + DY[e];
        const nt = cells.get(ck(nx, ny));
        if (nt === undefined) return ck(nx, ny);
        e = EXIT[nt][OPP[e]]; x = nx; y = ny;
      }
      return ck(x, y);
    };
    const raw = [];
    const lines = new Map();
    const count = [0, 0];
    let lx = L;
    while (!has(lx, T)) lx++;
    let x = lx, y = T, dir = 1;                        // start at the top-left tile, heading right
    for (let guard = 0; guard < 1000000; guard++) {
      const lt = (dir + 3) % 4;                        // the edge on our left: the outside
      let sx = x + DX[lt], sy = y + DY[lt];
      if (raw.length && sx === raw[0].x && sy === raw[0].y) break;
      const c = TILES[cells.get(ck(x, y))].edges[lt];
      const endK = follow(x, y, lt);
      const type = spaceType(sx, sy);
      const sp = { x: sx, y: sy, c: PCOL[c], t: type };
      const nKey = 'n' + PCOL[c];
      const lid = endK * 2 + c;
      if (lines.has(lid)) sp[nKey] = lines.get(lid)[nKey];
      else sp[nKey] = String.fromCharCode(48 + count[c]++);
      lines.set(ck(sx, sy) * 2 + c, sp);
      raw.push(sp);
      const nx = x + DX[dir], ny = y + DY[dir];
      if (has(nx, ny)) {
        const dx = nx + DX[lt], dy = ny + DY[lt];
        if (has(dx, dy)) {
          raw.push({ x: sx, y: sy, c: 'l', t: type });
          x = dx; y = dy; dir = lt;
        } else { x = nx; y = ny; }
      } else {
        sx = nx + DX[lt]; sy = ny + DY[lt];
        raw.push({ x: sx, y: sy, c: 'r', t: inCave(sx, sy) ? 'c' : 'n' });
        dir = (dir + 1) % 4;
      }
    }
    return labelEdge(pairUp(hollowOut(spelunk(raw))));
  }

  // The library's post-processing of the raw edge, unchanged.
  function spelunk(raw) {
    for (let i = 1; i < raw.length - 1; i++) {
      if (raw[i].t !== 'C') continue;
      const next = raw[i + 1];
      if (next.t === 'c') next.t = 'C';
      const prev = raw[i - 1];
      if (prev.t === 'c') { prev.t = 'C'; if (i > 1) i -= 2; }
    }
    for (const s of raw) { if (s.t === 'c') s.t = 'n'; if (s.t === 'C') s.t = 'c'; }
    return raw;
  }
  function hollowOut(raw) {
    for (let i = 1; i < raw.length - 1; i++) {
      const s = raw[i];
      if (s.c === 'l') {
        Object.assign(s, raw[i - 1], raw[i + 1]);
        s.c = 'l';
        raw = raw.slice(); raw.splice(i + 1, 1); raw.splice(i - 1, 1);
      }
    }
    return raw;
  }
  function findPair(raw, index, color, pairs) {
    const space = raw[index], nColor = 'n' + color;
    for (const x of [1, 2]) {
      let j = x + index;
      if (j >= raw.length) j -= raw.length;
      const next = raw[j];
      if ((next.c === color || next.c === 'l') && space[nColor] !== next[nColor]) {
        const one = color + space[nColor], two = color + next[nColor];
        pairs[one + '-' + two] = index;
        if (Object.prototype.hasOwnProperty.call(pairs, two + '-' + one)) {
          for (const y of [index, pairs[two + '-' + one]]) raw[y]['p' + color] = true;
        }
        break;
      }
      if (next.c === 'r') break;
    }
    for (let x = 1; x < raw.length; x++) {
      let j = index + x;
      if (j >= raw.length) j -= raw.length;
      if (raw[j].c === color || raw[j].c === 'l') { space[color] = raw[j][nColor] === space[nColor]; break; }
    }
  }
  function pairUp(raw) {
    const pairs = {};
    for (let i = 0; i < raw.length; i++) for (const bw of ['w', 'b']) {
      if (raw[i].c === bw || raw[i].c === 'l') findPair(raw, i, bw, pairs);
    }
    return raw;
  }
  function labelEdge(raw) {
    const out = { w: '', b: '', edge: raw };
    raw.forEach((s, i) => {
      for (const bw of ['b', 'w']) {
        let z = 'w';
        if (s.c === bw || s.c === 'l') {
          if (bw === 'b' ? s.pb : s.pw) z = 'c';
          if (bw === 'b' ? s.b : s.w) z = 'a';
          if (s.c === 'l') z = { w: 'l', a: 'm', c: 'p' }[z] || z;
        } else z = s.c === 'r' ? 'r' : 'b';
        if (s.t === 'x') z = 'x';
        s['z' + bw] = z;
        out[bw] += z;
      }
      s.idx = i;
    });
    return out;
  }

  /*
   * Fast matcher for all patterns at once. The patterns are sequences of tokens (a letter
   * class, b? greedy, and the lazy repeats b*?, (?:b[acw])*?, (?:[acw]b)*?), so they fit in a
   * trie. From each start position the matcher walks the trie carrying the end positions the
   * prefix can reach, in the order a backtracking regex would try them (duplicates dropped,
   * keeping the first, which cannot change the first success). A pattern's match is the first
   * position in its list: exactly what the regex's lookahead would capture. Checked against
   * the regular expressions by dev/test-patterns.js.
   */
  const PTRIE = (() => {
    const CLS = { A: 'am', C: 'cp', l: 'lmp', w: 'acw', W: 'aclmpw' };
    const OP = { '?': 1, '*': 2, '!': 3, '¡': 4 };
    const root = { kids: [], ends: [] };
    PAT.list.forEach((p, idx) => {
      let node = root;
      for (const ch of p.pattern) {
        const key = ch;
        let kid = node.kids.find(k => k.key === key);
        if (!kid) {
          const set = new Uint8Array(128);
          for (const c of (CLS[ch] || ch)) set[c.charCodeAt(0)] = 1;
          kid = { key, op: OP[ch] || 0, set, kids: [], ends: [] };
          node.kids.push(kid);
        }
        node = kid;
      }
      node.ends.push(idx);
    });
    return root;
  })();
  const PB = 98, PW = new Uint8Array(128);       // 'b'; and the white letters a, c, w
  for (const c of 'acw') PW[c.charCodeAt(0)] = 1;
  let PSTAMP = new Int32Array(1024), PSTAMPN = 0;
  function trieMatches(str) {
    const n = str.length, s = str + str, len = 2 * n;
    const code = new Uint8Array(len + 1);
    for (let i = 0; i < len; i++) code[i] = s.charCodeAt(i);
    if (PSTAMP.length < len + 2) PSTAMP = new Int32Array(2 * len + 2);
    const found = {}, keys = {};
    const step = (tok, list) => {
      const out = [], st = ++PSTAMPN;
      const push = q => { if (PSTAMP[q] !== st) { PSTAMP[q] = st; out.push(q); } };
      for (const p of list) {
        switch (tok.op) {
          case 0: if (p < len && tok.set[code[p]]) push(p + 1); break;
          case 1: if (p < len && code[p] === PB) push(p + 1); push(p); break;
          case 2: { push(p); let q = p; while (q < len && code[q] === PB) push(++q); break; }
          case 3: { push(p); let q = p; while (q + 1 < len && code[q] === PB && PW[code[q + 1]]) { q += 2; push(q); } break; }
          case 4: { push(p); let q = p; while (q + 1 < len && PW[code[q]] && code[q + 1] === PB) { q += 2; push(q); } break; }
        }
      }
      return out;
    };
    const walk = (node, list, i) => {
      for (const idx of node.ends) {
        const d = PAT.list[idx].depth, m = s.slice(i, list[0]);
        const k = keys[d] || (keys[d] = new Set());
        if (!k.has(i + ':' + m)) { k.add(i + ':' + m); (found[d] || (found[d] = [])).push({ at: i, match: m }); }
      }
      for (const kid of node.kids) {
        const next = step(kid, list);
        if (next.length) walk(kid, next, i);
      }
    };
    for (let i = 0; i < n; i++) walk(PTRIE, [i], i);
    return found;
  }

  /** Threats found in one colour's edge string: depth -> [{ at, match }]. */
  function patternMatches(str) {
    if (PCFG.trie) return trieMatches(str);
    return regexMatches(str);
  }
  const PCFG = { trie: true };
  function regexMatches(str) {
    const n = str.length, s = str + str;
    const found = {};
    if (!n) return found;
    for (const p of PAT.list) {
      const f = found[p.depth] || [];
      p.rx.lastIndex = 0;
      let m;
      while ((m = p.rx.exec(s)) !== null) {
        if (m.index >= n) break;
        const g = m[1];
        if (f.every(q => q.at !== m.index || q.match !== g)) f.push({ at: m.index, match: g });
        p.rx.lastIndex = m.index + 1;
      }
      if (f.length) found[p.depth] = f;
    }
    return found;
  }

  /** Pattern analysis of a position: { edge, threats: [white, red] } (not validated). */
  function patternAnalysis(board) {
    PSTATS.scans++;
    CLOCK.n += PSCAN_COST;                         // work units (≈ 0.14 ms per scan; dev/calibrate.js)
    const edge = patternEdge(board);
    return { edge, threats: [patternMatches(edge.w), patternMatches(edge.b)] };
  }
  const PSTATS = { scans: 0 };
  const PSCAN_COST = 40;

  const plen = (from, level) => (from[level] ? from[level].length : 0);
  function attackScore(from, level, as) {
    const count = plen(from, level);
    const a = Math.min(as === undefined ? level : as, PAT.maxDepth);
    return a < 1 ? count : count * 10 ** (PAT.maxDepth - a + 1);
  }
  const passiveCount = from => { let n = 0; for (const k in from) if (+k > 1) n += from[k].length; return n; };
  const isActiveAttack = f => plen(f, 1) > 1 || (plen(f, 1) === 1 && passiveCount(f) > 0);
  const isPassiveAttack = f => passiveCount(f) > 1;
  const isUnderThreat = f => plen(f, 1) + passiveCount(f) > 0;
  const levelsOf = f => Object.keys(f).map(Number).sort((a, b) => a - b);

  /** The library's score for colour `color` with `toMove` to move (positive is good). */
  function patternScore(threats, toMove, color) {
    const active = threats[toMove], inactive = threats[1 - toMove];
    let cur = 0, threatLevel = Infinity;
    for (const level of levelsOf(active)) {
      if (level > 0) threatLevel = Math.min(threatLevel, level);
      cur += attackScore(active, level);
    }
    const isPassive = toMove !== color;
    const isAttacking = isActiveAttack(inactive);
    const isDefending = !isAttacking && isUnderThreat(active);
    const isThreatening = !isAttacking && isPassiveAttack(inactive);
    const shouldCalc = !isPassive || isAttacking || isDefending || isThreatening;
    const mult = isPassive && isAttacking && threatLevel > 1 ? 0.1 : 1;
    let next = 0;
    for (const level of levelsOf(inactive)) {
      const calcLevel = level > 0 && isDefending ? level + threatLevel - 1 : level;
      let pts = attackScore(inactive, level, shouldCalc ? calcLevel : 0);
      if (level === threatLevel) {
        pts = isPassive ? pts / 2 : 0;
        if (isAttacking && threatLevel === 1) pts /= 2;
      }
      if (isPassive && isThreatening) pts /= 2;
      next += Math.floor(pts);
    }
    let s = Math.floor(cur * mult) - next;
    if (s && toMove !== color) s *= -1;
    return s;
  }

  /** Edge cells a threat depends on (the library's threatLocs). */
  function threatCells(edgeObj, th, color) {
    const edge = edgeObj.edge, max = edge.length, bw = PCOL[color];
    let index = th.at, count = 0;
    const locs = new Set([index]);
    while (count < th.match.length - 1) {
      index += 1;
      if (index >= max) index -= max;
      locs.add(index);
      count++;
      if (edge[index]['p' + bw]) {
        const line = 'n' + bw;
        const end = edge.find(s => s.idx !== edge[index].idx && s[line] === edge[index][line]);
        if (end) { locs.add(end.idx); locs.add(end.idx - 1); }
      }
    }
    const out = [];
    for (const i of locs) if (edge[i]) out.push(edge[i]);
    return out;
  }

  /**
   * Remove false alarms among the depth ≥ 2 threats (the library's validateThreats): a threat
   * counts only if some tile at one of its cells, played by its owner, wins, or makes new
   * attacks (two of them for a depth-2 threat; one plus a threat one level nearer otherwise)
   * without giving the other side a new attack. Modifies `an.threats`.
   */
  function validatePatterns(board, an, toMove) {
    const thr = an.threats;
    for (let color = 0; color < 2; color++) {
      const matches = thr[color];
      for (const level of levelsOf(matches)) {
        if (level < 2) continue;
        const verified = [];
        for (const th of matches[level]) if (canActivate(board, an, th, color, level, toMove)) verified.push(th);
        if (verified.length) matches[level] = verified; else delete matches[level];
      }
    }
    return an;
  }
  function canActivate(board, an, th, color, level, toMove) {
    const other = 1 - color;
    const attacks = plen(an.threats[color], 1), otherAttacks = plen(an.threats[other], 1);
    const higher = plen(an.threats[color], level - 1);
    for (const s of threatCells(an.edge, th, color)) {
      if (board.has(s.x, s.y)) continue;
      const c = board.constraints(s.x, s.y);
      if (c[0] < 0 && c[1] < 0 && c[2] < 0 && c[3] < 0) continue;
      for (let t = 0; t < 6; t++) {
        if (!E.Board.fits(t, c)) continue;
        const rec = board.apply(s.x, s.y, t);
        if (!rec) continue;
        try {
          const w = board.winFlags(rec.placed);
          if (w[0] || w[1]) {
            const winner = w[toMove] ? toMove : 1 - toMove;
            if (winner === color) return true;
            continue;
          }
          const ch = patternAnalysis(board).threats;
          if (plen(ch[other], 1) - otherAttacks > 0) continue;
          const newAttacks = plen(ch[color], 1) - attacks;
          if (level === 2) { if (newAttacks > 1) return true; }
          else if (newAttacks > 0 && plen(ch[color], level - 1) - higher > 0) return true;
        } finally { board.undo(rec); }
      }
    }
    return false;
  }

  /** Validated pattern scores [white, red] with `toMove` to move (the re-rank's measure). */
  function patternScores(board, toMove, validate) {
    const an = patternAnalysis(board);
    if (validate) validatePatterns(board, an, toMove);
    return [patternScore(an.threats, toMove, 0), patternScore(an.threats, toMove, 1)];
  }

  /**
   * Hard's leaf evaluation (plan Phase 3): the path evaluation plus the threat-pattern score,
   * clamped (the library's score is nearly lexicographic: 10^6 per attack, 10^5 per depth-2
   * threat, … 1 per corner) and divided by CFG.leafDiv. `color` has just moved.
   */
  function hardEval(board, color) {
    const v = evaluate(board, color);
    const an = patternAnalysis(board);
    if (CFG.leafValidate) validatePatterns(board, an, 1 - color);
    let p = patternScore(an.threats, 1 - color, color);
    const cap = CFG.leafCap;
    if (p > cap) p = cap; else if (p < -cap) p = -cap;
    return v + p / CFG.leafDiv;
  }

  class Expert {
    constructor(board, deadline, table) {
      this.board = board;
      this.deadline = deadline;
      this.nodes = 0;
      this.tssTT = table || new Map();
    }

    tick() {
      this.nodes++;
      CLOCK.tick();
      if (this.deadline && CLOCK.now() > this.deadline) throw ABORT;
    }

    // ---- threat-space search -------------------------------------------------------
    /**
     * Can `A` (to move) force a win making only threatening moves, within `depth` attacks?
     * Returns the first move of the winning sequence, or null.
     */
    tss(A, depth, thr) {
      this.tick();
      const board = this.board, D = 1 - A;
      // Table first: a stored result for this position settles it without the threat scan.
      const ttKey = (board.h1 ^ (A ? 0x2545f491 : 0x6a09e667)) >>> 0;
      const hit = this.tssTT.get(ttKey);
      if (hit && hit.h2 === board.h2 && (hit.move || hit.depth >= depth)) return hit.move;
      if (!thr) thr = threats(board);              // callers that just scanned pass theirs in
      if (thr[A].length) return thr[A][0].m;
      if (depth <= 0) return null;
      const an = analyzePaths(board);

      const attacks = movesAt(board, liveCells(board, an.paths, A, 6, 4, 1));
      STATS.tssNodes++; STATS.attacks += attacks.length;
      let found = null;
      for (const m of attacks) {
        const rec = board.apply(m[0], m[1], m[2]);
        if (!rec) continue;
        let ok = false;
        try {
          const w = board.winFlags(rec.placed);
          if (w[A]) { ok = true; }
          else if (!w[D]) {
            const t2 = threatsAfter(board, thr, rec.placed);
            if (!t2[D].length && t2[A].length) ok = this.defended(A, t2[A], depth, t2);
          }
        } finally { board.undo(rec); }
        if (ok) { found = m; break; }
      }
      this.tssTT.set(ttKey, { h2: board.h2, depth, move: found });
      return found;
    }

    /** A has just made threats `aw`; true if every defence by D still loses to further attack. */
    defended(A, aw, depth, awRes) {
      const board = this.board, D = 1 - A;
      // Defences must occupy or touch the cells A's winning moves use.
      const cells = new Set();
      for (const w of aw) for (const [x, y] of w.placed) {
        for (let dx = -2; dx <= 2; dx++) {
          const r = 2 - Math.abs(dx);
          for (let dy = -r; dy <= r; dy++) {
            const k = (x + dx + OFF) * KX + (y + dy + OFF);
            if (!board.cells.has(k)) cells.add(k);
          }
        }
      }
      const defences = this.fullDefence ? board.candidateMoves() : movesAt(board, cells);
      STATS.defences += defences.length;
      for (const d of defences) {
        this.tick();
        const rec = board.apply(d[0], d[1], d[2]);
        if (!rec) continue;
        let attackerStillWins = true;
        try {
          const w = board.winFlags(rec.placed);
          if (w[D]) attackerStillWins = false;                 // the "defence" wins outright for D
          else if (!w[A] && !stillWins(board, aw, A)) {        // cheap: does an old winning move still win?
            const t = threatsAfter(board, awRes, rec.placed);
            if (!t[A].length) attackerStillWins = !!this.tss(A, depth - 1, t);   // a real block
          }
        } finally { board.undo(rec); }
        if (!attackerStillWins) return false;
      }
      return true;
    }

    // ---- quiet setup moves (plan finding B) -------------------------------------------
    /**
     * Quiet moves for A (to move) that win by force: moves that threaten nothing immediately
     * (possibly a block of D's threat) but after which every reply by D still loses to a threat
     * sequence. Returns the first one found, or null.
     *
     * Candidates are moves near the ends of A's live paths that make no immediate threat. Each
     * is first given a cheap null-move test – if D could pass, would A win by threats within
     * `depth` attacks? – and only survivors get the full test against every reply by D.
     */
    quietWin(A, depth, maxReplies) {
      const board = this.board, D = 1 - A;
      // If D threatens to win, A must block: every block is a candidate (a block can be the
      // setup, as J2\ was in the owner's game 1). Otherwise, moves near A's live path ends.
      const cands = threats(board)[D].length ? board.candidateMoves()
        : movesAt(board, liveCells(board, analyzePaths(board).paths, A, 6, 4, 1));
      for (const q of cands) {
        this.tick();
        const rq = board.apply(q[0], q[1], q[2]);
        if (!rq) continue;
        let wins = false;
        try {
          const w = board.winFlags(rq.placed);
          const t = threats(board);
          // Skip moves that win, threaten (tss covers those) or hand D a win.
          if (!w[A] && !w[D] && !t[A].length && !t[D].length) {
            const first = this.tss(A, depth, t);              // null-move test: D passes
            if (first) wins = this.everyReplyLoses(A, depth, first, maxReplies);
          }
        } finally { board.undo(rq); }
        if (wins) return q;
      }
      return null;
    }

    /**
     * D to move: true if every D move leaves A a forced win within `depth` attacks. `near` is
     * A's first attacking move; replies close to it, and D's own threats, are tried first since
     * they are the likeliest to hold (most non-winning setups fail on the first few replies).
     */
    everyReplyLoses(A, depth, near, maxReplies) {
      const board = this.board, D = 1 - A;
      let replies = board.candidateMoves();
      if (near) {
        const dist = r => Math.abs(r[0] - near[0]) + Math.abs(r[1] - near[1]);
        replies = replies.map(r => [dist(r), r]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
      }
      // Probable mode (safety check): judge on the nearest replies only. Conservative – it can
      // flag a setup that a distant reply would refute, which only costs Hard its first choice.
      if (maxReplies) replies = replies.slice(0, maxReplies);
      for (const r of replies) {
        this.tick();
        const rr = board.apply(r[0], r[1], r[2]);
        if (!rr) continue;
        let lost = true;
        try {
          const w = board.winFlags(rr.placed);
          if (w[D] && !w[A]) lost = false;
          else if (!w[A]) lost = !!this.tss(A, depth);
        } finally { board.undo(rr); }
        if (!lost) return false;
      }
      return true;
    }
  }

  /** Re-check a claimed forced win starting with move m, allowing every possible defence. */
  function confirmForcedWin(board, color, m, depth, deadline) {
    const vx = new Expert(board, deadline);
    vx.fullDefence = true;
    const rec = board.apply(m[0], m[1], m[2]);
    try {
      const w = board.winFlags(rec.placed);
      if (w[color]) return true;
      if (w[1 - color]) return false;
      const t = threats(board);
      if (t[1 - color].length || !t[color].length) return false;
      return vx.defended(color, t[color], depth, t);
    } catch (e) {
      if (e !== ABORT) throw e;
      return false;                       // couldn't confirm in time
    } finally { board.undo(rec); }
  }

  /**
   * Expert move choice:
   *   1. take an immediate win, or if the opponent threatens one, consider only blocking moves;
   *   2. look for our own forced win by threat-space search;
   *   3. rank moves with Medium's alpha-beta search, then re-rank the best with threat patterns;
   *   4. walk down that ranking and take the first move after which the opponent has no
   *      forced win of their own.
   */

  // =====================================================================================
  // Opening book (text from js/opening-book.js). Positions are compared under the 8 board
  // symmetries; moves are stored in the book's own coordinates and mapped back on lookup.
  // =====================================================================================
  const tileWithEdges = ed => TILES.findIndex(t => t.edges.every((c, i) => c === ed[i]));
  const ROT_T = TILES.map(t => { const e = t.edges, n = []; for (let i = 0; i < 4; i++) n[(i + 1) % 4] = e[i]; return tileWithEdges(n); });
  const MIR_T = TILES.map(t => { const e = t.edges; return tileWithEdges([e[0], e[3], e[2], e[1]]); });
  // Symmetry g (0..7): mirror x if g & 4, then rotate 90° clockwise (g & 3) times.
  function xform(g, x, y, t) {
    if (g & 4) { x = -x; t = MIR_T[t]; }
    for (let i = 0; i < (g & 3); i++) { const nx = -y; y = x; x = nx; t = ROT_T[t]; }
    return [x, y, t];
  }
  const INV = [0, 1, 2, 3, 4, 5, 6, 7].map(g => [0, 1, 2, 3, 4, 5, 6, 7].find(h => {
    const p = xform(g, 3, 1, 2), q = xform(h, p[0], p[1], p[2]);
    const p2 = xform(g, -2, 5, 4), q2 = xform(h, p2[0], p2[1], p2[2]);
    return q[0] === 3 && q[1] === 1 && q[2] === 2 && q2[0] === -2 && q2[1] === 5 && q2[2] === 4;
  }));
  function normalTiles(tiles) {
    let mx = Infinity, my = Infinity;
    for (const [x, y] of tiles) { if (x < mx) mx = x; if (y < my) my = y; }
    const key = tiles.map(([x, y, t]) => `${x - mx},${y - my},${t}`).sort().join(' ');
    return { key, mx, my };
  }

  /** Parse book text into an index: normalised position key -> { good, avoid } move lists. */
  function buildBook(text) {
    const index = new Map(), errors = [];
    const entry = key => { if (!index.has(key)) index.set(key, { good: new Map(), avoid: new Map() }); return index.get(key); };
    for (const raw of String(text).split('\n')) {
      const line = raw.replace(/--.*$/, '').trim();
      if (!line) continue;
      const toks = line.split(/\s+/);
      const b = new E.Board('standard');
      let punisher = -1, ply = 0;
      for (let i = 0; i < toks.length; i++) {
        const tok = toks[i];
        if (/^[!?]+$/.test(tok)) continue;
        const tag = /^[!?]+$/.test(toks[i + 1] || '') ? toks[i + 1] : '';
        const m = b.parse(tok);
        if (!m) { errors.push(`${tok} is not legal in: ${line}`); break; }
        const mover = ply % 2;
        const { key, mx, my } = normalTiles(b.tiles());
        const mv = [m[0] - mx, m[1] - my, m[2]];
        const e = entry(key);
        if (tag.startsWith('!') || (!tag && mover === punisher)) e.good.set(mv.join(), mv);
        else if (tag.startsWith('?')) e.avoid.set(mv.join(), mv);
        if (tag === '??') punisher = 1 - mover;
        b.apply(m[0], m[1], m[2]);
        ply++;
      }
    }
    return { index, errors };
  }

  /** Book moves for the current position, in board coordinates: { good: [...], avoid: [...] }. */
  function bookLookup(book, board) {
    if (!book || board.variant !== 'standard' || board.count === 0 || board.count > 40) return null;
    const tiles = board.tiles();
    for (let g = 0; g < 8; g++) {
      const { key, mx, my } = normalTiles(tiles.map(([x, y, t]) => xform(g, x, y, t)));
      const e = book.index.get(key);
      if (!e) continue;
      const back = list => [...list.values()].map(([x, y, t]) => xform(INV[g], x + mx, y + my, t));
      return { good: back(e.good), avoid: back(e.avoid) };
    }
    return null;
  }

  /*
   * Hard's settings. dev/match.js tests alternatives by writing a copy of this file with
   * different values; dev/RESULTS.md records what was tried.
   */
  const CFG = {
    split: 'old',          // time split: 'old' = 8 Nov (kept: 'new'/'new2' lost once evaluations were
                           // charged fairly, dev/RESULTS.md #11–#12)
    sharedTT: true,        // reuse one threat-search table across the safety checks
    select: 'blend',       // final pick: 'blend' (8 Nov rule) or 'window'
    selectWindow: 20,      // 'window': search-score window, in evaluation points
    linePenalty: 0,        // opening penalty per tile the opponent's line grows beyond 2
    openingTiles: 12,      // ...applies while fewer tiles than this are on the board
    deepenSafety: false,   // spend leftover time deepening the safety check of the chosen move
    quietSafety: 16,       // (#17: 55% in 100 timed games) >0: also check the opponent's quiet setups (null test + this many nearest replies)
    patterns: 'port',      // threat patterns for the re-rank: 'port' (our own copy, same scores, ≈ 25× faster; #18)
                           // or 'library' (the bundled vendor library, replayed per call)
    validate: true,        // threat-pattern library: validate threats (≈9 of its ≈10 ms per call; needed, dev/RESULTS.md #12)
    rerank: true,          // the 1-ply threat-pattern re-rank stage (step 3b)
    rerankK: 20,           // how many top moves the pattern library re-ranks
    history: false,        // history heuristic for move ordering in the main search
    minSafe: 0,            // (#13: 3 gave no gain) >0: a candidate whose safety check timed out below this depth is not
                           // accepted at once; if none is fully checked, play the most-checked one
    fill: 0,               // (#16: 42.6%, off) >0: if at least this share of the budget is left after the safety check, search deeper
    leafDiv: 100,          // (#19, #22: 60% in 200 games at 1 s, 56.5% in 100 at 3 s) >0: the main search's leaves add the threat-pattern score / leafDiv (Phase 3)
    leafFrom: 12,          // ...once the board has at least this many tiles (earlier, patterns are ≈ 0 and the
                           // cost in depth lets lines through: regression g3-move4)
    leafCap: 50000,        // ...clamped to ± this first
    leafValidate: false,   // ...validated (≈ 0.5 ms a leaf) rather than raw (≈ 0.14 ms)
    deepestLoss: true,     // when every candidate loses, play the one whose refutation is deepest (#13)
  };

  // Longest straight track of colour c: a path whose two ends point in opposite directions.
  function longestLine(board, c) {
    let best = 0;
    for (const p of analyzePaths(board).paths) {
      if (p.c !== c) continue;
      const span = p.horiz ? p.sx : p.vert ? p.sy : 0;
      if (span > best) best = span;
    }
    return best;
  }

  function chooseExpert(board, color, timeMs, opts = {}) {
    const start = CLOCK.now();
    const T = timeMs;
    const opp = 1 - color;
    const legal = board.legalMoves();
    if (!legal.length) return null;
    if (board.count === 0) return { move: legal[Math.floor(RNG() * legal.length)], depth: 0, score: 0 };

    // 1. Immediate win, or answer an immediate threat.
    const now = threats(board);
    if (now[color].length) return { move: now[color][0].m, depth: 1, score: WIN, note: 'win' };
    let candidates = legal;
    if (now[opp].length) {
      candidates = legal.filter(m => {
        const rec = board.apply(m[0], m[1], m[2]);
        const w = board.winFlags(rec.placed);
        const ok = !w[opp] && threats(board)[opp].length === 0;
        board.undo(rec);
        return ok;
      });
      if (!candidates.length) return { move: legal[0], depth: 1, score: -WIN, note: 'lost' };
      if (candidates.length === 1) return { move: candidates[0], depth: 1, score: 0, note: 'forced block' };
    }
    // Opening book: never play a move it marks as a mistake; play one it recommends, if safe.
    const bk = bookLookup(opts.book, board);
    if (bk) {
      const avoid = new Set(bk.avoid.map(mkey));
      const rest = candidates.filter(m => !avoid.has(mkey(m)));
      if (rest.length) candidates = rest;
      const ok = new Set(candidates.map(mkey));
      const good = bk.good.filter(m => ok.has(mkey(m)));
      while (good.length) {
        const i = Math.floor(RNG() * good.length), m = good[i];
        good.splice(i, 1);
        const rec = board.apply(m[0], m[1], m[2]);
        let unsafe = false;
        try {
          const w = board.winFlags(rec.placed);
          if (w[color]) return { move: m, depth: 1, score: WIN, note: 'book' };
          const sx = new Expert(board, CLOCK.now() + T * 0.3);
          for (let d = 1; d <= 6 && !unsafe; d++) if (sx.tss(opp, d)) unsafe = true;
        } catch (e) { if (e !== ABORT) throw e; }
        finally { board.undo(rec); }
        if (!unsafe) return { move: m, depth: 0, score: 0, note: 'book' };
      }
    }
    const allowed = new Set(candidates.map(mkey));
    const newSplit = CFG.split !== 'old';
    // 'new2' (the default): as 'new', but the safety check keeps at least a third of the budget.
    const SAFE = CFG.split === 'new2' ? 0.34 : 0.1;
    const tssTable = CFG.sharedTT ? new Map() : null;     // opponent-attack table for the safety checks

    // 2. Our own forced win? (Iterative deepening; with the new split it yields early when the
    //    next depth would probably not finish, leaving the time to the main search.)
    let tssDepth = 0;
    const ex = new Expert(board, start + T * (newSplit ? 0.2 : 0.25));
    try {
      for (let d = 1; d <= 10; d++) {
        const m = ex.tss(color, d);
        tssDepth = d;
        if (m && allowed.has(mkey(m))) {
          // The search above only tries defences near each threat; a defence far away can still
          // work through a chain of forced plays. Confirm against every defence before trusting it.
          if (confirmForcedWin(board, color, m, d, start + T * 0.5)) {
            return { move: m, depth: d, score: WIN, note: 'forced win', nodes: ex.nodes };
          }
          break;   // unconfirmed: let the normal search decide
        }
        if (newSplit && CLOCK.now() - start > T * 0.08) break;
      }
    } catch (e) { if (e !== ABORT) throw e; }

    // 3. Rank moves with Medium's alpha-beta search (iterative deepening).
    const s1 = new Searcher(board, 0);
    const patLeaves = CFG.leafDiv && board.count >= CFG.leafFrom;
    if (patLeaves) s1.ev = hardEval;
    let order = s1.root(color, candidates, 1).sort((a, b) => b.score - a.score);
    const tt = new Map(), history = CFG.history ? new Map() : null;
    const mainStart = CLOCK.now();
    const searchEnd = newSplit ? Math.min(start + T * (0.9 - SAFE), Math.max(start + T * (0.7 - SAFE), mainStart + T * 0.4))
      : start + T * (opts.searchEnd || 0.6);
    let reached = 1, lastCost = 0;
    for (let depth = 2; depth <= 16; depth++) {
      if (newSplit && depth > 2 && CLOCK.now() + lastCost * 3 > searchEnd) break;   // next pass won't finish
      const iterStart = CLOCK.now();
      const s = new Searcher(board, searchEnd, tt, history);
      if (patLeaves) s.ev = hardEval;
      let scored;
      try { scored = s.root(color, order.map(x => x.m), depth); }
      catch (e) { if (e !== ABORT) throw e; break; }
      lastCost = CLOCK.now() - iterStart;
      scored.sort((a, b) => b.score - a.score);
      order = scored; reached = depth;
      if (scored[0].score >= MATE || scored[0].score <= -MATE) break;
      if (!newSplit && CLOCK.now() > start + T * (opts.searchStop || 0.35)) break;
    }

    // 3a. Opening rule of thumb (from the owner): extending the opponent's line past its second
    //     tile is dangerous early on.
    if (CFG.linePenalty && board.count < CFG.openingTiles) {
      const before = longestLine(board, opp);
      for (const o of order) {
        const rec = board.apply(o.m[0], o.m[1], o.m[2]);
        const after = longestLine(board, opp);
        board.undo(rec);
        if (after > before && after > 2) o.score -= CFG.linePenalty * (after - Math.max(2, before));
      }
      order.sort((a, b) => b.score - a.score);
    }

    // 3b. Re-rank the best moves with the threat patterns.
    if (opts.rerank && CFG.rerank) {
      const rerankEnd = newSplit ? Math.min(start + T * (1 - SAFE), Math.max(start + T * (0.9 - SAFE), CLOCK.now() + T * 0.1))
        : start + T * (opts.rerankEnd || 0.75);
      try { order = opts.rerank(order, board, color, rerankEnd) || order; }
      catch (e) { if (e !== ABORT) throw e; }
    }

    // 4. Choose, then check the choice against the opponent's forced attacks.
    const end = start + T;
    const pool = order.filter(o => o.score > -MATE);
    if (!pool.length) return { move: order[0].m, depth: reached, score: order[0].score, note: 'lost' };
    let queue, first;
    if (CFG.select === 'window') {
      // Moves the search rates within a window of its best, ordered by the re-ranked value;
      // random among those tied at the top. Then the rest by search score.
      const reranked = pool.some(o => o.combined !== undefined);
      const val = o => (reranked ? (o.combined !== undefined ? o.combined : -Infinity) : o.score);
      let best = -Infinity;
      for (const o of pool) if (o.score > best) best = o.score;
      const elig = pool.filter(o => o.score >= best - CFG.selectWindow && !o.weakAttack).sort((a, b) => val(b) - val(a));
      if (!elig.length) elig.push(pool.slice().sort((a, b) => b.score - a.score)[0]);
      const top = elig.filter(o => val(o) >= val(elig[0]) - (reranked ? 30 : 0.5));
      first = top[Math.floor(RNG() * top.length)];
      queue = [first].concat(elig.filter(o => o !== first), pool.filter(o => !elig.includes(o)).sort((a, b) => b.score - a.score));
    } else {
      // 8 Nov rule: random among the moves the search rates at least as highly as the re-ranked
      // top move (it blends the search's judgement with the re-ranking; following the
      // re-ranking alone lost 2–6). Weak attacks are left out unless one is the top move.
      const bestScore = pool[0].score;
      const near = pool.filter(o => o.score >= bestScore - 0.5 && (o === pool[0] || !o.weakAttack));
      first = near[Math.floor(RNG() * near.length)];
      queue = [first].concat(pool.filter(o => o !== first));
    }
    let chosen = null, checked = 0, rejected = 0, safeDepth = 0, quietRejects = 0, partial = null, lost = null;
    const maxD = CFG.deepenSafety ? 12 : 6;
    for (const o of queue) {
      const left = end - CLOCK.now();
      if (left <= 0) break;
      // The first candidate is usually the move played, so it gets most of the time (with
      // 'new2'); later ones share what is left.
      const per = CFG.split === 'new2' ? (checked === 0 ? left * 0.7 : Math.max(left / 2, Math.min(left, T * 0.08)))
        : CFG.deepenSafety ? Math.max(left / 2, Math.min(left, T * 0.08)) : Math.max(left / 3, Math.min(left, T * 0.08));
      const sx = new Expert(board, CLOCK.now() + per, tssTable);
      const rec = board.apply(o.m[0], o.m[1], o.m[2]);
      let unsafe = false, d = 0;
      try {
        for (d = 1; d <= maxD; d++) if (sx.tss(opp, d)) { unsafe = true; break; }
        // Quiet setups: can the opponent answer with a move that threatens nothing yet leaves
        // every reply of ours lost? Uses whatever time is left in this candidate's slice.
        if (!unsafe && CFG.quietSafety) { d = maxD + 1; if (sx.quietWin(opp, 2, CFG.quietSafety)) { unsafe = true; quietRejects++; } }
      } catch (e) { if (e !== ABORT) throw e; }
      finally { board.undo(rec); }
      checked++;
      if (!unsafe) {
        const sd = d - 1;
        if (!CFG.minSafe || sd >= Math.min(CFG.minSafe, maxD)) { chosen = o; safeDepth = sd; break; }
        if (!partial || sd > partial.sd) partial = { o, sd };   // timed out early: keep looking
        continue;
      }
      if (!lost || d > lost.d) lost = { o, d };
      rejected++;
    }
    if (!chosen && partial) { chosen = partial.o; safeDepth = partial.sd; }
    if (!chosen) chosen = CFG.deepestLoss && lost ? lost.o : first;

    // 5. Time left over (the safety check passed early): search deeper and, if that changes the
    //    choice, play the new choice only if it passes the same safety check in time.
    let refill = '';
    if (CFG.fill && chosen && chosen !== (lost && lost.o) && end - CLOCK.now() > T * CFG.fill) {
      const deepEnd = start + T * 0.8;
      const byKey = new Map(pool.map(o => [mkey(o.m), o]));
      let deeper = null;
      for (let depth = reached + 1; depth <= 16; depth++) {
        const s = new Searcher(board, deepEnd, tt, history);
        try { deeper = s.root(color, order.map(x => x.m), depth); } catch (e) { if (e !== ABORT) throw e; break; }
        reached = depth;
        if (CLOCK.now() > start + T * 0.6) break;
      }
      if (deeper) {
        for (const d of deeper) { const o = byKey.get(mkey(d.m)); if (o) o.score = d.score; }
        // Same rule as step 4, on the deeper scores, keeping the re-ranked order.
        const pool2 = pool.filter(o => o.score > -MATE);
        const top = pool2.length ? pool2[0] : null;
        const best = pool2.length ? pool2.reduce((a, o) => Math.max(a, o.score), -Infinity) : -Infinity;
        if (top && chosen.score < best - 0.5) {
          const near = pool2.filter(o => o.score >= best - 0.5 && !o.weakAttack);
          const cand = near.length ? near[Math.floor(RNG() * near.length)] : null;
          if (cand && cand !== chosen) {
            const sx = new Expert(board, end, tssTable);
            const rec = board.apply(cand.m[0], cand.m[1], cand.m[2]);
            let ok = false;
            try {
              let d; for (d = 1; d <= Math.max(safeDepth, 2); d++) if (sx.tss(opp, d)) break;
              ok = d > Math.max(safeDepth, 2);
            } catch (e) { if (e !== ABORT) throw e; }
            finally { board.undo(rec); }
            if (ok) { chosen = cand; refill = 'deeper'; }
          }
        }
      }
    }
    return { refill, move: chosen.m, depth: reached, tssDepth, safeDepth, score: chosen.score, checked, rejected, quietRejects, patterns: chosen.an !== undefined, an: chosen.an, attack: !!chosen.attack, gain: chosen.gain, note: rejected ? 'avoided attack' : 'search' };
  }

  /**
   * Re-rank Hard's best candidates with the threat-pattern analysis from
   * @slugbugblue/trax-analyst (Apache-2.0; bundled in js/vendor). It knows the standard Trax
   * threat shapes (corners, connectable pairs, L threats, caves, …) that our own evaluation
   * doesn't.
   *
   * Quiet moves are scored by the library straight after the move (the opponent to move).
   * Attacks – moves that threaten to win next turn – are not: the library counts an unanswered
   * "win next move" at about 100,000 points, so almost any attack used to come out on top even
   * though the opponent simply blocks it. Instead an attack is judged by what the exchange
   * gains: our position after the opponent's best block, compared with our position now (both
   * with us to move, so they are directly comparable). An attack must gain at least MARGIN
   * points to rank above the best quiet move; otherwise it ranks below it.
   */
  function analystRerank(Analyst, notations, variant, { K = 20, AW = 60, BLOCKS = 4, MARGIN = 3 } = {}) {
    const rules = { standard: 'trax', loop: 'traxloop', limited: 'trax8' }[variant] || 'trax';
    const base = (notations || []).join(' ');
    // Pattern score for `me` after playing `seq` (moves as [x, y, t]) from `board`: either the
    // port above (CFG.patterns 'port', no game replay) or the bundled library.
    const analyse = (board, seq, me) => {
      if (CFG.patterns === 'port' || !Analyst) {
        const recs = [];
        try {
          for (const m of seq) {
            const rec = board.apply(m[0], m[1], m[2]);
            if (!rec) return -Infinity;
            recs.push(rec);
            const w = board.winFlags(rec.placed);
            const mover = (color0 + recs.length - 1) % 2;
            if (w[0] || w[1]) { const win = w[mover] ? mover : 1 - mover; return win === me ? Infinity : -Infinity; }
          }
          const toMove = (color0 + seq.length) % 2;
          return patternScores(board, toMove, CFG.validate)[me];
        } finally { for (let i = recs.length - 1; i >= 0; i--) board.undo(recs[i]); }
      }
      CLOCK.tick(CFG.validate ? ANALYST_COST : ANALYST_COST / 10);
      const names = [];
      const recs = [];
      try {
        for (const m of seq) { names.push(board.notation(m[0], m[1], m[2])); recs.push(board.apply(m[0], m[1], m[2])); }
      } finally { for (let i = recs.length - 1; i >= 0; i--) if (recs[i]) board.undo(recs[i]); }
      const T = new Analyst.Trax(rules, (base + ' ' + names.join(' ')).trim());
      const mc = me === 0 ? 'w' : 'b';
      if (T.over) return T.winner === (me === 0 ? 1 : 2) ? Infinity : -Infinity;
      const a = Analyst.analyze(T);
      if (CFG.validate) a.validateThreats();
      return a.scores[mc];
    };
    let color0 = 0;

    return (order, board, color, deadline) => {
      color0 = color;
      const me = color;
      const opp = 1 - color;
      // Baseline for attacks: only meaningful when we are not already answering a threat.
      let s0 = null;
      if (!threats(board)[opp].length) { try { s0 = analyse(board, [], me); } catch (e) { if (e === ABORT) throw e; s0 = null; } }
      if (!Number.isFinite(s0)) s0 = null;

      const top = order.filter(o => o.score > -MATE).slice(0, CFG.rerankK || K);
      const quiet = [], attacks = [];
      for (const o of top) {
        if (CLOCK.now() > deadline) break;
        let attack = false, blocks = [];
        const rec = board.apply(o.m[0], o.m[1], o.m[2]);
        try {
          attack = s0 !== null && threats(board)[color].length > 0;
          if (attack) {
            const scored = [];
            const cm = board.candidateMoves();
            CLOCK.n += cm.length;
            for (const r of cm) {
              const rr = board.apply(r[0], r[1], r[2]);
              if (!rr) continue;
              const w = board.winFlags(rr.placed);
              if (!w[opp] && !w[color] && threats(board)[color].length === 0) scored.push([evaluate(board, opp), r]);
              board.undo(rr);
            }
            scored.sort((x, y) => y[0] - x[0]);
            blocks = scored.slice(0, BLOCKS).map(x => x[1]);
          }
        } finally { board.undo(rec); }

        try {
          if (!attack) {
            const s1 = analyse(board, [o.m], me);
            if (!Number.isFinite(s1)) continue;
            o.an = s1; o.attack = false;
            o.combined = (Math.abs(s1) >= 50000 ? Math.sign(s1) * 1e7 : s1 * AW) + o.score;
            quiet.push(o);
          } else if (!blocks.length) {
            o.an = Infinity; o.attack = true; o.combined = 1e9;       // no defence: a winning attack
            attacks.push(o);
          } else {
            let worst = Infinity;
            for (const bm of blocks) {
              if (CLOCK.now() > deadline) break;
              const v = analyse(board, [o.m, bm], me);
              if (v < worst) worst = v;
            }
            if (worst === Infinity) continue;                           // ran out of time
            o.an = worst; o.attack = true; o.gain = worst === -Infinity ? -Infinity : worst - s0;
            attacks.push(o);
          }
        } catch (e) { if (e === ABORT) throw e; continue; }
      }

      let bestQuiet = -Infinity;
      for (const o of quiet) if (o.combined > bestQuiet) bestQuiet = o.combined;
      if (bestQuiet === -Infinity) bestQuiet = 0;
      for (const o of attacks) {
        if (o.combined === 1e9) continue;
        // Spending a threat has a cost the pattern score doesn't see (it's gone once blocked),
        // so an attack must gain at least MARGIN points – about three corners – to be preferred.
        const net = o.gain - MARGIN;
        o.weakAttack = !(net > 0);
        o.combined = o.gain === -Infinity ? -1e9 : bestQuiet + (net > 0 ? net * AW : -1 + net * AW);
      }
      const done = quiet.concat(attacks);
      if (!done.length) return order;
      done.sort((x, y) => y.combined - x.combined);
      return done.concat(order.filter(o => !done.includes(o)));
    };
  }

  // Diagnostic: iterative-deepening threat-space search for `color` with a time budget.
  function tssProbe(board, color, ms, fullDefence) {
    CLOCK.byNodes = false;
    const ex = new Expert(board, CLOCK.now() + ms);
    ex.fullDefence = !!fullDefence;
    let depth = 0;
    try {
      for (let d = 1; d <= 20; d++) { const m = ex.tss(color, d); depth = d; if (m) return { move: m, depth: d, nodes: ex.nodes }; }
    } catch (e) { if (e !== ABORT) throw e; }
    return { move: null, depth, nodes: ex.nodes };
  }

  const makeExpert = (board, deadline) => new Expert(board, deadline);
  return { hardEval, PCFG, trieMatches, regexMatches, PAT, patternAnalysis, patternScore, patternScores, validatePatterns, patternEdge, PSTATS, TCFG, threatsAfter, quietProbe: (board, A, depth, ms, maxReplies) => { CLOCK.byNodes = false; const ex = new Expert(board, Date.now() + ms); try { return ex.quietWin(A, depth, maxReplies); } catch (e) { if (e !== ABORT) throw e; return undefined; } }, buildBook, bookLookup, xform, CFG, longestLine, CLOCK, seededRandom, lineValue, analystRerank, MATE, STATS, makeExpert, tssProbe, chooseMove, evaluate, pathValues, chooseExpert, analyzePaths, threats, scanWins, mayWin, winChecker };
}

if (typeof module !== 'undefined') module.exports = TraxAIModule;
