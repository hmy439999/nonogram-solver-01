// Nonogram solver entry: line-solving propagation (exact DP per line) plus
// depth-first search branching on whole-line placements.
//
// Program contract: reads /input/<id>/puzzle.txt for every id, writes
// /output/<id>/solution.txt ('#' filled, '.' empty, one line a row).
// Deterministic: no clock, no randomness, no environment reads beyond the
// input/output directories. Work is budgeted by line solves, never by time,
// so two runs on one set write the same bytes.
//
// Pure JavaScript (no TypeScript syntax) so it runs as-is on Node 22.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Work budgets, counted in line solves (never wall time, so two runs on
// one set write the same bytes). A puzzle gets at most PER_PUZZLE_WORK;
// the whole set at most GLOBAL_WORK, with MIN_PUZZLE_WORK left for each
// puzzle even after the global budget is spent, so a late easy puzzle
// still gets its chance. Measured rate here is ~17-50k line solves a
// second (slower on the big puzzles, whose lines are longer); the
// grader's sandbox is slower still, so these land the set well inside
// its 60 s wall (typical sets finish in a few seconds).
const PER_PUZZLE_WORK = 60000;
const GLOBAL_WORK = 200000;
const MIN_PUZZLE_WORK = 2000;
// Branch on a line's placements when it has at most this many; otherwise
// branch on one cell of the most constrained line. Measured on the
// practice set: 32 solves the 49x40 puzzle in ~1.9 s, 512 fails it.
const PLACEMENT_CAP = 32;
// How many fewest-unknown lines to cost with the placement DP per node.
const BRANCH_CANDIDATES = 6;

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// Line analysis: one exact DP over a line's block placements.
// Scratch is allocated once and reused across calls (single-threaded).
// ---------------------------------------------------------------------------
class LineKit {
  constructor(maxLen, maxBlocks) {
    this.L = maxLen;
    this.K = maxBlocks;
    this.fwd = new Uint8Array((maxBlocks + 1) * (maxLen + 1));
    this.bwd = new Uint8Array((maxBlocks + 1) * (maxLen + 2));
    this.cnt = new Uint32Array((maxBlocks + 1) * (maxLen + 1));
    this.emptyBefore = new Int32Array(maxLen + 1);
    this.filledBefore = new Int32Array(maxLen + 1);
    this.diff = new Int32Array(maxLen + 1);
    this.canEmpty = new Uint8Array(maxLen);
  }

