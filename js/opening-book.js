/*
 * Trax opening book for the Hard computer player.
 *
 * One line per sequence, in standard notation from move 1. A tag after a move applies to it:
 *   !   a good move (Hard plays it, choosing at random among good moves)
 *   !!  the best move
 *   ?   a move to avoid
 *   ??  a blunder; untagged moves after it by the other side are the punishment, and Hard
 *       plays them
 * Untagged moves are just the path to the position. Text after "--" is a comment.
 * Positions are matched under rotation and reflection, so a line applies in any orientation.
 * The book is used for standard rules only. "Black" in older books is Red here.
 *
 * Lines marked [owner] came from the project owner's copy of "Trax Strategy for Beginners".
 * Every line is checked by dev/regress.js; punishing lines were confirmed with the
 * all-defences threat search.
 *
 * Wrapped in a function so the AI worker can be built from source (see makeWorker in app.js).
 */
function TraxOpeningBookModule() {
  return String.raw`
-- Traps [owner]
@0/ @1/ B0\ ?? @2\ B1+ B0\ A1\ A0\           -- after B0\, @2\ wins; B1+ is White's toughest try
@0/ @1/ B0\ ?? @2\ B1+ B0\ A2\ @2\
@0/ @1/ @1/ @1/ @1/ ?? C0+
@0+ B1/ @1/ @1/ ?? B0/

-- Smith's Opening, a common line opening [owner]
@0+ B1+ C1/ ! C0/ B0/ !                      -- B0/ stops Red extending his line in either direction

-- Line extension in the opening [owner's rule of thumb]: do not grow the opponent's line past two tiles
@0+ B1+ C1+ ?
@0+ B1+ @1+ ?
`;
}

if (typeof module !== 'undefined') module.exports = TraxOpeningBookModule;
