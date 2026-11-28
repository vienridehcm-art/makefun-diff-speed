// Fast drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly makefun-diff 1.0.0's patch of { old, new }.
// The rule, as makefun-diff's own header states it:
//   - Lines: a text is cut after every "\n" (the only separator; "\r" is
//     part of its line); a last line with no "\n" is a line too. Two lines
//     are equal only when they are the same code units, "\n" (or its
//     absence) included. The empty text has no lines.
//   - The edit script: the common prefix of lines is kept, then the common
//     suffix of the lines left; between them Myers's greedy search from the
//     first lines, which keeps on each diagonal the path reaching furthest
//     into the old text and, when a deletion and an insertion reach the same
//     point, takes the deletion's, never moves past either text's end,
//     prunes no edge diagonal, and follows every run of lines equal in both
//     as far as it goes; the first path to reach both ends is the script.
//   - The patch: "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I",
//     then per hunk "@ os ol ns nl" and one line per line it covers
//     ("=" kept, "-" deleted, "+" inserted); each run of changes lists its
//     deletions before its insertions and shows up to 3 kept lines before
//     and after it, and two runs at most 6 kept lines apart share a hunk.
//     A line that ends its text with no newline is written with one and
//     followed by a line "%". Identical texts are the first line alone.
//
// How this implementation stays exact while being fast:
//   - Lines are interned to integer ids (one shared Map per call, so the
//     same line in both texts gets the same id), and the whole search runs
//     on Int32Array ids instead of strings.
//   - The forward Myers search stores only the furthest-x value V[d][k]
//     (post-snake) for every depth d in one flat, doubling Int32Array
//     (stored as x+1, 0 = unset). No path objects are allocated per cell,
//     unlike the reference, which allocates a linked-list node per step.
//     The recurrence is the reference's, verbatim: deletion candidate
//     V[d-1][k-1]+1 (valid while V[d-1][k-1] < oldLen), insertion candidate
//     V[d-1][k+1] (valid while its y < newLen), the further into the old
//     text wins, deletion on a tie; the first k, in increasing order, whose
//     post-snake point reaches both ends wins the depth.
//   - The script is recovered by backtracking: the choice at (d, k) is a
//     deterministic function of V[d-1], so it is recomputed from the stored
//     V history instead of storing choices. This yields the same path the
//     reference's linked lists hold, hence the same runs, hunks and patch.
//   - Nothing is cached from one run() call to the next: every call builds
//     its own Map, arrays and trace. The module holds no mutable state.
//
// Op kinds (internal): 0 = keep, 1 = delete, 2 = insert.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(last + (parts[last] !== '' ? 1 : 0));
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  return lines;
}

/**
 * The runs [{ kind, count }] of the edit script between the middle slices
 * a (length n) and b (length m), by the reference's greedy Myers rule.
 * Runs are in order; consecutive runs have different kinds.
 */
