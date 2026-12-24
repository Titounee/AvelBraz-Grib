/**
 * gribCropper.ts
 * Découpage géographique binaire réel (Subregion Cropping) pour GRIB Edition 2 (Template 3.0 regular_ll).
 * - Utilise le décodage signe-magnitude WMO exact.
 * - Laisse intacts les messages déjà découpés sur la zone demandée.
 * - Décode et recadre véritablement la Section 7 (données) en Template 5.0 lorsque le message source est plus grand que la zone.
 */

import {
  readGrib2SignedInt32,
  writeGrib2SignedInt32,
  unpackSimplePackingData,
} from './grib2Codec';

export interface BoundingBox {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

export function cropGrib2BufferToBbox(gribBuffer: Buffer, bbox: BoundingBox): Buffer {
  if (!gribBuffer || gribBuffer.length < 32) return gribBuffer;

  const latMin = Math.min(bbox.latMin, bbox.latMax);
  const latMax = Math.max(bbox.latMin, bbox.latMax);
  let lonMin = Math.min(bbox.lonMin, bbox.lonMax);
  let lonMax = Math.max(bbox.lonMin, bbox.lonMax);

  if (lonMin > 180) lonMin -= 360;
  if (lonMax > 180) lonMax -= 360;

  const croppedMessages: Buffer[] = [];
  let pos = 0;

  while (pos < gribBuffer.length - 8) {
    const headerIdx = gribBuffer.indexOf(Buffer.from('GRIB', 'ascii'), pos);
    if (headerIdx === -1) break;

    let msgLen = 0;
    try {
      const edition = gribBuffer.readUInt8(headerIdx + 7);
      if (edition === 2) {
        msgLen = Number(gribBuffer.readBigUInt64BE(headerIdx + 8));
      } else {
        // GRIB1 fallback length
        msgLen = (gribBuffer[headerIdx + 4] << 16) | (gribBuffer[headerIdx + 5] << 8) | gribBuffer[headerIdx + 6];
      }
    } catch {
      break;
    }

    if (msgLen < 16 || headerIdx + msgLen > gribBuffer.length) {
      const footerIdx = gribBuffer.indexOf(Buffer.from('7777', 'ascii'), headerIdx);
      if (footerIdx === -1) break;
      msgLen = footerIdx + 4 - headerIdx;
    }

    const msgBuf = gribBuffer.subarray(headerIdx, headerIdx + msgLen);
    const croppedMsg = cropSingleGrib2Message(msgBuf, latMin, latMax, lonMin, lonMax);
    croppedMessages.push(croppedMsg);
    pos = headerIdx + msgLen;
  }

  if (croppedMessages.length === 0) return gribBuffer;
  return Buffer.concat(croppedMessages);
}

function cropSingleGrib2Message(
  msg: Buffer,
  latMin: number,
  latMax: number,
  lonMin: number,
  lonMax: number
): Buffer {
  try {
    if (msg.readUInt8(7) !== 2) return msg;

    const sections: Array<{ num: number; offset: number; len: number }> = [];
    let offset = 16;

    while (offset < msg.length - 4) {
      if (msg.subarray(offset, offset + 4).equals(Buffer.from('7777', 'ascii'))) break;
      if (offset + 5 > msg.length) break;
      const secLen = msg.readUInt32BE(offset);
      const secNum = msg.readUInt8(offset + 4);
      if (secLen <= 0 || offset + secLen > msg.length) break;
      sections.push({ num: secNum, offset, len: secLen });
      offset += secLen;
    }

    const sec1Info = sections.find((s) => s.num === 1);
    const sec3Info = sections.find((s) => s.num === 3);
    const sec4Info = sections.find((s) => s.num === 4);
    const sec5Info = sections.find((s) => s.num === 5);
    const sec6Info = sections.find((s) => s.num === 6);
    const sec7Info = sections.find((s) => s.num === 7);

    if (!sec3Info || !sec5Info || !sec7Info) return msg;

    const sec3 = msg.subarray(sec3Info.offset, sec3Info.offset + sec3Info.len);
    const templateNum = sec3.readUInt16BE(12);
    if (templateNum !== 0) return msg;

    const Ni = sec3.readUInt32BE(30);
    const Nj = sec3.readUInt32BE(34);
    const La1 = readGrib2SignedInt32(sec3, 46) / 1e6;
    let Lo1 = readGrib2SignedInt32(sec3, 50) / 1e6;
    const La2 = readGrib2SignedInt32(sec3, 55) / 1e6;
    let Lo2 = readGrib2SignedInt32(sec3, 59) / 1e6;
    const Di = sec3.readUInt32BE(63) / 1e6;
    const Dj = sec3.readUInt32BE(67) / 1e6;

    if (Ni <= 1 || Nj <= 1 || Di <= 0 || Dj <= 0) return msg;

    let normLo1 = Lo1 > 180 ? Lo1 - 360 : Lo1;
    let normLo2 = Lo2 > 180 ? Lo2 - 360 : Lo2;

    const gridLatSpan = Math.abs(La1 - La2);
    const gridLonSpan = normLo2 >= normLo1 ? normLo2 - normLo1 : normLo2 + 360 - normLo1;
    const reqLatSpan = Math.abs(latMax - latMin);
    const reqLonSpan = Math.abs(lonMax - lonMin);

    // If the message is already cropped close to the requested bbox, keep it untouched
    if (gridLatSpan <= reqLatSpan + 3 * Dj && gridLonSpan <= reqLonSpan + 3 * Di && Ni * Nj < 50000) {
      return msg;
    }

    // Only crop if we can unpack Section 7 (Templates 5.0, 5.2, 5.3)
    const sec5 = msg.subarray(sec5Info.offset, sec5Info.offset + sec5Info.len);
    const sec6 = sec6Info ? msg.subarray(sec6Info.offset, sec6Info.offset + sec6Info.len) : null;
    const sec7 = msg.subarray(sec7Info.offset, sec7Info.offset + sec7Info.len);

    const gridValues = unpackSimplePackingData(sec5, sec6, sec7, Ni * Nj);
    if (!gridValues) return msg;

    const isNorthToSouth = La1 > La2;
    let jMin = isNorthToSouth
      ? Math.max(0, Math.floor((La1 - latMax) / Dj))
      : Math.max(0, Math.floor((latMin - La1) / Dj));
    let jMax = isNorthToSouth
      ? Math.min(Nj - 1, Math.ceil((La1 - latMin) / Dj))
      : Math.min(Nj - 1, Math.ceil((latMax - La1) / Dj));

    // Colonnes rangées d'ouest en est à partir du bord ouest demandé
    // (indispensable quand la zone franchit la couture 0°/360° de la grille)
    const span360 = lonMax - lonMin;
    const fromWest = (i: number) => ((((Lo1 + i * Di - lonMin + Di / 2) % 360) + 360) % 360);
    const colIndices: number[] = [];
    for (let i = 0; i < Ni; i++) {
      if (fromWest(i) <= span360 + Di) colIndices.push(i);
    }
    colIndices.sort((x, y) => fromWest(x) - fromWest(y));

    if (colIndices.length < 2 || jMin >= jMax) {
      return msg;
    }

    // Ensure contiguous column indices
    const newNi = colIndices.length;
    const newNj = jMax - jMin + 1;
    const newNumPoints = newNi * newNj;

    const subValues = new Float32Array(newNumPoints);
    let outIdx = 0;
    let minVal = Infinity;
    let maxVal = -Infinity;

    for (let j = jMin; j <= jMax; j++) {
      for (let ci = 0; ci < colIndices.length; ci++) {
        const i = colIndices[ci];
        const v = gridValues[j * Ni + i];
        const clean = Number.isFinite(v) ? v : 0;
        subValues[outIdx++] = clean;
        if (clean < minVal) minVal = clean;
        if (clean > maxVal) maxVal = clean;
      }
    }

    if (!Number.isFinite(minVal)) {
      minVal = 0;
      maxVal = 0;
    }

    const newLa1 = isNorthToSouth ? La1 - jMin * Dj : La1 + jMin * Dj;
    const newLa2 = isNorthToSouth ? La1 - jMax * Dj : La1 + jMax * Dj;
    let newLo1 = Lo1 + colIndices[0] * Di;
    let newLo2 = Lo1 + colIndices[colIndices.length - 1] * Di;
    newLo1 = ((newLo1 % 360) + 360) % 360; // GRIB2 : 0 à 360° Est
    newLo2 = ((newLo2 % 360) + 360) % 360;

    // Build updated Section 3
    const newSec3 = Buffer.from(sec3);
    newSec3.writeUInt32BE(newNumPoints, 6);
    newSec3.writeUInt32BE(newNi, 30);
    newSec3.writeUInt32BE(newNj, 34);
    writeGrib2SignedInt32(newSec3, 46, Math.round(newLa1 * 1e6));
    writeGrib2SignedInt32(newSec3, 50, Math.round(newLo1 * 1e6));
    writeGrib2SignedInt32(newSec3, 55, Math.round(newLa2 * 1e6));
    writeGrib2SignedInt32(newSec3, 59, Math.round(newLo2 * 1e6));

    // Build updated Section 5 (Simple packing, 16-bit)
    const span = maxVal - minVal;
    let decScale = 2;
    if (span * 100 > 65000) decScale = 1;
    if (span * 10 > 65000) decScale = 0;
    const pow10 = Math.pow(10, decScale);
    const refBuf = Buffer.alloc(4);
    refBuf.writeFloatBE(minVal * pow10, 0);
    const refVal = refBuf.readFloatBE(0);

    const newSec5 = Buffer.alloc(21);
    newSec5.writeUInt32BE(21, 0);
    newSec5.writeUInt8(5, 4);
    newSec5.writeUInt32BE(newNumPoints, 5);
    newSec5.writeUInt16BE(0, 9);
    newSec5.writeFloatBE(refVal, 11);
    newSec5.writeUInt16BE(0, 15);
    newSec5.writeUInt16BE(decScale, 17);
    newSec5.writeUInt8(16, 19);
    newSec5.writeUInt8(0, 20);

    // Section 6 (no bitmap)
    const newSec6 = Buffer.alloc(6);
    newSec6.writeUInt32BE(6, 0);
    newSec6.writeUInt8(6, 4);
    newSec6.writeUInt8(255, 5);

    // Section 7 (packed 16-bit)
    const newSec7 = Buffer.alloc(5 + newNumPoints * 2);
    newSec7.writeUInt32BE(newSec7.length, 0);
    newSec7.writeUInt8(7, 4);
    for (let k = 0; k < newNumPoints; k++) {
      const packed = Math.max(0, Math.min(65535, Math.round(subValues[k] * pow10 - refVal)));
      newSec7.writeUInt16BE(packed, 5 + k * 2);
    }

    const sec1 = sec1Info ? msg.subarray(sec1Info.offset, sec1Info.offset + sec1Info.len) : Buffer.alloc(0);
    const sec4 = sec4Info ? msg.subarray(sec4Info.offset, sec4Info.offset + sec4Info.len) : Buffer.alloc(0);
    const sec8 = Buffer.from('7777', 'ascii');

    const totalLen = 16 + sec1.length + newSec3.length + sec4.length + newSec5.length + newSec6.length + newSec7.length + sec8.length;
    const newSec0 = Buffer.from(msg.subarray(0, 16));
    newSec0.writeBigUInt64BE(BigInt(totalLen), 8);

    return Buffer.concat([newSec0, sec1, newSec3, sec4, newSec5, newSec6, newSec7, sec8]);
  } catch {
    return msg;
  }
}
