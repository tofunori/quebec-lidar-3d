import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

// ==================== AERIAL ORTHOPHOTO TILE STITCHER (CORS-safe Esri World Imagery) ====================
function lonLatToTile(lon, lat, z) {
  const n = Math.pow(2, z);
  const x = (lon + 180) / 360 * n;
  const latRad = lat * Math.PI / 180;
  const y = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n;
  return [x, y];
}

async function fetchAerialTexture(centerLonLat, windowM) {
  const [lon0, lat0] = centerLonLat;
  const rad = lat0 * Math.PI / 180;
  const dLon = (windowM * 0.5) / (111320 * Math.cos(rad));
  const dLat = (windowM * 0.5) / 110540;
  const wLon = lon0 - dLon, eLon = lon0 + dLon;
  const sLat = lat0 - dLat, nLat = lat0 + dLat;

  const z = windowM <= 900 ? 17 : 16;
  const [tx0f, ty0f] = lonLatToTile(wLon, nLat, z); // NW
  const [tx1f, ty1f] = lonLatToTile(eLon, sLat, z); // SE
  const ix0 = Math.floor(tx0f), ix1 = Math.floor(tx1f);
  const iy0 = Math.floor(ty0f), iy1 = Math.floor(ty1f);

  const size = 1024;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0b0f17";
  ctx.fillRect(0, 0, size, size);

  const spanX = tx1f - tx0f;
  const spanY = ty1f - ty0f;

  const loadTile = (tx, ty) => new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const dx = ((tx - tx0f) / spanX) * size;
      const dy = ((ty - ty0f) / spanY) * size;
      const dw = (1 / spanX) * size;
      const dh = (1 / spanY) * size;
      ctx.drawImage(img, dx, dy, dw + 0.8, dh + 0.8);
      resolve();
    };
    img.onerror = () => resolve();
    img.src = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${ty}/${tx}`;
  });

  const jobs = [];
  for (let ty = iy0; ty <= iy1; ty++) {
    for (let tx = ix0; tx <= ix1; tx++) {
      jobs.push(loadTile(tx, ty));
    }
  }
  await Promise.all(jobs);
  const tex = new THREE.CanvasTexture(canvas);
  // Keep sRGB values directly for custom ShaderMaterial (avoids 2.2x linear darkening)
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

// ==================== SHARED COLOR RAMP GLSL ====================
const COLOR_FUNCS = `
  vec3 nasaRamp(float t) {
    vec3 c0 = vec3(0.24, 0.08, 0.44);
    vec3 c1 = vec3(0.45, 0.16, 0.78);
    vec3 c2 = vec3(0.12, 0.48, 0.92);
    vec3 c3 = vec3(0.08, 0.80, 0.64);
    vec3 c4 = vec3(0.32, 0.98, 0.48);
    vec3 c5 = vec3(0.88, 1.00, 0.58);
    if (t < 0.16) return mix(c0, c1, t / 0.16);
    if (t < 0.42) return mix(c1, c2, (t - 0.16) / 0.26);
    if (t < 0.68) return mix(c2, c3, (t - 0.42) / 0.26);
    if (t < 0.88) return mix(c3, c4, (t - 0.68) / 0.20);
    return mix(c4, c5, clamp((t - 0.88) / 0.12, 0.0, 1.0));
  }

  vec3 elevRamp(float t) {
    vec3 c0 = vec3(0.14, 0.30, 0.54);
    vec3 c1 = vec3(0.18, 0.60, 0.48);
    vec3 c2 = vec3(0.78, 0.74, 0.38);
    vec3 c3 = vec3(0.88, 0.50, 0.30);
    vec3 c4 = vec3(0.97, 0.97, 0.99);
    if (t < 0.28) return mix(c0, c1, t / 0.28);
    if (t < 0.56) return mix(c1, c2, (t - 0.28) / 0.28);
    if (t < 0.82) return mix(c2, c3, (t - 0.56) / 0.26);
    return mix(c3, c4, clamp((t - 0.82) / 0.18, 0.0, 1.0));
  }

  vec3 computeModeColor(float mode, float hag, float tag, float inten, float relY, float hagMax, float zMax, vec3 orthoRgb) {
    if (mode < 0.5) {
      // 0: NASA WERK (purple->blue->emerald trees + pure white buildings)
      if (tag > 1.5 && tag < 2.5) return vec3(0.98, 0.99, 1.00);
      if (tag > 2.5) return vec3(0.05, 0.18, 0.40);
      if (tag < 0.5 || hag < 0.35) return vec3(0.24, 0.16, 0.36);
      return nasaRamp(clamp(hag / max(hagMax, 12.0), 0.0, 1.0));
    } else if (mode < 1.5) {
      // 1: Orthophoto réelle 3D (true aerial color + subtle building crispness)
      return clamp(orthoRgb * 1.28 + vec3(0.03), 0.0, 1.0);
    } else if (mode < 2.5) {
      // 2: Hybride Ortho + NASA Hauteur (true color tinted by canopy height + bright buildings)
      if (tag > 1.5 && tag < 2.5) return mix(orthoRgb, vec3(0.96, 0.98, 1.0), 0.45);
      vec3 hCol = nasaRamp(clamp(hag / max(hagMax, 12.0), 0.0, 1.0));
      vec3 brightO = clamp(orthoRgb * 1.25 + vec3(0.03), 0.0, 1.0);
      return hag < 0.4 ? brightO * 0.92 : mix(brightO, hCol, 0.36);
    } else if (mode < 3.5) {
      // 3: Combustibles feu (2-4m ladder fuels in bright orange-red, 4-8m gold, >=8m emerald)
      if (tag > 1.5 && tag < 2.5) return vec3(1.0, 1.0, 1.0);
      if (tag > 2.5) return vec3(0.08, 0.25, 0.50);
      if (hag < 0.4) return vec3(0.16, 0.16, 0.20);
      if (hag < 2.0) return vec3(0.46, 0.32, 0.22);
      if (hag < 4.0) return vec3(1.00, 0.26, 0.16);
      if (hag < 8.0) return vec3(1.00, 0.74, 0.16);
      return vec3(0.20, 0.88, 0.52);
    } else if (mode < 4.5) {
      // 4: Topographie (Altitude Z)
      return elevRamp(clamp(relY / max(zMax, 10.0), 0.0, 1.0));
    } else {
      // 5: Intensité LiDAR
      float g = clamp(inten, 0.08, 1.0);
      return vec3(g * 0.92, g * 0.96, g);
    }
  }
