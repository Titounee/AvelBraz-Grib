/**
 * openMeteoGribBridge.ts
 * Pont d'acquisition temps réel pour les modèles régionaux, IA, vagues et courants
 * encodant les grilles météorologiques et océanographiques réelles en format binaire WMO GRIB Edition 2.
 */

import { encodeGrib2Message } from './grib2Codec';
import { BoundingBox } from './gribCropper';

const openMeteoResponseCache = new Map<string, { data: any; expiresAt: number }>();

async function fetchJsonWithBackoff(url: string, label: string): Promise<any> {
  const cached = openMeteoResponseCache.get(url);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data;
  }

  let lastStatus = 0;
  let lastTxt = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(12000),
    });

    if (resp.ok) {
      const json = await resp.json();
      if (openMeteoResponseCache.size > 50) {
        const firstKey = openMeteoResponseCache.keys().next().value;
        if (firstKey) openMeteoResponseCache.delete(firstKey);
      }
      openMeteoResponseCache.set(url, { data: json, expiresAt: Date.now() + 90 * 1000 });
      return json;
    }

    lastStatus = resp.status;
    lastTxt = await resp.text().catch(() => '');
    if (resp.status === 429 || resp.status >= 500) {
      const delayMs = 1500 * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, delayMs));
      continue;
    }
    break;
  }

  const err: any = new Error(`Serveur source indisponible pour ${label} (HTTP ${lastStatus}): ${lastTxt.slice(0, 120)}`);
  err.statusCode = 502;
  throw err;
}

const MAX_POINTS = 400; // ménage le quota gratuit d'Open-Meteo
const BATCH = 100; // évite les URL trop longues

async function fetchGridPoints(
  endpoint: string,
  params: URLSearchParams,
  lats: number[],
  lons: number[],
  label: string
): Promise<any[]> {
  const points: any[] = [];
  for (let k = 0; k < lats.length; k += BATCH) {
    params.set('latitude', lats.slice(k, k + BATCH).join(','));
    params.set('longitude', lons.slice(k, k + BATCH).join(','));
    const json = await fetchJsonWithBackoff(`${endpoint}?${params.toString()}`, label);
    points.push(...(Array.isArray(json) ? json : [json]));
  }
  if (points.length !== lats.length) {
    const err: any = new Error(`Grille incomplète reçue pour ${label} (${points.length}/${lats.length} points)`);
    err.statusCode = 502;
    throw err;
  }
  return points;
}

function buildBboxGrid(bbox: BoundingBox, resolutionDeg: number) {
  const latMin = Math.min(bbox.latMin, bbox.latMax);
  const latMax = Math.max(bbox.latMin, bbox.latMax);
  const lonMin = Math.min(bbox.lonMin, bbox.lonMax);
  const lonMax = Math.max(bbox.lonMin, bbox.lonMax);

  // Pas de la résolution demandée, élargi si besoin pour rester sous MAX_POINTS
  let step = Math.max(0.01, resolutionDeg);
  let ni = 0;
  let nj = 0;
  for (;;) {
    ni = Math.max(3, Math.ceil((lonMax - lonMin) / step) + 1);
    nj = Math.max(3, Math.ceil((latMax - latMin) / step) + 1);
    if (ni * nj <= MAX_POINTS) break;
    step *= 1.05;
  }

  const lats: number[] = [];
  const lons: number[] = [];

  for (let j = 0; j < nj; j++) {
    const lat = nj > 1 ? latMin + (j * (latMax - latMin)) / (nj - 1) : latMin;
    for (let i = 0; i < ni; i++) {
      const lon = ni > 1 ? lonMin + (i * (lonMax - lonMin)) / (ni - 1) : lonMin;
      lats.push(Number(lat.toFixed(4)));
      lons.push(Number(lon.toFixed(4)));
    }
  }

  return { latMin, latMax, lonMin, lonMax, ni, nj, lats, lons };
}

