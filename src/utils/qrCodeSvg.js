/**
 * Générateur de QR Code ISO/IEC 18004 pur JavaScript (zéro dépendance externe).
 * Mode Byte (UTF-8), niveau de correction d'erreur L (versions 1 à 6, jusqu'à 134 octets),
 * suffisant pour toutes les URLs LAN (ex. http://192.168.1.42:3000).
 */

// Paramètres ECC-L par version (1..6) : [totalCodewords, ecPerBlock, numBlocks, alignmentCoords]
const VERSION_TABLE = {
  1: { size: 21, total: 26, ecPerBlock: 7, blocks: 1, align: [] },
  2: { size: 25, total: 44, ecPerBlock: 10, blocks: 1, align: [6, 18] },
  3: { size: 29, total: 70, ecPerBlock: 15, blocks: 1, align: [6, 22] },
  4: { size: 33, total: 100, ecPerBlock: 20, blocks: 1, align: [6, 26] },
  5: { size: 37, total: 134, ecPerBlock: 26, blocks: 1, align: [6, 30] },
  6: { size: 41, total: 172, ecPerBlock: 18, blocks: 2, align: [6, 34] },
};

// Tables GF(256) avec polynôme primitif 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
    }
    rem[ecCount - 1] = gfMul(gen[ecCount], factor);
  }
  return rem;
}

function chooseVersion(byteLen) {
  for (let v = 1; v <= 6; v++) {
    const spec = VERSION_TABLE[v];
    const dataCodewords = spec.total - spec.ecPerBlock * spec.blocks;
    // Mode (4 bits) + CharCount (8 bits) + data + terminator (4 bits) = 2 bytes overhead
    if (byteLen + 2 <= dataCodewords) return v;
  }
  throw new Error("URL trop longue pour le QR Code (max 134 octets).");
}

function encodeDataCodewords(bytes, version) {
  const spec = VERSION_TABLE[version];
  const dataCapacity = spec.total - spec.ecPerBlock * spec.blocks;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Mode Byte = 0100, count = 8 bits (pour versions 1..9)
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = dataCapacity * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    codewords.push(val);
  }

  let padToggle = 0;
  while (codewords.length < dataCapacity) {
    codewords.push(padToggle % 2 === 0 ? 0xec : 0x11);
    padToggle++;
  }

  // Découpe en blocs + Reed-Solomon + entrelacement
  const blockDataLen = Math.floor(dataCapacity / spec.blocks);
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < spec.blocks; b++) {
    const chunk = codewords.slice(offset, offset + blockDataLen);
    offset += blockDataLen;
    dataBlocks.push(chunk);
    ecBlocks.push(rsComputeEc(chunk, spec.ecPerBlock));
  }

  const interleaved = [];
  for (let i = 0; i < blockDataLen; i++) {
    for (let b = 0; b < spec.blocks; b++) interleaved.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) interleaved.push(ecBlocks[b][i]);
  }
  return interleaved;
}

function buildQrMatrix(text) {
  const bytes = Buffer.from(String(text || ""), "utf8");
  const version = chooseVersion(bytes.length);
  const spec = VERSION_TABLE[version];
  const size = spec.size;

  // -1 = libre, 0 = blanc, 1 = noir
  const modules = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  // Finder patterns + séparateurs
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const isCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (isBorder || isCore));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const align = spec.align;
  for (const r of align) {
    for (const c of align) {
      if (isFunc[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Dark module
  setFunc(size - 8, 8, true);

  // Réserve les zones de format info
  for (let i = 0; i < 9; i++) {
    if (!isFunc[8][i]) setFunc(8, i, false);
    if (!isFunc[i][8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunc[8][size - 1 - i]) setFunc(8, size - 1 - i, false);
    if (!isFunc[size - 1 - i][8]) setFunc(size - 1 - i, 8, false);
  }

  // Placement des bits de données en zigzag
  const codewords = encodeDataCodewords(bytes, version);
  const allBits = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b--) allBits.push((cw >>> b) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--; // Saute la colonne timing
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!isFunc[r][c]) {
          modules[r][c] = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }

  // Choisit le meilleur masque (0..7) selon la pénalité ISO
  const maskFn = (m, r, c) => {
    switch (m) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  };

  const applyFormat = (grid, maskId) => {
    // EC Level L = 01
    const data = (0b01 << 3) | maskId;
    let rem = data;
    for (let i = 0; i < 10; i++) {
      rem = (rem << 1) ^ (((rem >>> 9) & 1) * 0x537);
    }
    const bits = ((data << 10) | rem) ^ 0x5412;

    for (let i = 0; i <= 5; i++) grid[i][8] = (bits >>> i) & 1;
    grid[7][8] = (bits >>> 6) & 1;
    grid[8][8] = (bits >>> 7) & 1;
    grid[8][7] = (bits >>> 8) & 1;
    for (let i = 9; i < 15; i++) grid[8][14 - i] = (bits >>> i) & 1;

    for (let i = 0; i < 8; i++) grid[8][size - 1 - i] = (bits >>> i) & 1;
    for (let i = 8; i < 15; i++) grid[size - 15 + i][8] = (bits >>> i) & 1;
  };

  const scorePenalty = (grid) => {
    let score = 0;
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (grid[r][c] === grid[r][c - 1]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (grid[r][c] === grid[r - 1][c]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
          score += 3;
        }
      }
    }
    return score;
  };

  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const candidate = modules.map((row, r) => {
      const copy = new Int8Array(row);
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskFn(m, r, c)) {
          copy[c] ^= 1;
        }
      }
      return copy;
    });
    applyFormat(candidate, m);
    const s = scorePenalty(candidate);
    if (s < bestScore) {
      bestScore = s;
      bestGrid = candidate;
    }
  }

  return bestGrid;
}

/**
 * Génère un SVG QR Code propre (fond blanc, modules noirs, marge quiet-zone de 4 modules).
 */
export function generateQrCodeSvg(text, { pixelSize = 180 } = {}) {
  const matrix = buildQrMatrix(text);
  const size = matrix.length;
  const quiet = 4;
  const viewSize = size + quiet * 2;

  const rects = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r][c] === 1) {
        rects.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelSize}" height="${pixelSize}" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges" role="img" aria-label="QR Code"><rect width="${viewSize}" height="${viewSize}" fill="#ffffff" rx="2"/><path d="${rects.join("")}" fill="#07070b"/></svg>`;
}