`;

// ==================== POINT CLOUD SHADERS ====================
const PT_VERT = `
  attribute float aHag;
  attribute float aTag;
  attribute float aInten;
  uniform float uPointSize;
  uniform float uZExag;
  uniform float uMode;
  uniform float uZMax;
  uniform float uHagMax;
  uniform float uHalfWin;
  uniform sampler2D uOrthoTex;
  varying vec3 vColor;
  varying float vFog;
  ${COLOR_FUNCS}

  void main() {
    vec3 pos = vec3(position.x, position.y * uZExag, position.z);
    // Map local (x in [-half,half], z in [-half,half] where -Z is North) to ortho UV
    vec2 uv = vec2((position.x + uHalfWin) / (2.0 * uHalfWin), 1.0 - (position.z + uHalfWin) / (2.0 * uHalfWin));
    vec3 orthoRgb = texture2D(uOrthoTex, clamp(uv, 0.0, 1.0)).rgb;
    vColor = computeModeColor(uMode, aHag, aTag, aInten, position.y, uHagMax, uZMax, orthoRgb);

    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mvPos;
    float dist = max(-mvPos.z, 22.0);
    gl_PointSize = clamp(uPointSize * (290.0 / dist), 1.2, 8.0);
    vFog = clamp((dist - uHalfWin * 3.6) / (uHalfWin * 5.0), 0.0, 0.28);
  }