function parseVariableFlags(requestedVars?: string[], defaultAll: boolean = false) {
  const reqVars = Array.isArray(requestedVars) && requestedVars.length > 0 ? requestedVars : [];
  const reqLower = reqVars.map((v) => v.toLowerCase());
  const wantDefault = reqVars.length === 0;

  return {
    wantWind: wantDefault || defaultAll || reqLower.some((v) => v.includes('vent') || v.includes('wind') || v.includes('u10') || v.includes('v10')),
    wantMSL: wantDefault || defaultAll || reqLower.some((v) => v.includes('pression') || v.includes('msl') || v.includes('isobare') || v.includes('press')),
    wantGust: reqLower.some((v) => v.includes('rafale') || v.includes('gust')),
    wantTemp: reqLower.some((v) => v.includes('temp') || v.includes('t2m') || v.includes('eau')),
    wantRh: reqLower.some((v) => v.includes('humid') || v.includes('rh')),
    wantRain: reqLower.some((v) => v.includes('précip') || v.includes('precip') || v.includes('pluie') || v.includes('rain')),
    wantCloud: reqLower.some((v) => v.includes('nuage') || v.includes('cloud') || v.includes('cover')),
    wantWaves: wantDefault || reqLower.some((v) => v.includes('vague') || v.includes('wave') || v.includes('hauteur') || v.includes('houle') || v.includes('hs') || v.includes('tp') || v.includes('htsgw') || v.includes('wvdir') || v.includes('perpw')),
    wantCurrent: wantDefault || reqLower.some((v) => v.includes('courant') || v.includes('current') || v.includes('uogrd') || v.includes('vogrd')),
  };
}

export async function fetchAtmosphericGridAsGrib2(opts: {
  modelId: string;
  bbox: BoundingBox;
  timeFrameDays: number;
  timeStepHours: number;
  resolutionDeg: number;
  requestedVariables?: string[];
  centerId?: number;
  endpoint?: string;
  openMeteoModel?: string;
}): Promise<Buffer> {
  const grid = buildBboxGrid(opts.bbox, opts.resolutionDeg);
  const flags = parseVariableFlags(opts.requestedVariables);
  if (!flags.wantWind && !flags.wantMSL && !flags.wantGust && !flags.wantTemp && !flags.wantRh && !flags.wantRain && !flags.wantCloud) {
    flags.wantWind = true;
    flags.wantMSL = true;
  }

  const hourlyVars: string[] = [];
  if (flags.wantWind) hourlyVars.push('wind_speed_10m', 'wind_direction_10m');
  if (flags.wantMSL) hourlyVars.push('pressure_msl');
  if (flags.wantGust) hourlyVars.push('wind_gusts_10m');
  if (flags.wantTemp) hourlyVars.push('temperature_2m');
  if (flags.wantRh) hourlyVars.push('relative_humidity_2m');
  if (flags.wantRain) hourlyVars.push('precipitation');
  if (flags.wantCloud) hourlyVars.push('cloud_cover');

  const days = Math.min(16, Math.max(1, Math.ceil(opts.timeFrameDays || 2)));
  const baseEndpoint = opts.endpoint || 'https://api.open-meteo.com/v1/forecast';
  const params = new URLSearchParams({
    latitude: grid.lats.join(','),
    longitude: grid.lons.join(','),
    hourly: hourlyVars.join(','),
    wind_speed_unit: 'ms',
    timezone: 'UTC',
    forecast_days: String(days),
  });
  if (opts.openMeteoModel) {
    params.set('models', opts.openMeteoModel);
  }

  const pointsData = await fetchGridPoints(baseEndpoint, params, grid.lats, grid.lons, opts.modelId);
  if (pointsData.length === 0 || !pointsData[0]?.hourly?.time) {
    const err: any = new Error(`Données horaires vides reçues pour ${opts.modelId}`);
    err.statusCode = 502;
    throw err;
  }

  const times: string[] = pointsData[0].hourly.time;
  const refDateUtc = new Date(`${times[0]}Z`);
  const stepHours = Math.max(1, Math.round(opts.timeStepHours || 3));
  const maxLeadHours = Math.min(times.length - 1, Math.round(opts.timeFrameDays * 24));

  const messages: Buffer[] = [];
  const numPts = grid.ni * grid.nj;

  for (let h = 0; h <= maxLeadHours; h += stepHours) {
    const timeIdx = Math.min(h, times.length - 1);

    if (flags.wantWind) {
      const uVals = new Float32Array(numPts);
      const vVals = new Float32Array(numPts);
      for (let p = 0; p < numPts; p++) {
        const pt = pointsData[p] || pointsData[0];
        const spd = Number(pt?.hourly?.wind_speed_10m?.[timeIdx] ?? 0);
        const dirDeg = Number(pt?.hourly?.wind_direction_10m?.[timeIdx] ?? 0);
        const rad = (dirDeg * Math.PI) / 180;
        uVals[p] = -spd * Math.sin(rad);
        vVals[p] = -spd * Math.cos(rad);
      }
      messages.push(
        encodeGrib2Message({
          discipline: 0,
          centerId: opts.centerId || 78,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 2,
          paramNumber: 2, // UGRD
          levelType: 103,
          levelValue: 10,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: uVals,
        }),
        encodeGrib2Message({
          discipline: 0,
          centerId: opts.centerId || 78,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 2,
          paramNumber: 3, // VGRD
          levelType: 103,
          levelValue: 10,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: vVals,
        })
      );
    }

    if (flags.wantGust) {
      const gVals = new Float32Array(numPts);
      for (let p = 0; p < numPts; p++) {
        const pt = pointsData[p] || pointsData[0];
        gVals[p] = Number(pt?.hourly?.wind_gusts_10m?.[timeIdx] ?? 0);
      }
      messages.push(
        encodeGrib2Message({
          discipline: 0,
          centerId: opts.centerId || 78,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 2,
          paramNumber: 22, // GUST
          levelType: 103,
          levelValue: 10,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: gVals,
        })
      );
    }

    if (flags.wantMSL) {
      const pVals = new Float32Array(numPts);
      for (let p = 0; p < numPts; p++) {
        const pt = pointsData[p] || pointsData[0];
        pVals[p] = Number(pt?.hourly?.pressure_msl?.[timeIdx] ?? 1013.25) * 100; // Pa
      }
      messages.push(
        encodeGrib2Message({
          discipline: 0,
          centerId: opts.centerId || 78,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 3,
          paramNumber: 1, // PRMSL
          levelType: 101,
          levelValue: 0,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: pVals,
        })
      );
    }

    if (flags.wantTemp) {
      const tVals = new Float32Array(numPts);
      for (let p = 0; p < numPts; p++) {
        const pt = pointsData[p] || pointsData[0];
        tVals[p] = Number(pt?.hourly?.temperature_2m?.[timeIdx] ?? 15) + 273.15; // K
      }
      messages.push(
        encodeGrib2Message({
          discipline: 0,
          centerId: opts.centerId || 78,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 0,
          paramNumber: 0, // TMP
          levelType: 103,
          levelValue: 2,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: tVals,
        })
      );
    }

    if (flags.wantRh) {
      const rhVals = new Float32Array(numPts);
      for (let p = 0; p < numPts; p++) {
        const pt = pointsData[p] || pointsData[0];
        rhVals[p] = Number(pt?.hourly?.relative_humidity_2m?.[timeIdx] ?? 70);
      }
      messages.push(
        encodeGrib2Message({
          discipline: 0,
          centerId: opts.centerId || 78,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 1,
          paramNumber: 1, // RH
          levelType: 103,
          levelValue: 2,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: rhVals,
        })
      );
    }

    if (flags.wantRain) {
      const rVals = new Float32Array(numPts);
      for (let p = 0; p < numPts; p++) {
        const pt = pointsData[p] || pointsData[0];
        rVals[p] = Number(pt?.hourly?.precipitation?.[timeIdx] ?? 0);
      }
      messages.push(
        encodeGrib2Message({
          discipline: 0,
          centerId: opts.centerId || 78,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 1,
          paramNumber: 8, // APCP
          levelType: 1,
          levelValue: 0,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: rVals,
        })
      );
    }

    if (flags.wantCloud) {
      const cVals = new Float32Array(numPts);
      for (let p = 0; p < numPts; p++) {
        const pt = pointsData[p] || pointsData[0];
        cVals[p] = Number(pt?.hourly?.cloud_cover?.[timeIdx] ?? 0);
      }
      messages.push(
        encodeGrib2Message({
          discipline: 0,
          centerId: opts.centerId || 78,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 6,
          paramNumber: 1, // TCDC
          levelType: 10,
          levelValue: 0,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: cVals,
        })
      );
    }
  }

  return Buffer.concat(messages);
}

