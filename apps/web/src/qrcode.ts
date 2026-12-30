// QR Model 2, byte mode. Each row is [data codewords, ECC per block, block count].
// Longer Reed-Solomon blocks come last when the data is not evenly divisible.
const layouts = {
  L: [
    [19, 7, 1],
    [34, 10, 1],
    [55, 15, 1],
    [80, 20, 1],
    [108, 26, 1],
    [136, 18, 2],
    [156, 20, 2],
    [194, 24, 2],
    [232, 30, 2],
    [274, 18, 4],
  ],
  M: [
    [16, 10, 1],
    [28, 16, 1],
    [44, 26, 1],
    [64, 18, 2],
    [86, 24, 2],
    [108, 16, 4],
    [124, 18, 4],
    [154, 22, 4],
    [182, 22, 5],
    [216, 26, 5],
  ],
} as const;
type Level = keyof typeof layouts;

function multiply(x: number, y: number) {
  let result = 0;
  while (y) {
    if (y & 1) result ^= x;
    y >>>= 1;
    x = (x << 1) ^ (x & 128 ? 0x11d : 0);
  }
  return result;
}

function parity(data: number[], degree: number) {
  let generator = [1],
    root = 1;
  for (let i = 0; i < degree; i++) {
    const next = [...generator, 0];
    generator.forEach((value, j) => (next[j + 1] ^= multiply(value, root)));
    generator = next;
    root = multiply(root, 2);
  }
  const remainder = data.concat(Array(degree).fill(0));
  for (let i = 0; i < data.length; i++) {
    const factor = remainder[i];
    generator.forEach(
      (value, j) => (remainder[i + j] ^= multiply(value, factor)),
    );
  }
  return remainder.slice(data.length);
}

function codewords(bytes: Uint8Array, version: number, level: Level) {
  const [capacity, ecc, count] = layouts[level][version - 1];
  const bits: number[] = [];
  function put(value: number, n: number) {
    for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  }
  put(4, 4);
  put(bytes.length, version === 10 ? 16 : 8);
  bytes.forEach((b) => put(b, 8));
  put(0, 4); // Terminator also brings byte mode to the next byte boundary.
  for (let pad = 0; bits.length < capacity * 8; pad++)
    put(pad % 2 ? 0x11 : 0xec, 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8)
    data.push(bits.slice(i, i + 8).reduce((n, b) => n * 2 + b, 0));
  const short = Math.floor(capacity / count);
  const blocks = Array.from({ length: count }, (_, i) =>
    data.splice(0, short + Number(i >= count - (capacity % count))),
  );
  const interleave = (parts: number[][]) =>
    parts[parts.length - 1].flatMap((_, i) =>
      parts.flatMap((p) => (i < p.length ? [p[i]] : [])),
    );
  return [
    ...interleave(blocks),
    ...interleave(blocks.map((block) => parity(block, ecc))),
  ];
}

function bch(value: number, degree: number, polynomial: number) {
  let remainder = value << degree;
  for (let i = 31 - Math.clz32(remainder); i >= degree; i--) {
    if ((remainder >>> i) & 1) remainder ^= polynomial << (i - degree);
  }
  return (value << degree) | remainder;
}

const masks = [
  (x: number, y: number) => (x + y) % 2,
  (_x: number, y: number) => y % 2,
  (x: number) => x % 3,
  (x: number, y: number) => (x + y) % 3,
  (x: number, y: number) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2,
  (x: number, y: number) => ((x * y) % 2) + ((x * y) % 3),
  (x: number, y: number) => (((x * y) % 2) + ((x * y) % 3)) % 2,
  (x: number, y: number) => (((x + y) % 2) + ((x * y) % 3)) % 2,
];

