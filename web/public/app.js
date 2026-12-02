import { DigitalTwinController } from "/twin3d.js?v=10";
import { fetchCogSquarePoints, squareGeoJSON } from "/cog3d.js?v=10";
import { PointCloudViewer } from "/viewer3d.js?v=10";

const R2_BASE = "https://lidar3d-data.thierrystpierre.com";

const LAYER_GROUPS = [
  {
    title: "Haute résolution 1 m (échelle de l\x27arbre)",
    items: [
      { id: "chm_1m",  label: "Canopée 1 m",  sub: "nDSM / CHM", unit: "m", grad: "linear-gradient(90deg,#121622,#231e52,#20528a,#189286,#48c662,#b8e84c,#f8f9a5)" },
      { id: "dtm_1m",  label: "Terrain 1 m",  sub: "DTM + ombrage", unit: "m", grad: "linear-gradient(90deg,#203e5f,#2e7262,#7ca65e,#ceba74,#b07656,#fafafa)" }
    ]
  },
  {
    title: "Structure verticale 10 m (NASA WERK)",
    items: [
      { id: "p95_10m", label: "Hauteur P95",  sub: "95e percentile", unit: "m", grad: "linear-gradient(90deg,#121622,#231e52,#20528a,#189286,#48c662,#b8e84c,#f8f9a5)" },
      { id: "p50_10m", label: "Hauteur P50",  sub: "Médiane 1ers ret.", unit: "m", grad: "linear-gradient(90deg,#121622,#231e52,#20528a,#189286,#48c662,#b8e84c,#f8f9a5)" },
      { id: "std_10m", label: "Complexité σ", sub: "Écart-type haut.", unit: "m", grad: "linear-gradient(90deg,#121224,#4c1c8e,#a83494,#ee7a56,#fcec8e)" },
      { id: "cc6_10m", label: "Couvert ≥2 m", sub: "CC6 (1ers ret.)", unit: "%", grad: "linear-gradient(90deg,#141822,#183e4e,#1c7660,#4ab058,#c0ee70)" }
    ]
  },
  {
    title: "Combustibles feu de forêt (strates)",
    items: [
      { id: "cc4_10m", label: "Échelle 2–4 m", sub: "Ladder fuels CC4", unit: "%", grad: "linear-gradient(90deg,#12101c,#441454,#9e2a62,#e25c34,#fcb230,#fff5b4)" },
      { id: "cc5_10m", label: "Strate 4–8 m",  sub: "Interméd. CC5", unit: "%", grad: "linear-gradient(90deg,#12101c,#441454,#9e2a62,#e25c34,#fcb230,#fff5b4)" }
    ]
  },
  {
    title: "Topographie, bâti & métadonnées",
    items: [
      { id: "slp_10m", label: "Pente",         sub: "Degrés (SLP)", unit: "°", grad: "linear-gradient(90deg,#100e1a,#521870,#ac3070,#f06c48,#fce898)" },
      { id: "asp_10m", label: "Orientation",   sub: "Azimut (ASP)", unit: "°", grad: "linear-gradient(90deg,#3880e0,#48c494,#f2a848,#c44e94,#3880e0)" },
      { id: "fbf_10m", label: "Bâtiments",     sub: "Fraction (FBF)", unit: "frac", grad: "linear-gradient(90deg,#141822,#5ca8ff,#bae0ff,#ffffff)" },
      { id: "year_10m",label: "Année LiDAR",   sub: "Campagne MRNF", unit: "an", grad: "linear-gradient(90deg,#3a5cbc,#2ebaa2,#f8ce48)" }
    ]
  }
];

const SEASON_LABELS = { 1: "Printemps", 2: "Été (leaf-on)", 3: "Automne", 4: "Mixte" };

const state = {
  catalog: null,
  zoneId: null,
  layerId: "chm_1m",
  opacity: 0.90,
  terrain3d: true,
  basemap: "satellite",
  inspectCubes: {},
  markers: [],
  viewer3d: null,
  hoverInspect: true,
  pickSquareMode: false,
  squareSizeM: 900,
  userLonLat: null,
  gpsWatchId: null,
  twin: null
};

const $ = (id) => document.getElementById(id);

function setStatus(msg) {
  $("status-text").textContent = msg;
}

function lonLatToMercator(lon, lat) {
  const x = lon * 20037508.34 / 180.0;
  const y = Math.log(Math.tan((90.0 + lat) * Math.PI / 360.0)) / (Math.PI / 180.0) * 20037508.34 / 180.0;
  return [x, y];
}