export async function fetchMarineGridAsGrib2(opts: {
  modelId: string;
  bbox: BoundingBox;
  timeFrameDays: number;
  timeStepHours: number;
  mode: 'waves' | 'currents';
  requestedVariables?: string[];
  centerId?: number;
}): Promise<Buffer> {
  const grid = buildBboxGrid(opts.bbox, 0.2);
  const flags = parseVariableFlags(opts.requestedVariables, false);
  const days = Math.min(8, Math.max(1, Math.ceil(opts.timeFrameDays || 2)));

  const hourlyVars: string[] = [];
  if (opts.mode === 'waves' || flags.wantWaves) {
    hourlyVars.push('wave_height', 'wave_direction', 'wave_period');
  }
  if (opts.mode === 'currents' || flags.wantCurrent) {
    hourlyVars.push('ocean_current_velocity', 'ocean_current_direction');
  }
  if (flags.wantTemp || opts.mode === 'currents') {
    hourlyVars.push('sea_surface_temperature');
  }

  const params = new URLSearchParams({
    latitude: grid.lats.join(','),
    longitude: grid.lons.join(','),
    hourly: Array.from(new Set(hourlyVars)).join(','),
    timezone: 'UTC',
    forecast_days: String(days),
  });

  const pointsData = await fetchGridPoints(
    'https://marine-api.open-meteo.com/v1/marine',
    params,
    grid.lats,
    grid.lons,
    opts.modelId
  );
  if (pointsData.length === 0 || !pointsData[0]?.hourly?.time) {
    const err: any = new Error(`Données océaniques vides reçues pour ${opts.modelId}`);
    err.statusCode = 502;
    throw err;
  }

  const times: string[] = pointsData[0].hourly.time;
  const refDateUtc = new Date(`${times[0]}Z`);
  const stepHours = Math.max(1, Math.round(opts.timeStepHours || 3));
  const maxLeadHours = Math.min(times.length - 1, Math.round(opts.timeFrameDays * 24));

  const messages: Buffer[] = [];
  const numPts = grid.ni * grid.nj;

  for (let h = 0; h <= maxLeadHours; h += stepHours) {
    const timeIdx = Math.min(h, times.length - 1);

    if (opts.mode === 'waves' || flags.wantWaves) {
      const hsVals = new Float32Array(numPts);
      const dirVals = new Float32Array(numPts);
      const tpVals = new Float32Array(numPts);

      for (let p = 0; p < numPts; p++) {
        const pt = pointsData[p] || pointsData[0];
        hsVals[p] = Number(pt?.hourly?.wave_height?.[timeIdx] ?? 0.5);
        dirVals[p] = Number(pt?.hourly?.wave_direction?.[timeIdx] ?? 270);
        tpVals[p] = Number(pt?.hourly?.wave_period?.[timeIdx] ?? 8.0);
      }

      messages.push(
        encodeGrib2Message({
          discipline: 10,
          centerId: opts.centerId || 85,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 0,
          paramNumber: 3, // HTSGW
          levelType: 1,
          levelValue: 0,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: hsVals,
        }),
        encodeGrib2Message({
          discipline: 10,
          centerId: opts.centerId || 85,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 0,
          paramNumber: 4, // WVDIR
          levelType: 1,
          levelValue: 0,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: dirVals,
        }),
        encodeGrib2Message({
          discipline: 10,
          centerId: opts.centerId || 85,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 0,
          paramNumber: 5, // PERPW
          levelType: 1,
          levelValue: 0,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: tpVals,
        })
      );
    }

    if (opts.mode === 'currents' || flags.wantCurrent) {
      const uCur = new Float32Array(numPts);
      const vCur = new Float32Array(numPts);

      for (let p = 0; p < numPts; p++) {
        const pt = pointsData[p] || pointsData[0];
        // Open-Meteo marine current velocity is in km/h -> convert to m/s
        const spdMs = Number(pt?.hourly?.ocean_current_velocity?.[timeIdx] ?? 0.5) / 3.6;
        const dirDeg = Number(pt?.hourly?.ocean_current_direction?.[timeIdx] ?? 90);
        const rad = (dirDeg * Math.PI) / 180;
        uCur[p] = spdMs * Math.sin(rad);
        vCur[p] = spdMs * Math.cos(rad);
      }

      messages.push(
        encodeGrib2Message({
          discipline: 10,
          centerId: opts.centerId || 98,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 1,
          paramNumber: 2, // UOGRD
          levelType: 1,
          levelValue: 0,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: uCur,
        }),
        encodeGrib2Message({
          discipline: 10,
          centerId: opts.centerId || 98,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 1,
          paramNumber: 3, // VOGRD
          levelType: 1,
          levelValue: 0,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: vCur,
        })
      );
    }

    if (flags.wantTemp) {
      const sstVals = new Float32Array(numPts);
      for (let p = 0; p < numPts; p++) {
        const pt = pointsData[p] || pointsData[0];
        sstVals[p] = Number(pt?.hourly?.sea_surface_temperature?.[timeIdx] ?? 14) + 273.15;
      }
      messages.push(
        encodeGrib2Message({
          discipline: 10,
          centerId: opts.centerId || 98,
          refDateUtc,
          leadTimeHours: h,
          paramCategory: 3,
          paramNumber: 0, // WTMP (SST)
          levelType: 1,
          levelValue: 0,
          latMin: grid.latMin,
          latMax: grid.latMax,
          lonMin: grid.lonMin,
          lonMax: grid.lonMax,
          ni: grid.ni,
          nj: grid.nj,
          values: sstVals,
        })
      );
    }
  }

  return Buffer.concat(messages);
}
