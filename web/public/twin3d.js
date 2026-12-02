import * as THREE from "three";

async function fetchGzipArrayBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  const ds = new DecompressionStream("gzip");
  return await new Response(res.body.pipeThrough(ds)).arrayBuffer();
}

function decodePointBuffer(ab) {
  const n = ab.byteLength / 16;
  const dv = new DataView(ab);
  const pos = new Float32Array(n * 3);
  const hag = new Float32Array(n);
  const tag = new Float32Array(n);
  const inten = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 16;
    pos[i * 3]     = dv.getFloat32(o, true);
    pos[i * 3 + 1] = dv.getFloat32(o + 4, true);
    pos[i * 3 + 2] = dv.getFloat32(o + 8, true);
    hag[i]         = dv.getUint16(o + 12, true) * 0.01;
    tag[i]         = dv.getUint8(o + 14);
    inten[i]       = dv.getUint8(o + 15) / 255.0;
  }
  return { pos, hag, tag, inten, count: n };
}

export class DigitalTwinController {
  constructor(viewer, onSelectCallback, onLodStatus) {
    this.viewer = viewer;
    this.onSelect = onSelectCallback;
    this.onLodStatus = onLodStatus;
    this.manifest = null;
    this.buildings = [];
    this.trees = null; // Float32Array stride 7: lx, z0, lz, h, r, db, c_kg
    this.nTrees = 0;
    this.rootGroup = null;
    this.bldgGroup = null;
    this.terrainMesh = null;
    this.wuiRingsMesh = null;
    this.highlightGroup = null;
    this.lod1Group = null;
    this.lod1Loaded = new Map(); // id -> { points, count }
    this.lod1Loading = new Set();
    this.lodTimer = null;
    this.active = false;
    this.raycaster = new THREE.Raycaster();
    this.pointerDown = null;
    this._boundDown = (e) => { this.pointerDown = [e.clientX, e.clientY]; };
    this._boundUp = (e) => this.handleClick(e);
  }

