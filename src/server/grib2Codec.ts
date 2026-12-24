/**
 * grib2Codec.ts
 * Encodeur et décodeur binaire pur TypeScript conforme WMO FM-92 GRIB Edition 2.
 * - Gère le codage signe-magnitude GRIB2 (Section 3 & Section 5)
 * - Encode des messages GRIB Edition 2 complets (Sections 0..8, Template 3.0 + 4.0 + 5.0)
 * - Décode et recadre les messages GRIB2 Template 5.0 (Simple Packing) avec ou sans bitmap
 */

export function readGrib2SignedInt32(buf: Buffer, offset: number): number {
  const raw = buf.readUInt32BE(offset);
  const sign = (raw & 0x80000000) !== 0 ? -1 : 1;
  const mag = raw & 0x7fffffff;
  return sign * mag;
}

export function writeGrib2SignedInt32(buf: Buffer, offset: number, val: number): void {
  const absVal = Math.round(Math.abs(val)) & 0x7fffffff;
  const raw = val < 0 ? ((0x80000000 | absVal) >>> 0) : (absVal >>> 0);
  buf.writeUInt32BE(raw, offset);
}

export function readGrib2SignedInt16(buf: Buffer, offset: number): number {
  const raw = buf.readUInt16BE(offset);
  const sign = (raw & 0x8000) !== 0 ? -1 : 1;
  const mag = raw & 0x7fff;
  return sign * mag;
}

export interface Grib2EncodeParams {
  discipline: number; // 0 = Meteorology, 10 = Oceanography
  centerId?: number; // 7=NOAA, 85=MF, 98=ECMWF, 78=DWD
  refDateUtc: Date;
  leadTimeHours: number;
  paramCategory: number;
  paramNumber: number;
  levelType: number; // 103=height above ground, 101=MSL, 1=surface
  levelValue: number;
  latMin: number; // South bound
  latMax: number; // North bound
  lonMin: number; // West bound [-180, 180]
  lonMax: number; // East bound [-180, 180]
  ni: number; // columns (west -> east)
  nj: number; // rows (south -> north or north -> south)
  scanNorthToSouth?: boolean;
  values: Float32Array | number[]; // row-major length ni * nj
}

/**
 * Construit un message GRIB Edition 2 complet (Sections 0 à 8) strictement conforme WMO.
 */