function penalty(grid: boolean[][]) {
  const n = grid.length;
  let score = 0,
    dark = 0;
  for (let i = 0; i < n; i++) {
    for (const line of [grid[i], grid.map((row) => row[i])]) {
      let run = 0;
      for (let j = 0; j < n; j++) {
        run = line[j] === line[j - 1] ? run + 1 : 1;
        if (run >= 5) score += run === 5 ? 3 : 1;
      }
      const text = line.map(Number).join("");
      score += 40 * (text.match(/(?=10111010000|00001011101)/g)?.length ?? 0);
    }
    for (let j = 0; j < n; j++) {
      const bit = grid[i][j];
      if (bit) dark++;
      if (
        i &&
        j &&
        bit === grid[i - 1][j] &&
        bit === grid[i][j - 1] &&
        bit === grid[i - 1][j - 1]
      )
        score += 3;
    }
  }
  return score + 10 * Math.floor(Math.abs((dark * 20) / (n * n) - 10));
}

/** Returns the symbol without the four-module quiet zone required by the renderer. */
export function qrMatrix(text: string, level: Level = "M"): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const version =
    layouts[level].findIndex(
      ([capacity], i) => bytes.length + (i === 9 ? 3 : 2) <= capacity,
    ) + 1;
  if (!version) throw new RangeError("QR_DATA_TOO_LONG");
  const words = codewords(bytes, version, level);
  const n = 17 + 4 * version;
  const fixed = Array.from({ length: n }, () =>
    Array<boolean | null>(n).fill(null),
  );
  function set(x: number, y: number, bit: boolean) {
    if (x >= 0 && x < n && y >= 0 && y < n) fixed[y][x] = bit;
  }
  for (let i = 0; i < n; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [n - 4, 3],
    [3, n - 4],
  ]) {
    for (let y = -4; y <= 4; y++)
      for (let x = -4; x <= 4; x++) {
        const r = Math.max(Math.abs(x), Math.abs(y));
        set(cx + x, cy + y, r !== 2 && r !== 4);
      }
  }
  const centers =
    version === 1 ? [] : version < 7 ? [6, n - 7] : [6, (n - 1) / 2, n - 7];
  for (const cy of centers)
    for (const cx of centers) {
      if (
        (cx === 6 && (cy === 6 || cy === n - 7)) ||
        (cx === n - 7 && cy === 6)
      )
        continue;
      for (let y = -2; y <= 2; y++)
        for (let x = -2; x <= 2; x++)
          set(cx + x, cy + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
    }
  if (version >= 7) {
    const value = bch(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const x = n - 11 + (i % 3),
        y = Math.floor(i / 3),
        bit = !!((value >>> i) & 1);
      set(x, y, bit);
      set(y, x, bit);
    }
  }
  function format(mask: number) {
    const value = bch((level === "L" ? 8 : 0) | mask, 10, 0x537) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const bit = !!((value >>> i) & 1);
      if (i < 8) set(8, i < 6 ? i : i + 1, bit);
      else set(i === 8 ? 7 : 14 - i, 8, bit);
      if (i < 8) set(n - 1 - i, 8, bit);
      else set(8, n - 15 + i, bit);
    }
    set(8, n - 8, true);
  }
  format(0);
  const modules: [number, number, boolean][] = [];
  let upward = true;
  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let row = 0; row < n; row++) {
      const y = upward ? n - 1 - row : row;
      for (const x of [right, right - 1]) {
        if (fixed[y][x] !== null) continue;
        const i = modules.length;
        modules.push([x, y, !!((words[i >>> 3] >>> (7 - (i % 8))) & 1)]);
      }
    }
    upward = !upward;
  }
  let best: boolean[][] = [],
    lowest = Infinity;
  masks.forEach((mask, index) => {
    format(index);
    const grid = fixed.map((row) => row.map(Boolean));
    for (const [x, y, bit] of modules) grid[y][x] = bit !== (mask(x, y) === 0);
    const score = penalty(grid);
    if (score < lowest) {
      best = grid;
      lowest = score;
    }
  });
  return best;
}

export function qrSvgPath(matrix: boolean[][]) {
  return matrix
    .map((row, y) =>
      row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")).join(""),
    )
    .join("");
}