  dispose() {
    this.active = false;
    if (this.lodTimer) { clearInterval(this.lodTimer); this.lodTimer = null; }
    const dom = this.viewer.renderer?.domElement;
    if (dom) {
      dom.removeEventListener("pointerdown", this._boundDown);
      dom.removeEventListener("pointerup", this._boundUp);
    }
    if (this.rootGroup && this.viewer.scene) {
      this.viewer.scene.remove(this.rootGroup);
      this.rootGroup.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) {
          if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose());
          else o.material.dispose();
        }
      });
    }
    this.rootGroup = null;
    this.bldgGroup = null;
    this.terrainMesh = null;
    this.wuiRingsMesh = null;
    this.highlightGroup = null;
    this.lod1Group = null;
    for (const e of this.lod1Loaded.values()) { if (e.inScene && this.viewer.scene) { this.viewer.scene.remove(e.points); e.points.geometry.dispose(); } }
    this.lod1Loaded.clear();
    this.lod1Loading.clear();
  }

  async load(manifestUrl, onProgress) {
    this.viewer.init();
    this.viewer.resize();
    this.dispose();
    this.viewer.clearGeometry();

    if (onProgress) onProgress("Chargement du manifeste Jumeau Numérique UQTR…");
    const mRes = await fetch(`${manifestUrl}?v=${Date.now()}`);
    if (!mRes.ok) throw new Error(`Manifest HTTP ${mRes.status}`);
    this.manifest = await mRes.json();
    const m = this.manifest;
    this.viewer.currentMeta = {
      zone: m.zone,
      window_m: m.window_m,
      center_wgs84: m.center_wgs84,
      z_base_m: m.z_base_m,
      z_max_rel_m: m.z_max_rel_m,
      hag_p99_m: m.hag_p99_m,
      is_twin: true
    };

    if (onProgress) onProgress(`Streaming 906 bâtiments 3D, ${m.n_trees.toLocaleString("fr-CA")} arbres et nuage LOD0 (${m.lod0_mb} Mo)…`);
    const [bldgAb, treesAb, terrAb, lod0Ab] = await Promise.all([
      fetchGzipArrayBuffer(m.urls.buildings),
      fetchGzipArrayBuffer(m.urls.trees),
      fetchGzipArrayBuffer(m.urls.terrain),
      fetchGzipArrayBuffer(m.urls.lod0)
    ]);

    this.buildings = JSON.parse(new TextDecoder().decode(bldgAb));
    this.trees = new Float32Array(treesAb);
    this.nTrees = this.trees.length / 7;
    const terrElev = new Float32Array(terrAb);
    const lod0 = decodePointBuffer(lod0Ab);

    if (onProgress) onProgress("Construction de la scène 3D (bâtiments vectoriels + orthophoto HD)…");

    // 1. Setup root group + lighting for architectural 3D buildings & terrain
    this.rootGroup = new THREE.Group();
    this.viewer.scene.add(this.rootGroup);

    const amb = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 1.05);
    const sun = new THREE.DirectionalLight(0xfff7ed, 1.45);
    sun.position.set(-450, 620, -380);
    const rim = new THREE.DirectionalLight(0x93c5fd, 0.45);
    rim.position.set(420, 260, 480);
    this.rootGroup.add(amb, sun, rim);
    this.sunLight = sun;

    // 2. Load crisp aerial Orthophoto texture first (shared by terrain + LOD0 + LOD1 points!)
    await this.viewer.attachOrthoTexture(this.viewer.currentMeta);

    // 3. Build solid bare-earth DTM terrain mesh draped with HD aerial Orthophoto!
    const tgN = m.terrain_grid_n;
    const tGeom = new THREE.PlaneGeometry(m.window_m, m.window_m, tgN - 1, tgN - 1);
    tGeom.rotateX(-Math.PI / 2);
    const tPos = tGeom.attributes.position.array;
    for (let i = 0; i < tgN * tgN; i++) {
      tPos[i * 3 + 1] = terrElev[i] - 0.15;
    }
    tGeom.computeVertexNormals();
    const tMat = new THREE.MeshStandardMaterial({
      map: this.viewer.orthoTex || null,
      color: 0xffffff,
      roughness: 0.92,
      metalness: 0.02
    });
    this.terrainMesh = new THREE.Mesh(tGeom, tMat);
    this.rootGroup.add(this.terrainMesh);

    // 4. Build 906 crisp extruded architectural 3D buildings with clean vertical walls + sharp roof edges!
    this.bldgGroup = new THREE.Group();
    const wallMat = new THREE.MeshStandardMaterial({
      color: 0xf1f5f9,
      roughness: 0.58,
      metalness: 0.08
    });
    const roofMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.48,
      metalness: 0.05
    });
    const edgeMat = new THREE.LineBasicMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.38 });

    for (const b of this.buildings) {
      if (!b.ring || b.ring.length < 3) continue;
      const shape = new THREE.Shape();
      // Shape is in (x, y) then rotated -PI/2 around X -> (x, 0, -y), so use y = -lz!
      shape.moveTo(b.ring[0][0], -b.ring[0][1]);
      for (let k = 1; k < b.ring.length; k++) {
        shape.lineTo(b.ring[k][0], -b.ring[k][1]);
      }
      shape.closePath();

      const extrude = new THREE.ExtrudeGeometry(shape, { depth: b.h, bevelEnabled: false, curveSegments: 1 });
      extrude.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(extrude, [roofMat, wallMat]);
      mesh.position.y = b.z0;
      mesh.userData = { building: b };
      this.bldgGroup.add(mesh);
    }
    this.rootGroup.add(this.bldgGroup);

    // 5. Build LOD0 vegetation + ground LiDAR point cloud using viewer's existing custom shader!
    const pGeom = new THREE.BufferGeometry();
    pGeom.setAttribute("position", new THREE.BufferAttribute(lod0.pos, 3));
    pGeom.setAttribute("aHag", new THREE.BufferAttribute(lod0.hag, 1));
    pGeom.setAttribute("aTag", new THREE.BufferAttribute(lod0.tag, 1));
    pGeom.setAttribute("aInten", new THREE.BufferAttribute(lod0.inten, 1));

    // Reuse viewer's shader setup via a lightweight helper call
    this.viewer.attachPointCloudDirect(pGeom, this.viewer.currentMeta);

    // 6. Prepare LOD1 progressive streaming group + WUI tree rings (initially hidden)
    this.lod1Group = new THREE.Group();
    this.rootGroup.add(this.lod1Group);
    this.buildWuiRings();

    this.highlightGroup = new THREE.Group();
    this.rootGroup.add(this.highlightGroup);

    // Sync Z exaggeration on rootGroup (scales buildings, terrain, LOD1, highlights uniformly with LOD0!)
    this.applyZExag(this.viewer.material ? this.viewer.material.uniforms.uZExag.value : 1.3);

    // Attach click picker for BOTH the 8,057 individual trees AND the 906 extruded buildings!
    const dom = this.viewer.renderer.domElement;
    dom.addEventListener("pointerdown", this._boundDown);
    dom.addEventListener("pointerup", this._boundUp);

    this.active = true;
    this.viewer.setCamera("hero");

    // Start automatic multi-LOD progressive streaming loop (checks camera distance every 700ms!)
    this.updateLodStreaming();
    this.lodTimer = setInterval(() => this.updateLodStreaming(), 700);
    return m;
  }

  applyZExag(v) {
    if (this.rootGroup) this.rootGroup.scale.y = v;
  }

  setBuildingsVisible(on) {
    if (this.bldgGroup) this.bldgGroup.visible = on;
  }

  setWuiRingsVisible(on) {
    if (this.wuiRingsMesh) this.wuiRingsMesh.visible = on;
  }

  buildWuiRings() {
    // Instanced glowing amber-red rings around all trees < 15m from a building!
    const wuiIdxs = [];
    for (let i = 0; i < this.nTrees; i++) {
      if (this.trees[i * 7 + 5] < 15.0) wuiIdxs.push(i);
    }
    const geom = new THREE.RingGeometry(0.75, 1.0, 14);
    geom.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xff4d4f, side: THREE.DoubleSide, transparent: true, opacity: 0.78
    });
    const inst = new THREE.InstancedMesh(geom, mat, wuiIdxs.length);
    const dummy = new THREE.Object3D();
    for (let k = 0; k < wuiIdxs.length; k++) {
      const o = wuiIdxs[k] * 7;
      const lx = this.trees[o], z0 = this.trees[o + 1], lz = this.trees[o + 2], h = this.trees[o + 3], r = this.trees[o + 4];
      dummy.position.set(lx, z0 + h * 0.82, lz);
      dummy.scale.set(r * 1.05, 1, r * 1.05);
      dummy.updateMatrix();
      inst.setMatrixAt(k, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.visible = false;
    this.wuiRingsMesh = inst;
    this.rootGroup.add(inst);
  }

  async updateLodStreaming() {
    if (!this.active || !this.manifest || !this.viewer.camera || !this.viewer.controls) return;
    const cam = this.viewer.camera.position;
    const tgt = this.viewer.controls.target;
    const camDist = cam.distanceTo(tgt);

    // Stream high-density LOD1 tiles whenever camera is zoomed within 620m of target!
    const wantIds = new Set();
    if (camDist < 620) {
      const scored = this.manifest.lod1_tiles
        .map((t) => ({ t, d: Math.hypot(t.cx - tgt.x, t.cz - tgt.z) }))
        .filter((x) => x.d < 460)
        .sort((a, b) => a.d - b.d)
        .slice(0, 4); // max 4 ultra-dense 400x400m tiles simultaneously (~2.4M extra detail pts!)
      for (const s of scored) wantIds.add(s.t.id);
    }

    // Unload tiles outside camera zone to keep GPU snappy
    for (const [id, entry] of this.lod1Loaded.entries()) {
      if (!wantIds.has(id)) {
        (entry.inScene ? this.viewer.scene : this.lod1Group).remove(entry.points);
        entry.points.geometry.dispose();
        this.lod1Loaded.delete(id);
      }
    }

    // Fetch missing wanted tiles in background
    for (const tile of this.manifest.lod1_tiles) {
      if (!wantIds.has(tile.id) || this.lod1Loaded.has(tile.id) || this.lod1Loading.has(tile.id)) continue;
      this.lod1Loading.add(tile.id);
      fetchGzipArrayBuffer(tile.url).then((ab) => {
        this.lod1Loading.delete(tile.id);
        if (!this.active) return;
        const dec = decodePointBuffer(ab);
        const g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(dec.pos, 3));
        g.setAttribute("aHag", new THREE.BufferAttribute(dec.hag, 1));
        g.setAttribute("aTag", new THREE.BufferAttribute(dec.tag, 1));
        g.setAttribute("aInten", new THREE.BufferAttribute(dec.inten, 1));
        // Share exact same ShaderMaterial as LOD0 (note: rootGroup already applies ZExag, so LOD1 uses viewer.scene directly!)
        const pts = new THREE.Points(g, this.viewer.material);
        // Put LOD1 points directly in viewer.scene (not scaled by rootGroup.scale.y because shader multiplies by uZExag!)
        this.viewer.scene.add(pts);
        this.lod1Loaded.set(tile.id, { points: pts, count: dec.count, inScene: true });
        this.reportLod();
      }).catch(() => { this.lod1Loading.delete(tile.id); });
    }
    this.reportLod();
  }

  reportLod() {
    if (!this.onLodStatus || !this.manifest) return;
    let extra = 0;
    for (const e of this.lod1Loaded.values()) extra += e.count;
    const total = this.manifest.lod0_points + extra;
    const nTiles = this.lod1Loaded.size;
    this.onLodStatus({ total, nTiles, loading: this.lod1Loading.size });
  }

  handleClick(e) {
    if (!this.active || !this.pointerDown) return;
    const moved = Math.hypot(e.clientX - this.pointerDown[0], e.clientY - this.pointerDown[1]);
    if (moved > 6) return; // was orbit drag, not click

    const rect = this.viewer.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(ndc, this.viewer.camera);

    // 1. Check extruded 3D buildings first
    let hitBldg = null;
    if (this.bldgGroup && this.bldgGroup.visible) {
      const hits = this.raycaster.intersectObjects(this.bldgGroup.children, false);
      if (hits.length > 0) hitBldg = { b: hits[0].object.userData.building, dist: hits[0].distance };
    }

    // 2. Fast analytical ray-to-tree intersection across all 8,057 individual trees (<1ms!)
    const zExag = this.rootGroup ? this.rootGroup.scale.y : 1.3;
    const ro = this.raycaster.ray.origin;
    const rd = this.raycaster.ray.direction;
    let bestTree = null, bestDist = Infinity;

    for (let i = 0; i < this.nTrees; i++) {
      const o = i * 7;
      const tx = this.trees[o], tz0 = this.trees[o + 1], tz = this.trees[o + 2];
      const th = this.trees[o + 3], tr = this.trees[o + 4];
      const cy = (tz0 + th * 0.65) * zExag;
      // Vector from ray origin to tree crown center
      const vx = tx - ro.x, vy = cy - ro.y, vz = tz - ro.z;
      const proj = vx * rd.x + vy * rd.y + vz * rd.z;
      if (proj < 5 || proj > bestDist) continue;
      // Perpendicular distance squared from ray to crown center
      const px = ro.x + rd.x * proj - tx;
      const py = ro.y + rd.y * proj - cy;
      const pz = ro.z + rd.z * proj - tz;
      const hitRad = Math.max(tr * 1.1, 3.0);
      if (px * px + pz * pz <= hitRad * hitRad && Math.abs(py) <= Math.max(th * 0.55 * zExag, 4.0)) {
        bestDist = proj;
        bestTree = {
          id: i + 1, lx: tx, z0: tz0, lz: tz, h: th, r: tr,
          distBldg: this.trees[o + 5], carbonKg: this.trees[o + 6]
        };
      }
    }

    if (bestTree && (!hitBldg || bestDist < hitBldg.dist)) {
      this.highlightTree(bestTree);
      if (this.onSelect) this.onSelect({ type: "tree", data: bestTree });
    } else if (hitBldg) {
      this.highlightBuilding(hitBldg.b);
      if (this.onSelect) this.onSelect({ type: "building", data: hitBldg.b });
    }
  }

  clearHighlight() {
    if (!this.highlightGroup) return;
    while (this.highlightGroup.children.length) {
      const c = this.highlightGroup.children.pop();
      c.geometry?.dispose();
      c.material?.dispose();
    }
  }

  highlightTree(t) {
    this.clearHighlight();
    // Luminous golden crown halo + vertical trunk marker
    const cyl = new THREE.Mesh(
      new THREE.CylinderGeometry(t.r, t.r * 0.85, t.h, 24, 1, true),
      new THREE.MeshBasicMaterial({ color: 0x42e88a, transparent: true, opacity: 0.24, side: THREE.DoubleSide })
    );
    cyl.position.set(t.lx, t.z0 + t.h * 0.5, t.lz);

    const ringTop = new THREE.Mesh(
      new THREE.RingGeometry(t.r * 0.9, t.r * 1.18, 32),
      new THREE.MeshBasicMaterial({ color: 0xfacc15, side: THREE.DoubleSide })
    );
    ringTop.rotation.x = -Math.PI / 2;
    ringTop.position.set(t.lx, t.z0 + t.h + 0.5, t.lz);

    const stem = new THREE.Mesh(
      new THREE.CylinderGeometry(0.35, 0.55, t.h + 2.0, 10),
      new THREE.MeshBasicMaterial({ color: 0xfacc15 })
    );
    stem.position.set(t.lx, t.z0 + t.h * 0.5 + 1.0, t.lz);

    this.highlightGroup.add(cyl, ringTop, stem);
  }

  highlightBuilding(b) {
    this.clearHighlight();
    const shape = new THREE.Shape();
    shape.moveTo(b.ring[0][0], -b.ring[0][1]);
    for (let k = 1; k < b.ring.length; k++) shape.lineTo(b.ring[k][0], -b.ring[k][1]);
    shape.closePath();
    const geom = new THREE.ExtrudeGeometry(shape, { depth: b.h + 0.4, bevelEnabled: false });
    geom.rotateX(-Math.PI / 2);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.45 }));
    mesh.position.y = b.z0;
    this.highlightGroup.add(mesh);
  }
}