export function encodeGrib2Message(params: Grib2EncodeParams): Buffer {
  const {
    discipline,
    centerId = 98,
    refDateUtc,
    leadTimeHours,
    paramCategory,
    paramNumber,
    levelType,
    levelValue,
    latMin,
    latMax,
    lonMin,
    lonMax,
    ni,
    nj,
    scanNorthToSouth = false,
    values,
  } = params;

  const numPoints = ni * nj;
  if (values.length !== numPoints || numPoints <= 0) {
    throw new Error(`encodeGrib2Message: dimensions invalides (${ni}x${nj} vs ${values.length})`);
  }

  // Section 1: Identification (21 bytes)
  const sec1 = Buffer.alloc(21);
  sec1.writeUInt32BE(21, 0);
  sec1.writeUInt8(1, 4);
  sec1.writeUInt16BE(centerId, 5);
  sec1.writeUInt16BE(0, 7);
  sec1.writeUInt8(2, 9); // Master tables version 2
  sec1.writeUInt8(1, 10); // Local tables version 1
  sec1.writeUInt8(1, 11); // Start of forecast
  sec1.writeUInt16BE(refDateUtc.getUTCFullYear(), 12);
  sec1.writeUInt8(refDateUtc.getUTCMonth() + 1, 14);
  sec1.writeUInt8(refDateUtc.getUTCDate(), 15);
  sec1.writeUInt8(refDateUtc.getUTCHours(), 16);
  sec1.writeUInt8(0, 17);
  sec1.writeUInt8(0, 18);
  sec1.writeUInt8(0, 19); // Operational
  sec1.writeUInt8(1, 20); // Forecast

  // Section 3: Grid Definition Template 3.0 (72 bytes)
  const sec3 = Buffer.alloc(72);
  sec3.writeUInt32BE(72, 0);
  sec3.writeUInt8(3, 4);
  sec3.writeUInt8(0, 5);
  sec3.writeUInt32BE(numPoints, 6);
  sec3.writeUInt8(0, 10);
  sec3.writeUInt8(0, 11);
  sec3.writeUInt16BE(0, 12); // Template 3.0 (regular_ll)
  sec3.writeUInt8(6, 14); // Spherical Earth 6,371,229 m
  sec3.writeUInt32BE(ni, 30);
  sec3.writeUInt32BE(nj, 34);

  const la1 = scanNorthToSouth ? latMax : latMin;
  const la2 = scanNorthToSouth ? latMin : latMax;
  // GRIB2 : longitudes exprimées de 0 à 360° Est
  const lo1 = ((lonMin % 360) + 360) % 360;
  const lo2 = ((lonMax % 360) + 360) % 360;
  const di = ni > 1 ? Math.abs(lonMax - lonMin) / (ni - 1) : 0.25;
  const dj = nj > 1 ? Math.abs(latMax - latMin) / (nj - 1) : 0.25;

  writeGrib2SignedInt32(sec3, 46, Math.round(la1 * 1e6));
  writeGrib2SignedInt32(sec3, 50, Math.round(lo1 * 1e6));
  sec3.writeUInt8(0x30, 54); // Di and Dj given
  writeGrib2SignedInt32(sec3, 55, Math.round(la2 * 1e6));
  writeGrib2SignedInt32(sec3, 59, Math.round(lo2 * 1e6));
  sec3.writeUInt32BE(Math.round(di * 1e6), 63);
  sec3.writeUInt32BE(Math.round(dj * 1e6), 67);
  sec3.writeUInt8(scanNorthToSouth ? 0x00 : 0x40, 71); // +i West->East, +j North->South (0x00) or South->North (0x40)

  // Section 4: Product Definition Template 4.0 (34 bytes)
  const sec4 = Buffer.alloc(34);
  sec4.writeUInt32BE(34, 0);
  sec4.writeUInt8(4, 4);
  sec4.writeUInt16BE(0, 5);
  sec4.writeUInt16BE(0, 7); // Template 4.0
  sec4.writeUInt8(paramCategory, 9);
  sec4.writeUInt8(paramNumber, 10);
  sec4.writeUInt8(2, 11); // Forecast
  sec4.writeUInt8(1, 17); // Unit: Hour
  sec4.writeUInt32BE(Math.max(0, Math.round(leadTimeHours)), 18);
  sec4.writeUInt8(levelType, 22);
  sec4.writeUInt8(0, 23);
  sec4.writeUInt32BE(Math.max(0, Math.round(levelValue)), 24);
  sec4.writeUInt8(255, 28); // Second surface missing

  // Compute min/max for Simple Packing (Template 5.0, 16-bit)
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < numPoints; i++) {
    const v = Number(values[i]);
    if (Number.isFinite(v)) {
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    minVal = 0;
    maxVal = 0;
  }

  const span = maxVal - minVal;
  let decimalScale = 2;
  if (span * 100 > 65000) decimalScale = 1;
  if (span * 10 > 65000) decimalScale = 0;
  const pow10 = Math.pow(10, decimalScale);

  // Use exact float32 representation of R to avoid drift
  const refBuf = Buffer.alloc(4);
  refBuf.writeFloatBE(minVal * pow10, 0);
  const refVal = refBuf.readFloatBE(0);

  // Section 5: Data Representation Template 5.0 (21 bytes)
  const sec5 = Buffer.alloc(21);
  sec5.writeUInt32BE(21, 0);
  sec5.writeUInt8(5, 4);
  sec5.writeUInt32BE(numPoints, 5);
  sec5.writeUInt16BE(0, 9); // Template 5.0 (Simple packing)
  sec5.writeFloatBE(refVal, 11);
  sec5.writeUInt16BE(0, 15); // Binary scale E = 0
  sec5.writeUInt16BE(decimalScale, 17); // Decimal scale D >= 0
  sec5.writeUInt8(16, 19); // 16 bits per value
  sec5.writeUInt8(0, 20); // Floating point original

  // Section 6: Bit-map Section (6 bytes, no bitmap)
  const sec6 = Buffer.alloc(6);
  sec6.writeUInt32BE(6, 0);
  sec6.writeUInt8(6, 4);
  sec6.writeUInt8(255, 5);

  // Section 7: Packed 16-bit values
  const sec7 = Buffer.alloc(5 + numPoints * 2);
  sec7.writeUInt32BE(sec7.length, 0);
  sec7.writeUInt8(7, 4);
  for (let i = 0; i < numPoints; i++) {
    const v = Number(values[i]);
    const clean = Number.isFinite(v) ? v : minVal;
    const packed = Math.max(0, Math.min(65535, Math.round(clean * pow10 - refVal)));
    sec7.writeUInt16BE(packed, 5 + i * 2);
  }

  // Section 8: End Section (4 bytes)
  const sec8 = Buffer.from('7777', 'ascii');

  // Section 0: Indicator Section (16 bytes)
  const totalLen = 16 + sec1.length + sec3.length + sec4.length + sec5.length + sec6.length + sec7.length + sec8.length;
  const sec0 = Buffer.alloc(16);
  sec0.write('GRIB', 0, 4, 'ascii');
  sec0.writeUInt16BE(0, 4);
  sec0.writeUInt8(discipline, 6);
  sec0.writeUInt8(2, 7); // GRIB Edition 2
  sec0.writeBigUInt64BE(BigInt(totalLen), 8);

  return Buffer.concat([sec0, sec1, sec3, sec4, sec5, sec6, sec7, sec8]);
}

/**
 * Décode le champ brut d'un message GRIB2 Template 5.0 (Simple Packing).
 */