  // Fill fwd/bwd for `line` (length L) against `clue` (length k).
  // fwd[j][i]: blocks 0..j-1 fit in [0, i). bwd[j][i]: blocks j..k-1 fit in [i, L).
  // Returns false when no placement fits at all.
  dp(line, clue) {
    const L = line.length;
    const k = clue.length;
    const { fwd, bwd, emptyBefore, filledBefore } = this;
    const W1 = this.L + 1;
    const W2 = this.L + 2;
    for (let i = 0; i < L; i++) {
      emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
      filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
    }
    const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
    const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;
    // Boundary columns the recurrences read but never write: fwd[j][0]
    // (j >= 1) and bwd[j][L] (j < k) must be 0, else a previous call with a
    // longer line leaves a stale 1 there and corrupts this call.
    for (let j = 0; j <= k; j++) {
      fwd[j * W1] = j === 0 ? 1 : 0;
      bwd[j * W2 + L] = j === k ? 1 : 0;
    }
    for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1;
      const prev = (j - 1) * W1;
      for (let i = 1; i <= L; i++) {
        let ok = fwd[base + i - 1] === 1 && line[i - 1] !== FILLED;
        const s = i - len;
        if (!ok && s >= 0 && noEmpty(s, i)) {
          if (j === 1) ok = fwd[s] === 1;
          else ok = s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
        }
        fwd[base + i] = ok ? 1 : 0;
      }
    }
    if (fwd[k * W1 + L] !== 1) return false;
    for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W2;
      const next = (j + 1) * W2;
      for (let i = L - 1; i >= 0; i--) {
        let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
        const e = i + len;
        if (!ok && e <= L && noEmpty(i, e)) {
          if (j === k - 1) ok = bwd[k * W2 + e] === 1;
          else ok = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
        }
        bwd[base + i] = ok ? 1 : 0;
      }
    }
    return true;
  }

  // Deduce every cell the line's feasible placements agree on.
  // `out` receives FILLED / EMPTY / UNKNOWN per cell. Returns false on
  // contradiction. Assumes dp() just ran for this line and clue.
  deduce(line, clue, out) {
    const L = line.length;
    const k = clue.length;
    const { fwd, bwd, emptyBefore, diff, canEmpty } = this;
    const W1 = this.L + 1;
    const W2 = this.L + 2;
    const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
    for (let c = 0; c < L; c++) canEmpty[c] = 0;
    for (let c = 0; c < L; c++) {
      if (line[c] === FILLED) continue;
      for (let j = 0; j <= k; j++) {
        if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
          canEmpty[c] = 1;
          break;
        }
      }
    }
    for (let i = 0; i <= L; i++) diff[i] = 0;
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s = 0; s + len <= L; s++) {
        if (!noEmpty(s, s + len)) continue;
        const left = j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
        if (!left) continue;
        const e = s + len;
        const right =
          j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
        if (!right) continue;
        diff[s]++;
        diff[e]--;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += diff[c];
      const f = run > 0;
      const e = canEmpty[c] === 1;
      if (!f && !e) return false;
      out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
    }
    return true;
  }

  // Solve one line exactly into `out`. Returns false on contradiction.
  solveLine(line, clue, out) {
    if (!this.dp(line, clue)) return false;
    return this.deduce(line, clue, out);
  }

  // Number of feasible placements of `clue` on `line`, capped at cap + 1.
  // Assumes dp() just ran (only used for its feasibility; counting is its own DP).
  countPlacements(line, clue, cap) {
    const L = line.length;
    const k = clue.length;
    const { cnt, emptyBefore, filledBefore } = this;
    const W1 = this.L + 1;
    const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
    const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;
    const lim = cap + 1;
    for (let i = 0; i <= L; i++) cnt[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1;
      const prev = (j - 1) * W1;
      for (let i = 1; i <= L; i++) {
        let n = line[i - 1] !== FILLED ? cnt[base + i - 1] : 0;
        const s = i - len;
        if (s >= 0 && noEmpty(s, i)) {
          if (j === 1) n += cnt[s];
          else if (s >= 1 && line[s - 1] !== FILLED) n += cnt[prev + s - 1];
        }
        cnt[base + i] = n >= lim ? lim : n;
      }
    }
    return cnt[k * W1 + L];
  }

  // Enumerate placements of `clue` on `line` (feasible per dp() tables),
  // calling emit(cells) with an Int8Array of FILLED/EMPTY for the line.
  // Stops after cap placements; returns how many were emitted.
  enumerate(line, clue, cap, emit) {
    const L = line.length;
    const k = clue.length;
    const { fwd, bwd, emptyBefore, filledBefore } = this;
    const W1 = this.L + 1;
    const W2 = this.L + 2;
    const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
    const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;
    const cells = new Int8Array(L).fill(EMPTY);
    let emitted = 0;
    const rec = (j, pos) => {
      if (emitted >= cap) return;
      if (j === k) {
        if (pos <= L && bwd[k * W2 + pos] !== 1) return; // no FILLED may remain after pos
        emit(cells);
        emitted++;
        return;
      }
      const len = clue[j];
      for (let s = pos; s + len <= L; s++) {
        if (line[s] === EMPTY) continue; // a block cannot start on an EMPTY cell
        // Cells before this block (from pos) stay EMPTY in the placement,
        // so none of them may be FILLED in the line: the fwd/bwd tables
        // only say the prefix can hold the earlier blocks somewhere, not
        // that it can with this block starting here.
        if (!noFilled(pos, s)) continue;
        if (!noEmpty(s, s + len)) continue;
        const e = s + len;
        const left = j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
        if (!left) continue;
        const right =
          j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
        if (!right) continue;
        for (let c = s; c < e; c++) cells[c] = FILLED;
        rec(j + 1, e + 1);
        for (let c = s; c < e; c++) cells[c] = EMPTY;
        if (emitted >= cap) return;
      }
    };
    rec(0, 0);
    return emitted;
  }
}

// ---------------------------------------------------------------------------
// Puzzle solver: propagation to a fixed point, then placement branching.
// ---------------------------------------------------------------------------
class Solver {
  constructor(width, height, rows, cols, sharedWork) {
    this.W = width;
    this.H = height;
    this.rows = rows;
    this.cols = cols;
    this.sharedWork = sharedWork;
    this.puzzleBudget = Math.max(
      MIN_PUZZLE_WORK,
      Math.min(PER_PUZZLE_WORK, GLOBAL_WORK - sharedWork.used),
    );
    const maxLen = Math.max(width, height);
    let maxBlocks = 0;
    for (const c of rows) maxBlocks = Math.max(maxBlocks, c.length);
    for (const c of cols) maxBlocks = Math.max(maxBlocks, c.length);
    this.kit = new LineKit(maxLen, maxBlocks);
    this.rowBuf = new Int8Array(width);
    this.rowOut = new Int8Array(width);
    this.colBuf = new Int8Array(height);
    this.colOut = new Int8Array(height);
    this.work = 0; // line solves spent on this puzzle
    this.nodes = 0;
    this.aborted = false;
  }