// Initialize MapLibre GL map
const map = new maplibregl.Map({
  container: "map",
  style: {
    version: 8,
    sources: {
      "sat": {
        type: "raster",
        tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"],
        tileSize: 256,
        attribution: "Esri World Imagery"
      },
      "dark": {
        type: "raster",
        tiles: ["https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png"],
        tileSize: 256,
        attribution: "CARTO"
      },
      "aws-terrarium": {
        type: "raster-dem",
        tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
        encoding: "terrarium",
        tileSize: 256,
        maxzoom: 14
      }
    },
    layers: [
      { id: "basemap-sat", type: "raster", source: "sat", layout: { visibility: "visible" } },
      { id: "basemap-dark", type: "raster", source: "dark", layout: { visibility: "none" } }
    ],
    terrain: { source: "aws-terrarium", exaggeration: 1.4 }
  },
  center: [-72.92, 46.715],
  zoom: 11.4,
  pitch: 52,
  bearing: -18,
  maxPitch: 75
});

map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "bottom-right");
const geolocate = new maplibregl.GeolocateControl({
  positionOptions: { enableHighAccuracy: true, timeout: 12000 },
  trackUserLocation: true,
  showUserHeading: true,
  showAccuracyCircle: true
});
map.addControl(geolocate, "bottom-right");
map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");

function buildLayerButtons() {
  const host = $("layer-groups");
  host.innerHTML = "";
  for (const grp of LAYER_GROUPS) {
    const t = document.createElement("div");
    t.className = "layer-grp-title";
    t.textContent = grp.title;
    host.appendChild(t);
    const grid = document.createElement("div");
    grid.className = "layer-grid";
    for (const item of grp.items) {
      const btn = document.createElement("button");
      btn.className = "layer-btn" + (item.id === state.layerId ? " active" : "");
      btn.dataset.layer = item.id;
      btn.innerHTML = `${item.label}<small>${item.sub}</small>`;
      btn.addEventListener("click", () => { selectLayer(item.id); if (window.innerWidth <= 900) { $("panel-left").classList.add("mobile-collapsed"); $("mobile-bar")?.classList.remove("hidden"); } });
      grid.appendChild(btn);
    }
    host.appendChild(grid);
  }
}

function findLayerMeta(id) {
  for (const g of LAYER_GROUPS) {
    for (const it of g.items) if (it.id === id) return it;
  }
  return LAYER_GROUPS[0].items[0];
}

function updateLegend() {
  const z = state.catalog.zones[state.zoneId];
  const lspec = z.web_layers[state.layerId];
  const lmeta = findLayerMeta(state.layerId);
  $("legend-title").textContent = `${lmeta.label} (${lmeta.sub})`;
  $("legend-unit").textContent = lmeta.unit;
  $("legend-bar").style.background = lmeta.grad;
  const lo = lspec.min, hi = lspec.max, mid = Math.round((lo + hi) * 5) / 10;
  $("legend-min").textContent = lo;
  $("legend-mid").textContent = mid;
  $("legend-max").textContent = hi;
  if ($("mbar-title")) {
    $("mbar-title").textContent = `${lmeta.label} (${lmeta.unit})`;
    $("mbar-zone").textContent = z.short_label;
    $("mbar-grad").style.background = lmeta.grad;
    $("mbar-min").textContent = lo;
    $("mbar-mid").textContent = mid;
    $("mbar-max").textContent = hi;
  }
}

function applyOverlay() {
  const z = state.catalog.zones[state.zoneId];
  const lspec = z.web_layers[state.layerId];
  if (map.getLayer("qc3d-overlay-layer")) map.removeLayer("qc3d-overlay-layer");
  if (map.getSource("qc3d-overlay")) map.removeSource("qc3d-overlay");

  map.addSource("qc3d-overlay", {
    type: "image",
    url: lspec.url,
    coordinates: z.coordinates_wgs84
  });
  const beforeId = map.getLayer("pick-square-fill") ? "pick-square-fill" : undefined;
  map.addLayer({
    id: "qc3d-overlay-layer",
    type: "raster",
    source: "qc3d-overlay",
    paint: {
      "raster-opacity": state.opacity,
      "raster-fade-duration": 180
    }
  }, beforeId);
  updateLegend();
}

function selectLayer(layerId) {
  state.layerId = layerId;
  document.querySelectorAll(".layer-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.layer === layerId);
  });
  applyOverlay();
}

async function ensureInspectCube(zoneId) {
  if (state.inspectCubes[zoneId]) return state.inspectCubes[zoneId];
  const info = state.catalog.zones[zoneId].inspect;
  const res = await fetch(info.url);
  const ds = new DecompressionStream("gzip");
  const ab = await new Response(res.body.pipeThrough(ds)).arrayBuffer();
  const arr = new Int16Array(ab);
  const cube = { ...info, data: arr };
  state.inspectCubes[zoneId] = cube;
  return cube;
}