function editRuns(a, b, n, m) {
  // Flat history of V: hist[offs[d] + (k + d)] holds V[d][k] + 1, or 0 when
  // the cell was never reached. offs[d] is V[d]'s start index in hist.
  // V values are old-line counts, 0..n, so x+1 fits in 16 bits whenever
  // n < 65534 (every generated case: at most 40,000 lines); a wider
  // input falls back to 32 bits. Halving the element size doubles the
  // edit distance the trace fits in memory.
  const HistArray = n < 65534 ? Uint16Array : Int32Array;
  let cap = 1 << 13;
  let hist = new HistArray(cap);
  let used = 0;
  const offs = [];
  const ensure = (add) => {
    if (used + add <= cap) return;
    let nc = cap;
    while (nc < used + add) nc *= 2;
    const nh = new HistArray(nc);
    nh.set(hist.subarray(0, used));
    hist = nh;
    cap = nc;
  };

  // Depth 0: the snake from (0, 0).
  ensure(1);
  offs[0] = used;
  used += 1;
  let x0 = 0;
  while (x0 < n && x0 < m && a[x0] === b[x0]) x0++;
  hist[offs[0]] = x0 + 1;
  let D = -1;
  let kWin = 0;
  if (x0 === n && x0 === m) {
    D = 0;
  } else {
    for (let d = 1; D < 0; d++) {
      const len = 2 * d + 1;
      ensure(len);
      const prevOff = offs[d - 1];
      const curOff = used;
      offs[d] = curOff;
      used += len;
      const dm1 = d - 1;
      const H = hist; // stable inside this d: ensure() runs only above
      for (let k = -d; k <= d; k += 2) {
        // Deletion from diagonal k-1: valid while its x < n; it reaches x+1.
        let delX = -1;
        if (k > -d) {
          const s = H[prevOff + (k - 1 + dm1)];
          if (s !== 0) {
            const xv = s - 1;
            if (xv < n) delX = xv + 1;
          }
        }
        // Insertion from diagonal k+1: valid while its y < m; it keeps its x.
        let insX = -1;
        if (k < d) {
          const s = H[prevOff + (k + 1 + dm1)];
          if (s !== 0) {
            const xv = s - 1;
            if (xv - (k + 1) < m) insX = xv;
          }
        }
        if (delX < 0 && insX < 0) continue; // cell never reached
        // Further into the old text wins; deletion on a tie.
        let x = delX >= insX ? delX : insX;
        let y = x - k;
        while (x < n && y < m && a[x] === b[y]) {
          x++;
          y++;
        }
        H[curOff + (k + d)] = x + 1;
        if (x === n && y === m) {
          D = d;
          kWin = k;
          break;
        }
      }
    }
  }

  // Backtrack from (D, kWin). Ops are collected in reverse order in two
  // parallel arrays, then read backwards to emit forward runs.
  const opKind = [];
  const opIdx = [];
  let k = kWin;
  let x = hist[offs[D] + (k + D)] - 1; // post-snake x at depth D
  for (let d = D; d >= 1; d--) {
    const prevOff = offs[d - 1];
    const dm1 = d - 1;
    let delX = -1;
    if (k > -d) {
      const s = hist[prevOff + (k - 1 + dm1)];
      if (s !== 0) {
        const xv = s - 1;
        if (xv < n) delX = xv + 1;
      }
    }
    let insX = -1;
    if (k < d) {
      const s = hist[prevOff + (k + 1 + dm1)];
      if (s !== 0) {
        const xv = s - 1;
        if (xv - (k + 1) < m) insX = xv;
      }
    }
    const useDel = delX >= insX;
    const xp = useDel ? delX : insX;
    const yp = xp - k;
    for (let i = x - 1; i >= xp; i--) {
      opKind.push(KEEP);
      opIdx.push(i);
    }
    if (useDel) {
      opKind.push(DELETE);
      opIdx.push(xp - 1);
      k = k - 1;
    } else {
      opKind.push(INSERT);
      opIdx.push(yp - 1);
      k = k + 1;
    }
    x = hist[prevOff + (k + dm1)] - 1;
  }
  for (let i = x - 1; i >= 0; i--) {
    opKind.push(KEEP);
    opIdx.push(i);
  }

  const runs = [];
  for (let i = opKind.length - 1; i >= 0; i--) {
    const kind = opKind[i];
    const last = runs.length === 0 ? undefined : runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count++;
    else runs.push({ kind, count: 1 });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // Intern lines to ids (one shared map, so equal lines share an id).
  // A line's identity is its content plus its "\n" (or its absence), and
  // the tokenized line strings already carry that, so the map keys are
  // the existing strings: no per-line string is built for interning.
  const ids = new Map();
  let nextId = 0;
  const aIds = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = aLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    aIds[i] = id;
  }
  const bIds = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const s = bLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    bIds[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const mid = editRuns(
    aIds.subarray(prefix, n - suffix),
    bIds.subarray(prefix, m - suffix),
    n - prefix - suffix,
    m - prefix - suffix,
  );
  for (const r of mid) {
    const last = runs.length === 0 ? undefined : runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  if (suffix > 0) {
    const last = runs.length === 0 ? undefined : runs[runs.length - 1];
    if (last !== undefined && last.kind === KEEP) last.count += suffix;
    else runs.push({ kind: KEEP, count: suffix });
  }

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.length === 0 ? undefined : changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length === 0 ? undefined : hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