  // Propagate `grid` (mutated) to a fixed point, starting from the given
  // dirty lines only. Returns 'solved' | 'stuck' | 'contradiction' |
  // 'aborted'. Dirty sets are the point: a child node differs from its
  // parent by one line (or one cell), so only the lines crossing it can
  // move; re-solving every line at every node wastes the budget.
  propagate(grid, rowDirtyIn, colDirtyIn) {
    const { W, H, rows, cols, kit } = this;
    // Copy: the fixpoint loop clears entries as it goes, and callers reuse
    // one dirty set across several child branches.
    const rowDirty = rowDirtyIn.slice();
    const colDirty = colDirtyIn.slice();
    for (let more = true; more; ) {
      more = false;
      for (let y = 0; y < H; y++) {
        if (!rowDirty[y]) continue;
        rowDirty[y] = 0;
        let unknown = 0;
        for (let x = 0; x < W; x++) {
          this.rowBuf[x] = grid[y * W + x];
          if (this.rowBuf[x] === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > this.puzzleBudget || ++this.sharedWork.used > GLOBAL_WORK + 10 * MIN_PUZZLE_WORK) return 'aborted';
        if (!kit.solveLine(this.rowBuf, rows[y], this.rowOut)) return 'contradiction';
        for (let x = 0; x < W; x++) {
          if (this.rowOut[x] !== this.rowBuf[x]) {
            grid[y * W + x] = this.rowOut[x];
            colDirty[x] = 1;
            more = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!colDirty[x]) continue;
        colDirty[x] = 0;
        let unknown = 0;
        for (let y = 0; y < H; y++) {
          this.colBuf[y] = grid[y * W + x];
          if (this.colBuf[y] === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > this.puzzleBudget || ++this.sharedWork.used > GLOBAL_WORK + 10 * MIN_PUZZLE_WORK) return 'aborted';
        if (!kit.solveLine(this.colBuf, cols[x], this.colOut)) return 'contradiction';
        for (let y = 0; y < H; y++) {
          if (this.colOut[y] !== this.colBuf[y]) {
            grid[y * W + x] = this.colOut[y];
            rowDirty[y] = 1;
            more = true;
          }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return this.verify(grid) ? 'solved' : 'contradiction';
  }

  verify(grid) {
    const { W, H, rows, cols } = this;
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    for (let y = 0; y < H; y++) {
      if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
    }
    for (let x = 0; x < W; x++) {
      const col = new Array(H);
      for (let y = 0; y < H; y++) col[y] = grid[y * W + x];
      if (!same(lineClue(col), cols[x])) return false;
    }
    return true;
  }

  // The line (row or column) with the fewest feasible placements (>1),
  // among the fewest-unknown lines. Returns null when every line is
  // decided. Placement counts are capped at PLACEMENT_CAP + 1.
  chooseBranch(grid) {
    const { W, H, rows, cols, kit } = this;
    // Rank lines by unknown count (cheap), then cost only the best few.
    const cands = [];
    for (let y = 0; y < H; y++) {
      let n = 0;
      for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
      if (n > 0) cands.push({ isRow: true, idx: y, unknown: n });
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
      if (n > 0) cands.push({ isRow: false, idx: x, unknown: n });
    }
    if (cands.length === 0) return null;
    cands.sort((a, b) => a.unknown - b.unknown || (a.isRow === b.isRow ? a.idx - b.idx : a.isRow ? -1 : 1));
    let best = null;
    let bestCount = Infinity;
    const take = Math.min(BRANCH_CANDIDATES, cands.length);
    for (let t = 0; t < take; t++) {
      const c = cands[t];
      const clue = c.isRow ? rows[c.idx] : cols[c.idx];
      const len = c.isRow ? W : H;
      const buf = c.isRow ? this.rowBuf : this.colBuf;
      if (c.isRow) {
        for (let x = 0; x < W; x++) buf[x] = grid[c.idx * W + x];
      } else {
        for (let y = 0; y < H; y++) buf[y] = grid[y * W + c.idx];
      }
      const line = buf.subarray(0, len);
      if (!kit.dp(line, clue)) continue; // contradiction: propagate will catch it
      const count = kit.countPlacements(line, clue, PLACEMENT_CAP);
      if (count < 2) continue;
      if (count < bestCount) {
        bestCount = count;
        best = { isRow: c.isRow, idx: c.idx, count, unknown: c.unknown };
      }
    }
    return best;
  }

  // Depth-first search. Returns a solved grid or null. dirtyRows/dirtyCols
  // are the lines that may move at this node (all of them at the root).
  search(grid, dirtyRows, dirtyCols, depth) {
    this.nodes++;
    if (this.aborted) return null;
    const status = this.propagate(grid, dirtyRows, dirtyCols);
    if (status === 'solved') return grid;
    if (status === 'contradiction' || status === 'aborted') {
      if (status === 'aborted') this.aborted = true;
      return null;
    }
    const branch = this.chooseBranch(grid);
    if (!branch) return null;
    const { W, H, kit } = this;
    if (branch.count <= PLACEMENT_CAP) {
      const clue = branch.isRow ? this.rows[branch.idx] : this.cols[branch.idx];
      const len = branch.isRow ? W : H;
      const buf = branch.isRow ? this.rowBuf : this.colBuf;
      if (branch.isRow) {
        for (let x = 0; x < W; x++) buf[x] = grid[branch.idx * W + x];
      } else {
        for (let y = 0; y < H; y++) buf[y] = grid[y * W + branch.idx];
      }
      const line = buf.subarray(0, len);
      if (!kit.dp(line, clue)) return null;
      const placements = [];
      kit.enumerate(line, clue, PLACEMENT_CAP, (cells) => {
        placements.push(Int8Array.from(cells));
      });
      // Setting a whole line moves only the lines crossing it.
      const childRows = new Uint8Array(H);
      const childCols = new Uint8Array(W);
      if (branch.isRow) childCols.fill(1);
      else childRows.fill(1);
      for (const cells of placements) {
        const g = grid.slice();
        if (branch.isRow) {
          for (let x = 0; x < W; x++) g[branch.idx * W + x] = cells[x];
        } else {
          for (let y = 0; y < H; y++) g[y * W + branch.idx] = cells[y];
        }
        const res = this.search(g, childRows, childCols, depth + 1);
        if (res) return res;
        if (this.aborted) return null;
      }
      return null;
    }
    // Too many placements: branch on the first unknown cell of the line.
    let cell = -1;
    if (branch.isRow) {
      for (let x = 0; x < W; x++) {
        if (grid[branch.idx * W + x] === UNKNOWN) {
          cell = branch.idx * W + x;
          break;
        }
      }
    } else {
      for (let y = 0; y < H; y++) {
        if (grid[y * W + branch.idx] === UNKNOWN) {
          cell = y * W + branch.idx;
          break;
        }
      }
    }
    if (cell < 0) return null;
    const childRows = new Uint8Array(H);
    const childCols = new Uint8Array(W);
    childRows[(cell / W) | 0] = 1;
    childCols[cell % W] = 1;
    for (const v of [FILLED, EMPTY]) {
      const g = grid.slice();
      g[cell] = v;
      const res = this.search(g, childRows, childCols, depth + 1);
      if (res) return res;
      if (this.aborted) return null;
    }
    return null;
  }

  solve() {
    const grid = new Int8Array(this.W * this.H);
    return this.search(grid, new Uint8Array(this.H).fill(1), new Uint8Array(this.W).fill(1), 0);
  }
}

function lineClue(cells) {
  const out = [];
  let run = 0;
  for (const c of cells) {
    if (c === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

// ---------------------------------------------------------------------------
// Entry point: solve every puzzle under /input, write /output/<id>/solution.txt
// ---------------------------------------------------------------------------
function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

const sharedWork = { used: 0 };
const ids = readdirSync(I).sort();
const bySize = ids
  .map((id) => {
    const puzzle = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
    return { id, puzzle };
  })
  .sort((a, b) => a.puzzle.width * a.puzzle.height - b.puzzle.width * b.puzzle.height || (a.id < b.id ? -1 : 1));
for (const { id, puzzle } of bySize) {
  const solver = new Solver(puzzle.width, puzzle.height, puzzle.rows, puzzle.cols, sharedWork);
  const solved = solver.solve();
  const grid = solved ?? new Int8Array(puzzle.width * puzzle.height);
  const lines = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) {
      row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    }
    lines.push(row);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), lines.join('\n') + '\n');
}