function sampleInspect(zoneId, lon, lat) {
  const cube = state.inspectCubes[zoneId];
  if (!cube) return null;
  const [mx, my] = lonLatToMercator(lon, lat);
  const [x0, y0, x1, y1] = cube.mercator_bbox;
  if (mx < x0 || mx > x1 || my < y0 || my > y1) return null;
  const col = Math.floor((mx - x0) / (x1 - x0) * cube.width);
  const row = Math.floor((y1 - my) / (y1 - y0) * cube.height);
  if (col < 0 || col >= cube.width || row < 0 || row >= cube.height) return null;
  const plane = cube.width * cube.height;
  const idx = row * cube.width + col;
  const out = {};
  for (let c = 0; c < cube.channels.length; c++) {
    const raw = cube.data[c * plane + idx];
    const ch = cube.channels[c];
    out[ch.name] = (raw === cube.nodata) ? null : (raw / ch.scale);
  }
  if (out.DTM === null) return null;
  return out;
}

function renderProfileSvg(v) {
  const svg = $("profile-svg");
  const keys = ["P10", "P25", "P50", "P75", "P90", "P95", "P99"];
  const vals = keys.map((k) => v[k] ?? 0);
  const maxH = Math.max(20, ...vals, 5);
  const W = 280, H = 128, padL = 28, padR = 10, padT = 12, padB = 22;
  const pw = W - padL - padR, ph = H - padT - padB;

  let html = "";
  for (const hTick of [0, Math.round(maxH / 2), Math.round(maxH)]) {
    const y = padT + ph * (1 - hTick / maxH);
    html += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,0.08)" />`;
    html += `<text x="${padL - 4}" y="${y + 3}" text-anchor="end" fill="#8895a8" font-size="9" font-family="JetBrains Mono">${hTick}</text>`;
  }

  const pts = vals.map((val, i) => {
    const x = padL + (i / (keys.length - 1)) * pw;
    const y = padT + ph * (1 - Math.max(0, val) / maxH);
    return [x, y, val];
  });
  const area = `M ${pts[0][0]} ${padT + ph} ` + pts.map((p) => `L ${p[0]} ${p[1]}`).join(" ") + ` L ${pts[pts.length - 1][0]} ${padT + ph} Z`;
  const line = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p[0]} ${p[1]}`).join(" ");

  html += `<defs><linearGradient id="pg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#42e88a" stop-opacity="0.55"/><stop offset="100%" stop-color="#5b2c98" stop-opacity="0.06"/></linearGradient></defs>`;
  html += `<path d="${area}" fill="url(#pg)" />`;
  html += `<path d="${line}" fill="none" stroke="#42e88a" stroke-width="2.2" />`;
  pts.forEach((p, i) => {
    html += `<circle cx="${p[0]}" cy="${p[1]}" r="3" fill="#fff" stroke="#42e88a" stroke-width="1.5" />`;
    html += `<text x="${p[0]}" y="${H - 6}" text-anchor="middle" fill="#9aa4b5" font-size="8.5" font-family="JetBrains Mono">${keys[i]}</text>`;
  });
  svg.innerHTML = html;
}

function updateInspector(lon, lat) {
  const v = sampleInspect(state.zoneId, lon, lat);
  if (!v) return;
  $("inspect-hint").classList.add("hidden");
  $("inspect-body").classList.remove("hidden");

  $("ins-coords").textContent = `${lat.toFixed(5)}° N, ${Math.abs(lon).toFixed(5)}° O`;
  $("ins-dtm").textContent = `${v.DTM.toFixed(1)} m`;
  $("ins-chm").textContent = v.nDSM !== null ? `${v.nDSM.toFixed(1)} m` : "—";
  $("ins-slp").textContent = `${(v.SLP ?? 0).toFixed(1)}° / ${Math.round(v.ASP ?? 0)}°`;
  $("ins-fbf").textContent = `${((v.FBF ?? 0) * 100).toFixed(1)} %`;
  $("ins-std").textContent = `σ = ${(v.STD ?? 0).toFixed(2)} m`;

  renderProfileSvg(v);

  const cc6 = v.CC6 ?? 0, cc5 = v.CC5 ?? 0, cc4 = v.CC4 ?? 0;
  $("bar-cc6").style.width = `${Math.min(100, cc6)}%`;
  $("bar-cc5").style.width = `${Math.min(100, cc5)}%`;
  $("bar-cc4").style.width = `${Math.min(100, cc4)}%`;
  $("val-cc6").textContent = `${cc6.toFixed(0)} %`;
  $("val-cc5").textContent = `${cc5.toFixed(0)} %`;
  $("val-cc4").textContent = `${cc4.toFixed(0)} %`;

  // Qualitative vertical fuel continuity indicator
  const badge = $("ins-fuel-badge");
  if (cc4 >= 12 && cc6 >= 45) {
    badge.textContent = "Continuité élevée";
    badge.className = "fuel-badge fuel-high";
  } else if ((cc4 >= 5 || cc5 >= 15) && cc6 >= 25) {
    badge.textContent = "Continuité modérée";
    badge.className = "fuel-badge fuel-mod";
  } else {
    badge.textContent = "Continuité faible";
    badge.className = "fuel-badge fuel-low";
  }

  const yr = v.YEAR ? Math.round(v.YEAR) : "—";
  const sn = SEASON_LABELS[Math.round(v.SEASON || 0)] || "—";
  $("ins-meta").textContent = `Acquisition : ${yr} · Saison : ${sn} · P95=${(v.P95 ?? 0).toFixed(1)} m`;
}

async function selectZone(zoneId, fly = true) {
  state.zoneId = zoneId;
  const z = state.catalog.zones[zoneId];
  document.querySelectorAll(".zone-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.zone === zoneId);
  });

  const qa10 = z.qa_checks["10m"];
  $("zone-summary").innerHTML =
    `<b>${z.n_tiles_1km} km²</b> · ${z.n_buildings.toLocaleString("fr-CA")} bâtiments · ` +
    `P95 méd. <b>${qa10.p95_median_m} m</b> · Couvert ≥2 m <b>${qa10.cc6_ge2m_mean_pct} %</b> · ` +
    `Années ${z.year_range[0]}–${z.year_range[1]}`;

  $("link-stac").href = z.stac_item_url;
  $("link-qa").href = `${R2_BASE}/${zoneId}/qa_report.json`;
  $("link-copc").href = z.scene3d.url_copc;

  applyOverlay();

  if (fly) {
    const c = z.coordinates_wgs84;
    const lon = (c[0][0] + c[2][0]) / 2;
    const lat = (c[0][1] + c[2][1]) / 2;
    map.flyTo({ center: [lon, lat], zoom: zoneId === "mauricie" ? 11.7 : 11.1, pitch: state.terrain3d ? 54 : 0, bearing: -16, speed: 1.3 });
  }

  setStatus(`Chargement du cube vertical ${z.label}…`);
  await ensureInspectCube(zoneId);
  setStatus(`${z.label} prêt · 55 COG (1 m / 10 m / 30 m) + scène 3D`);
}

function addWuiMarkers() {
  state.markers.forEach((m) => m.remove());
  state.markers = [];
  for (const [zid, z] of Object.entries(state.catalog.zones)) {
    if (!z.scene3d) continue;
    const el = document.createElement("button");
    el.className = "wui-marker";
    el.textContent = `✦ Scène 3D WUI · ${z.short_label}`;
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      open3DModal(zid);
    });
    const mk = new maplibregl.Marker({ element: el })
      .setLngLat(z.scene3d.center_wgs84)
      .addTo(map);
    state.markers.push(mk);
  }
}

async function open3DModal(zoneId) {
  const modal = $("modal-3d");
  modal.classList.remove("hidden");
  $("v3d-scene-select").value = zoneId;
  const z = state.catalog.zones[zoneId];
  const meta = z.scene3d;
  const isMob = window.innerWidth <= 900;
  $("v3d-title").textContent = isMob
    ? `${z.short_label} · 3D (${meta.window_m} m)`
    : `${z.label} — Interface forêt-urbain (${meta.window_m} × ${meta.window_m} m)`;
  const statStr = `${meta.n_points_web.toLocaleString("fr-CA")} pts WebGL · ${meta.n_building_points.toLocaleString("fr-CA")} pts bâtis · P99 ${meta.hag_p99_m} m`;
  $("v3d-stats").textContent = statStr;
  if ($("v3d-stats-mobile")) $("v3d-stats-mobile").textContent = statStr;
  $("v3d-download-copc").href = meta.url_copc;
  if ($("v3d-download-copc-m")) $("v3d-download-copc-m").href = meta.url_copc;
  if (isMob && $("v3d-controls")) $("v3d-controls").classList.add("mobile-collapsed");

  if (!state.viewer3d) {
    state.viewer3d = new PointCloudViewer($("canvas-3d-host"));
  }
  const loader = $("v3d-loading");
  loader.classList.remove("hidden");
  try {
    if (state.twin) state.twin.dispose();
    $("v3d-twin-row")?.classList.add("hidden");
    $("v3d-pick-card")?.classList.add("hidden");
    await state.viewer3d.loadScene(meta, (m) => { $("v3d-loading-msg").textContent = m; });
    $("v3d-style-row")?.classList.add("hidden");
    state.viewer3d.setPointSize(parseFloat($("v3d-ptsize").value));
    state.viewer3d.setZExag(parseFloat($("v3d-zexag").value));
    if (state.userLonLat) state.viewer3d.setUserLocation(state.userLonLat[0], state.userLonLat[1], false);
  } catch (e) {
    $("v3d-loading-msg").textContent = `Erreur de chargement 3D : ${e.message}`;
    return;
  }
  loader.classList.add("hidden");
}


async function openCogSquare3D(zoneId, lon, lat, sizeM = 1200) {
  const modal = $("modal-3d");
  modal.classList.remove("hidden");
  $("v3d-scene-select").value = zoneId;
  const z = state.catalog.zones[zoneId];
  const isMob = window.innerWidth <= 900;
  $("v3d-title").textContent = isMob
    ? `${z.short_label} · Carré ${sizeM/1000} km`
    : `${z.label} — Carré 3D à la volée (${sizeM} × ${sizeM} m depuis COG 1 m)`;
  $("v3d-download-copc").href = `${R2_BASE}/${zoneId}/cog_1m/QC3D.${zoneId}.NDSM.1m.tif`;
  if ($("v3d-download-copc-m")) $("v3d-download-copc-m").href = `${R2_BASE}/${zoneId}/cog_1m/QC3D.${zoneId}.NDSM.1m.tif`;
  if (isMob && $("v3d-controls")) $("v3d-controls").classList.add("mobile-collapsed");

  if (!state.viewer3d) state.viewer3d = new PointCloudViewer($("canvas-3d-host"));
  const loader = $("v3d-loading");
  loader.classList.remove("hidden");
  try {
    const res = await fetchCogSquarePoints(zoneId, lon, lat, sizeM, (m) => { $("v3d-loading-msg").textContent = m; });
    const meta = res.meta;
    const statStr = `${meta.n_points_web.toLocaleString("fr-CA")} pts 3D (COG 1 m R2) · ${meta.n_building_points.toLocaleString("fr-CA")} pts bâtis · ${lat.toFixed(4)}°N, ${Math.abs(lon).toFixed(4)}°O`;
    $("v3d-stats").textContent = statStr;
    if ($("v3d-stats-mobile")) $("v3d-stats-mobile").textContent = statStr;
    if (state.twin) state.twin.dispose();
    $("v3d-twin-row")?.classList.add("hidden");
    $("v3d-pick-card")?.classList.add("hidden");
    await state.viewer3d.loadCogSquare(res);
    $("v3d-style-row")?.classList.remove("hidden");
    $("btn-style-mesh")?.classList.add("active");
    $("btn-style-pts")?.classList.remove("active");
    state.viewer3d.setPointSize(Math.max(2.4, parseFloat($("v3d-ptsize").value)));
    state.viewer3d.setZExag(parseFloat($("v3d-zexag").value));
    if (state.userLonLat) state.viewer3d.setUserLocation(state.userLonLat[0], state.userLonLat[1], false);
  } catch (e) {
    $("v3d-loading-msg").textContent = `Impossible d'ouvrir ce carré : ${e.message}`;
    return;
  }
  loader.classList.add("hidden");
}