`;

const PT_FRAG = `
  varying vec3 vColor;
  varying float vFog;
  void main() {
    vec2 d = gl_PointCoord - vec2(0.5);
    float r2 = dot(d, d);
    if (r2 > 0.25) discard;
    // Slight spherical shading inside each point splat for crisp visual polish
    float soft = 1.0 - r2 * 0.25;
    vec3 col = mix(vColor * soft, vec3(0.02, 0.025, 0.045), vFog);
    gl_FragColor = vec4(col, 1.0);
  }
`;

// ==================== SOLID 3D SURFACE MESH SHADERS (Smooth Normals + AO + Real-Time GPU Cast Shadows!) ====================
const MESH_VERT = `
  attribute float aHag;
  attribute float aTag;
  attribute float aAo;
  uniform float uZExag;
  uniform float uHalfWin;
  varying float vHag;
  varying float vTag;
  varying float vAo;
  varying float vRelY;
  varying vec2 vUvOrtho;
  varying vec2 vUvHeight;
  varying vec3 vNormal;
  varying float vFog;

  void main() {
    vec3 pos = vec3(position.x, position.y * uZExag, position.z);
    vHag = aHag;
    vTag = aTag;
    vAo = aAo;
    vRelY = position.y;
    float u = (position.x + uHalfWin) / (2.0 * uHalfWin);
    float v = (position.z + uHalfWin) / (2.0 * uHalfWin);
    vUvOrtho = vec2(u, 1.0 - v);
    vUvHeight = vec2(u, v);
    // Adjust analytical surface normal cleanly for Z exaggeration
    vNormal = normalize(vec3(normal.x * uZExag, normal.y, normal.z * uZExag));
    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mvPos;
    float dist = max(-mvPos.z, 20.0);
    vFog = clamp((dist - uHalfWin * 3.8) / (uHalfWin * 5.2), 0.0, 0.24);
  }
`;

const MESH_FRAG = `
  uniform float uMode;
  uniform float uZMax;
  uniform float uHagMax;
  uniform float uZExag;
  uniform float uHalfWin;
  uniform vec3 uSunDir;
  uniform sampler2D uOrthoTex;
  uniform sampler2D uHeightTex;
  varying float vHag;
  varying float vTag;
  varying float vAo;
  varying float vRelY;
  varying vec2 vUvOrtho;
  varying vec2 vUvHeight;
  varying vec3 vNormal;
  varying float vFog;
  ${COLOR_FUNCS}

  // Real-time GPU heightfield raymarch for crisp cast shadows from trees & roofs!
  float castShadow(vec2 uv, float y0, vec3 L) {
    vec2 dirUv = normalize(L.xz + vec2(1e-5)) / (2.0 * uHalfWin);
    float slopeY = L.y / max(length(L.xz), 0.05);
    float shadow = 1.0;
    float distM = 2.5;
    for (int s = 0; s < 18; s++) {
      vec2 suv = uv + dirUv * distM;
      if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) break;
      float hSample = texture2D(uHeightTex, suv).r * uZExag;
      float rayY = y0 + slopeY * distM;
      if (hSample > rayY + 0.6) {
        shadow = min(shadow, 0.42);
        break;
      }
      distM *= 1.24;
    }
    return shadow;
  }

  void main() {
    vec3 N = normalize(vNormal);
    vec3 L = normalize(uSunDir);
    float diff = max(dot(N, L), 0.0);
    float hemi = 0.5 + 0.5 * N.y;
    float sh = castShadow(vUvHeight, vRelY * uZExag, L);

    // Subtle cool sky fill in shadows + warm sunlight on lit slopes/crowns
    vec3 sunTint = vec3(1.04, 1.01, 0.96);
    vec3 skyTint = vec3(0.76, 0.84, 1.00);
    vec3 lighting = (skyTint * (0.38 + 0.24 * hemi) + sunTint * (0.68 * diff * sh)) * vAo;

    vec3 orthoRgb = texture2D(uOrthoTex, clamp(vUvOrtho, 0.0, 1.0)).rgb;
    vec3 baseCol = computeModeColor(uMode, vHag, vTag, vAo, vRelY, uHagMax, uZMax, orthoRgb);
    vec3 lit = baseCol * lighting;
    vec3 finalCol = mix(lit, vec3(0.02, 0.025, 0.045), vFog);
    gl_FragColor = vec4(clamp(finalCol, 0.0, 1.0), 1.0);
  }
