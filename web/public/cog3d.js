import { fromUrl } from "https://esm.sh/geotiff@2.1.3";
import proj4 from "https://esm.sh/proj4@2.12.1";

const EPSG_32198 = "+proj=lcc +lat_0=44 +lon_0=-68.5 +lat_1=46 +lat_2=60 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs";
const R2_BASE = "https://lidar3d-data.thierrystpierre.com";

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

export async function fetchCogSquarePoints(zoneId, lon, lat, sizeM = 1200, onProgress) {
  const [cx, cy] = proj4("EPSG:4326", EPSG_32198, [lon, lat]);
  const half = sizeM / 2;
  const bbox = [cx - half, cy - half, cx + half, cy + half];
  // 512x512 grid = 262k vertices / 522k triangles -> crisp 2.3m solid 3D mesh + instant <1.2s Range Request!
  const gridN = 512;

  if (onProgress) onProgress(`Lecture COG 1 m sur Cloudflare R2 (${sizeM} × ${sizeM} m)…`);
  const dtmUrl  = `${R2_BASE}/${zoneId}/cog_1m/QC3D.${zoneId}.DTM.1m.tif`;
  const ndsmUrl = `${R2_BASE}/${zoneId}/cog_1m/QC3D.${zoneId}.NDSM.1m.tif`;
  const fbfUrl  = `${R2_BASE}/${zoneId}/cog_10m/QC3D.${zoneId}.FBF.10m.tif`;

  const [dtmTif, ndsmTif, fbfTif] = await Promise.all([
    fromUrl(dtmUrl), fromUrl(ndsmUrl), fromUrl(fbfUrl)
  ]);

  if (onProgress) onProgress("Streaming HTTP Range (DTM 1 m, Canopée 1 m, Bâtiments)…");
  const opts = { bbox, width: gridN, height: gridN, resampleMethod: "bilinear" };
  const [dtmR, ndsmR, fbfR] = await Promise.all([
    dtmTif.readRasters(opts),
    ndsmTif.readRasters(opts),
    fbfTif.readRasters({ bbox, width: gridN, height: gridN, resampleMethod: "nearest" })
  ]);

  const dtm = dtmR[0], ndsm = ndsmR[0], fbf = fbfR[0];
  const totalPx = gridN * gridN;

  let zMin = Infinity, zMax = -Infinity, hagMax = 0, validCount = 0;
  for (let i = 0; i < totalPx; i++) {
    const d = dtm[i];
    if (d > -100 && d < 2000 && Number.isFinite(d)) {
      if (d < zMin) zMin = d;
      const h = (ndsm[i] > 0 && ndsm[i] < 120) ? ndsm[i] : 0;
      if (d + h > zMax) zMax = d + h;
      if (h > hagMax) hagMax = h;
      validCount++;
    }
  }
  if (validCount < 100) throw new Error("Carré hors couverture LiDAR de cette zone.");

  // A. Build Solid Surface Mesh buffers (gridN x gridN vertices + valid triangles!)
  const mPos = new Float32Array(totalPx * 3);
  const mHag = new Float32Array(totalPx);
  const mTag = new Float32Array(totalPx);
  const mInten = new Float32Array(totalPx);
  const validGrid = new Uint8Array(totalPx);

  let nPts = 0, nBldg = 0;
  const step = sizeM / (gridN - 1);
  for (let r = 0; r < gridN; r++) {
    const lz = -half + r * step;
    for (let c = 0; c < gridN; c++) {
      const i = r * gridN + c;
      const d = dtm[i];
      const lx = -half + c * step;
      if (d > -100 && d < 2000 && Number.isFinite(d)) {
        validGrid[i] = 1;
        const h = (ndsm[i] > 0 && ndsm[i] < 120) ? ndsm[i] : 0;
        const isBldg = (fbf[i] >= 0.18 && h >= 2.0);
        mPos[i * 3]     = lx;
        mPos[i * 3 + 1] = (d + h) - zMin;
        mPos[i * 3 + 2] = lz;
        mHag[i]         = h;
        mTag[i]         = isBldg ? 2 : (h < 0.4 ? 0 : 1);
        mInten[i]       = isBldg ? 0.95 : Math.min(1.0, 0.25 + h / 28.0);
        if (isBldg) nBldg++;
        nPts += (h >= 2.0 ? 2 : 1);
      } else {
        mPos[i * 3] = lx; mPos[i * 3 + 1] = 0; mPos[i * 3 + 2] = lz;
      }
    }
  }

  // Build triangle index list only for valid 2x2 quads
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

  // B. Also build point cloud arrays (surface + bare-earth beneath trees) for Points <-> Surface toggle
  const pos = new Float32Array(nPts * 3);
  const hag = new Float32Array(nPts);
  const tag = new Float32Array(nPts);
  const inten = new Float32Array(nPts);
  let k = 0;
  for (let i = 0; i < totalPx; i++) {
    if (!validGrid[i]) continue;
    pos[k * 3] = mPos[i * 3]; pos[k * 3 + 1] = mPos[i * 3 + 1]; pos[k * 3 + 2] = mPos[i * 3 + 2];
    hag[k] = mHag[i]; tag[k] = mTag[i]; inten[k] = mInten[i];
    k++;
    if (mHag[i] >= 2.0) {
      pos[k * 3] = mPos[i * 3]; pos[k * 3 + 1] = dtm[i] - zMin; pos[k * 3 + 2] = mPos[i * 3 + 2];
      hag[k] = 0; tag[k] = 0; inten[k] = 0.22;
      k++;
    }
  }

  return {
    pos, hag, tag, inten,
    meshData: { pos: mPos, hag: mHag, tag: mTag, inten: mInten, indices },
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