export function unpackSimplePackingData(
  sec5: Buffer,
  sec6: Buffer | null,
  sec7: Buffer,
  totalGridPoints: number
): Float32Array | null {
  try {
    const tmpl = sec5.readUInt16BE(9);
    if (tmpl !== 0 && tmpl !== 2 && tmpl !== 3) return null;

    const numPacked = sec5.readUInt32BE(5);
    const refVal = sec5.readFloatBE(11);
    const binScale = readGrib2SignedInt16(sec5, 15);
    const decScale = readGrib2SignedInt16(sec5, 17);
    const nBits = sec5.readUInt8(19);

    const scale2 = Math.pow(2, binScale);
    const scale10 = Math.pow(10, -decScale);

    // Check bitmap
    const hasBitmap = sec6 !== null && sec6.length >= 6 && sec6.readUInt8(5) === 0;
    const dataPayload = sec7.subarray(5);

    const out = new Float32Array(totalGridPoints);

    const readBits = (bitOffset: number, len: number): number => {
      if (len === 0) return 0;
      let val = 0;
      for (let b = 0; b < len; b++) {
        const idx = bitOffset + b;
        const byteIdx = idx >> 3;
        const bitInByte = 7 - (idx & 7);
        const bit = byteIdx < dataPayload.length ? (dataPayload[byteIdx] >> bitInByte) & 1 : 0;
        val = (val << 1) | bit;
      }
      return val >>> 0;
    };

    // Templates 5.2 / 5.3 (compression complexe, utilisée par le GFS de la NOAA)
    if (tmpl !== 0) {
      const packed = unpackComplex(sec5, dataPayload, tmpl);
      if (!packed) return null;
      let k = 0;
      for (let i = 0; i < totalGridPoints; i++) {
        const present = !hasBitmap || ((sec6![6 + (i >> 3)] >> (7 - (i & 7))) & 1) === 1;
        out[i] = present ? (refVal + packed[k++] * scale2) * scale10 : NaN;
      }
      return out;
    }

    if (!hasBitmap) {
      const count = Math.min(totalGridPoints, numPacked);
      for (let i = 0; i < count; i++) {
        const raw = nBits === 0 ? 0 : readBits(i * nBits, nBits);
        out[i] = (refVal + raw * scale2) * scale10;
      }
    } else {
      const bitmapBytes = sec6!.subarray(6);
      let packedIdx = 0;
      for (let i = 0; i < totalGridPoints; i++) {
        const bmByte = bitmapBytes[i >> 3] ?? 0;
        const present = ((bmByte >> (7 - (i & 7))) & 1) === 1;
        if (present) {
          const raw = nBits === 0 ? 0 : readBits(packedIdx * nBits, nBits);
          out[i] = (refVal + raw * scale2) * scale10;
          packedIdx++;
        } else {
          out[i] = NaN;
        }
      }
    }

    return out;
  } catch {
    return null;
  }
}

/** Entiers de la Section 7 pour les templates 5.2 et 5.3 (sans valeurs manquantes intégrées). */
function unpackComplex(sec5: Buffer, data: Buffer, tmpl: number): Float64Array | null {
  if (sec5.readUInt8(22) !== 0) return null;
  const numPacked = sec5.readUInt32BE(5);
  const refBits = sec5.readUInt8(19);
  const numGroups = sec5.readUInt32BE(31);
  const widthRef = sec5.readUInt8(35);
  const widthBits = sec5.readUInt8(36);
  const lengthRef = sec5.readUInt32BE(37);
  const lengthInc = sec5.readUInt8(41);
  const lastLength = sec5.readUInt32BE(42);
  const lengthBits = sec5.readUInt8(46);
  const order = tmpl === 3 ? sec5.readUInt8(47) : 0;
  const extraBytes = tmpl === 3 ? sec5.readUInt8(48) : 0;
  if (order > 2) return null;

  let pos = 0; // position en bits
  const read = (n: number): number => {
    let v = 0;
    for (let b = 0; b < n; b++, pos++) v = v * 2 + ((data[pos >> 3] >> (7 - (pos & 7))) & 1);
    return v;
  };
  const align = () => { pos = Math.ceil(pos / 8) * 8; };
  const signed = (): number => {
    if (extraBytes === 0) return 0;
    const negative = read(1) === 1;
    const v = read(extraBytes * 8 - 1);
    return negative ? -v : v;
  };

  const first: number[] = [];
  for (let i = 0; i < order; i++) first.push(signed());
  const minDiff = order > 0 ? signed() : 0;

  const refs = Array.from({ length: numGroups }, () => read(refBits));
  align();
  const widths = Array.from({ length: numGroups }, () => widthRef + read(widthBits));
  align();
  const lengths = Array.from({ length: numGroups }, () => lengthRef + lengthInc * read(lengthBits));
  lengths[numGroups - 1] = lastLength;
  align();

  const out = new Float64Array(numPacked);
  let k = 0;
  for (let g = 0; g < numGroups; g++) {
    for (let i = 0; i < lengths[g]; i++) out[k++] = refs[g] + read(widths[g]);
  }
  if (k !== numPacked) return null;

  if (order > 0) {
    for (let i = 0; i < order; i++) out[i] = first[i];
    for (let i = order; i < numPacked; i++) {
      out[i] += minDiff + (order === 1 ? out[i - 1] : 2 * out[i - 1] - out[i - 2]);
    }
  }
  return out;
}