`;

// ==================== 2-PASS EYE-DOME LIGHTING (EDL) POST-PROCESSING SHADER ====================
const EDL_VERT = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const EDL_FRAG = `
  uniform sampler2D tColor;
  uniform sampler2D tDepth;
  uniform vec2 uRes;
  uniform float uNear;
  uniform float uFar;
  uniform float uEdlStrength;
  uniform float uEdlRadius;
  varying vec2 vUv;

  float linearizeDepth(float d) {
    float z = d * 2.0 - 1.0;
    return (2.0 * uNear * uFar) / (uFar + uNear - z * (uFar - uNear));
  }

  void main() {
    vec4 color = texture2D(tColor, vUv);
    float depth = texture2D(tDepth, vUv).r;
    if (depth >= 0.9999 || uEdlStrength <= 0.001) {
      gl_FragColor = color;
      return;
    }

    float cLog = log2(max(linearizeDepth(depth), 0.1));
    vec2 px = uEdlRadius / uRes;
    float sum = 0.0;
    float cnt = 0.0;

    // 8-direction ring for smooth sculptural Eye-Dome Lighting (Potree / NASA standard)
    vec2 offs[8];
    offs[0] = vec2( 1.0,  0.0);
    offs[1] = vec2(-1.0,  0.0);
    offs[2] = vec2( 0.0,  1.0);
    offs[3] = vec2( 0.0, -1.0);
    offs[4] = vec2( 0.707,  0.707);
    offs[5] = vec2(-0.707,  0.707);
    offs[6] = vec2( 0.707, -0.707);
    offs[7] = vec2(-0.707, -0.707);

    for (int i = 0; i < 8; i++) {
      float nd = texture2D(tDepth, vUv + offs[i] * px).r;
      if (nd < 0.9999) {
        float nLog = log2(max(linearizeDepth(nd), 0.1));
        sum += max(0.0, cLog - nLog);
        cnt += 1.0;
      }
    }
    float resp = cnt > 0.0 ? (sum / cnt) : 0.0;
    float shade = exp(-resp * 52.0 * uEdlStrength);
    vec3 outCol = color.rgb * clamp(shade, 0.52, 1.04) * 1.16;
    gl_FragColor = vec4(clamp(outCol, 0.0, 1.0), 1.0);
  }
