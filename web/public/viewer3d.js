import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const VERT_SHADER = `
  attribute float aHag;
  attribute float aTag;
  attribute float aInten;
  uniform float uPointSize;
  uniform float uZExag;
  uniform float uMode;
  uniform float uZMax;
  uniform float uHagMax;
  varying vec3 vColor;

  vec3 nasaRamp(float t) {
    // Exact NASA / Daniel Dixon WUI look: deep purple -> electric blue -> bright emerald-lime
    vec3 c0 = vec3(0.24, 0.08, 0.42);
    vec3 c1 = vec3(0.42, 0.16, 0.72);
    vec3 c2 = vec3(0.14, 0.46, 0.88);
    vec3 c3 = vec3(0.10, 0.78, 0.62);
    vec3 c4 = vec3(0.32, 0.98, 0.48);
    vec3 c5 = vec3(0.84, 1.00, 0.56);
    if (t < 0.16) return mix(c0, c1, t / 0.16);
    if (t < 0.42) return mix(c1, c2, (t - 0.16) / 0.26);
    if (t < 0.68) return mix(c2, c3, (t - 0.42) / 0.26);
    if (t < 0.88) return mix(c3, c4, (t - 0.68) / 0.20);
    return mix(c4, c5, clamp((t - 0.88) / 0.12, 0.0, 1.0));
  }

  vec3 elevRamp(float t) {
    vec3 c0 = vec3(0.14, 0.30, 0.52);
    vec3 c1 = vec3(0.20, 0.58, 0.48);
    vec3 c2 = vec3(0.76, 0.72, 0.40);
    vec3 c3 = vec3(0.86, 0.52, 0.32);
    vec3 c4 = vec3(0.96, 0.96, 0.98);
    if (t < 0.28) return mix(c0, c1, t / 0.28);
    if (t < 0.56) return mix(c1, c2, (t - 0.28) / 0.28);
    if (t < 0.82) return mix(c2, c3, (t - 0.56) / 0.26);
    return mix(c3, c4, clamp((t - 0.82) / 0.18, 0.0, 1.0));
  }

  void main() {
    vec3 pos = vec3(position.x, position.y * uZExag, position.z);
    if (uMode < 0.5) {
      // NASA WERK mode: white buildings, purple->blue->green trees, deep indigo ground
      if (aTag > 1.5 && aTag < 2.5) {
        vColor = vec3(0.98, 0.99, 1.00);
      } else if (aTag > 2.5) {
        vColor = vec3(0.06, 0.18, 0.38);
      } else if (aTag < 0.5 || aHag < 0.35) {
        vColor = vec3(0.17, 0.11, 0.26);
      } else {
        vColor = nasaRamp(clamp(aHag / max(uHagMax, 12.0), 0.0, 1.0));
      }
    } else if (uMode < 1.5) {
      // Wildfire fuel strata mode
      if (aTag > 1.5 && aTag < 2.5) vColor = vec3(1.0, 1.0, 1.0);
      else if (aTag > 2.5) vColor = vec3(0.08, 0.25, 0.50);
      else if (aHag < 0.4) vColor = vec3(0.18, 0.18, 0.22);
      else if (aHag < 2.0) vColor = vec3(0.48, 0.34, 0.24);
      else if (aHag < 4.0) vColor = vec3(1.00, 0.28, 0.18); // Ladder fuels 2-4m!
      else if (aHag < 8.0) vColor = vec3(1.00, 0.72, 0.16); // Mid canopy 4-8m
      else vColor = vec3(0.22, 0.86, 0.52);                 // Upper canopy >=8m
    } else if (uMode < 2.5) {
      vColor = elevRamp(clamp(position.y / max(uZMax, 10.0), 0.0, 1.0));
    } else {
      float g = clamp(aInten, 0.08, 1.0);
      vColor = vec3(g * 0.92, g * 0.96, g);
    }

    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mvPos;
    float dist = max(-mvPos.z, 25.0);
    gl_PointSize = clamp(uPointSize * (280.0 / dist), 1.1, 7.0);
  }
`;