async function openUqtrDigitalTwin() {
  const modal = $("modal-3d");
  modal.classList.remove("hidden");
  const isMob = window.innerWidth <= 900;
  $("v3d-title").textContent = isMob ? "Jumeau 3D · UQTR & Boisé" : "Jumeau Numérique 3D — Campus & Boisé de l'UQTR (Bâtiments + Arbres cliquables)";
  $("v3d-style-row")?.classList.add("hidden");
  $("v3d-twin-row")?.classList.remove("hidden");
  $("v3d-pick-card")?.classList.add("hidden");
  if (isMob && $("v3d-controls")) $("v3d-controls").classList.add("mobile-collapsed");

  if (!state.viewer3d) state.viewer3d = new PointCloudViewer($("canvas-3d-host"));
  if (state.twin) state.twin.dispose();

  state.twin = new DigitalTwinController(
    state.viewer3d,
    (sel) => {
      const card = $("v3d-pick-card");
      card.classList.remove("hidden");
      if (sel.type === "tree") {
        const t = sel.data;
        const wui = t.distBldg < 15.0;
        $("pick-kicker").textContent = wui ? "⚠ ARBRE INTERFACE FEU WUI (< 15 m)" : "🌲 ARBRE INDIVIDUEL · BOISÉ UQTR";
        $("pick-kicker").style.color = wui ? "#fb7185" : "#7ef7b4";
        $("pick-title").textContent = `Arbre #${t.id} — Hauteur ${t.h.toFixed(1)} m`;
        $("pick-grid").innerHTML = `
          <div class="kpi"><span class="k-lbl">Hauteur cime</span><strong>${t.h.toFixed(1)} m</strong></div>
          <div class="kpi"><span class="k-lbl">Diam. couronne</span><strong>${(t.r * 2).toFixed(1)} m</strong></div>
          <div class="kpi"><span class="k-lbl">Carbone estimé</span><strong>${Math.round(t.carbonKg)} kg C</strong></div>
          <div class="kpi"><span class="k-lbl">Dist. bâtiment</span><strong>${t.distBldg.toFixed(1)} m</strong></div>`;
        $("pick-note").textContent = `Sol DTM : ${(state.twin.manifest.z_base_m + t.z0).toFixed(1)} m · Allométrie Jucker et al. (2017) · Cliquez un autre arbre ou pavillon !`;
      } else {
        const b = sel.data;
        $("pick-kicker").textContent = "🏛 BÂTIMENT 3D EXTRUDÉ (RefBati)";
        $("pick-kicker").style.color = "#38bdf8";
        $("pick-title").textContent = `Bâtiment #${b.id} — Toit à ${b.h.toFixed(1)} m`;
        $("pick-grid").innerHTML = `
          <div class="kpi"><span class="k-lbl">Hauteur toit</span><strong>${b.h.toFixed(1)} m</strong></div>
          <div class="kpi"><span class="k-lbl">Emprise au sol</span><strong>${Math.round(b.area).toLocaleString("fr-CA")} m²</strong></div>
          <div class="kpi"><span class="k-lbl">Altitude sol</span><strong>${(state.twin.manifest.z_base_m + b.z0).toFixed(1)} m</strong></div>
          <div class="kpi"><span class="k-lbl">Volume approx.</span><strong>${Math.round(b.area * b.h).toLocaleString("fr-CA")} m³</strong></div>`;
        $("pick-note").textContent = "Géométrie officielle RefBati + hauteur LiDAR 1 m (MRNF).";
      }
    },
    ({ total, nTiles, loading }) => {
      const el = $("v3d-lod-pill");
      if (!el) return;
      el.textContent = nTiles > 0
        ? `LOD1 actif : ${(total/1e6).toFixed(2)} M pts (${nTiles} tuiles HD${loading ? " …" : ""})`
        : `LOD0 : ${(total/1e6).toFixed(2)} M pts · Zoomez pour LOD1 (10 M)`;
    }
  );

  const loader = $("v3d-loading");
  loader.classList.remove("hidden");
  try {
    const m = await state.twin.load("/r2/uqtr/twin3d/twin_manifest.json", (msg) => { $("v3d-loading-msg").textContent = msg; });
    const statStr = `${m.n_buildings} bâtis 3D · ${m.n_trees.toLocaleString("fr-CA")} arbres cliquables (${m.total_carbon_tonnes.toLocaleString("fr-CA")} t C) · ${m.n_wui_trees_15m.toLocaleString("fr-CA")} WUI <15 m · Cliquez un arbre !`;
    $("v3d-stats").textContent = statStr;
    if ($("v3d-stats-mobile")) $("v3d-stats-mobile").textContent = statStr;
    $("v3d-download-copc").href = `${R2_BASE}/uqtr/scene3d/uqtr_wui.copc.laz`;
    if ($("v3d-download-copc-m")) $("v3d-download-copc-m").href = `${R2_BASE}/uqtr/scene3d/uqtr_wui.copc.laz`;
    if (state.userLonLat) state.viewer3d.setUserLocation(state.userLonLat[0], state.userLonLat[1], false);
  } catch (e) {
    $("v3d-loading-msg").textContent = `Erreur Jumeau 3D : ${e.message}`;
    return;
  }
  loader.classList.add("hidden");
}