`;

export class PointCloudViewer {
  constructor(hostEl) {
    this.host = hostEl;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.controls = null;
    this.points = null;
    this.surfaceMesh = null;
    this.material = null;
    this.meshMaterial = null;
    this.rt = null;
    this.edlScene = null;
    this.edlCamera = null;
    this.edlMaterial = null;
    this.orthoTex = null;
    this.dummyTex = null;
    this.animId = null;
    this.cache = new Map();
    this.orthoCache = new Map();
    this.currentMeta = null;
    this.renderStyle = "points"; // "points" | "mesh"
    this.edlStrength = 0.9;
    this.sunAzDeg = 315;
    this.currentMode = "nasa";
    this.modeMap = { nasa: 0, ortho: 1, hybrid: 2, fuel: 3, elev: 4, intensity: 5 };
  }

  init() {
    if (this.renderer) return;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x04060b);
    this.camera = new THREE.PerspectiveCamera(46, this.host.clientWidth / Math.max(this.host.clientHeight, 1), 2, 7000);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(this.host.clientWidth, this.host.clientHeight);
    this.host.appendChild(this.renderer.domElement);

    // 1x1 dark fallback texture while aerial orthophoto loads
    const dData = new Uint8Array([24, 34, 48, 255]);
    this.dummyTex = new THREE.DataTexture(dData, 1, 1);
    this.dummyTex.needsUpdate = true;

    // Offscreen RenderTarget + DepthTexture for 2-pass Eye-Dome Lighting (EDL)
    const pr = this.renderer.getPixelRatio();
    const rw = Math.max(2, Math.floor(this.host.clientWidth * pr));
    const rh = Math.max(2, Math.floor(this.host.clientHeight * pr));
    this.rt = new THREE.WebGLRenderTarget(rw, rh, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthTexture: new THREE.DepthTexture(rw, rh, THREE.UnsignedIntType)
    });

    this.edlScene = new THREE.Scene();
    this.edlCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.edlMaterial = new THREE.ShaderMaterial({
      vertexShader: EDL_VERT,
      fragmentShader: EDL_FRAG,
      uniforms: {
        tColor: { value: this.rt.texture },
        tDepth: { value: this.rt.depthTexture },
        uRes: { value: new THREE.Vector2(rw, rh) },
        uNear: { value: this.camera.near },
        uFar: { value: this.camera.far },
        uEdlStrength: { value: this.edlStrength },
        uEdlRadius: { value: 1.5 * pr }
      },
      depthTest: false,
      depthWrite: false
    });
    this.edlScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.edlMaterial));

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.maxPolarAngle = Math.PI * 0.492;

    window.addEventListener("resize", () => this.resize());
    this.animate();
  }

  resize() {
    if (!this.renderer || !this.host.clientWidth) return;
    const w = this.host.clientWidth, h = Math.max(this.host.clientHeight, 1);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    const pr = this.renderer.getPixelRatio();
    const rw = Math.max(2, Math.floor(w * pr));
    const rh = Math.max(2, Math.floor(h * pr));
    if (this.rt) {
      this.rt.setSize(rw, rh);
      this.edlMaterial.uniforms.uRes.value.set(rw, rh);
      this.edlMaterial.uniforms.uEdlRadius.value = 1.5 * pr;
    }
  }

  animate() {
    this.animId = requestAnimationFrame(() => this.animate());
    if (this.controls) this.controls.update();
    if (this.userRing) {
      const s = 1.0 + 0.35 * Math.sin(performance.now() * 0.005);
      this.userRing.scale.set(s, s, 1);
    }
    if (this.renderer && this.scene && this.camera) {
      if (this.edlStrength > 0.01 && this.rt) {
        this.renderer.setRenderTarget(this.rt);
        this.renderer.render(this.scene, this.camera);
        this.renderer.setRenderTarget(null);
        this.renderer.render(this.edlScene, this.edlCamera);
      } else {
        this.renderer.setRenderTarget(null);
        this.renderer.render(this.scene, this.camera);
      }
    }
  }

  clearGeometry() {
    if (this.points) {
      this.scene.remove(this.points);
      this.points.geometry.dispose();
      this.material?.dispose();
      this.points = null;
      this.material = null;
    }
    if (this.surfaceMesh) {
      this.scene.remove(this.surfaceMesh);
      this.surfaceMesh.geometry.dispose();
      this.meshMaterial?.dispose();
      this.surfaceMesh = null;
      this.meshMaterial = null;
    }
  }

  async attachOrthoTexture(meta) {
    if (!meta?.center_wgs84) return;
    const key = `${meta.center_wgs84[0].toFixed(4)}_${meta.center_wgs84[1].toFixed(4)}_${meta.window_m}`;
    let tex = this.orthoCache.get(key);
    if (!tex) {
      tex = await fetchAerialTexture(meta.center_wgs84, meta.window_m);
      this.orthoCache.set(key, tex);
    }
    this.orthoTex = tex;
    if (this.material) this.material.uniforms.uOrthoTex.value = tex;
    if (this.meshMaterial) this.meshMaterial.uniforms.uOrthoTex.value = tex;
  }

  sunVector(azDeg) {
    const az = azDeg * Math.PI / 180;
    const alt = 28 * Math.PI / 180;
    return new THREE.Vector3(Math.cos(alt) * Math.sin(az), Math.sin(alt), -Math.cos(alt) * Math.cos(az));
  }

  async loadScene(meta, onProgress) {
    this.init();
    this.resize();
    this.currentMeta = meta;
    this.renderStyle = "points";

    let buf = this.cache.get(meta.url_bin);
    if (!buf) {
      if (onProgress) onProgress(`Téléchargement du nuage 3D (${meta.size_mb_web} Mo)…`);
      const res = await fetch(meta.url_bin);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ds = new DecompressionStream("gzip");
      buf = await new Response(res.body.pipeThrough(ds)).arrayBuffer();
      this.cache.set(meta.url_bin, buf);
    }
    if (onProgress) onProgress("Construction du nuage WebGL + Orthophoto HD…");

    const n = buf.byteLength / 16;
    const dv = new DataView(buf);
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

    this.clearGeometry();
    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geom.setAttribute("aHag", new THREE.BufferAttribute(hag, 1));
    geom.setAttribute("aTag", new THREE.BufferAttribute(tag, 1));
    geom.setAttribute("aInten", new THREE.BufferAttribute(inten, 1));

    this.material = new THREE.ShaderMaterial({
      vertexShader: PT_VERT,
      fragmentShader: PT_FRAG,
      uniforms: {
        uPointSize: { value: 2.2 },
        uZExag: { value: 1.3 },
        uMode: { value: this.modeMap[this.currentMode] ?? 0 },
        uZMax: { value: meta.z_max_rel_m || 60.0 },
        uHagMax: { value: meta.hag_p99_m || 24.0 },
        uHalfWin: { value: (meta.window_m || 1200) * 0.5 },
        uOrthoTex: { value: this.dummyTex }
      }
    });

    this.points = new THREE.Points(geom, this.material);
    this.scene.add(this.points);
    this.setCamera("hero");
    await this.attachOrthoTexture(meta);
  }

  async loadCogSquare({ pos, hag, tag, inten, meshData, meta }) {
    this.init();
    this.resize();
    this.currentMeta = meta;
    this.clearGeometry();

    // 1. Build Point Cloud object
    const pGeom = new THREE.BufferGeometry();
    pGeom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    pGeom.setAttribute("aHag", new THREE.BufferAttribute(hag, 1));
    pGeom.setAttribute("aTag", new THREE.BufferAttribute(tag, 1));
    pGeom.setAttribute("aInten", new THREE.BufferAttribute(inten, 1));
    this.material = new THREE.ShaderMaterial({
      vertexShader: PT_VERT,
      fragmentShader: PT_FRAG,
      uniforms: {
        uPointSize: { value: 2.6 },
        uZExag: { value: 1.3 },
        uMode: { value: this.modeMap[this.currentMode] ?? 0 },
        uZMax: { value: meta.z_max_rel_m || 60.0 },
        uHagMax: { value: meta.hag_p99_m || 24.0 },
        uHalfWin: { value: (meta.window_m || 1200) * 0.5 },
        uOrthoTex: { value: this.dummyTex }
      }
    });
    this.points = new THREE.Points(pGeom, this.material);
    this.scene.add(this.points);

    // 2. Build Solid 3D Surface Mesh with smooth normals, AO, and real-time GPU cast shadows!
    if (meshData) {
      const mGeom = new THREE.BufferGeometry();
      mGeom.setAttribute("position", new THREE.BufferAttribute(meshData.pos, 3));
      mGeom.setAttribute("normal", new THREE.BufferAttribute(meshData.norm, 3));
      mGeom.setAttribute("aHag", new THREE.BufferAttribute(meshData.hag, 1));
      mGeom.setAttribute("aTag", new THREE.BufferAttribute(meshData.tag, 1));
      mGeom.setAttribute("aAo", new THREE.BufferAttribute(meshData.ao, 1));
      mGeom.setIndex(new THREE.BufferAttribute(meshData.indices, 1));

      // Pack relHeightGrid into a Float32 RedFormat DataTexture for real-time GPU shadow raymarching
      if (this.heightTex) this.heightTex.dispose();
      const hTex = new THREE.DataTexture(meshData.relHeightGrid, meshData.gridN, meshData.gridN, THREE.RedFormat, THREE.FloatType);
      hTex.minFilter = THREE.NearestFilter;
      hTex.magFilter = THREE.NearestFilter;
      hTex.needsUpdate = true;
      this.heightTex = hTex;

      this.meshMaterial = new THREE.ShaderMaterial({
        vertexShader: MESH_VERT,
        fragmentShader: MESH_FRAG,
        uniforms: {
          uZExag: { value: 1.3 },
          uMode: { value: this.modeMap[this.currentMode] ?? 0 },
          uZMax: { value: meta.z_max_rel_m || 60.0 },
          uHagMax: { value: meta.hag_p99_m || 24.0 },
          uHalfWin: { value: (meta.window_m || 900) * 0.5 },
          uSunDir: { value: this.sunVector(this.sunAzDeg) },
          uOrthoTex: { value: this.dummyTex },
          uHeightTex: { value: hTex }
        },
        side: THREE.DoubleSide
      });
      this.surfaceMesh = new THREE.Mesh(mGeom, this.meshMaterial);
      this.scene.add(this.surfaceMesh);
      this.setRenderStyle("mesh"); // Solid architectural 3D mesh by default for COG squares!
    } else {
      this.setRenderStyle("points");
    }

    this.setCamera("hero");
    await this.attachOrthoTexture(meta);
  }


  attachPointCloudDirect(geom, meta) {
    this.material = new THREE.ShaderMaterial({
      vertexShader: PT_VERT,
      fragmentShader: PT_FRAG,
      uniforms: {
        uPointSize: { value: 2.3 },
        uZExag: { value: 1.3 },
        uMode: { value: this.modeMap[this.currentMode] ?? 0 },
        uZMax: { value: meta.z_max_rel_m || 60.0 },
        uHagMax: { value: meta.hag_p99_m || 24.0 },
        uHalfWin: { value: (meta.window_m || 1600) * 0.5 },
        uOrthoTex: { value: this.orthoTex || this.dummyTex }
      }
    });
    this.points = new THREE.Points(geom, this.material);
    this.scene.add(this.points);
  }

  setRenderStyle(style) {
    this.renderStyle = style;
    const hasMesh = !!this.surfaceMesh;
    if (this.surfaceMesh) this.surfaceMesh.visible = (style === "mesh");
    if (this.points) this.points.visible = (!hasMesh || style === "points");
  }

  setMode(modeName) {
    this.currentMode = modeName;
    const v = this.modeMap[modeName] ?? 0;
    if (this.material) this.material.uniforms.uMode.value = v;
    if (this.meshMaterial) this.meshMaterial.uniforms.uMode.value = v;
  }

  setPointSize(v) {
    if (this.material) this.material.uniforms.uPointSize.value = v;
  }

  setEdlStrength(v) {
    this.edlStrength = v;
    if (this.edlMaterial) this.edlMaterial.uniforms.uEdlStrength.value = v;
  }

  setSunAzimuth(deg) {
    this.sunAzDeg = deg;
    if (this.meshMaterial) this.meshMaterial.uniforms.uSunDir.value = this.sunVector(deg);
  }

  setUserLocation(lon, lat, flyToUser = false) {
    if (!this.scene || !this.currentMeta?.center_wgs84) return { inside: false, distM: Infinity };
    const [lon0, lat0] = this.currentMeta.center_wgs84;
    const rad = lat0 * Math.PI / 180.0;
    const lx = (lon - lon0) * 111320.0 * Math.cos(rad);
    const lz = -(lat - lat0) * 110540.0;
    const half = (this.currentMeta.window_m || 1200) * 0.5;
    const distM = Math.hypot(lx, lz);
    const inside = Math.abs(lx) <= half && Math.abs(lz) <= half;

    if (this.userGroup) {
      this.scene.remove(this.userGroup);
      this.userGroup = null;
      this.userRing = null;
    }
    this._lastUserLonLat = [lon, lat];
    if (!inside) return { inside: false, distM };

    let groundY = (this.currentMeta.z_max_rel_m || 30) * 0.2;
    if (this.points) {
      const posArr = this.points.geometry.attributes.position.array;
      const n = posArr.length / 3;
      let minY = Infinity, found = 0;
      const step = Math.max(1, Math.floor(n / 180000));
      for (let i = 0; i < n; i += step) {
        const px = posArr[i * 3], py = posArr[i * 3 + 1], pz = posArr[i * 3 + 2];
        const dx = px - lx, dz = pz - lz;
        if (dx * dx + dz * dz < 225.0) {
          if (py < minY) minY = py;
          found++;
        }
      }
      if (found > 0 && Number.isFinite(minY)) groundY = minY;
    }

    const zExag = this.material ? this.material.uniforms.uZExag.value : 1.3;
    const gy = groundY * zExag;
    const grp = new THREE.Group();
    grp.position.set(lx, gy, lz);

    const sphere = new THREE.Mesh(
      new THREE.SphereGeometry(3.2, 20, 20),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
    );
    sphere.position.y = 2.5;
    grp.add(sphere);

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(4.5, 7.5, 32),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, side: THREE.DoubleSide, transparent: true, opacity: 0.85 })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 1.0;
    grp.add(ring);
    this.userRing = ring;

    const beamH = 55.0;
    const beam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.65, 1.3, beamH, 12, 1, true),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.62, side: THREE.DoubleSide })
    );
    beam.position.y = beamH / 2 + 2.0;
    grp.add(beam);

    this.userGroup = grp;
    this.scene.add(grp);

    if (flyToUser) {
      this.camera.position.set(lx + 65, gy + 55, lz + 75);
      this.controls.target.set(lx, gy + 8, lz);
      this.controls.update();
    }
    return { inside: true, distM, lx, lz, gy };
  }

  setZExag(v) {
    if (this.material) this.material.uniforms.uZExag.value = v;
    if (this.meshMaterial) this.meshMaterial.uniforms.uZExag.value = v;
    if (this._lastUserLonLat) this.setUserLocation(this._lastUserLonLat[0], this._lastUserLonLat[1], false);
  }

  setCamera(preset) {
    const r = (this.currentMeta?.window_m || 450) * 0.62;
    const zMid = (this.currentMeta?.z_max_rel_m || 40) * 0.32;
    if (preset === "hero") {
      this.camera.position.set(r * 0.82, r * 0.52 + zMid, r * 0.90);
      this.controls.target.set(0, zMid, 0);
    } else if (preset === "low") {
      this.camera.position.set(-r * 0.52, zMid + 32, r * 0.62);
      this.controls.target.set(20, zMid + 8, -20);
    } else if (preset === "top") {
      this.camera.position.set(0, r * 1.85, 1);
      this.controls.target.set(0, zMid, 0);
    }
    this.controls.update();
  }
}