const FRAG_SHADER = `
  varying vec3 vColor;
  void main() {
    vec2 d = gl_PointCoord - vec2(0.5);
    if (dot(d, d) > 0.25) discard;
    gl_FragColor = vec4(vColor, 0.96);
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
    this.material = null;
    this.animId = null;
    this.cache = new Map();
    this.currentMeta = null;
    this.modeMap = { nasa: 0, fuel: 1, elev: 2, intensity: 3 };
  }

  init() {
    if (this.renderer) return;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x030407);
    this.camera = new THREE.PerspectiveCamera(48, this.host.clientWidth / Math.max(this.host.clientHeight, 1), 1, 5000);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(this.host.clientWidth, this.host.clientHeight);
    this.host.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.maxPolarAngle = Math.PI * 0.495;

    window.addEventListener("resize", () => this.resize());
    this.animate();
  }

  resize() {
    if (!this.renderer || !this.host.clientWidth) return;
    this.camera.aspect = this.host.clientWidth / Math.max(this.host.clientHeight, 1);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(this.host.clientWidth, this.host.clientHeight);
  }

  animate() {
    this.animId = requestAnimationFrame(() => this.animate());
    if (this.controls) this.controls.update();
    if (this.renderer && this.scene && this.camera) {
      this.renderer.render(this.scene, this.camera);
    }
  }

  async loadScene(meta, onProgress) {
    this.init();
    this.resize();
    this.currentMeta = meta;
    let buf = this.cache.get(meta.url_bin);
    if (!buf) {
      if (onProgress) onProgress(`Téléchargement du nuage 3D (${meta.size_mb_web} Mo)…`);
      const res = await fetch(meta.url_bin);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ds = new DecompressionStream("gzip");
      const raw = await new Response(res.body.pipeThrough(ds)).arrayBuffer();
      buf = raw;
      this.cache.set(meta.url_bin, buf);
    }
    if (onProgress) onProgress("Construction du nuage WebGL…");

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

    if (this.points) {
      this.scene.remove(this.points);
      this.points.geometry.dispose();
      this.material.dispose();
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geom.setAttribute("aHag", new THREE.BufferAttribute(hag, 1));
    geom.setAttribute("aTag", new THREE.BufferAttribute(tag, 1));
    geom.setAttribute("aInten", new THREE.BufferAttribute(inten, 1));

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT_SHADER,
      fragmentShader: FRAG_SHADER,
      uniforms: {
        uPointSize: { value: 2.0 },
        uZExag: { value: 1.3 },
        uMode: { value: 0.0 },
        uZMax: { value: meta.z_max_rel_m || 60.0 },
        uHagMax: { value: meta.hag_p99_m || 24.0 }
      }
    });

    this.points = new THREE.Points(geom, this.material);
    this.scene.add(this.points);
    this.setCamera("hero");
  }

  setMode(modeName) {
    if (this.material) this.material.uniforms.uMode.value = this.modeMap[modeName] ?? 0;
  }
  setPointSize(v) {
    if (this.material) this.material.uniforms.uPointSize.value = v;
  }
  setZExag(v) {
    if (this.material) this.material.uniforms.uZExag.value = v;
  }
  setCamera(preset) {
    const r = (this.currentMeta?.window_m || 450) * 0.62;
    const zMid = (this.currentMeta?.z_max_rel_m || 40) * 0.35;
    if (preset === "hero") {
      this.camera.position.set(r * 0.85, r * 0.55 + zMid, r * 0.95);
      this.controls.target.set(0, zMid, 0);
    } else if (preset === "low") {
      this.camera.position.set(-r * 0.55, zMid + 35, r * 0.65);
      this.controls.target.set(20, zMid + 8, -20);
    } else if (preset === "top") {
      this.camera.position.set(0, r * 1.9, 1);
      this.controls.target.set(0, zMid, 0);
    }
    this.controls.update();
  }
}