async function boot() {
  buildLayerButtons();

  // Wire controls
  $("opacity-slider").addEventListener("input", (e) => {
    state.opacity = parseInt(e.target.value, 10) / 100;
    $("opacity-val").textContent = `${e.target.value} %`;
    if (map.getLayer("qc3d-overlay-layer")) {
      map.setPaintProperty("qc3d-overlay-layer", "raster-opacity", state.opacity);
    }
  });

  $("btn-terrain-3d").addEventListener("click", (e) => {
    state.terrain3d = !state.terrain3d;
    e.target.classList.toggle("active", state.terrain3d);
    map.setTerrain(state.terrain3d ? { source: "aws-terrarium", exaggeration: 1.4 } : null);
    map.easeTo({ pitch: state.terrain3d ? 54 : 0, duration: 600 });
  });

  $("btn-basemap").addEventListener("click", (e) => {
    state.basemap = state.basemap === "satellite" ? "dark" : "satellite";
    e.target.textContent = state.basemap === "satellite" ? "Satellite" : "Fond sombre";
    map.setLayoutProperty("basemap-sat", "visibility", state.basemap === "satellite" ? "visible" : "none");
    map.setLayoutProperty("basemap-dark", "visibility", state.basemap === "dark" ? "visible" : "none");
  });

  $("chk-hover").addEventListener("change", (e) => { state.hoverInspect = e.target.checked; });
  $("btn-open-3d").addEventListener("click", () => open3DModal(state.zoneId));

  // Live GPS on MapLibre + sync to 3D beacon
  geolocate.on("geolocate", (pos) => {
    const lon = pos.coords.longitude, lat = pos.coords.latitude;
    state.userLonLat = [lon, lat];
    updateInspector(lon, lat);
    if (state.viewer3d && !$("modal-3d").classList.contains("hidden")) {
      state.viewer3d.setUserLocation(lon, lat, false);
    }
  });

  // 3D "◎ Ma position" button: locates user directly inside the 3D forest point cloud!
  $("btn-v3d-gps")?.addEventListener("click", () => {
    if (!navigator.geolocation) {
      alert("Géolocalisation non disponible sur cet appareil.");
      return;
    }
    const btn = $("btn-v3d-gps");
    btn.classList.add("active");
    const onPos = (pos) => {
      const lon = pos.coords.longitude, lat = pos.coords.latitude;
      state.userLonLat = [lon, lat];
      if (!state.viewer3d) return;
      const res = state.viewer3d.setUserLocation(lon, lat, true);
      if (res.inside) {
        const msg = `◎ Position GPS active dans la scène (±${Math.round(pos.coords.accuracy)} m)`;
        $("v3d-stats").textContent = msg;
        if ($("v3d-stats-mobile")) $("v3d-stats-mobile").textContent = msg;
      } else {
        const km = (res.distM / 1000).toFixed(1);
        const msg = `Position GPS à ${km} km hors de ce bloc — utilisez « ⊞ Carré → 3D » sur votre position !`;
        $("v3d-stats").textContent = msg;
        if ($("v3d-stats-mobile")) $("v3d-stats-mobile").textContent = msg;
      }
    };
    navigator.geolocation.getCurrentPosition(onPos, (err) => {
      btn.classList.remove("active");
      alert("Impossible d'obtenir la position GPS : " + err.message);
    }, { enableHighAccuracy: true, timeout: 12000 });
    if (state.gpsWatchId === null) {
      state.gpsWatchId = navigator.geolocation.watchPosition((pos) => {
        state.userLonLat = [pos.coords.longitude, pos.coords.latitude];
        if (state.viewer3d && !$("modal-3d").classList.contains("hidden")) {
          state.viewer3d.setUserLocation(pos.coords.longitude, pos.coords.latitude, false);
        }
      }, () => {}, { enableHighAccuracy: true });
    }
  });

  $("btn-close-3d").addEventListener("click", () => { if (state.twin) state.twin.dispose(); $("modal-3d").classList.add("hidden"); });
  $("btn-open-twin")?.addEventListener("click", () => openUqtrDigitalTwin());
  $("btn-close-pick")?.addEventListener("click", () => $("v3d-pick-card").classList.add("hidden"));
  $("chk-twin-bldg")?.addEventListener("change", (e) => state.twin?.setBuildingsVisible(e.target.checked));
  $("chk-twin-wui")?.addEventListener("change", (e) => state.twin?.setWuiRingsVisible(e.target.checked));
  $("v3d-scene-select").addEventListener("change", (e) => open3DModal(e.target.value));

  document.querySelectorAll(".pal-btn").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll(".pal-btn").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      if (state.viewer3d) state.viewer3d.setMode(b.dataset.mode);
    });
  });

  $("v3d-edl")?.addEventListener("input", (e) => {
    $("v3d-edl-val").textContent = parseFloat(e.target.value).toFixed(1);
    if (state.viewer3d) state.viewer3d.setEdlStrength(parseFloat(e.target.value));
  });
  $("v3d-sun")?.addEventListener("input", (e) => {
    $("v3d-sun-val").textContent = `${e.target.value}°`;
    if (state.viewer3d) state.viewer3d.setSunAzimuth(parseFloat(e.target.value));
  });
  $("btn-style-mesh")?.addEventListener("click", () => {
    $("btn-style-mesh").classList.add("active");
    $("btn-style-pts").classList.remove("active");
    if (state.viewer3d) state.viewer3d.setRenderStyle("mesh");
  });
  $("btn-style-pts")?.addEventListener("click", () => {
    $("btn-style-pts").classList.add("active");
    $("btn-style-mesh").classList.remove("active");
    if (state.viewer3d) state.viewer3d.setRenderStyle("points");
  });

  $("v3d-ptsize").addEventListener("input", (e) => {
    $("v3d-ptsize-val").textContent = parseFloat(e.target.value).toFixed(1);
    if (state.viewer3d) state.viewer3d.setPointSize(parseFloat(e.target.value));
  });
  $("v3d-zexag").addEventListener("input", (e) => {
    $("v3d-zexag-val").textContent = `${parseFloat(e.target.value).toFixed(1)}×`;
    if (state.viewer3d) state.viewer3d.setZExag(parseFloat(e.target.value));
    if (state.twin) state.twin.applyZExag(parseFloat(e.target.value));
  });
  document.querySelectorAll(".cam-btn").forEach((b) => {
    b.addEventListener("click", () => { if (state.viewer3d) state.viewer3d.setCamera(b.dataset.cam); });
  });

  // Mobile drawer toggles
  const toggleLayers = (open) => {
    const p = $("panel-left");
    const isOpen = open !== undefined ? open : p.classList.contains("mobile-collapsed");
    p.classList.toggle("mobile-collapsed", !isOpen);
    $("mobile-bar")?.classList.toggle("hidden", isOpen);
  };
  $("btn-mobile-layers")?.addEventListener("click", () => toggleLayers());
  $("btn-close-layers")?.addEventListener("click", () => toggleLayers(false));
  $("mobile-bar")?.addEventListener("click", () => toggleLayers(true));
  $("btn-close-inspect")?.addEventListener("click", () => $("panel-right").classList.add("mobile-hidden"));

  $("btn-terrain-3d-m")?.addEventListener("click", () => {
    $("btn-terrain-3d").click();
    $("btn-terrain-3d-m").classList.toggle("active", state.terrain3d);
  });
  $("btn-basemap-m")?.addEventListener("click", () => {
    $("btn-basemap").click();
    $("btn-basemap-m").textContent = state.basemap === "satellite" ? "Sat" : "Sombre";
  });

  $("btn-v3d-drawer")?.addEventListener("click", () => $("v3d-controls").classList.toggle("mobile-collapsed"));
  $("btn-v3d-drawer-close")?.addEventListener("click", () => $("v3d-controls").classList.add("mobile-collapsed"));

  // Live square preview source for "⊞ Carré -> 3D"
  map.addSource("pick-square", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addLayer({ id: "pick-square-fill", type: "fill", source: "pick-square", paint: { "fill-color": "#ff4d6d", "fill-opacity": 0.22 } });
  map.addLayer({ id: "pick-square-halo", type: "line", source: "pick-square", paint: { "line-color": "#ffffff", "line-width": 6, "line-opacity": 0.85 } });
  map.addLayer({ id: "pick-square-line", type: "line", source: "pick-square", paint: { "line-color": "#ff3b6b", "line-width": 3 } });

  const setPickMode = (on) => {
    state.pickSquareMode = on;
    $("btn-pick-square")?.classList.toggle("active", on);
    map.getCanvas().style.cursor = on ? "crosshair" : "";
    if (!on) map.getSource("pick-square")?.setData({ type: "FeatureCollection", features: [] });
    setStatus(on ? "Cliquez n'importe où dans la zone pour ouvrir ce carré (900 × 900 m (1 m natif)) en 3D !" : `${state.catalog.zones[state.zoneId].label} prêt`);
  };
  $("btn-pick-square")?.addEventListener("click", () => setPickMode(!state.pickSquareMode));

  map.on("click", (e) => {
    if (state.pickSquareMode) {
      setPickMode(false);
      openCogSquare3D(state.zoneId, e.lngLat.lng, e.lngLat.lat, state.squareSizeM);
      return;
    }
    const hit = sampleInspect(state.zoneId, e.lngLat.lng, e.lngLat.lat);
    if (hit) {
      updateInspector(e.lngLat.lng, e.lngLat.lat);
      if (window.innerWidth <= 900) {
        toggleLayers(false);
        $("panel-right").classList.remove("mobile-hidden");
      }
    }
  });
  map.on("mousemove", (e) => {
    if (state.pickSquareMode) {
      map.getSource("pick-square")?.setData(squareGeoJSON(e.lngLat.lng, e.lngLat.lat, state.squareSizeM));
      return;
    }
    if (window.innerWidth > 900 && state.hoverInspect) updateInspector(e.lngLat.lng, e.lngLat.lat);
  });

  // Fetch live R2 pilot catalog
  const res = await fetch(`${R2_BASE}/catalog.json?v=${Date.now()}`);
  state.catalog = await res.json();

  const zHost = $("zone-tabs");
  const zSel = $("v3d-scene-select");
  zHost.innerHTML = "";
  zSel.innerHTML = "";
  const zIds = Object.keys(state.catalog.zones);
  for (const zid of zIds) {
    const z = state.catalog.zones[zid];
    const btn = document.createElement("button");
    btn.className = "zone-btn";
    btn.dataset.zone = zid;
    btn.innerHTML = `<strong>${z.short_label}</strong><span>${z.density_label}</span>`;
    btn.addEventListener("click", () => selectZone(zid, true));
    zHost.appendChild(btn);

    const opt = document.createElement("option");
    opt.value = zid;
    opt.textContent = z.short_label;
    zSel.appendChild(opt);
  }

  addWuiMarkers();
  await selectZone(zIds[0], true);
}

map.on("load", boot);
