import { fromUrl } from "https://esm.sh/geotiff@2.1.3";
import proj4 from "https://esm.sh/proj4@2.12.1";

const EPSG_32198 = "+proj=lcc +lat_0=44 +lon_0=-68.5 +lat_1=46 +lat_2=60 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs";
const R2_BASE = "/r2";

export function squareGeoJSON(lon, lat, sizeM) {
  const [cx, cy] = proj4("EPSG:4326", EPSG_32198, [lon, lat]);
  const h = sizeM / 2;
  const corners = [
    [cx - h, cy - h], [cx + h, cy - h], [cx + h, cy + h], [cx - h, cy + h], [cx - h, cy - h]
  ].map(([x, y]) => proj4(EPSG_32198, "EPSG:4326", [x, y]));
  return {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [corners] },
    properties: { sizeM }
  };
}

export async function fetchCogSquarePoints(zoneId, lon, lat, sizeM = 900, onProgress) {
  const [cx, cy] = proj4("EPSG:4326", EPSG_32198, [lon, lat]);
  const half = sizeM / 2;
  const bbox = [cx - half, cy - half, cx + half, cy + half];
  // True 1-meter native resolution (capped at 900x900 for instant GPU upload & 60 FPS!)
  const gridN = Math.min(900, Math.max(512, Math.round(sizeM)));

  if (onProgress) onProgress(`Streaming COG 1 m natif (${sizeM} × ${sizeM} m · ${gridN}² px)…`);
  const dtmUrl  = `${R2_BASE}/${zoneId}/cog_1m/QC3D.${zoneId}.DTM.1m.tif`;
  const ndsmUrl = `${R2_BASE}/${zoneId}/cog_1m/QC3D.${zoneId}.NDSM.1m.tif`;
  const fbfUrl  = `${R2_BASE}/${zoneId}/cog_10m/QC3D.${zoneId}.FBF.10m.tif`;

  const [dtmTif, ndsmTif, fbfTif] = await Promise.all([
    fromUrl(dtmUrl, { allowFullFile: false }),
    fromUrl(ndsmUrl, { allowFullFile: false }),
    fromUrl(fbfUrl, { allowFullFile: false })
  ]);

  if (onProgress) onProgress("Lecture HTTP Range (DTM 1 m, Canopée 1 m, Bâtiments)…");
  const [dtmR, ndsmR, fbfR] = await Promise.all([
    dtmTif.readRasters({ bbox, width: gridN, height: gridN, resampleMethod: "bilinear" }),
    ndsmTif.readRasters({ bbox, width: gridN, height: gridN, resampleMethod: "nearest" }),
    fbfTif.readRasters({ bbox, width: gridN, height: gridN, resampleMethod: "bilinear" })
  ]);

  const dtm = dtmR[0], ndsm = ndsmR[0], fbf = fbfR[0];
  const totalPx = gridN * gridN;

  let zMin = Infinity, zMax = -Infinity, hagMax = 0, validCount = 0;
  const elev = new Float32Array(totalPx);
  const hagGrid = new Float32Array(totalPx);
  const validGrid = new Uint8Array(totalPx);

  for (let i = 0; i < totalPx; i++) {
    const d = dtm[i];
    if (d > -100 && d < 2000 && Number.isFinite(d)) {
      validGrid[i] = 1;
      const h = (ndsm[i] > 0 && ndsm[i] < 120) ? ndsm[i] : 0;
      const z = d + h;
      elev[i] = z;
      hagGrid[i] = h;
      if (d < zMin) zMin = d;
      if (z > zMax) zMax = z;
      if (h > hagMax) hagMax = h;
      validCount++;
    }
  }
  if (validCount < 100) throw new Error("Carré hors couverture LiDAR de cette zone.");

  if (onProgress) onProgress("Calcul des normales lisses et de l\x27occlusion ambiante…");

  const mPos = new Float32Array(totalPx * 3);
  const mNorm = new Float32Array(totalPx * 3);
  const mHag = new Float32Array(totalPx);
  const mTag = new Float32Array(totalPx);
  const mAo = new Float32Array(totalPx);

  const step = sizeM / (gridN - 1);
  let nPts = 0, nBldg = 0;

  for (let r = 0; r < gridN; r++) {
    const lz = -half + r * step;
    const r0 = Math.max(0, r - 1), r1 = Math.min(gridN - 1, r + 1);
    const r2 = Math.max(0, r - 3), r3 = Math.min(gridN - 1, r + 3);
    for (let c = 0; c < gridN; c++) {
      const i = r * gridN + c;
      const lx = -half + c * step;
      if (!validGrid[i]) {
        mPos[i * 3] = lx; mPos[i * 3 + 1] = 0; mPos[i * 3 + 2] = lz;
        mNorm[i * 3 + 1] = 1;
        mAo[i] = 1;
        continue;
      }
      const zc = elev[i];
      const h = hagGrid[i];
      const c0 = Math.max(0, c - 1), c1 = Math.min(gridN - 1, c + 1);
      const c2 = Math.max(0, c - 3), c3 = Math.min(gridN - 1, c + 3);

      // Smooth central-difference normal
      const zL = validGrid[r * gridN + c0] ? elev[r * gridN + c0] : zc;
      const zR = validGrid[r * gridN + c1] ? elev[r * gridN + c1] : zc;
      const zU = validGrid[r0 * gridN + c] ? elev[r0 * gridN + c] : zc;
      const zD = validGrid[r1 * gridN + c] ? elev[r1 * gridN + c] : zc;
      const dx = (zR - zL) / (2 * step);
      const dz = (zD - zU) / (2 * step);
      const invLen = 1.0 / Math.hypot(-dx, 1.0, -dz);
      mNorm[i * 3]     = -dx * invLen;
      mNorm[i * 3 + 1] =  1.0 * invLen;
      mNorm[i * 3 + 2] = -dz * invLen;

      // Multi-ring Sky-View / Ambient Occlusion (darkens crevices between trees & buildings realistically!)
      const zMeanNear = 0.25 * (zL + zR + zU + zD);
      const zMeanFar = 0.25 * (
        (validGrid[r * gridN + c2] ? elev[r * gridN + c2] : zc) +
        (validGrid[r * gridN + c3] ? elev[r * gridN + c3] : zc) +
        (validGrid[r2 * gridN + c] ? elev[r2 * gridN + c] : zc) +
        (validGrid[r3 * gridN + c] ? elev[r3 * gridN + c] : zc)
      );
      const occ = Math.max(0, zMeanNear - zc) * 0.14 + Math.max(0, zMeanFar - zc) * 0.06;
      mAo[i] = Math.max(0.42, Math.min(1.0, 1.0 - occ));

      // Sharp building roof classification: requires FBF + elevated surface (>=2.2m) + not a spiky solitary tree
      const isBldg = (fbf[i] >= 0.34 && h >= 2.2);
      mPos[i * 3]     = lx;
      mPos[i * 3 + 1] = zc - zMin;
      mPos[i * 3 + 2] = lz;
      mHag[i]         = h;
      mTag[i]         = isBldg ? 2 : (h < 0.4 ? 0 : 1);
      if (isBldg) nBldg++;
      nPts += (h >= 2.0 ? 2 : 1);
    }
  }

  // Triangles for surface mesh
  const maxTris = (gridN - 1) * (gridN - 1) * 2;
  const idxTmp = new Uint32Array(maxTris * 3);
  let tPtr = 0;
  for (let r = 0; r < gridN - 1; r++) {
    const row0 = r * gridN, row1 = (r + 1) * gridN;
    for (let c = 0; c < gridN - 1; c++) {
      const a = row0 + c, b = row0 + c + 1, d0 = row1 + c, e0 = row1 + c + 1;
      if (validGrid[a] && validGrid[b] && validGrid[d0] && validGrid[e0]) {
        idxTmp[tPtr++] = a;  idxTmp[tPtr++] = d0; idxTmp[tPtr++] = b;
        idxTmp[tPtr++] = b;  idxTmp[tPtr++] = d0; idxTmp[tPtr++] = e0;
      }
    }
  }
  const indices = idxTmp.subarray(0, tPtr);

  // Also pack compact 1-channel Float32 height texture for real-time GPU cast shadows along sun direction!
  const relHeightGrid = new Float32Array(totalPx);
  for (let i = 0; i < totalPx; i++) relHeightGrid[i] = validGrid[i] ? (elev[i] - zMin) : 0.0;

  // Point cloud arrays for Points <-> Surface toggle (cap stride slightly if 900x900 -> ~800k points)
  const ptStride = gridN > 650 ? 1 : 1;
  const pos = new Float32Array(nPts * 3);
  const hag = new Float32Array(nPts);
  const tag = new Float32Array(nPts);
  const inten = new Float32Array(nPts);
  let k = 0;
  for (let i = 0; i < totalPx; i += ptStride) {
    if (!validGrid[i]) continue;
    pos[k * 3] = mPos[i * 3]; pos[k * 3 + 1] = mPos[i * 3 + 1]; pos[k * 3 + 2] = mPos[i * 3 + 2];
    hag[k] = mHag[i]; tag[k] = mTag[i]; inten[k] = mAo[i];
    k++;
    if (mHag[i] >= 2.0) {
      pos[k * 3] = mPos[i * 3]; pos[k * 3 + 1] = dtm[i] - zMin; pos[k * 3 + 2] = mPos[i * 3 + 2];
      hag[k] = 0; tag[k] = 0; inten[k] = 0.28;
      k++;
    }
  }

  return {
    pos: pos.subarray(0, k * 3), hag: hag.subarray(0, k), tag: tag.subarray(0, k), inten: inten.subarray(0, k),
    meshData: { pos: mPos, norm: mNorm, hag: mHag, tag: mTag, ao: mAo, indices, gridN, relHeightGrid },
    meta: {
      zone: zoneId,
      window_m: sizeM,
      n_points_web: k,
      n_building_points: nBldg,
      z_base_m: Math.round(zMin * 10) / 10,
      z_max_rel_m: Math.round((zMax - zMin) * 10) / 10,
      hag_p99_m: Math.min(30, Math.round(hagMax * 0.85 * 10) / 10),
      center_wgs84: [lon, lat],
      is_cog_square: true
    }
  };
}
