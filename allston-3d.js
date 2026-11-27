// 3D view of Allston: textured buildings (New England houses with pitched roofs), roads,
// walkways, existing trees and the trees planted by the current design, with pedestrians,
// cars, the MBTA 66 bus, dogs, cats, pigeons and hawks.
// View only: the design is edited on the 2D map and read here as a snapshot each time the
// 3D view opens.
//
// Two views: bird view (orbit) and squirrel view, a third-person game. The squirrel starts
// at a tree near 162 Allston Street and must reach its home, a golden tree by Harvard Stadium.
// It climbs trunks, jumps (about 5 m at most), eats chestnuts, rides pigeons and the 66 bus,
// and saves its progress at Dunkin' shops. Dogs, cats, hawks, cars and buses hurt it.
//
// index.html calls Allston3D.open({ data, design, raster }) where
//   data   = window.ALLSTON_MAP
//   design = { mode, share: { public, harvard, private }, connections, squareMetresPerTree }
//   raster = () => ({ px, width, height })  available land at 1 m per pixel (r/g/b = public/harvard/private)
(function () {
  const THREE_URL = "https://cdn.jsdelivr.net/npm/three@0.147.0/build/three.min.js";
  const ORBIT_URL = "https://cdn.jsdelivr.net/npm/three@0.147.0/examples/js/controls/OrbitControls.js";

  const DEFAULT_BUILDING_M = 7;     // footprints with no surveyed height: about two storeys
  const GROUND_Y = 0.1;             // where feet stand: just above the walkway layer
  const BAY_M = 3, FLOOR_M = 3.2;   // facade grid; each facade texture is 4 bays by 4 floors
  const FACADE_W = BAY_M * 4, FACADE_H = FLOOR_M * 4;

  // Squirrel physics in metres and seconds. A running jump covers about 5 m on the level.
  const SQ = {
    run: 4, sprint: 9, climb: 2.4, climbFast: 5, gravity: 18, hop: 6.4, step: 0.6,
    maxJump: 7.5, airControl: 5
  };

  // The game. Food lasts about 6 minutes standing still and drains faster when sprinting.
  const GAME = {
    lives: 3, foodDrain: 100 / 360, nutFood: 20, nutsPerLife: 3, nutRespawn: 90, grace: 2,
    donutFood: 40, donutEvery: 60, flapTime: 20
  };
  const DRAIN = { idle: 1, run: 1.4, sprint: 2.6, climb: 1.6, ride: 0.5 };

  // How many of each animal and vehicle live in the model.
  const COUNTS = {
    people: 700, harvardFans: 90, cars: 340, leashedDogs: 100, freeDogs: 40, cats: 120,
    pigeonFlocks: 60, pigeonsPerFlock: 7, hawks: 3, busesPerDirection: 2, chestnuts: 700
  };

  const COLORS = {
    sky: 0xeef2f4, outside: 0xf4f4f1, land: 0xe7e3d6, forestFloor: 0x8fb47a,
    park: 0xcfe8b8, open: 0xd5d5cf, road: 0x8f8f8f, walk: 0xdcd8ce, water: 0x9cc3dc,
    edge: 0x5a5a5a, boundary: 0x000000,
    trunk: 0x6b4f3a, existing: 0x0b4f1c, planted: 0x2e8b2e,
    owner: { public: 0x8ca7ff, harvard: 0xd28d97, private: 0xe3e3e3 },
    crimson: 0xa51c30, bus: 0xf4f4f2, busStripe: 0xffc72c
  };
  const CLASSES = ["public", "harvard", "private"];
  const $ = id => document.getElementById(id);

  let T = null;          // the THREE namespace once loaded
  let S = null;          // scene state, built once
  let running = false;
  let lastDesignKey = "";

  // ---------- Loading ----------

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error("Could not load " + src));
      document.head.appendChild(s);
    });
  }

  async function loadThree() {
    if (window.THREE && THREE.OrbitControls) return THREE;
    if (!window.THREE) await loadScript(THREE_URL);
    if (!THREE.OrbitControls) await loadScript(ORBIT_URL);
    return THREE;
  }

  // ---------- Small helpers ----------

  // Deterministic 0..1 noise from two integers, so the same design always plants the same trees.
  function hash(a, b) {
    let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  // Seeded random stream, so the town is populated the same way each time.
  function seeded(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const wrapAngle = a => Math.atan2(Math.sin(a), Math.cos(a));
  const approachAngle = (a, b, k) => a + wrapAngle(b - a) * Math.min(1, k);
  const pick = (rnd, list) => list[Math.floor(rnd() * list.length)];
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  // Map points (decimetres, y down) to world metres.
  const mapToWorld = p => [p[0] / 10 - S.cx, p[1] / 10 - S.cz];

  // ---------- Map paths to rings ----------

  // Map paths are decimetres with y down. World is metres: x east, z south, y up, centred on Allston.
  function parseRings(d, cx, cz) {
    const rings = [];
    if (!d) return rings;
    let ring = null, x = 0, y = 0;
    for (const seg of d.match(/[A-Za-z][^A-Za-z]*/g) || []) {
      const cmd = seg[0];
      const n = (seg.slice(1).match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
      if (cmd === "M") {
        x = n[0]; y = n[1];
        ring = [[x / 10 - cx, y / 10 - cz]];
        rings.push(ring);
      } else if (cmd === "l") {
        for (let i = 0; i + 1 < n.length; i += 2) { x += n[i]; y += n[i + 1]; ring.push([x / 10 - cx, y / 10 - cz]); }
      } else if (cmd === "h") {
        for (const v of n) { x += v; ring.push([x / 10 - cx, y / 10 - cz]); }
      }
    }
    return rings;
  }

  const signedArea = r => {
    let a = 0;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
    return a / 2;
  };

  function inside(pt, r) {
    let c = false;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i], [xj, yj] = r[j];
      if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) c = !c;
    }
    return c;
  }

  // Outer rings and holes have opposite winding. Each hole joins the smallest outer around it.
  function polygons(rings) {
    const items = rings.filter(r => r.length >= 3).map(r => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of r) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      return { r, a: signedArea(r), box: [x0, y0, x1, y1], holes: [] };
    });
    if (!items.length) return [];
    const outerSign = Math.sign(items.reduce((m, it) => Math.abs(it.a) > Math.abs(m.a) ? it : m).a);
    const outers = items.filter(it => Math.sign(it.a) === outerSign).sort((p, q) => Math.abs(p.a) - Math.abs(q.a));
    for (const h of items) {
      if (Math.sign(h.a) === outerSign) continue;
      const p = h.r[0];
      const o = outers.find(o => p[0] >= o.box[0] && p[0] <= o.box[2] && p[1] >= o.box[1] && p[1] <= o.box[3] && inside(p, o.r));
      if (o) o.holes.push(h.r);
    }
    return outers;
  }

  // Flat triangles at height y, appended to pos (x, y, z triples).
  function fill(pos, poly, y) {
    const contour = poly.r.map(([x, z]) => new T.Vector2(x, z));
    const holes = poly.holes.map(h => h.map(([x, z]) => new T.Vector2(x, z)));
    const faces = T.ShapeUtils.triangulateShape(contour, holes);
    const all = contour.concat(...holes);
    for (const f of faces) for (const i of f) pos.push(all[i].x, y, all[i].y);
  }

  function meshFromPositions(pos, material, receive = true) {
    const g = new T.BufferGeometry();
    g.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    const m = new T.Mesh(g, material);
    m.receiveShadow = receive;
    return m;
  }

  function groundMesh(d, y, material, cx, cz) {
    const pos = [];
    for (const p of polygons(parseRings(d, cx, cz))) fill(pos, p, y);
    return meshFromPositions(pos, material);
  }

  // ---------- Textures drawn once on canvases ----------

  function canvasTexture(size, draw, aniso, h = size) {
    const c = document.createElement("canvas");
    c.width = size;
    c.height = h;
    draw(c.getContext("2d"), size, h);
    const t = new T.CanvasTexture(c);
    t.wrapS = t.wrapT = T.RepeatWrapping;
    t.anisotropy = aniso;
    return t;
  }

  // A 4 x 4 grid of windows on a 512 px tile (128 px per bay and floor).
  function drawWindows(g, rnd, o) {
    for (let fy = 0; fy < 4; fy++) for (let bx = 0; bx < 4; bx++) {
      const x = bx * 128 + o.x, y = fy * 128 + o.y;
      if (o.lintel) {
        g.fillStyle = o.lintel;
        g.fillRect(x - 7, y - 11, o.w + 14, 7);
        g.fillRect(x - 7, y + o.h + 4, o.w + 14, 6);
      }
      if (o.shutter) {
        g.fillStyle = o.shutter;
        g.fillRect(x - 20, y - 2, 14, o.h + 4);
        g.fillRect(x + o.w + 6, y - 2, 14, o.h + 4);
      }
      g.fillStyle = o.frame;
      g.fillRect(x - 4, y - 4, o.w + 8, o.h + 8);
      const k = rnd();
      const [r, gr, b] = o.glass;
      g.fillStyle = rnd() < 0.12 ? "rgb(232,214,160)" : `rgb(${r + k * 34 | 0},${gr + k * 38 | 0},${b + k * 44 | 0})`;
      g.fillRect(x, y, o.w, o.h);
      g.fillStyle = "rgba(255,255,255,0.10)";
      g.fillRect(x, y, o.w, o.h * 0.3);
      g.fillStyle = o.frame;
      g.fillRect(x, y + o.h * 0.5 - 1.5, o.w, 3);
      if (o.w > 40) g.fillRect(x + o.w / 2 - 1.5, y, 3, o.h);
    }
  }

  function speckle(g, n, rnd, size, alpha, count = 5000) {
    for (let i = 0; i < count; i++) {
      const v = rnd() < 0.5 ? 0 : 255;
      g.fillStyle = `rgba(${v},${v},${v},${alpha * rnd()})`;
      g.fillRect(rnd() * n, rnd() * n, size, size);
    }
  }

  function makeTextures(aniso) {
    const rnd = seeded(7);
    const N = 512;
    const brick = canvasTexture(N, g => {
      g.fillStyle = "#b8a394";
      g.fillRect(0, 0, N, N);
      for (let y = 0, row = 0; y < N; y += 8, row++) {
        for (let x = row % 2 ? -8 : 0; x < N; x += 16) {
          const k = rnd();
          g.fillStyle = `rgb(${148 + k * 42 | 0},${68 + k * 24 | 0},${50 + k * 18 | 0})`;
          g.fillRect(x + 1, y + 1, 14, 6);
        }
      }
      drawWindows(g, rnd, { x: 38, w: 52, y: 30, h: 72, frame: "#ebe6dc", lintel: "#d2c8b8", glass: [38, 48, 58] });
    }, aniso);
    const clapboard = canvasTexture(N, g => {
      g.fillStyle = "#f5f2eb";
      g.fillRect(0, 0, N, N);
      for (let y = 0; y < N; y += 9) {
        g.fillStyle = "rgba(0,0,0,0.16)";
        g.fillRect(0, y, N, 1.5);
        g.fillStyle = "rgba(255,255,255,0.35)";
        g.fillRect(0, y + 1.5, N, 1);
      }
      for (let x = 0; x < N; x += 128) { g.fillStyle = "#fdfcf8"; g.fillRect(x, 0, 6, N); }
      drawWindows(g, rnd, { x: 44, w: 42, y: 22, h: 84, frame: "#fdfcf8", lintel: "#fdfcf8", shutter: "rgba(30,40,45,0.55)", glass: [40, 46, 54] });
    }, aniso);
    const concrete = canvasTexture(N, g => {
      g.fillStyle = "#cdc8be";
      g.fillRect(0, 0, N, N);
      speckle(g, N, rnd, 2, 0.12);
      for (let fy = 0; fy < 4; fy++) {
        const y = fy * 128;
        g.fillStyle = "#b9b4aa";
        g.fillRect(0, y + 116, N, 6);
        for (let x = 0; x < N; x += 32) {
          const k = rnd();
          g.fillStyle = `rgb(${46 + k * 30 | 0},${58 + k * 34 | 0},${70 + k * 38 | 0})`;
          g.fillRect(x, y + 36, 32, 64);
        }
        g.fillStyle = "rgba(255,255,255,0.12)";
        g.fillRect(0, y + 36, N, 18);
        g.fillStyle = "#d9d6cf";
        for (let x = 0; x < N; x += 32) g.fillRect(x - 1.5, y + 36, 3, 64);
      }
    }, aniso);
    const glass = canvasTexture(N, g => {
      for (let y = 0; y < N; y += 64) for (let x = 0; x < N; x += 64) {
        const k = rnd();
        const grad = g.createLinearGradient(x, y, x + 64, y + 64);
        grad.addColorStop(0, `rgb(${96 + k * 40 | 0},${128 + k * 40 | 0},${150 + k * 36 | 0})`);
        grad.addColorStop(1, `rgb(${70 + k * 30 | 0},${98 + k * 30 | 0},${122 + k * 30 | 0})`);
        g.fillStyle = grad;
        g.fillRect(x, y, 64, 64);
      }
      g.fillStyle = "#d6dbe0";
      for (let x = 0; x < N; x += 64) g.fillRect(x - 1.5, 0, 3, N);
      for (let y = 0; y < N; y += 64) g.fillRect(0, y - (y % 128 ? 1 : 3), N, y % 128 ? 2 : 6);
    }, aniso);
    // Flat roofs: gravel. Pitched roofs: asphalt shingles in staggered rows.
    const gravel = canvasTexture(256, g => {
      g.fillStyle = "#8d8b86";
      g.fillRect(0, 0, 256, 256);
      speckle(g, 256, rnd, 1.5, 0.35);
    }, aniso);
    const shingle = canvasTexture(256, g => {
      g.fillStyle = "#3a3a3a";
      g.fillRect(0, 0, 256, 256);
      for (let y = 0, row = 0; y < 256; y += 16, row++) {
        for (let x = row % 2 ? -16 : 0; x < 256; x += 32) {
          const k = rnd();
          g.fillStyle = `rgb(${150 + k * 50 | 0},${150 + k * 50 | 0},${150 + k * 50 | 0})`;
          g.fillRect(x + 1, y + 1, 30, 14);
        }
      }
      speckle(g, 256, rnd, 1, 0.3, 3000);
    }, aniso);
    return { brick, clapboard, concrete, glass, gravel, shingle };
  }

  // Short fur strokes for the squirrel.
  function furTexture(aniso) {
    const rnd = seeded(11);
    return canvasTexture(128, g => {
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, 128, 128);
      for (let i = 0; i < 1800; i++) {
        const v = 170 + rnd() * 85 | 0;
        g.strokeStyle = `rgba(${v},${v},${v},0.9)`;
        g.lineWidth = 1;
        const x = rnd() * 128, y = rnd() * 128;
        g.beginPath();
        g.moveTo(x, y);
        g.lineTo(x + (rnd() - 0.5) * 3, y + 4 + rnd() * 5);
        g.stroke();
      }
    }, aniso);
  }

  function signTexture(lines, aniso, w = 256, h = 64, bg = "#111111", fg = "#ffb000") {
    return canvasTexture(w, g => {
      g.fillStyle = bg;
      g.fillRect(0, 0, w, h);
      g.fillStyle = fg;
      g.textAlign = "center";
      g.textBaseline = "middle";
      lines.forEach((l, i) => {
        g.font = `bold ${l.size}px Arial, sans-serif`;
        g.fillText(l.text, w / 2, h * (i + 0.5) / lines.length);
      });
    }, aniso, h);
  }

  // ---------- Scene ----------

  function buildScene(data) {
    const cx = data.width / 20, cz = data.height / 20;
    const host = $("view3d-canvas");

    const renderer = new T.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = T.PCFSoftShadowMap;
    host.appendChild(renderer.domElement);

    const scene = new T.Scene();
    scene.background = new T.Color(COLORS.sky);
    const camera = new T.PerspectiveCamera(50, 1, 0.3, 30000);

    scene.add(new T.HemisphereLight(0xffffff, 0xb9b4a6, 0.55));
    const sun = new T.DirectionalLight(0xffffff, 0.6);
    // Afternoon sun from the south-west (world z points south).
    sun.userData.dir = new T.Vector3(-0.55, 0.85, 0.5).normalize();
    sun.castShadow = true;
    sun.shadow.mapSize.set(4096, 4096);
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.3;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 6000;
    scene.add(sun, sun.target);

    const mat = (color, extra = {}) => new T.MeshLambertMaterial({ color, side: T.DoubleSide, ...extra });

    // Ground: land around Allston, the three land classes, parks and open space, then paving on top.
    const outside = new T.Mesh(new T.PlaneGeometry(20000, 20000), mat(COLORS.outside));
    outside.rotation.x = -Math.PI / 2;
    outside.position.y = -0.3;
    outside.receiveShadow = true;
    scene.add(outside);

    const landMats = {};
    for (const name of CLASSES) {
      landMats[name] = mat(COLORS.land);
      scene.add(groundMesh(data.layers[name], 0, landMats[name], cx, cz));
    }
    const parkMat = mat(COLORS.park), openMat = mat(COLORS.open);
    for (const name of CLASSES) {
      scene.add(groundMesh(data.layers[name + "Park"], 0.03, parkMat, cx, cz));
      scene.add(groundMesh(data.layers[name + "Open"], 0.03, openMat, cx, cz));
    }
    scene.add(groundMesh(data.layers.water, 0.02, mat(COLORS.water), cx, cz));
    scene.add(groundMesh(data.layers.roads, 0.05, mat(COLORS.road), cx, cz));
    scene.add(groundMesh(data.layers.walks || "", 0.08, mat(COLORS.walk), cx, cz));

    // Boundary line.
    const bpts = [];
    for (const r of parseRings(data.layers.boundary, cx, cz)) {
      for (let i = 0; i < r.length; i++) {
        const a = r[i], b = r[(i + 1) % r.length];
        bpts.push(a[0], 0.5, a[1], b[0], 0.5, b[1]);
      }
    }
    const bg = new T.BufferGeometry();
    bg.setAttribute("position", new T.Float32BufferAttribute(bpts, 3));
    scene.add(new T.LineSegments(bg, new T.LineBasicMaterial({ color: COLORS.boundary })));

    const aniso = renderer.capabilities.getMaxAnisotropy();
    S = {
      data, cx, cz, renderer, scene, camera, sun, landMats, aniso,
      existing: null, existingCount: 0, planted: null, plantedCount: 0, trees: [], treeGrid: new Map(),
      view: null, keys: new Set(), clock: new T.Clock(), time: 0,
      shadowSize: 0, owner: false, share: { public: 0, harvard: 0, private: 0 }
    };

    S.textures = makeTextures(aniso);
    S.buildingIndex = buildBuildings(scene, data, cx, cz, S.textures);

    // Existing trees from the city inventory.
    const existing = parseRings(data.layers.trees, cx, cz).map(r => r[0]);
    S.existing = makeTrees(existing.map(([x, z], i) => {
      const r1 = hash(i, 7), r2 = hash(i, 13);
      return { x, z, h: 9 + r1 * 7, crown: 2.8 + r2 * 2 };
    }), COLORS.existing);
    S.existingCount = existing.length;
    scene.add(S.existing);

    // Bird view controls.
    const controls = new T.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.screenSpacePanning = false;
    controls.maxPolarAngle = Math.PI / 2 - 0.08;
    controls.minDistance = 15;
    controls.maxDistance = 7000;
    controls.target.set(0, 0, 0);
    camera.position.set(-600, 1500, 1500);
    controls.update();
    S.controls = controls;

    S.squirrel = makeSquirrel();
    S.squirrel.root.visible = false;
    scene.add(S.squirrel.root);
    S.sq = {
      x: 0, y: GROUND_Y, z: 0, vx: 0, vy: 0, vz: 0, yaw: 0, mode: "ground", tree: null, onTree: null,
      angle: 0, speed: 0, phase: 0, ignoreTree: null, ignoreUntil: 0, airMax: 0, bus: null, pigeon: null,
      camYaw: 0, camPitch: -0.22, camDist: 2.6
    };

    buildTraffic();
    buildBuses();
    buildBirds();
    buildGameWorld();
    wireInput();
  }

  // ---------- Buildings ----------

  // Smallest rectangle around a ring, with u along its long side.
  function rectFit(r) {
    let best = null;
    for (let i = 0; i < r.length; i++) {
      const a = r[i], b = r[(i + 1) % r.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 0.5) continue;
      const ux = (b[0] - a[0]) / len, uz = (b[1] - a[1]) / len;
      let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
      for (const [x, z] of r) {
        const u = x * ux + z * uz, v = -x * uz + z * ux;
        u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
      }
      const area = (u1 - u0) * (v1 - v0);
      if (!best || area < best.area) best = { ux, uz, u0, u1, v0, v1, area };
    }
    if (best && best.u1 - best.u0 < best.v1 - best.v0) {
      const { ux, uz, u0, u1, v0, v1, area } = best;
      best = { ux: -uz, uz: ux, u0: v0, u1: v1, v0: -u1, v1: -u0, area };
    }
    return best;
  }

  // Textured walls by style, roofs (flat or New England gables), and an outline of edges.
  // Returns a grid index of footprints for height lookups (collisions, roofs, pitched roofs).
  function buildBuildings(scene, data, cx, cz, tex) {
    const TINTS = ["#f3efe6", "#e9dcc0", "#c9d6dc", "#d8c9b4", "#b7c4b0", "#e6d3cf", "#cfd3d6", "#f0e2b6", "#c4b5c9"];
    const HOUSE_TINTS = ["#f6f3ec", "#f6f3ec", "#e8dcbc", "#b9c6cc", "#a9b7a1", "#9d4b3d", "#c7c1b5", "#7f8c99", "#efe3c2"];
    const ROOF_TINTS = ["#5b5b5e", "#4a4440", "#6b5a4a", "#3f4a44", "#7a4a3a", "#58606a"];
    const bucket = () => ({ pos: [], uv: [], col: [] });
    const walls = { brick: bucket(), clapboard: bucket(), concrete: bucket(), glass: bucket() };
    const roofs = { gravel: bucket(), shingle: bucket() };
    const epos = [];
    const list = [];
    const color = new T.Color(), roofColor = new T.Color();

    const wallQuad = (b, a, c, y0, y1, u0, u1, col) => {
      b.pos.push(a[0], y0, a[1], c[0], y0, c[1], c[0], y1, c[1], a[0], y0, a[1], c[0], y1, c[1], a[0], y1, a[1]);
      b.uv.push(u0, y0 / FACADE_H, u1, y0 / FACADE_H, u1, y1 / FACADE_H, u0, y0 / FACADE_H, u1, y1 / FACADE_H, u0, y1 / FACADE_H);
      for (let j = 0; j < 6; j++) b.col.push(col.r, col.g, col.b);
    };
    const roofTri = (b, pts, col) => {
      for (const [x, y, z] of pts) {
        b.pos.push(x, y, z);
        b.uv.push(x, -z);
        b.col.push(col.r, col.g, col.b);
      }
    };
    // Walls of one ring from y0 to y1, texture running continuously round the ring.
    const ringWalls = (b, r, y0, y1, col, edges) => {
      const n = r.length;
      let dist = 0;
      for (let i = 0; i < n; i++) {
        const a = r[i], c = r[(i + 1) % n], p = r[(i - 1 + n) % n];
        const len = Math.hypot(c[0] - a[0], c[1] - a[1]);
        wallQuad(b, a, c, y0, y1, dist / FACADE_W, (dist + len) / FACADE_W, col);
        dist += len;
        if (!edges) continue;
        epos.push(a[0], y1, a[1], c[0], y1, c[1]);
        // A vertical edge only at real corners, not along curved walls.
        const t1 = Math.atan2(a[1] - p[1], a[0] - p[0]), t2 = Math.atan2(c[1] - a[1], c[0] - a[0]);
        let turn = Math.abs(t2 - t1);
        if (turn > Math.PI) turn = 2 * Math.PI - turn;
        if (turn > 0.5) epos.push(a[0], y0, a[1], a[0], y1, a[1]);
      }
    };

    (data.layers.buildings3d || []).forEach(([hdm, d], idx) => {
      const h = hdm > 0 ? hdm / 10 : DEFAULT_BUILDING_M;
      const k = hash(idx, 17);
      for (const poly of polygons(parseRings(d, cx, cz))) {
        const area = Math.abs(signedArea(poly.r));
        const fit = !poly.holes.length && area < 320 && (hdm === 0 || h <= 10.5) ? rectFit(poly.r) : null;
        const isHouse = fit && area / fit.area > 0.72 && fit.v1 - fit.v0 > 4;

        if (isHouse) {
          // New England house: clapboard (or brick) walls to the eaves, a gable roof along the long side.
          const { ux, uz, u0, u1, v0, v1 } = fit;
          const hw = (v1 - v0) / 2, vm = (v0 + v1) / 2;
          const ridge = hdm > 0 ? Math.max(6, h) : 8 + hash(idx, 31) * 2.5;
          const eave = Math.max(2.8, ridge - hw * (0.75 + hash(idx, 37) * 0.3));
          const P = (u, v, y) => [u * ux - v * uz, y, u * uz + v * ux];
          const brickHouse = hash(idx, 41) < 0.15;
          color.set(brickHouse ? "#ffffff" : HOUSE_TINTS[Math.floor(hash(idx, 19) * HOUSE_TINTS.length)]);
          const wall = brickHouse ? walls.brick : walls.clapboard;
          ringWalls(wall, poly.r, 0, eave, color, true);
          // Gable ends.
          for (const u of [u0, u1]) {
            const a = P(u, v0, eave), b = P(u, v1, eave), c = P(u, vm, ridge);
            wall.pos.push(...a, ...b, ...c);
            wall.uv.push(0, eave / FACADE_H, (v1 - v0) / FACADE_W, eave / FACADE_H, hw / FACADE_W, ridge / FACADE_H);
            for (let j = 0; j < 3; j++) wall.col.push(color.r, color.g, color.b);
          }
          const o = 0.4, drop = o * (ridge - eave) / hw;
          roofColor.set(ROOF_TINTS[Math.floor(hash(idx, 43) * ROOF_TINTS.length)]);
          for (const vEdge of [v0 - o, v1 + o]) {
            const a = P(u0 - o, vEdge, eave - drop), b = P(u1 + o, vEdge, eave - drop);
            const c = P(u1 + o, vm, ridge), e = P(u0 - o, vm, ridge);
            roofTri(roofs.shingle, [a, b, c, a, c, e], roofColor);
            epos.push(...a, ...b);
          }
          epos.push(...P(u0 - o, vm, ridge), ...P(u1 + o, vm, ridge));
          list.push({ box: poly.box, r: poly.r, holes: [], h: ridge, gable: { ux, uz, vm, hw, eave, ridge } });
          continue;
        }

        const style = h >= 20 ? (k < 0.55 ? "glass" : "concrete")
          : h >= 13 ? (k < 0.5 ? "brick" : "concrete")
          : (k < 0.4 ? "brick" : "clapboard");
        if (style === "clapboard") color.set(TINTS[Math.floor(hash(idx, 19) * TINTS.length)]);
        else color.setScalar(0.86 + hash(idx, 23) * 0.14);
        const shade = 0.8 + hash(idx, 29) * 0.25;
        roofColor.setScalar(shade);
        const flat = [];
        fill(flat, poly, h);
        const pts = [];
        for (let i = 0; i < flat.length; i += 3) pts.push([flat[i], flat[i + 1], flat[i + 2]]);
        roofTri(roofs.gravel, pts, roofColor);
        for (const r of [poly.r, ...poly.holes]) ringWalls(walls[style], r, 0, h, color, true);
        list.push({ box: poly.box, r: poly.r, holes: poly.holes, h });
      }
    });

    const meshOf = (b, material) => {
      const g = new T.BufferGeometry();
      g.setAttribute("position", new T.Float32BufferAttribute(b.pos, 3));
      g.setAttribute("uv", new T.Float32BufferAttribute(b.uv, 2));
      g.setAttribute("color", new T.Float32BufferAttribute(b.col, 3));
      g.computeVertexNormals();
      const m = new T.Mesh(g, material);
      m.castShadow = m.receiveShadow = true;
      scene.add(m);
      return m;
    };
    for (const [name, b] of Object.entries(walls)) {
      if (b.pos.length) meshOf(b, new T.MeshLambertMaterial({ map: tex[name], vertexColors: true, side: T.DoubleSide }));
    }
    // Roof uv is in metres from the top. One texture tile covers 10 m of gravel or 4 m of shingles.
    for (const [name, b] of Object.entries(roofs)) {
      if (!b.pos.length) continue;
      const k = 1 / (name === "gravel" ? 10 : 4);
      tex[name].repeat.set(k, k);
      meshOf(b, new T.MeshLambertMaterial({ map: tex[name], vertexColors: true, side: T.DoubleSide }));
    }
    const eg = new T.BufferGeometry();
    eg.setAttribute("position", new T.Float32BufferAttribute(epos, 3));
    scene.add(new T.LineSegments(eg, new T.LineBasicMaterial({ color: COLORS.edge, transparent: true, opacity: 0.35 })));

    // Grid of footprints, 25 m cells.
    const CELL = 25, grid = new Map();
    list.forEach((b, i) => {
      for (let gx = Math.floor(b.box[0] / CELL); gx <= Math.floor(b.box[2] / CELL); gx++)
        for (let gz = Math.floor(b.box[1] / CELL); gz <= Math.floor(b.box[3] / CELL); gz++) {
          const key = gx * 100003 + gz;
          if (!grid.has(key)) grid.set(key, []);
          grid.get(key).push(i);
        }
    });
    return { list, grid, CELL };
  }

  // Roof height at a point (pitched roofs slope down from the ridge), or 0 outside every footprint.
  function heightAt(x, z) {
    const { list, grid, CELL } = S.buildingIndex;
    const cell = grid.get(Math.floor(x / CELL) * 100003 + Math.floor(z / CELL));
    if (!cell) return 0;
    let h = 0;
    const pt = [x, z];
    for (const i of cell) {
      const b = list[i];
      if (b.h <= h || x < b.box[0] || x > b.box[2] || z < b.box[1] || z > b.box[3]) continue;
      if (!inside(pt, b.r) || b.holes.some(hl => inside(pt, hl))) continue;
      if (b.gable) {
        const g = b.gable, v = -x * g.uz + z * g.ux;
        h = Math.max(h, g.eave + (g.ridge - g.eave) * Math.max(0, 1 - Math.abs(v - g.vm) / g.hw));
      } else h = b.h;
    }
    return h;
  }

  // A point near (x, z) clear of buildings by at least `clear` metres, searching outwards.
  // With `exits`, the spot must also have that many straight 60 m runs out of it with no building,
  // so it is not walled in (for example inside the stadium's horseshoe).
  function openSpot(x, z, clear = 3, exits = 0) {
    const runOut = (px, pz, a) => {
      for (let r = 0; r < 60; r += 1.5) if (heightAt(px + Math.cos(a) * r, pz + Math.sin(a) * r) > 0) return false;
      return true;
    };
    const ok = (px, pz) => heightAt(px, pz) === 0 && [0, 1, 2, 3, 4, 5, 6, 7].every(k =>
      heightAt(px + Math.cos(k * 0.785) * clear, pz + Math.sin(k * 0.785) * clear) === 0) &&
      (!exits || Array.from({ length: 16 }, (_, k) => runOut(px, pz, k / 16 * 6.283)).filter(Boolean).length >= exits);
    if (ok(x, z)) return [x, z];
    for (let r = 2; r < 250; r += 2) {
      for (let k = 0; k < 24; k++) {
        const px = x + Math.cos(k / 24 * 6.283) * r, pz = z + Math.sin(k / 24 * 6.283) * r;
        if (ok(px, pz)) return [px, pz];
      }
    }
    return [x, z];
  }

  // ---------- Trees ----------

  function treeShape(t) {
    t.trunkH = Math.max(1.5, t.h - t.crown * 1.9);
    t.cy = t.trunkH + t.crown * 0.85;
    t.ry = t.crown * 1.15;
    t.top = t.cy + t.ry;
    return t;
  }

  // Low-poly trees as two instanced meshes: trunks and crowns. Each tree record gains its
  // trunk height and crown centre, which the squirrel uses to climb and land.
  function makeTrees(list, crownColor) {
    const group = new T.Group();
    group.userData.records = list;
    if (!list.length) return group;
    const trunkGeo = new T.CylinderGeometry(0.16, 0.24, 1, 6);
    trunkGeo.translate(0, 0.5, 0);
    const crownGeo = new T.IcosahedronGeometry(1, list.length > 20000 ? 0 : 1);
    crownGeo.computeVertexNormals(); // flat facets
    const trunks = new T.InstancedMesh(trunkGeo, new T.MeshLambertMaterial({ color: COLORS.trunk }), list.length);
    const crowns = new T.InstancedMesh(crownGeo, new T.MeshLambertMaterial({ color: 0xffffff }), list.length);
    const m = new T.Matrix4(), q = new T.Quaternion(), s = new T.Vector3(), p = new T.Vector3();
    const base = new T.Color(crownColor), c = new T.Color();
    list.forEach((t, i) => {
      treeShape(t);
      m.compose(p.set(t.x, 0, t.z), q.identity(), s.set(1, t.trunkH, 1));
      trunks.setMatrixAt(i, m);
      m.compose(p.set(t.x, t.cy, t.z), q.setFromAxisAngle(s.set(0, 1, 0), hash(i, 3) * 6.28),
        s.set(t.crown, t.ry, t.crown));
      crowns.setMatrixAt(i, m);
      c.copy(base).offsetHSL((hash(i, 5) - 0.5) * 0.04, 0, (hash(i, 11) - 0.5) * 0.08);
      crowns.setColorAt(i, c);
    });
    for (const mesh of [trunks, crowns]) { mesh.castShadow = true; mesh.receiveShadow = true; group.add(mesh); }
    return group;
  }

  function disposeGroup(g) {
    if (!g) return;
    g.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
    g.parent && g.parent.remove(g);
  }

  const TREE_CELL = 16;
  function indexTrees() {
    S.trees = S.existing.userData.records.concat(S.planted ? S.planted.userData.records : [], S.goldTree ? [S.goldTree] : []);
    S.treeGrid = new Map();
    for (const t of S.trees) {
      const key = Math.floor(t.x / TREE_CELL) * 100003 + Math.floor(t.z / TREE_CELL);
      if (!S.treeGrid.has(key)) S.treeGrid.set(key, []);
      S.treeGrid.get(key).push(t);
    }
    // The squirrel may have been on a tree that is gone now.
    const sq = S.sq;
    if (sq && sq.mode === "climb" && !S.trees.includes(sq.tree)) { sq.mode = "air"; sq.tree = null; }
    if (sq && sq.onTree && !S.trees.includes(sq.onTree)) sq.onTree = null;
  }

  // Calls fn for every tree whose cell touches the 3 x 3 cells around a point (radius >= 16 m).
  function forTreesNear(x, z, fn) {
    const gx = Math.floor(x / TREE_CELL), gz = Math.floor(z / TREE_CELL);
    for (let i = gx - 1; i <= gx + 1; i++) for (let j = gz - 1; j <= gz + 1; j++) {
      const cell = S.treeGrid.get(i * 100003 + j);
      if (cell) for (const t of cell) fn(t);
    }
  }

  // Top surface of a crown at a point, or -Infinity off its walkable top.
  function crownSurface(t, x, z) {
    const r = Math.hypot(x - t.x, z - t.z) / t.crown;
    return r > 0.9 ? -Infinity : t.cy + t.ry * Math.sqrt(1 - r * r);
  }

  // Highest surface at a point no higher than maxY: ground, a roof or a crown top.
  function floorAt(x, z, maxY) {
    let h = GROUND_Y, tree = null;
    const b = heightAt(x, z);
    if (b > h && b <= maxY) h = b;
    forTreesNear(x, z, t => {
      const s = crownSurface(t, x, z);
      if (s > h && s <= maxY) { h = s; tree = t; }
    });
    return { h, tree };
  }

  // ---------- The design: planted trees and forest floor ----------

  // Candidate sites sit on a jittered grid with one cell per tree. A site is planted when its
  // random rank is below the slider share of its land class, so the count matches the 2D totals.
  function plantDesign(design, raster) {
    const { px, width, height } = raster();
    const share = design.mode ? design.share : { public: 0, harvard: 0, private: 0 };
    const any = CLASSES.some(n => share[n] > 0);
    let mask = null;
    if (any && design.mode === "connections") mask = connectionMask(design.connections, width, height);

    const step = Math.sqrt(design.squareMetresPerTree);
    const list = [];
    if (any && (design.mode !== "connections" || mask)) {
      const cols = Math.floor(width / step), rows = Math.floor(height / step);
      for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
        const x = (i + 0.15 + hash(i, j * 2 + 1) * 0.7) * step;
        const y = (j + 0.15 + hash(i * 3 + 1, j) * 0.7) * step;
        const k = Math.floor(y) * width + Math.floor(x);
        if (mask && mask[k * 4] < 128) continue;
        const r = px[k * 4], g = px[k * 4 + 1], b = px[k * 4 + 2];
        const best = Math.max(r, g, b);
        if (best < 128) continue;
        const cls = best === r ? "public" : best === g ? "harvard" : "private";
        if (hash(i * 7 + 3, j * 5 + 2) * 100 >= share[cls]) continue;
        list.push({ x: x - S.cx, z: y - S.cz, h: 11 + hash(i, j + 99) * 8, crown: 3.4 + hash(i + 51, j) * 1.6 });
      }
    }
    disposeGroup(S.planted);
    S.planted = makeTrees(list, COLORS.planted);
    S.scene.add(S.planted);
    S.plantedCount = list.length;
    S.share = design.mode === "allston" ? share : { public: 0, harvard: 0, private: 0 };
    indexTrees();
    placeChestnuts();
    paintLand();
  }

  function connectionMask(connections, width, height) {
    if (!connections.length) return null;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, width, height);
    ctx.setTransform(0.1, 0, 0, 0.1, 0, 0);
    ctx.fillStyle = ctx.strokeStyle = "#ffffff";
    ctx.lineCap = ctx.lineJoin = "round";
    for (const c of connections) {
      const p = new Path2D(c.d);
      if (c.type === "line") { ctx.lineWidth = c.width * 3.048; ctx.stroke(p); }
      else ctx.fill(p, "nonzero");
    }
    const out = ctx.getImageData(0, 0, width, height).data;
    canvas.width = canvas.height = 0;
    return out;
  }

  // In All Allston the ground of each class turns to forest floor as it is forested, as on the 2D map.
  function paintLand() {
    for (const name of CLASSES) {
      const c = new T.Color(S.owner ? COLORS.owner[name] : COLORS.land);
      c.lerp(new T.Color(COLORS.forestFloor), S.share[name] / 100);
      S.landMats[name].color.copy(c);
    }
  }

  // ---------- The squirrel ----------

  // An eastern grey squirrel from simple shapes: grey coat with a brown back, white belly,
  // white eye rings, tufted ears and a big bushy tail with a soft fringe.
  // Local +z is forward, +y is up, feet at the origin.
  function makeSquirrel() {
    const fur = furTexture(S.aniso);
    const furMat = color => new T.MeshLambertMaterial({ color, map: fur });
    const coat = furMat(0x8e8681), back = furMat(0x7c6a5a), belly = furMat(0xf1ebe0), tailMat = furMat(0x9a928b);
    const fringe = new T.MeshLambertMaterial({ color: 0xe4ded6, map: fur, transparent: true, opacity: 0.35, depthWrite: false });
    const eye = new T.MeshPhongMaterial({ color: 0x080808, shininess: 120, specular: 0xffffff });
    const nose = new T.MeshLambertMaterial({ color: 0x3a2a28 });
    const earIn = new T.MeshLambertMaterial({ color: 0xc9a297 });
    const sphere = new T.SphereGeometry(1, 18, 12);
    const add = (parent, geo, material, [x, y, z], [sx, sy, sz] = [1, 1, 1], shadow = true) => {
      const m = new T.Mesh(geo, material);
      m.position.set(x, y, z);
      m.scale.set(sx, sy, sz);
      m.castShadow = shadow;
      parent.add(m);
      return m;
    };

    const root = new T.Group();
    const body = new T.Group();
    root.add(body);
    const torso = add(body, sphere, coat, [0, 0.112, -0.005], [0.068, 0.066, 0.12]);
    torso.rotation.x = -0.18;
    add(body, sphere, back, [0, 0.133, -0.012], [0.055, 0.045, 0.105]).rotation.x = -0.18;
    add(body, sphere, belly, [0, 0.118, 0.07], [0.05, 0.058, 0.055]);
    add(body, sphere, belly, [0, 0.09, 0.0], [0.052, 0.04, 0.09]);
    for (const s of [-1, 1]) add(body, sphere, coat, [s * 0.045, 0.09, -0.065], [0.038, 0.052, 0.058]);

    const head = new T.Group();
    head.position.set(0, 0.185, 0.105);
    body.add(head);
    add(head, sphere, coat, [0, 0, 0], [0.047, 0.045, 0.054]);
    add(head, sphere, coat, [0, -0.012, 0.043], [0.03, 0.027, 0.036]);
    add(head, sphere, nose, [0, -0.004, 0.078], [0.009, 0.007, 0.007], false);
    for (const s of [-1, 1]) {
      add(head, sphere, belly, [s * 0.024, -0.016, 0.03], [0.025, 0.022, 0.025], false);
      add(head, sphere, belly, [s * 0.031, 0.01, 0.024], [0.016, 0.016, 0.014], false);
      add(head, sphere, eye, [s * 0.036, 0.011, 0.028], [0.011, 0.012, 0.011], false);
      const ear = add(head, new T.ConeGeometry(0.017, 0.042, 10), coat, [s * 0.024, 0.05, -0.012]);
      ear.rotation.z = -s * 0.22;
      const inner = add(ear, new T.ConeGeometry(0.011, 0.03, 8), earIn, [0, -0.003, 0.006], [1, 1, 0.5], false);
      inner.rotation.x = 0.1;
    }
    // Whiskers.
    const wp = [];
    for (const s of [-1, 1]) for (const dy of [-0.004, 0.002, 0.008]) wp.push(s * 0.02, -0.01, 0.06, s * 0.07, -0.01 + dy * 2, 0.05);
    const wg = new T.BufferGeometry();
    wg.setAttribute("position", new T.Float32BufferAttribute(wp, 3));
    head.add(new T.LineSegments(wg, new T.LineBasicMaterial({ color: 0x222222 })));

    // Front legs (arms with paws) and hind legs (long feet).
    const arms = [], hinds = [];
    const limb = new T.CylinderGeometry(0.011, 0.009, 0.065, 8);
    limb.translate(0, -0.0325, 0);
    for (const s of [-1, 1]) {
      const a = new T.Group();
      a.position.set(s * 0.032, 0.1, 0.07);
      body.add(a);
      add(a, limb, coat, [0, 0, 0]);
      add(a, sphere, coat, [0, -0.068, 0.006], [0.013, 0.009, 0.016]);
      arms.push(a);
      const h = new T.Group();
      h.position.set(s * 0.05, 0.08, -0.07);
      body.add(h);
      add(h, limb, coat, [0, 0, 0], [1.3, 1.1, 1.3]);
      add(h, sphere, coat, [0, -0.074, 0.02], [0.014, 0.009, 0.035]);
      hinds.push(h);
    }

    // Tail: a chain of fluffy balls that rises behind and curls forward over the back.
    const tail = new T.Group();
    tail.position.set(0, 0.11, -0.115);
    body.add(tail);
    const curve = new T.CatmullRomCurve3([
      [0, 0, 0], [0, 0.04, -0.07], [0, 0.13, -0.125], [0, 0.23, -0.12], [0, 0.31, -0.07], [0, 0.345, 0.005]
    ].map(p => new T.Vector3(...p)));
    const N = 18;
    for (let i = 0; i < N; i++) {
      const t = i / (N - 1), p = curve.getPoint(t);
      const r = 0.026 + 0.04 * Math.sin(Math.PI * Math.min(1, t * 1.25));
      add(tail, sphere, tailMat, [p.x, p.y, p.z], [r * 0.8, r, r]);
      add(tail, sphere, fringe, [p.x, p.y, p.z], [r * 1.25, r * 1.35, r * 1.35], false);
    }
    return { root, body, head, tail, arms, hinds };
  }

  function placeSquirrel(x, z, yaw) {
    const sq = S.sq;
    const f = floorAt(x, z, Infinity);
    Object.assign(sq, { x, z, y: f.h, vx: 0, vy: 0, vz: 0, yaw, mode: "ground", tree: null, onTree: f.tree, speed: 0, bus: null, pigeon: null });
    sq.camYaw = yaw + Math.PI;
  }

  // Camera-relative input direction, or null.
  function inputDir(f, r) {
    if (!f && !r) return null;
    const yaw = S.sq.camYaw;
    let dx = -Math.sin(yaw) * f + Math.cos(yaw) * r, dz = -Math.cos(yaw) * f - Math.sin(yaw) * r;
    const len = Math.hypot(dx, dz);
    return [dx / len, dz / len];
  }

  // Ground walking includes roofs and crown tops. Running into a trunk starts a climb.
  function squirrelGround(dt, f, r, sprint) {
    const sq = S.sq;
    const dir = inputDir(f, r);
    if (dir) sq.yaw = approachAngle(sq.yaw, Math.atan2(dir[0], dir[1]), dt * 14);
    const target = dir ? (sprint ? SQ.sprint : SQ.run) : 0;
    sq.speed += (target - sq.speed) * Math.min(1, dt * 10);
    const fx = Math.sin(sq.yaw), fz = Math.cos(sq.yaw);
    const step = sq.speed * dt;
    if (step < 1e-4) { sq.vx = sq.vz = 0; return; }
    const nx = sq.x + fx * step, nz = sq.z + fz * step;

    // A trunk ahead and below the crown: grab it.
    let grab = null;
    forTreesNear(nx, nz, t => {
      if (grab || sq.y > t.trunkH - 0.3) return;
      const ox = t.x - nx, oz = t.z - nz, d = Math.hypot(ox, oz);
      if (d < 0.42 + (t.trunkR || 0) && (ox * fx + oz * fz) / Math.max(d, 1e-3) > 0.2) grab = t;
    });
    if (grab) { startClimb(grab, Math.atan2(sq.x - grab.x, sq.z - grab.z), sq.y - GROUND_Y + 0.15); return; }

    // Walls block, sliding along them where possible.
    const free = (x, z) => heightAt(x, z) <= sq.y + SQ.step;
    if (free(nx, nz)) { sq.x = nx; sq.z = nz; }
    else if (free(nx, sq.z)) sq.x = nx;
    else if (free(sq.x, nz)) sq.z = nz;
    else sq.speed = 0;
    sq.vx = fx * sq.speed; sq.vz = fz * sq.speed;

    const fl = floorAt(sq.x, sq.z, sq.y + SQ.step);
    if (fl.h < sq.y - 0.05) { sq.mode = "air"; sq.vy = 0; sq.onTree = null; sq.airMax = Math.max(sq.speed, 2); }
    else { sq.y = fl.h; sq.onTree = fl.tree; }
  }

  function startClimb(tree, angle, y) {
    Object.assign(S.sq, { mode: "climb", tree, angle, y: Math.max(0.15, y), vx: 0, vy: 0, vz: 0, onTree: null });
  }

  function trunkRadius(t, y) {
    const base = t.trunkR || 0.24;
    return base - base / 3 * Math.min(1, Math.max(0, y / t.trunkH)) + 0.02;
  }

  function squirrelClimb(dt, f, r, sprint) {
    const sq = S.sq, t = sq.tree;
    sq.y += f * (sprint ? SQ.climbFast : SQ.climb) * dt;
    sq.angle += r * 2.2 * dt;
    sq.speed = Math.abs(f) * SQ.climb + Math.abs(r);
    if (sq.y >= t.trunkH) {
      // Out through the crown and onto its top.
      Object.assign(sq, { mode: "ground", x: t.x, z: t.z, y: t.top, onTree: t, tree: null, speed: 0 });
      return;
    }
    if (sq.y <= 0.1 && f < 0) {
      const R = trunkRadius(t, 0) + 0.3;
      Object.assign(sq, { mode: "ground", x: t.x + Math.sin(sq.angle) * R, z: t.z + Math.cos(sq.angle) * R, y: GROUND_Y, yaw: sq.angle, tree: null, speed: 0 });
      return;
    }
    const R = trunkRadius(t, sq.y);
    sq.x = t.x + Math.sin(sq.angle) * R;
    sq.z = t.z + Math.cos(sq.angle) * R;
  }

  function squirrelAir(dt, f, r) {
    const sq = S.sq;
    const prevY = sq.y;
    sq.vy -= SQ.gravity * dt;
    // A little steering in the air, never faster than the take-off.
    const dir = inputDir(f, r);
    if (dir) {
      sq.vx += dir[0] * SQ.airControl * dt;
      sq.vz += dir[1] * SQ.airControl * dt;
      const h = Math.hypot(sq.vx, sq.vz), cap = Math.max(sq.airMax, 1.5);
      if (h > cap) { sq.vx *= cap / h; sq.vz *= cap / h; }
    }
    const nx = sq.x + sq.vx * dt, nz = sq.z + sq.vz * dt;
    if (heightAt(nx, nz) > sq.y) { sq.vx = sq.vz = 0; } else { sq.x = nx; sq.z = nz; }
    sq.y += sq.vy * dt;
    if (Math.hypot(sq.vx, sq.vz) > 0.3) sq.yaw = approachAngle(sq.yaw, Math.atan2(sq.vx, sq.vz), dt * 8);

    // Catch a trunk on the way past.
    let grab = null;
    forTreesNear(sq.x, sq.z, t => {
      if (grab || (t === sq.ignoreTree && S.time < sq.ignoreUntil)) return;
      if (sq.y > 0.3 && sq.y < t.trunkH - 0.2 && Math.hypot(sq.x - t.x, sq.z - t.z) < 0.45 + (t.trunkR || 0)) grab = t;
    });
    if (grab) { startClimb(grab, Math.atan2(sq.x - grab.x, sq.z - grab.z), sq.y); return; }

    const fl = floorAt(sq.x, sq.z, Math.max(prevY, sq.y) + 0.05);
    if (sq.y <= fl.h) {
      Object.assign(sq, { y: fl.h, vy: 0, mode: "ground", onTree: fl.tree });
      sq.speed = Math.min(SQ.sprint, Math.hypot(sq.vx, sq.vz));
    }
  }

  // Space: a plain jump. Distance depends on the run-up and is capped, so gaps between
  // crowns wider than about 5 m cannot be crossed.
  function squirrelJump() {
    const sq = S.sq;
    if (sq.mode === "bus") return;
    if (sq.mode === "pigeon") return; // Space flaps the pigeon's wings instead (see ridePigeon)
    if (sq.mode === "air") return;
    const current = sq.tree || sq.onTree;
    if (sq.mode === "climb") {
      // Push off the trunk the way the camera faces.
      const fx = -Math.sin(sq.camYaw), fz = -Math.cos(sq.camYaw);
      sq.vx = fx * 4.5; sq.vz = fz * 4.5; sq.vy = 4.5;
      sq.airMax = 4.5;
    } else {
      const h = clamp(sq.speed, 1, SQ.maxJump);
      sq.vx = Math.sin(sq.yaw) * h; sq.vz = Math.cos(sq.yaw) * h; sq.vy = SQ.hop;
      sq.airMax = h;
    }
    if (Math.hypot(sq.vx, sq.vz) > 0.1) sq.yaw = Math.atan2(sq.vx, sq.vz);
    sq.ignoreTree = current;
    sq.ignoreUntil = S.time + 0.4;
    sq.mode = "air";
    sq.tree = sq.onTree = null;
  }

  // Q on a crown: climb back down the trunk.
  function squirrelDown() {
    const sq = S.sq;
    if (sq.mode === "ground" && sq.onTree) startClimb(sq.onTree, sq.camYaw, sq.onTree.trunkH - 0.4);
  }

  function updateSquirrel(dt) {
    const sq = S.sq, keys = S.keys, G = S.game;
    const frozen = G.over || G.won;
    const sprint = !frozen && (keys.has("ShiftLeft") || keys.has("ShiftRight"));
    const f = frozen ? 0 : (keys.has("KeyW") || keys.has("ArrowUp") ? 1 : 0) - (keys.has("KeyS") || keys.has("ArrowDown") ? 1 : 0);
    const r = frozen ? 0 : (keys.has("KeyD") ? 1 : 0) - (keys.has("KeyA") ? 1 : 0);
    const turn = (keys.has("ArrowLeft") ? 1 : 0) - (keys.has("ArrowRight") ? 1 : 0);
    sq.camYaw += turn * 1.8 * dt;
    sq.sprinting = sprint && (f || r) && sq.mode === "ground";

    if (sq.mode === "ground") squirrelGround(dt, f, r, sprint);
    else if (sq.mode === "climb") squirrelClimb(dt, f, r, sprint);
    else if (sq.mode === "air") squirrelAir(dt, f, r);
    else if (sq.mode === "bus") { const b = sq.bus; sq.x = b.x; sq.z = b.z; sq.y = 1.2; sq.yaw = b.yaw; }
    else if (sq.mode === "pigeon") ridePigeon(dt, f, r, sprint);

    // Pose.
    const m = S.squirrel;
    m.root.visible = sq.mode !== "bus" && !(S.time < G.graceUntil && Math.sin(S.time * 30) > 0.3);
    m.root.position.set(sq.x, sq.y, sq.z);
    if (sq.mode === "climb") {
      const t = sq.tree;
      const out = new T.Vector3(Math.sin(sq.angle), 0, Math.cos(sq.angle));
      const up = new T.Vector3(0, 1, 0);
      const side = new T.Vector3().crossVectors(out, up);
      m.root.quaternion.setFromRotationMatrix(new T.Matrix4().makeBasis(side, out, up));
      const R = trunkRadius(t, sq.y) - 0.02;
      m.root.position.set(t.x + out.x * R, sq.y, t.z + out.z * R);
    } else {
      const pitch = sq.mode === "air" ? clamp(-sq.vy * 0.07, -0.7, 0.7) : 0;
      m.root.quaternion.setFromEuler(new T.Euler(pitch, sq.yaw, 0, "YXZ"));
    }
    const moving = (sq.mode === "ground" || sq.mode === "climb") && sq.speed > 0.2;
    if (moving) sq.phase += dt * (8 + sq.speed * 2.2);
    const s = Math.sin(sq.phase);
    m.body.position.y = moving ? Math.abs(s) * 0.035 : 0;
    const air = sq.mode === "air", ride = sq.mode === "pigeon";
    for (const a of m.arms) a.rotation.x = air ? -1.0 : ride ? -0.6 : moving ? s * 0.9 : 0;
    for (const h of m.hinds) h.rotation.x = air ? 0.9 : ride ? 0.5 : moving ? -s * 0.9 : 0;
    m.tail.rotation.x = (moving ? 0.2 + s * 0.15 : Math.sin(S.time * 1.7) * 0.06) + (air ? 0.5 : 0) + (ride ? 0.7 : 0);
    m.tail.rotation.z = moving ? 0 : Math.sin(S.time * 2.3) * 0.12;
    m.head.rotation.y = moving || ride ? 0 : Math.sin(S.time * 0.9) * 0.4;
  }

  // Third-person camera: orbits the squirrel (or the bus) and pulls in rather than enter a building.
  function updateSquirrelCamera() {
    const sq = S.sq, camera = S.camera;
    let tx = S.squirrel.root.position.x, ty = S.squirrel.root.position.y + 0.25, tz = S.squirrel.root.position.z;
    let want = sq.camDist;
    if (sq.mode === "bus") { tx = sq.bus.x; tz = sq.bus.z; ty = 2.5; want = Math.max(16, sq.camDist); }
    else if (sq.mode === "pigeon") want = Math.max(3.5, sq.camDist);
    const cp = Math.cos(sq.camPitch);
    const lx = -Math.sin(sq.camYaw) * cp, ly = Math.sin(sq.camPitch), lz = -Math.cos(sq.camYaw) * cp;
    let dist = want, x, y, z;
    for (let i = 0; i < 10; i++) {
      x = tx - lx * dist; y = ty - ly * dist; z = tz - lz * dist;
      if (y > 0.15 && heightAt(x, z) < y) break;
      dist *= 0.8;
    }
    camera.position.set(x, Math.max(0.15, y), z);
    camera.rotation.set(sq.camPitch, sq.camYaw, 0, "YXZ");
  }

  // ---------- Animals and vehicles drawn as instanced parts ----------

  // part = { geo, color(agent, i), pos: [x, y, z], rx(agent), ry(agent), rz(agent) }
  function makeKind(parts, agents, capacity = agents.length, bob = 0) {
    const meshes = parts.map(p => {
      const mesh = new T.InstancedMesh(p.geo, new T.MeshLambertMaterial({ color: 0xffffff }), Math.max(1, capacity));
      mesh.count = agents.length;
      mesh.castShadow = true;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
      const c = new T.Color();
      for (let i = 0; i < capacity; i++) mesh.setColorAt(i, c.set(p.color(agents[i] || {}, i)));
      S.scene.add(mesh);
      return mesh;
    });
    return { parts, meshes, bob };
  }

  const M4 = {};
  function drawKind(kind, agents) {
    if (!M4.base) {
      Object.assign(M4, {
        base: new T.Matrix4(), local: new T.Matrix4(), out: new T.Matrix4(), q: new T.Quaternion(),
        s: new T.Vector3(), p: new T.Vector3(), e: new T.Euler(0, 0, 0, "YXZ"), e2: new T.Euler()
      });
    }
    const { base, local, out, q, s, p, e, e2 } = M4;
    agents.forEach((a, i) => {
      const lift = kind.bob ? Math.abs(Math.sin(a.phase)) * kind.bob * (a.moving || 0) * a.scale : 0;
      q.setFromEuler(e.set(a.pitch || 0, a.yaw, a.roll || 0, "YXZ"));
      base.compose(p.set(a.x, a.y + lift, a.z), q, s.setScalar(a.hidden ? 0 : a.scale));
      kind.parts.forEach((part, j) => {
        local.makeRotationFromEuler(e2.set(part.rx ? part.rx(a) : 0, part.ry ? part.ry(a) : 0, part.rz ? part.rz(a) : 0));
        local.setPosition(part.pos[0], part.pos[1], part.pos[2]);
        kind.meshes[j].setMatrixAt(i, out.multiplyMatrices(base, local));
      });
    });
    for (const m of kind.meshes) { m.count = agents.length; m.instanceMatrix.needsUpdate = true; }
  }

  const swing = (amp, ph = 0, tilt = 0) => a => tilt + amp * (a.moving || 0) * Math.sin(a.phase + ph);
  const fixed = hex => () => hex;
  const box = (w, h, d, hang) => { const g = new T.BoxGeometry(w, h, d); if (hang) g.translate(0, -h / 2, 0); return g; };
  const ball = (rx, ry, rz) => { const g = new T.SphereGeometry(1, 12, 9); g.scale(rx, ry, rz); return g; };

  // ---------- Pedestrians, cars, dogs and cats ----------

  // Street centrelines become a graph: lines meet where their ends are within 3 m.
  function buildTraffic() {
    const lines = [];
    for (const [w, kind, d] of S.data.layers.streets || []) {
      const pts = parseRings(d, S.cx, S.cz)[0];
      if (!pts || pts.length < 2) continue;
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      const len = cum[cum.length - 1];
      if (len < 1) continue;
      const mid = pts[Math.floor(pts.length / 2)];
      lines.push({ pts, cum, len, w, kind, mid });
    }
    const ends = new Map();
    lines.forEach((l, i) => [0, 1].forEach(e => {
      const p = e ? l.pts[l.pts.length - 1] : l.pts[0];
      const k = Math.floor(p[0] / 5) * 100003 + Math.floor(p[1] / 5);
      if (!ends.has(k)) ends.set(k, []);
      ends.get(k).push({ line: i, end: e, x: p[0], z: p[1] });
    }));
    const carOK = k => k !== 2, footOK = k => k !== 1;
    const linksCar = [], linksFoot = [];
    lines.forEach((l, i) => [0, 1].forEach(e => {
      const p = e ? l.pts[l.pts.length - 1] : l.pts[0];
      const gx = Math.floor(p[0] / 5), gz = Math.floor(p[1] / 5);
      const car = [], foot = [];
      for (let a = gx - 1; a <= gx + 1; a++) for (let b = gz - 1; b <= gz + 1; b++) {
        for (const o of ends.get(a * 100003 + b) || []) {
          if ((o.line === i && o.end === e) || Math.hypot(o.x - p[0], o.z - p[1]) > 3) continue;
          if (carOK(lines[o.line].kind)) car.push(o);
          if (footOK(lines[o.line].kind)) foot.push(o);
        }
      }
      linksCar[i * 2 + e] = car;
      linksFoot[i * 2 + e] = foot;
    }));

    const rnd = seeded(2026);
    const chooser = ok => {
      const idx = [], cum = [];
      let total = 0;
      lines.forEach((l, i) => { if (ok(l)) { total += l.len; idx.push(i); cum.push(total); } });
      return () => {
        if (!idx.length) return -1;
        const v = rnd() * total;
        let lo = 0, hi = cum.length - 1;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < v) lo = mid + 1; else hi = mid; }
        return idx[lo];
      };
    };
    const carLine = chooser(l => carOK(l.kind)), footLine = chooser(l => footOK(l.kind));
    const places = S.data.places || {};
    const stadium = places.stadium ? mapToWorld(places.stadium) : null;
    const fanLine = stadium ? chooser(l => footOK(l.kind) && Math.hypot(l.mid[0] - stadium[0], l.mid[1] - stadium[1]) < 450) : () => -1;
    const traveller = (line, speed, off, y, links) => ({
      line, s: rnd() * lines[line].len, dir: rnd() < 0.5 ? 1 : -1, seg: 0, speed, off, y, links,
      x: 0, z: 0, yaw: 0, phase: rnd() * 6.28, scale: 1, moving: 1, init: false
    });
    const footOffset = l => l.kind === 2 ? (rnd() - 0.5) * 1.2 : (rnd() < 0.5 ? -1 : 1) * (l.w / 2 + 0.6 + rnd() * 1.3);

    const SHIRTS = [0x2f4f7f, 0xa33b3b, 0x3f7f4f, 0xe0c060, 0x333333, 0xf0f0f0, 0x7a4f9a, 0xd9773a, 0x5aa0c8, 0x8a8a8a];
    const PANTS = [0x1f2a44, 0x333333, 0x5b4a3a, 0x6f7a86, 0x2a2a2a, 0xb9a98a];
    const SKIN = [0xf1c7a5, 0xe0ac85, 0xc68a5e, 0x9a6440, 0x6e4529, 0xf6d6bd];
    const HAIR = [0x1b1209, 0x3b2414, 0x6b4a2b, 0xa8844f, 0x2a2a2a, 0xbdbdbd];
    const person = (line, fan) => {
      const p = traveller(line, 1.1 + rnd() * 0.6, footOffset(lines[line]), GROUND_Y, linksFoot);
      p.scale = 0.9 + rnd() * 0.18;
      // Near the stadium most people wear Harvard crimson with a white H on the chest.
      const harvard = fan || (stadium && Math.hypot(lines[line].mid[0] - stadium[0], lines[line].mid[1] - stadium[1]) < 450 && rnd() < 0.6);
      p.shirt = harvard ? COLORS.crimson : pick(rnd, SHIRTS);
      p.logo = harvard ? 0xffffff : p.shirt;
      p.pants = pick(rnd, PANTS); p.skin = pick(rnd, SKIN); p.hair = pick(rnd, HAIR);
      return p;
    };
    const people = [];
    if (lines.length) {
      for (let i = 0; i < COUNTS.people; i++) people.push(person(footLine(), false));
      for (let i = 0; i < COUNTS.harvardFans; i++) { const l = fanLine(); if (l >= 0) people.push(person(l, true)); }
    }
    const CAR_PAINT = [0xf2f2f2, 0x1c1c1c, 0x8c8f94, 0xc4c7cc, 0x9c1f1f, 0x1f3f7a, 0x2f5f3f, 0xe8d8b0, 0x4a4f57, 0xd9a400];
    const cars = [];
    if (lines.length) for (let i = 0; i < COUNTS.cars; i++) {
      const line = carLine(), l = lines[line];
      const fast = l.kind === 1 || l.w >= 13;
      const c = traveller(line, (fast ? 12 : 8) + rnd() * 4, Math.max(1.6, l.w / 4), GROUND_Y, linksCar);
      c.paint = pick(rnd, CAR_PAINT);
      cars.push(c);
    }
    // Leashed dogs walk beside a person; free dogs trot the sidewalks on their own.
    const COATS = [0x6b4423, 0x1c1a18, 0xd2a65a, 0xf0ebe0, 0x8a7f74, 0xa0522d, 0x3a2a1f];
    const dogs = [];
    for (let i = 0; i < COUNTS.leashedDogs && i < people.length; i++) {
      dogs.push({ owner: people[i * 3 % people.length], side: rnd() < 0.5 ? -1 : 1, x: 0, z: 0, y: GROUND_Y, yaw: 0, phase: rnd() * 6,
        scale: 0.65 + rnd() * 0.6, moving: 1, init: false, coat: pick(rnd, COATS), chaseUntil: 0, restUntil: 0 });
    }
    if (lines.length) for (let i = 0; i < COUNTS.freeDogs; i++) {
      const line = footLine();
      const d = traveller(line, 1.6 + rnd() * 0.8, footOffset(lines[line]), GROUND_Y, linksFoot);
      Object.assign(d, { scale: 0.65 + rnd() * 0.6, coat: pick(rnd, COATS), chaseUntil: 0, restUntil: 0 });
      dogs.push(d);
    }
    // Cats keep to a home patch beside a street and stroll, then sit.
    const CAT_COATS = [0xd9822b, 0x1a1a1a, 0x7d7d7d, 0xf2efe8, 0x8b6a4a, 0xb0a08a];
    const cats = [];
    for (let tries = 0; lines.length && cats.length < COUNTS.cats && tries < COUNTS.cats * 20; tries++) {
      const l = lines[footLine()];
      const p = pointAt(l, rnd() * l.len, { seg: 0 });
      const side = rnd() < 0.5 ? -1 : 1, off = l.w / 2 + 3 + rnd() * 5;
      const x = p.x - p.tz * off * side, z = p.z + p.tx * off * side;
      if (heightAt(x, z) > 0) continue;
      cats.push({ hx: x, hz: z, x, z, y: GROUND_Y, yaw: rnd() * 6.28, phase: 0, scale: 0.9 + rnd() * 0.2, moving: 0,
        timer: rnd() * 5, coat: pick(rnd, CAT_COATS), chaseUntil: 0, restUntil: 0 });
    }

    S.traffic = { lines, rnd, people, cars, dogs, cats, footLine, linksFoot };
    S.kinds = {
      people: makeKind(personParts(), people, people.length, 0.03),
      cars: makeKind(carParts(), cars),
      dogs: makeKind(dogParts(), dogs, dogs.length, 0.02),
      cats: makeKind(catParts(), cats, cats.length, 0.01)
    };
    // Leashes from hand to collar.
    const lg = new T.BufferGeometry();
    lg.setAttribute("position", new T.Float32BufferAttribute(new Float32Array(COUNTS.leashedDogs * 6), 3));
    S.leashes = new T.LineSegments(lg, new T.LineBasicMaterial({ color: 0x222222 }));
    S.leashes.frustumCulled = false;
    S.scene.add(S.leashes);
  }

  // Point and travel tangent at distance s along a line. a.seg caches the segment.
  function pointAt(l, s, a) {
    let j = Math.min(a.seg || 0, l.pts.length - 2);
    while (j > 0 && l.cum[j] > s) j--;
    while (j < l.pts.length - 2 && l.cum[j + 1] < s) j++;
    a.seg = j;
    const p = l.pts[j], q = l.pts[j + 1];
    const segLen = Math.max(1e-6, l.cum[j + 1] - l.cum[j]);
    const t = clamp((s - l.cum[j]) / segLen, 0, 1);
    return { x: p[0] + (q[0] - p[0]) * t, z: p[1] + (q[1] - p[1]) * t, tx: (q[0] - p[0]) / segLen, tz: (q[1] - p[1]) / segLen };
  }

  function travel(a, dt) {
    const { lines, rnd } = S.traffic;
    a.s += a.dir * a.speed * dt;
    for (let guard = 0; guard < 4; guard++) {
      const l = lines[a.line];
      if (a.s >= 0 && a.s <= l.len) break;
      const atEnd = a.s > l.len ? 1 : 0;
      const over = atEnd ? a.s - l.len : -a.s;
      const links = a.links[a.line * 2 + atEnd];
      if (!links.length) { a.dir = -a.dir; a.s = atEnd ? l.len - over : over; continue; }
      const next = pick(rnd, links);
      a.line = next.line;
      a.seg = next.end ? lines[next.line].pts.length - 2 : 0;
      if (next.end === 0) { a.dir = 1; a.s = over; } else { a.dir = -1; a.s = lines[next.line].len - over; }
    }
    const l = lines[a.line];
    a.s = clamp(a.s, 0, l.len);
    const p = pointAt(l, a.s, a);
    const tx = p.tx * a.dir, tz = p.tz * a.dir;
    // Keep to the right of the direction of travel: right of (tx, tz) is (-tz, tx).
    const x = p.x - tz * a.off, z = p.z + tx * a.off;
    if (!a.init) { a.x = x; a.z = z; a.yaw = Math.atan2(tx, tz); a.init = true; }
    const k = 1 - Math.exp(-dt * 6);
    a.x += (x - a.x) * k;
    a.z += (z - a.z) * k;
    a.yaw = approachAngle(a.yaw, Math.atan2(tx, tz), dt * 5);
  }

  // Dogs and cats chase a squirrel on the ground, then tire. Leashed dogs only reach so far.
  function chase(a, dt, hunt, o) {
    const dx = hunt.x - a.x, dz = hunt.z - a.z, d = Math.max(1e-3, Math.hypot(dx, dz));
    if (!hunt.onGround || S.time > a.chaseUntil) { a.chaseUntil = 0; return false; }
    const step = Math.min(d, o.speed * dt);
    let nx = a.x + dx / d * step, nz = a.z + dz / d * step;
    if (a.owner) {
      const ox = nx - a.owner.x, oz = nz - a.owner.z, od = Math.hypot(ox, oz);
      if (od > 3.5) { nx = a.owner.x + ox / od * 3.5; nz = a.owner.z + oz / od * 3.5; }
    }
    if (heightAt(nx, nz) === 0) { a.x = nx; a.z = nz; }
    a.yaw = Math.atan2(dx, dz);
    a.phase += dt * 14;
    a.moving = 1;
    if (d < 0.5 * a.scale + 0.25) {
      hurt(o.what);
      a.chaseUntil = 0;
      a.restUntil = S.time + 6;
    }
    return true;
  }

  function maybeStartChase(a, hunt, o) {
    if (!hunt.onGround || S.time < a.restUntil) return;
    if (Math.hypot(hunt.x - a.x, hunt.z - a.z) > o.range) return;
    a.chaseUntil = S.time + o.time;
    a.restUntil = S.time + o.time + o.rest;
    toast(o.alarm, 2);
  }

  const DOG_CHASE = { speed: 6.5, range: 14, time: 5, rest: 7, what: "A dog bit you!", alarm: "A dog is chasing you! Sprint or climb a tree." };
  const CAT_CHASE = { speed: 7.5, range: 9, time: 2.5, rest: 9, what: "A cat caught you!", alarm: "A cat is pouncing! Get up a tree." };

  function updateDog(d, dt, hunt) {
    if (d.chaseUntil && chase(d, dt, hunt, DOG_CHASE)) return;
    if (!d.owner) { travel(d, dt); d.phase += dt * d.speed * 7 / d.scale; d.moving = 1; }
    else {
      const o = d.owner;
      const fx = Math.sin(o.yaw), fz = Math.cos(o.yaw);
      // Half a step ahead and to one side of the walker.
      const tx = o.x + fz * 0.75 * d.side + fx * 0.5, tz = o.z - fx * 0.75 * d.side + fz * 0.5;
      if (!d.init) { d.x = tx; d.z = tz; d.init = true; }
      const k = 1 - Math.exp(-dt * 4);
      const mx = (tx - d.x) * k, mz = (tz - d.z) * k;
      d.x += mx; d.z += mz;
      const moved = Math.hypot(mx, mz);
      d.yaw = approachAngle(d.yaw, moved > 1e-4 ? Math.atan2(mx, mz) : o.yaw, dt * 6);
      d.phase += moved * 7 / d.scale;
      d.moving = moved / dt > 0.2 ? 1 : 0;
    }
    maybeStartChase(d, hunt, DOG_CHASE);
  }

  function updateCat(c, dt, hunt) {
    if (c.chaseUntil && chase(c, dt, hunt, CAT_CHASE)) return;
    const rnd = S.traffic.rnd;
    c.timer -= dt;
    const far = Math.hypot(c.x - c.hx, c.z - c.hz) > 18;
    if (c.timer < 0) {
      c.moving = c.moving ? 0 : 1;
      c.timer = c.moving ? 2 + rnd() * 4 : 3 + rnd() * 7;
      if (c.moving) c.yaw += (rnd() - 0.5) * 2.5;
    }
    if (far) { c.moving = 1; c.yaw = Math.atan2(c.hx - c.x, c.hz - c.z); }
    if (c.moving) {
      const step = 0.8 * dt;
      const nx = c.x + Math.sin(c.yaw) * step, nz = c.z + Math.cos(c.yaw) * step;
      if (heightAt(nx, nz) > 0) c.yaw += 2.2;
      else { c.x = nx; c.z = nz; }
      c.phase += step * 14;
    }
    maybeStartChase(c, hunt, CAT_CHASE);
  }

  function personParts() {
    const leg = box(0.13, 0.82, 0.15, true), arm = box(0.09, 0.6, 0.11, true);
    return [
      { geo: leg, color: a => a.pants, pos: [-0.1, 0.86, 0], rx: swing(0.5) },
      { geo: leg, color: a => a.pants, pos: [0.1, 0.86, 0], rx: swing(0.5, Math.PI) },
      { geo: box(0.4, 0.6, 0.23), color: a => a.shirt, pos: [0, 1.16, 0] },
      { geo: box(0.16, 0.18, 0.012), color: a => a.logo, pos: [0, 1.22, 0.12] },
      { geo: arm, color: a => a.shirt, pos: [-0.255, 1.44, 0], rx: swing(0.45, Math.PI) },
      { geo: arm, color: a => a.shirt, pos: [0.255, 1.44, 0], rx: swing(0.45) },
      { geo: new T.SphereGeometry(0.115, 12, 9), color: a => a.skin, pos: [0, 1.6, 0] },
      { geo: box(0.24, 0.08, 0.25), color: a => a.hair, pos: [0, 1.7, -0.01] }
    ];
  }

  function carParts() {
    const wheel = new T.CylinderGeometry(0.33, 0.33, 0.24, 14);
    wheel.rotateZ(Math.PI / 2);
    const parts = [
      { geo: box(1.8, 0.62, 4.4), color: a => a.paint, pos: [0, 0.62, 0] },
      { geo: box(1.6, 0.52, 2.3), color: fixed(0x26323d), pos: [0, 1.18, -0.2] },
      { geo: box(1.64, 0.07, 2.1), color: a => a.paint, pos: [0, 1.47, -0.25] },
      { geo: box(1.5, 0.12, 0.05), color: fixed(0xfff4cc), pos: [0, 0.72, 2.2] },
      { geo: box(1.5, 0.1, 0.05), color: fixed(0xc0141c), pos: [0, 0.76, -2.2] }
    ];
    for (const [x, z] of [[-0.82, 1.35], [0.82, 1.35], [-0.82, -1.35], [0.82, -1.35]]) parts.push({ geo: wheel, color: fixed(0x161616), pos: [x, 0.33, z] });
    return parts;
  }

  function dogParts() {
    const leg = box(0.065, 0.32, 0.07, true);
    const tail = box(0.045, 0.045, 0.26);
    tail.translate(0, 0, -0.13);
    const coat = a => a.coat;
    const parts = [
      { geo: box(0.22, 0.24, 0.55), color: coat, pos: [0, 0.44, 0] },
      { geo: box(0.18, 0.18, 0.2), color: coat, pos: [0, 0.62, 0.32] },
      { geo: box(0.1, 0.09, 0.13), color: coat, pos: [0, 0.58, 0.47] },
      { geo: box(0.04, 0.04, 0.04), color: fixed(0x111111), pos: [0, 0.6, 0.54] },
      { geo: box(0.05, 0.11, 0.05), color: coat, pos: [-0.075, 0.74, 0.29] },
      { geo: box(0.05, 0.11, 0.05), color: coat, pos: [0.075, 0.74, 0.29] },
      { geo: tail, color: coat, pos: [0, 0.52, -0.27], rx: swing(0.25, 1, 0.7) }
    ];
    for (const [x, z, ph] of [[-0.07, 0.2, 0], [0.07, 0.2, Math.PI], [-0.07, -0.2, Math.PI], [0.07, -0.2, 0]]) {
      parts.push({ geo: leg, color: coat, pos: [x, 0.33, z], rx: swing(0.6, ph) });
    }
    return parts;
  }

  function catParts() {
    const leg = box(0.045, 0.19, 0.045, true);
    const ear = new T.ConeGeometry(0.026, 0.06, 4);
    const tail = box(0.03, 0.32, 0.03);
    tail.translate(0, 0.16, 0);
    const coat = a => a.coat;
    const parts = [
      { geo: box(0.14, 0.14, 0.36), color: coat, pos: [0, 0.25, 0] },
      { geo: box(0.13, 0.12, 0.12), color: coat, pos: [0, 0.34, 0.22] },
      { geo: ear, color: coat, pos: [-0.04, 0.42, 0.22] },
      { geo: ear, color: coat, pos: [0.04, 0.42, 0.22] },
      { geo: tail, color: coat, pos: [0, 0.28, -0.18], rx: swing(0.2, 0.5, -0.35) }
    ];
    for (const [x, z, ph] of [[-0.045, 0.12, 0], [0.045, 0.12, Math.PI], [-0.045, -0.12, Math.PI], [0.045, -0.12, 0]]) {
      parts.push({ geo: leg, color: coat, pos: [x, 0.19, z], rx: swing(0.5, ph) });
    }
    return parts;
  }

  function updateTraffic(dt, hunt) {
    const tr = S.traffic;
    for (const p of tr.people) { travel(p, dt); p.phase += dt * p.speed * 5.2 / p.scale; }
    for (const c of tr.cars) travel(c, dt);
    for (const d of tr.dogs) updateDog(d, dt, hunt);
    for (const c of tr.cats) updateCat(c, dt, hunt);
    drawKind(S.kinds.people, tr.people);
    drawKind(S.kinds.cars, tr.cars);
    drawKind(S.kinds.dogs, tr.dogs);
    drawKind(S.kinds.cats, tr.cats);

    const pos = S.leashes.geometry.attributes.position;
    let n = 0;
    for (const d of tr.dogs) {
      if (!d.owner) continue;
      const o = d.owner, fx = Math.sin(o.yaw), fz = Math.cos(o.yaw);
      // Hand on the dog's side of the walker, at the end of the arm.
      const hs = 0.3 * o.scale * d.side;
      pos.setXYZ(n++, o.x + fz * hs, o.y + 0.85 * o.scale, o.z - fx * hs);
      const dx = Math.sin(d.yaw), dz = Math.cos(d.yaw);
      pos.setXYZ(n++, d.x + dx * 0.3 * d.scale, d.y + 0.58 * d.scale, d.z + dz * 0.3 * d.scale);
    }
    pos.needsUpdate = true;
    S.leashes.geometry.setDrawRange(0, n);
  }

  // ---------- The 66 bus ----------

  // Each direction of route 66 follows the MBTA's own road shape and stops at the real stops.
  function buildBuses() {
    S.routes = [];
    S.buses = [];
    const data = (S.data.places && S.data.places.bus66) || [];
    for (const r of data) {
      const pts = [];
      for (const p of r.path.map(mapToWorld)) {
        const last = pts[pts.length - 1];
        if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.5) pts.push(p);
      }
      if (pts.length < 2) continue;
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      const route = { pts, cum, len: cum[cum.length - 1], stops: [] };
      // Each stop sits at its nearest point on the route.
      for (const st of r.stops) {
        const [x, z] = mapToWorld(st.p);
        let best = { d: Infinity, s: 0 };
        for (let i = 0; i + 1 < pts.length; i++) {
          const [ax, az] = pts[i], [bx, bz] = pts[i + 1];
          const L = cum[i + 1] - cum[i];
          const t = clamp(((x - ax) * (bx - ax) + (z - az) * (bz - az)) / (L * L), 0, 1);
          const d = Math.hypot(ax + (bx - ax) * t - x, az + (bz - az) * t - z);
          if (d < best.d) best = { d, s: cum[i] + L * t };
        }
        if (best.d < 60 && !route.stops.some(o => Math.abs(o.s - best.s) < 15)) route.stops.push({ name: st.name, s: best.s });
      }
      route.stops.sort((a, b) => a.s - b.s);
      const dest = r.name.split(" - ").pop().replace(/ via .*/, "").replace(" Station", "");
      route.dest = dest;
      route.sign = signTexture([{ text: "66  " + dest, size: 34 }], S.aniso);
      S.routes.push(route);
    }
    S.routes.forEach((route, ri) => {
      for (let k = 0; k < COUNTS.busesPerDirection; k++) {
        const s = route.len * k / COUNTS.busesPerDirection;
        const bus = { route: ri, s, seg: 0, speed: 0, dwell: 0, stopIdx: route.stops.findIndex(st => st.s > s), x: 0, z: 0, yaw: 0, init: false };
        if (bus.stopIdx < 0) bus.stopIdx = route.stops.length;
        bus.group = makeBus(route.sign);
        S.scene.add(bus.group);
        S.buses.push(bus);
      }
      // Stop poles with a "66" sign, on the right-hand kerb.
      const signTex = signTexture([{ text: "BUS STOP", size: 20 }, { text: "66", size: 34 }], S.aniso, 128, 128, "#ffffff", "#1b1b1b");
      for (const st of route.stops) {
        const p = pointAt(route, st.s, {});
        st.x = p.x - p.tz * 4.5; st.z = p.z + p.tx * 4.5;
        const g = new T.Group();
        const pole = new T.Mesh(new T.CylinderGeometry(0.04, 0.04, 2.6, 8), new T.MeshLambertMaterial({ color: 0x777777 }));
        pole.position.y = 1.3;
        const sign = new T.Mesh(new T.BoxGeometry(0.03, 0.5, 0.5), [
          new T.MeshLambertMaterial({ map: signTex }), new T.MeshLambertMaterial({ map: signTex }),
          ...[0, 1, 2, 3].map(() => new T.MeshLambertMaterial({ color: 0xffffff }))
        ]);
        sign.position.set(0, 2.4, 0.25);
        g.add(pole, sign);
        g.position.set(st.x, GROUND_Y, st.z);
        g.rotation.y = Math.atan2(p.tx, p.tz);
        S.scene.add(g);
      }
    });
  }

  // A 12 m city bus: white body, the route's yellow stripe, dark windows and a lit route sign.
  function makeBus(signTex) {
    const g = new T.Group();
    const add = (geo, color, x, y, z, extra) => {
      const m = new T.Mesh(geo, extra || new T.MeshLambertMaterial({ color }));
      m.position.set(x, y, z);
      m.castShadow = true;
      g.add(m);
      return m;
    };
    add(new T.BoxGeometry(2.55, 2.55, 12.2), COLORS.bus, 0, 1.75, 0);
    add(new T.BoxGeometry(2.57, 0.95, 10.6), 0x1f2a33, 0, 2.15, -0.6);
    add(new T.BoxGeometry(2.4, 1.3, 0.05), 0x1f2a33, 0, 2.05, 6.1);
    add(new T.BoxGeometry(2.58, 0.32, 12.22), COLORS.busStripe, 0, 1.2, 0);
    add(new T.BoxGeometry(2.0, 0.3, 4), 0xdddddd, 0, 3.15, -2);
    add(new T.PlaneGeometry(2.0, 0.42), 0, 0, 2.86, 6.111, new T.MeshBasicMaterial({ map: signTex }));
    add(new T.BoxGeometry(0.05, 2.1, 1.1), 0x2a3640, 1.28, 1.5, 4.6); // front door, right side
    const wheel = new T.CylinderGeometry(0.5, 0.5, 0.3, 16);
    wheel.rotateZ(Math.PI / 2);
    for (const [x, z] of [[-1.15, 4], [1.15, 4], [-1.15, -3.6], [1.15, -3.6]]) add(wheel, 0x151515, x, 0.5, z);
    return g;
  }

  function updateBus(b, dt) {
    const route = S.routes[b.route];
    if (b.dwell > 0) {
      b.dwell -= dt;
      if (b.dwell <= 0) b.stopIdx++;
    } else {
      const next = route.stops[b.stopIdx];
      const target = next ? next.s : route.len;
      const dist = target - b.s;
      const desired = Math.min(11, Math.sqrt(2 * 1.8 * Math.max(0, dist)) + 0.6);
      b.speed += clamp(desired - b.speed, -6 * dt, 2 * dt);
      b.s += b.speed * dt;
      if (b.s >= target - 0.2) {
        b.s = target;
        b.speed = 0;
        if (next) b.dwell = 8;
        else {
          // End of the line: start the other direction.
          b.route = (b.route + 1) % S.routes.length;
          b.s = 0; b.seg = 0; b.init = false;
          b.stopIdx = 0;
          setBusSign(b);
        }
      }
    }
    const r = S.routes[b.route];
    const p = pointAt(r, b.s, b);
    const x = p.x - p.tz * 2.2, z = p.z + p.tx * 2.2;
    if (!b.init) { b.x = x; b.z = z; b.yaw = Math.atan2(p.tx, p.tz); b.init = true; }
    const k = 1 - Math.exp(-dt * 5);
    b.x += (x - b.x) * k;
    b.z += (z - b.z) * k;
    b.yaw = approachAngle(b.yaw, Math.atan2(p.tx, p.tz), dt * 3);
    b.group.position.set(b.x, GROUND_Y, b.z);
    b.group.rotation.y = b.yaw;
  }

  const busStop = b => b.dwell > 0 ? S.routes[b.route].stops[b.stopIdx] : null;

  // ---------- Pigeons and hawks ----------

  function buildBirds() {
    const rnd = seeded(77);
    const tr = S.traffic;
    S.flocks = [];
    S.pigeons = [];
    const spot = () => {
      for (let i = 0; i < 20; i++) {
        const li = tr.footLine();
        if (li < 0) return null;
        const l = tr.lines[li];
        const p = pointAt(l, rnd() * l.len, {});
        const off = l.kind === 2 ? 0 : (rnd() < 0.5 ? -1 : 1) * (l.w / 2 + 1.2);
        const x = p.x - p.tz * off, z = p.z + p.tx * off;
        if (heightAt(x, z) === 0) return [x, z];
      }
      return null;
    };
    S.pigeonSpot = spot;
    // Flocks wherever the squirrel is likely to be: by the start, at every Dunkin', at bus stops,
    // and scattered along the sidewalks.
    const places = S.data.places || {};
    const centres = [];
    const near = (p, d) => { const a = rnd() * 6.283; return openSpot(p[0] + Math.cos(a) * d, p[1] + Math.sin(a) * d, 1.5); };
    if (places.start) centres.push(near(mapToWorld(places.start), 12));
    for (const d of places.dunkin || []) centres.push(near(mapToWorld(d.p), 10));
    for (const r of places.bus66 || []) r.stops.forEach((s, i) => { if (i % 3 === 0) centres.push(near(mapToWorld(s.p), 8)); });
    for (let f = 0; f < COUNTS.pigeonFlocks; f++) { const c = spot(); if (c) centres.push(c); }
    for (const c of centres) {
      const flock = { x: c[0], z: c[1] };
      S.flocks.push(flock);
      for (let i = 0; i < COUNTS.pigeonsPerFlock; i++) {
        const x = flock.x + (rnd() - 0.5) * 3, z = flock.z + (rnd() - 0.5) * 3;
        S.pigeons.push({ flock, x, z, y: GROUND_Y, yaw: rnd() * 6.28, phase: rnd() * 6, scale: 1.4, moving: 0, state: "ground",
          timer: rnd() * 3, tx: x, tz: z, tuck: 1.4, flap: 0, peck: 0, hidden: false, stamina: GAME.flapTime });
      }
    }
    const grey = fixed(0x8d929c), dark = fixed(0x5d6370);
    const wing = side => {
      const g = box(0.2, 0.018, 0.13);
      g.translate(side * 0.1, 0, 0);
      return { geo: g, color: dark, pos: [side * 0.05, 0.17, -0.01], ry: a => side * a.tuck, rz: a => side * a.flap };
    };
    const head = ball(0.042, 0.045, 0.05);
    head.translate(0, 0.03, 0.02);
    const beak = new T.ConeGeometry(0.011, 0.04, 6);
    beak.rotateX(Math.PI / 2);
    beak.translate(0, 0.025, 0.08);
    S.kinds.pigeons = makeKind([
      { geo: ball(0.075, 0.07, 0.13), color: grey, pos: [0, 0.13, 0], rx: () => -0.15 },
      { geo: ball(0.05, 0.055, 0.05), color: fixed(0x58707a), pos: [0, 0.18, 0.07] },
      { geo: head, color: dark, pos: [0, 0.2, 0.09], rx: a => a.peck },
      { geo: beak, color: fixed(0x2b2b2b), pos: [0, 0.2, 0.09], rx: a => a.peck },
      { geo: box(0.07, 0.012, 0.1), color: dark, pos: [0, 0.12, -0.15], rx: () => 0.15 },
      wing(-1), wing(1),
      { geo: box(0.012, 0.07, 0.012, true), color: fixed(0xb04a4a), pos: [-0.025, 0.07, 0] },
      { geo: box(0.012, 0.07, 0.012, true), color: fixed(0xb04a4a), pos: [0.025, 0.07, 0] }
    ], S.pigeons);

    // Red-tailed hawks circle high up and dive at a squirrel in the open.
    S.hawks = [];
    for (let i = 0; i < COUNTS.hawks; i++) {
      S.hawks.push({ cx: (rnd() - 0.5) * 1600, cz: (rnd() - 0.5) * 1600, r: 35 + rnd() * 25, ang: rnd() * 6.28, alt: 38 + rnd() * 15,
        state: "circle", coolUntil: 0, x: 0, y: 45, z: 0, yaw: 0, pitch: 0, roll: 0, phase: rnd() * 6, scale: 1, flap: 0, tuck: 0 });
    }
    const hawkWing = side => {
      const g = box(0.75, 0.035, 0.34);
      g.translate(side * 0.375, 0, 0);
      return { geo: g, color: fixed(0x6b4a2e), pos: [side * 0.1, 0.02, 0.02], ry: a => side * a.tuck, rz: a => side * a.flap };
    };
    const hbeak = new T.ConeGeometry(0.025, 0.08, 6);
    hbeak.rotateX(Math.PI / 2);
    S.kinds.hawks = makeKind([
      { geo: ball(0.13, 0.12, 0.3), color: fixed(0x6b4a2e), pos: [0, 0, 0] },
      { geo: ball(0.1, 0.09, 0.2), color: fixed(0xe8dcc6), pos: [0, -0.04, 0.04] },
      { geo: ball(0.085, 0.085, 0.1), color: fixed(0x5a3d25), pos: [0, 0.05, 0.3] },
      { geo: hbeak, color: fixed(0xe0b030), pos: [0, 0.03, 0.42] },
      { geo: box(0.3, 0.025, 0.26), color: fixed(0xb0502a), pos: [0, 0, -0.4] },
      hawkWing(-1), hawkWing(1)
    ], S.hawks);
  }

  // A flock flies off together to a new spot nearby.
  function scareFlock(flock) {
    const rnd = S.traffic.rnd;
    let nx = flock.x, nz = flock.z;
    for (let i = 0; i < 8; i++) {
      const a = rnd() * 6.28, d = 25 + rnd() * 25;
      const x = flock.x + Math.cos(a) * d, z = flock.z + Math.sin(a) * d;
      if (heightAt(x, z) === 0) { nx = x; nz = z; break; }
    }
    flock.x = nx; flock.z = nz;
    for (const p of S.pigeons) if (p.flock === flock && p.state === "ground") flyTo(p, nx + (rnd() - 0.5) * 3, nz + (rnd() - 0.5) * 3);
  }

  function flyTo(p, x, z) {
    const d = Math.hypot(x - p.x, z - p.z);
    Object.assign(p, { state: "fly", from: [p.x, p.y, p.z], to: [x, GROUND_Y, z], t: 0, dur: Math.max(1.5, d / 9), arc: 5 + Math.min(15, d / 4) });
    p.yaw = Math.atan2(x - p.x, z - p.z);
  }

  function updatePigeon(p, dt) {
    const rnd = S.traffic.rnd;
    if (p.state === "ridden") return;
    if (p.state === "fly") {
      p.t += dt / p.dur;
      const t = Math.min(1, p.t);
      p.x = p.from[0] + (p.to[0] - p.from[0]) * t;
      p.z = p.from[2] + (p.to[2] - p.from[2]) * t;
      p.y = p.from[1] + (p.to[1] - p.from[1]) * t + Math.sin(Math.PI * t) * p.arc;
      p.phase += dt * 22;
      p.tuck = 0;
      p.flap = Math.sin(p.phase) * 0.9;
      p.peck = 0;
      if (t >= 1) { p.state = "ground"; p.y = GROUND_Y; p.tx = p.x; p.tz = p.z; }
      return;
    }
    p.tuck = 1.4; p.flap = 0;
    p.stamina = Math.min(GAME.flapTime, p.stamina + dt); // rested on the ground
    p.timer -= dt;
    if (p.timer < 0) {
      p.timer = 1 + rnd() * 3;
      p.tx = p.flock.x + (rnd() - 0.5) * 4;
      p.tz = p.flock.z + (rnd() - 0.5) * 4;
    }
    const dx = p.tx - p.x, dz = p.tz - p.z, d = Math.hypot(dx, dz);
    p.moving = d > 0.05 ? 1 : 0;
    if (p.moving) {
      const step = Math.min(d, 0.4 * dt);
      p.x += dx / d * step; p.z += dz / d * step;
      p.yaw = approachAngle(p.yaw, Math.atan2(dx, dz), dt * 6);
      p.phase += dt * 10;
      p.peck = Math.max(0, Math.sin(p.phase)) * 0.3;
    } else {
      p.phase += dt * 6;
      p.peck = Math.max(0, Math.sin(p.phase)) * 0.9;
    }
  }

  // Riding: hold Space and the pigeon flaps its wings and climbs; let go and it glides down.
  // It flies where the camera faces: A/D turn, W faster, S slower. Flapping uses its stamina,
  // which refills while it rests on the ground.
  function ridePigeon(dt, f, r) {
    const sq = S.sq, p = sq.pigeon;
    sq.camYaw -= r * 1.6 * dt;
    p.yaw = approachAngle(p.yaw, sq.camYaw + Math.PI, dt * 3);
    const flapping = S.keys.has("Space") && p.stamina > 0;
    if (flapping) p.stamina = Math.max(0, p.stamina - dt);
    p.vy = (p.vy || 0) + ((flapping ? 4.5 : -1.8) - (p.vy || 0)) * Math.min(1, dt * 3);
    const speed = f > 0 ? 13 : f < 0 ? 4 : 8;
    const nx = p.x + Math.sin(p.yaw) * speed * dt, nz = p.z + Math.cos(p.yaw) * speed * dt;
    if (heightAt(nx, nz) > p.y - 0.4) p.vy = Math.max(p.vy, 0); // a wall ahead: hold height, no way through
    else { p.x = nx; p.z = nz; }
    p.y = Math.min(90, p.y + p.vy * dt);
    if (flapping) {
      p.phase += dt * 20;
      p.flap = Math.sin(p.phase) * 0.9;
    } else p.flap += (0.12 - p.flap) * Math.min(1, dt * 6); // wings held out to glide
    p.tuck = 0;
    sq.x = p.x; sq.z = p.z; sq.y = p.y + 0.27 * p.scale / 1.4 + 0.02; sq.yaw = p.yaw;
    sq.vx = Math.sin(p.yaw) * speed; sq.vz = Math.cos(p.yaw) * speed; sq.vy = p.vy;
    const vy = p.vy;
    const fl = floorAt(p.x, p.z, p.y + 0.3);
    if (vy < 0 && p.y <= fl.h + 0.05) {
      p.y = fl.h;
      dismountPigeon(true);
    }
  }

  function dismountPigeon(landed) {
    const sq = S.sq, p = sq.pigeon;
    if (!p) return;
    sq.pigeon = null;
    p.scale = 1.4;
    if (landed) {
      Object.assign(sq, { mode: "ground", y: floorAt(sq.x, sq.z, sq.y + 0.5).h, vx: 0, vy: 0, vz: 0, speed: 0 });
    } else {
      Object.assign(sq, { mode: "air", vx: sq.vx * 0.5, vz: sq.vz * 0.5, vy: 1, airMax: 4 });
    }
    // The pigeon goes back to its flock.
    p.state = "ground";
    p.y = Math.max(p.y, GROUND_Y);
    flyTo(p, p.flock.x, p.flock.z);
  }

  function updateHawk(h, dt, hunt) {
    if (h.state === "circle") {
      // The circle drifts towards the squirrel, so hawks find it wherever it goes.
      if (hunt.active) {
        const dx = hunt.x - h.cx, dz = hunt.z - h.cz, d = Math.hypot(dx, dz);
        if (d > 30) { h.cx += dx / d * 3 * dt; h.cz += dz / d * 3 * dt; }
      }
      h.ang += 11 / h.r * dt;
      const x = h.cx + Math.cos(h.ang) * h.r, z = h.cz + Math.sin(h.ang) * h.r;
      h.yaw = Math.atan2(x - h.x, z - h.z) || h.yaw;
      h.x = x; h.z = z;
      h.y += (h.alt - h.y) * Math.min(1, dt);
      h.pitch = 0; h.roll = -0.35; h.tuck = 0;
      h.phase += dt * 2;
      h.flap = 0.08 + (Math.sin(h.phase * 0.3) > 0.8 ? Math.sin(h.phase * 6) * 0.5 : 0);
      if (hunt.exposed && S.time > h.coolUntil && Math.hypot(hunt.x - h.x, hunt.z - h.z) < 70) {
        h.state = "dive";
        toast("A hawk is diving at you! Hide under a tree.", 2.5);
      }
    } else if (h.state === "dive") {
      const tx = hunt.x - h.x, ty = hunt.y + 0.15 - h.y, tz = hunt.z - h.z, d = Math.hypot(tx, ty, tz);
      const step = 21 * dt;
      h.x += tx / d * step; h.y += ty / d * step; h.z += tz / d * step;
      h.yaw = Math.atan2(tx, tz);
      h.pitch = Math.asin(clamp(-ty / d, -1, 1));
      h.roll = 0; h.tuck = 0.9; h.flap = 0;
      if (d < 0.9) {
        hurt("A hawk grabbed you!");
        if (S.sq.mode === "pigeon") dismountPigeon(false);
        h.state = "climb"; h.coolUntil = S.time + 14;
      } else if (!hunt.exposed || h.y < 0.5) { h.state = "climb"; h.coolUntil = S.time + 8; }
    } else {
      h.y += 8 * dt;
      h.x += Math.sin(h.yaw) * 12 * dt; h.z += Math.cos(h.yaw) * 12 * dt;
      h.pitch = -0.5; h.roll = 0; h.tuck = 0;
      h.phase += dt * 14;
      h.flap = Math.sin(h.phase) * 0.7;
      if (h.y >= h.alt) {
        h.state = "circle";
        h.cx = h.x - Math.cos(h.ang) * h.r;
        h.cz = h.z - Math.sin(h.ang) * h.r;
      }
    }
  }

  // ---------- Chestnuts, save points and home ----------

  function buildGameWorld() {
    const places = S.data.places || {};
    // Chestnuts: instanced nut and cap. Placed once trees are planted.
    S.nuts = [];
    const nutAgents = Array.from({ length: COUNTS.chestnuts }, () => ({ x: 0, y: 0, z: 0, yaw: 0, scale: 0, hidden: true, phase: 0 }));
    S.kinds.nuts = makeKind([
      { geo: ball(0.06, 0.05, 0.06), color: fixed(0x6b3a1a), pos: [0, 0.05, 0] },
      { geo: (() => { const g = new T.SphereGeometry(0.062, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2); g.scale(1, 0.5, 1); return g; })(), color: fixed(0xc9b48a), pos: [0, 0.07, 0] },
      { geo: box(0.008, 0.03, 0.008), color: fixed(0x5a4a30), pos: [0, 0.1, 0] }
    ], nutAgents, COUNTS.chestnuts);
    S.kinds.nuts.agents = nutAgents;

    // Home: a golden tree by Harvard Stadium, with a beam of light that can be seen from far away.
    const at = places.stadium ? mapToWorld(places.stadium) : [S.cx * 0.3, -S.cz * 0.4];
    const [gx, gz] = openSpot(at[0], at[1], 8, 5);
    S.goldTree = treeShape({ x: gx, z: gz, h: 21, crown: 6.2, golden: true, trunkR: 0.45 });
    const g = new T.Group();
    const trunk = new T.Mesh(new T.CylinderGeometry(0.3, 0.45, S.goldTree.trunkH, 10), new T.MeshStandardMaterial({ color: 0x8a6a2a, metalness: 0.4, roughness: 0.5 }));
    trunk.position.y = S.goldTree.trunkH / 2;
    const crown = new T.Mesh(new T.IcosahedronGeometry(1, 2), new T.MeshStandardMaterial({ color: 0xffc83d, metalness: 0.55, roughness: 0.35, emissive: 0x6b4a00, flatShading: true }));
    crown.position.y = S.goldTree.cy;
    crown.scale.set(S.goldTree.crown, S.goldTree.ry, S.goldTree.crown);
    const beam = new T.Mesh(new T.CylinderGeometry(1.2, 1.2, 400, 16, 1, true),
      new T.MeshBasicMaterial({ color: 0xffd34d, transparent: true, opacity: 0.22, depthWrite: false, fog: false, side: T.DoubleSide }));
    beam.position.y = S.goldTree.top + 200;
    for (const m of [trunk, crown]) { m.castShadow = m.receiveShadow = true; }
    g.add(trunk, crown, beam);
    g.position.set(gx, 0, gz);
    S.scene.add(g);

    // Save points at the real Dunkin' shops: a floating donut over a ring on the pavement.
    S.saves = [];
    const donutGeo = new T.TorusGeometry(0.55, 0.26, 14, 28);
    const dough = new T.MeshLambertMaterial({ color: 0xd9a066 });
    const frosting = new T.MeshLambertMaterial({ color: 0xff5fa2 });
    for (const d of places.dunkin || []) {
      const [x, z] = openSpot(...mapToWorld(d.p), 2.5);
      const group = new T.Group();
      const donut = new T.Group();
      const base = new T.Mesh(donutGeo, dough);
      const top = new T.Mesh(donutGeo, frosting);
      top.scale.set(1.02, 1.02, 0.6);
      top.position.z = 0.1;
      donut.add(base, top);
      donut.position.y = 2.2;
      const ring = new T.Mesh(new T.RingGeometry(2.6, 3, 40), new T.MeshBasicMaterial({ color: 0xff7a00, transparent: true, opacity: 0.7, side: T.DoubleSide }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = GROUND_Y + 0.02;
      const pole = new T.Mesh(new T.CylinderGeometry(0.05, 0.05, 1.6, 8), new T.MeshLambertMaterial({ color: 0xff7a00 }));
      pole.position.y = 0.8;
      group.add(donut, ring, pole);
      group.position.set(x, 0, z);
      S.scene.add(group);
      S.saves.push({ x, z, yaw: Math.PI / 2, name: "Dunkin', " + d.address, donut, lastFed: -Infinity });
    }

    // Start: next to the city tree nearest 162 Allston Street.
    const start = places.start ? mapToWorld(places.start) : [0, 0];
    let tree = null, best = Infinity;
    for (const t of S.existing.userData.records) {
      const d = Math.hypot(t.x - start[0], t.z - start[1]);
      if (d < best) { best = d; tree = t; }
    }
    let sx = start[0], sz = start[1], yaw = 0;
    if (tree && best < 150) {
      const a = Math.atan2(start[0] - tree.x, start[1] - tree.z);
      sx = tree.x + Math.sin(a) * 1.2; sz = tree.z + Math.cos(a) * 1.2;
      yaw = a + Math.PI;
    }
    S.startPoint = { x: sx, z: sz, yaw, name: "162 Allston Street" };
    S.game = { started: false, lives: GAME.lives, food: 100, nuts: 0, nutsToLife: 0, checkpoint: S.startPoint,
      graceUntil: 0, over: false, won: false, startedAt: 0, toastUntil: 0, hudAt: 0 };
  }

  // Chestnuts lie under some trees: one city tree in three and a sample of the planted ones.
  function placeChestnuts() {
    const agents = S.kinds.nuts.agents;
    const cand = [];
    S.existing.userData.records.forEach((t, i) => { if (hash(i, 61) < 0.35) cand.push(t); });
    const planted = S.planted ? S.planted.userData.records : [];
    const keep = Math.min(1, 300 / Math.max(1, planted.length));
    planted.forEach((t, i) => { if (hash(i, 67) < keep) cand.push(t); });
    S.nuts = [];
    for (let i = 0; i < cand.length && S.nuts.length < agents.length; i++) {
      const t = cand[i];
      const a = hash(i, 71) * 6.283, r = 0.8 + hash(i, 73) * 1.6;
      const x = t.x + Math.cos(a) * r, z = t.z + Math.sin(a) * r;
      if (heightAt(x, z) > 0) continue;
      S.nuts.push({ x, z, eatenAt: -Infinity });
    }
    agents.forEach((a, i) => {
      const n = S.nuts[i];
      Object.assign(a, n ? { x: n.x, z: n.z, y: GROUND_Y, scale: 1.4, hidden: false } : { hidden: true });
    });
  }

  // ---------- The game loop ----------

  function toast(text, seconds = 2.5) {
    if (S.view !== "squirrel") return;
    const el = $("game-toast");
    el.textContent = text;
    el.hidden = false;
    S.game.toastUntil = S.time + seconds;
  }

  function hurt(what) {
    const G = S.game, sq = S.sq;
    if (!G.started || G.over || G.won || S.time < G.graceUntil || S.view !== "squirrel") return;
    G.lives--;
    G.graceUntil = S.time + GAME.grace;
    if (G.lives <= 0) { lose(what); return; }
    toast(what + " " + G.lives + (G.lives === 1 ? " life" : " lives") + " left.");
    if (sq.mode === "ground") {
      const a = S.traffic.rnd() * 6.28;
      Object.assign(sq, { mode: "air", vy: 5, vx: Math.sin(a) * 3, vz: Math.cos(a) * 3, airMax: 3, onTree: null });
    }
  }

  function startGame(at) {
    const G = S.game, sq = S.sq;
    if (sq.mode === "pigeon") dismountPigeon(true);
    Object.assign(G, { started: true, lives: GAME.lives, food: 100, over: false, won: false, graceUntil: S.time + 3, startedAt: S.time, nutsToLife: 0 });
    if (at === S.startPoint) G.nuts = 0;
    placeSquirrel(at.x, at.z, at.yaw);
    // Give the squirrel a head start.
    for (const a of [...S.traffic.dogs, ...S.traffic.cats]) { a.chaseUntil = 0; a.restUntil = S.time + 5; }
    for (const h of S.hawks) { if (h.state === "dive") h.state = "climb"; h.coolUntil = S.time + 10; }
    $("game-panel").hidden = true;
  }

  function lose(reason) {
    const G = S.game;
    G.over = true;
    if (S.sq.mode === "pigeon") dismountPigeon(true);
    if (S.sq.mode === "bus") { S.sq.mode = "ground"; S.sq.bus = null; }
    $("game-panel-title").textContent = reason === "starved" ? "You starved" : "Caught!";
    $("game-panel-text").textContent = (reason === "starved" ? "Keep eating chestnuts to stay alive. " : reason + " ") +
      "Back to " + G.checkpoint.name + "…";
    $("game-again").hidden = true;
    $("game-panel").hidden = false;
    setTimeout(() => { if (S.game.over) startGame(S.game.checkpoint); }, 3000);
  }

  function win() {
    const G = S.game;
    G.won = true;
    const secs = Math.round(S.time - G.startedAt);
    $("game-panel-title").textContent = "Home at last!";
    $("game-panel-text").textContent = "The squirrel reached its golden tree by Harvard Stadium in " +
      Math.floor(secs / 60) + " min " + (secs % 60) + " s, eating " + G.nuts + " chestnuts on the way.";
    $("game-again").hidden = false;
    $("game-panel").hidden = false;
  }

  // What the hunters see this frame.
  function huntInfo() {
    const sq = S.sq, G = S.game;
    const active = S.view === "squirrel" && G.started && !G.over && !G.won;
    const onGround = active && (sq.mode === "ground" || sq.mode === "air") && sq.y < 0.9;
    let hidden = sq.mode === "climb" || sq.mode === "bus";
    if (!hidden) forTreesNear(sq.x, sq.z, t => {
      if (!hidden && sq.y < t.cy && Math.hypot(sq.x - t.x, sq.z - t.z) < t.crown * 0.95) hidden = true;
    });
    return { active, onGround, exposed: active && !hidden && S.time > G.graceUntil, x: sq.x, y: sq.y, z: sq.z };
  }

  function updateGame(dt) {
    const G = S.game, sq = S.sq;
    if (!G.started || G.over || G.won) return;

    // Hunger.
    const rate = sq.mode === "bus" || sq.mode === "pigeon" ? DRAIN.ride
      : sq.mode === "climb" ? DRAIN.climb
      : sq.sprinting ? DRAIN.sprint : sq.speed > 0.5 ? DRAIN.run : DRAIN.idle;
    G.food -= GAME.foodDrain * rate * dt;
    if (G.food <= 0) { G.food = 0; lose("starved"); return; }

    // Vehicles.
    if ((sq.mode === "ground" || sq.mode === "air")) {
      const hitBy = (x, z, yaw, halfL, halfW, height) => {
        const dx = sq.x - x, dz = sq.z - z;
        const along = dx * Math.sin(yaw) + dz * Math.cos(yaw), across = dx * Math.cos(yaw) - dz * Math.sin(yaw);
        return sq.y < height && Math.abs(along) < halfL && Math.abs(across) < halfW;
      };
      for (const c of S.traffic.cars) if (hitBy(c.x, c.z, c.yaw, 2.3, 1.0, 1.4)) { hurt("A car hit you!"); break; }
      for (const b of S.buses) if (hitBy(b.x, b.z, b.yaw, 6.2, 1.35, 3.2) && b.speed > 0.3) { hurt("The bus hit you!"); break; }
    }

    // Chestnuts.
    if (sq.mode === "ground") {
      const agents = S.kinds.nuts.agents;
      S.nuts.forEach((n, i) => {
        if (agents[i].hidden || Math.abs(sq.x - n.x) > 0.6 || Math.abs(sq.z - n.z) > 0.6 || sq.y > 1) return;
        n.eatenAt = S.time;
        agents[i].hidden = true;
        G.food = Math.min(100, G.food + GAME.nutFood);
        G.nuts++;
        G.nutsToLife++;
        if (G.nutsToLife >= GAME.nutsPerLife && G.lives < GAME.lives) {
          G.nutsToLife = 0;
          G.lives++;
          toast("Chestnut! You feel stronger: +1 life.");
        } else toast("Chestnut! +" + GAME.nutFood + " food", 1.2);
      });
    }

    // Save points.
    for (const s of S.saves) {
      if (Math.hypot(sq.x - s.x, sq.z - s.z) > 3.5 || sq.y > 3) continue;
      if (G.checkpoint !== s) { G.checkpoint = s; toast("Saved at " + s.name + ". You'll come back here if you lose."); }
      if (S.time - s.lastFed > GAME.donutEvery) {
        s.lastFed = S.time;
        G.food = Math.min(100, G.food + GAME.donutFood);
        toast("Saved at " + s.name + ". A donut crumb: +" + GAME.donutFood + " food.");
      }
    }

    // Home.
    const gt = S.goldTree;
    if (sq.tree === gt || sq.onTree === gt || (Math.hypot(sq.x - gt.x, sq.z - gt.z) < 1.5 && sq.y < 3)) win();
  }

  function updateNuts(dt) {
    const agents = S.kinds.nuts.agents;
    S.nuts.forEach((n, i) => {
      const a = agents[i];
      if (a.hidden && S.time - n.eatenAt > GAME.nutRespawn) a.hidden = false;
      a.yaw += dt * 1.5;
      a.y = GROUND_Y + 0.05 + Math.sin(S.time * 3 + i) * 0.03;
    });
    drawKind(S.kinds.nuts, agents);
    for (const s of S.saves) s.donut.rotation.y += dt * 1.2;
  }

  // What E does where the squirrel is.
  function interaction() {
    const sq = S.sq;
    if (sq.mode === "bus") {
      const stop = busStop(sq.bus);
      return stop ? { text: "E: get off at " + stop.name, act: () => leaveBus(sq.bus) }
        : (() => { const n = S.routes[sq.bus.route].stops[sq.bus.stopIdx]; return { text: n ? "Next stop: " + n.name + " · " + Math.max(0, Math.round(n.s - sq.bus.s)) + " m" : "Next stop: end of the line" }; })();
    }
    if (sq.mode === "pigeon") {
      const left = Math.ceil(sq.pigeon.stamina);
      return { text: (left ? "Hold Space to flap and climb, let go to glide · " + left + " s of flapping left" : "Your pigeon is out of breath: gliding down") + " · A/D turn · W faster, S slower · E to let go", act: () => dismountPigeon(false) };
    }
    if (sq.mode !== "ground") return null;
    for (const b of S.buses) {
      if (!busStop(b)) continue;
      const fx = Math.sin(b.yaw), fz = Math.cos(b.yaw);
      // The front door is on the right, near the front.
      const dx = b.x + fx * 4.6 - fz * 1.3, dz = b.z + fz * 4.6 + fx * 1.3;
      if (Math.hypot(sq.x - dx, sq.z - dz) < 5) return { text: "E: board the 66 to " + S.routes[b.route].dest, act: () => boardBus(b) };
    }
    for (const p of S.pigeons) {
      if (p.state === "ground" && Math.hypot(sq.x - p.x, sq.z - p.z) < 1.5 && Math.abs(sq.y - p.y) < 1) {
        return { text: "E: ride the pigeon", act: () => mountPigeon(p) };
      }
    }
    return null;
  }

  // The secret trick: E at a 66 stop calls a bus, which pulls in a few seconds later.
  // Nothing on screen points to it.
  function summonBus() {
    const sq = S.sq;
    if (sq.mode !== "ground" || !S.buses.length) return;
    let found = null;
    S.routes.forEach((route, ri) => route.stops.forEach((st, si) => {
      const d = Math.hypot(sq.x - st.x, sq.z - st.z);
      if (d < 8 && (!found || d < found.d)) found = { ri, si, st, d };
    }));
    if (!found) return;
    const route = S.routes[found.ri];
    // Already on its way, or already here.
    if (S.buses.some(b => b.route === found.ri && b.stopIdx === found.si && found.st.s - b.s < 80)) return;
    // The bus furthest from the squirrel is the one nobody will see disappear.
    const bus = S.buses.filter(b => b !== sq.bus).sort((a, b) => Math.hypot(b.x - sq.x, b.z - sq.z) - Math.hypot(a.x - sq.x, a.z - sq.z))[0];
    bus.route = found.ri;
    bus.s = Math.max(0, found.st.s - 60);
    bus.seg = 0;
    bus.stopIdx = found.si;
    bus.dwell = 0;
    bus.speed = 8;
    bus.init = false;
    setBusSign(bus);
    toast("Here comes the 66!", 2);
  }

  function setBusSign(b) {
    b.group.children.forEach(m => { if (m.material && m.material.map && m.material.isMeshBasicMaterial) m.material.map = S.routes[b.route].sign; });
  }

  function boardBus(b) {
    Object.assign(S.sq, { mode: "bus", bus: b, tree: null, onTree: null, speed: 0 });
    toast("On the 66 to " + S.routes[b.route].dest + ". Press E at a stop to get off.");
  }

  function leaveBus(b) {
    const fx = Math.sin(b.yaw), fz = Math.cos(b.yaw);
    const x = b.x + fx * 4.6 - fz * 2.6, z = b.z + fz * 4.6 + fx * 2.6;
    placeSquirrel(x, z, b.yaw - Math.PI / 2);
    S.sq.camYaw = b.yaw + Math.PI;
  }

  function mountPigeon(p) {
    Object.assign(S.sq, { mode: "pigeon", pigeon: p, onTree: null, speed: 0 });
    p.state = "ridden";
    p.scale = 2.2;
    p.y = Math.max(p.y, GROUND_Y) + 0.5;
    p.yaw = S.sq.camYaw + Math.PI;
    p.vy = 2;
    S.sq.camPitch = Math.min(S.sq.camPitch, -0.3);
  }

  function updateHud() {
    const G = S.game, sq = S.sq;
    if (S.time < G.hudAt) return;
    G.hudAt = S.time + 0.1;
    $("game-lives").innerHTML = Array.from({ length: GAME.lives }, (_, i) => i < G.lives ? "♥" : '<span class="lost">♥</span>').join("");
    $("game-food").style.width = G.food.toFixed(1) + "%";
    $("game-food-bar").classList.toggle("low", G.food < 25);
    $("game-nuts").textContent = G.nuts + (G.nuts === 1 ? " chestnut" : " chestnuts") + " eaten";
    const gt = S.goldTree;
    const dx = gt.x - sq.x, dz = gt.z - sq.z, d = Math.hypot(dx, dz);
    const fx = -Math.sin(sq.camYaw), fz = -Math.cos(sq.camYaw), rx = Math.cos(sq.camYaw), rz = -Math.sin(sq.camYaw);
    const ang = Math.atan2(dx * rx + dz * rz, dx * fx + dz * fz);
    $("game-arrow").style.transform = "rotate(" + ang + "rad)";
    $("game-goal").textContent = "Home, the golden tree: " + (d > 1000 ? (d / 1000).toFixed(1) + " km" : Math.round(d) + " m");
    $("game-save").textContent = "Save point: " + G.checkpoint.name;
    // The nearest pigeon on the ground, for a ride.
    let pb = null, pd = Infinity;
    for (const p of S.pigeons) {
      if (p.state !== "ground") continue;
      const d2 = Math.hypot(p.x - sq.x, p.z - sq.z);
      if (d2 < pd) { pd = d2; pb = p; }
    }
    if (pb) {
      const px = pb.x - sq.x, pz = pb.z - sq.z;
      $("game-pigeon-arrow").style.transform = "rotate(" + Math.atan2(px * rx + pz * rz, px * fx + pz * fz) + "rad)";
      $("game-pigeon").textContent = "Nearest pigeons: " + Math.round(pd) + " m";
    }
    const it = G.over || G.won ? null : interaction();
    $("game-prompt").hidden = !it;
    if (it) $("game-prompt").textContent = it.text;
    if (S.time > G.toastUntil) $("game-toast").hidden = true;
  }

  // ---------- Inside the 66 (2D) ----------

  // Riding the bus shows a flat 2D cartoon of the inside of the bus, drawn on a canvas over the
  // 3D view: one-point perspective down the aisle from the front (like a photo taken by the
  // driver), flat colours and thick black outlines. Passengers are busy with phones, calls,
  // books and naps, the squirrel fidgets in its seat, the street slides past the windows at the
  // bus's real speed, and an LED sign shows the next stop and how far it is.
  // Drawing space is 1600 x 900, scaled to cover the window. Bus space is metres: x to the
  // right, y up from the floor, d = depth from the camera at the front (the back wall is at 12.4).
  const BUS2D = { W: 1600, H: 900, halfW: 1.25, back: 12.4, winLow: 1.0, winHigh: 1.95, roof: 2.35, camX: -0.15, camY: 1.62, f: 720, period: 90, road: -0.9 };
  const INK = "#1b1b1b";
  const FACADES2D = ["#f2d7a6", "#a9cfe0", "#e8a59a", "#c9e0b0", "#f4efe4", "#b84b3e", "#d9c2e6", "#f6e08a"];

  function setupBus2D() {
    const rnd = seeded(66);
    const canvas = $("bus-2d");
    const B = {
      canvas, ctx: canvas.getContext("2d"), rnd, t: 0, scroll: 0, lastSpeed: 0, lean: 0,
      look: { yaw: 0, pitch: 0 }, cx: 0, cy: 0, signScroll: 0, sq: { act: "look", until: 0, start: 0, blinkAt: 2 }
    };
    // Seats: forward-facing pairs on both sides, side-facing seats behind the fare box, a bench at the back.
    const seats = [];
    for (let d = 2.2; d < 11; d += 0.82) seats.push({ x: -0.95, d }, { x: -0.52, d });
    for (let d = 2.6; d < 4.8; d += 0.5) seats.push({ x: 0.98, d, side: true });
    for (let d = 5.4; d < 11; d += 0.82) seats.push({ x: 0.52, d }, { x: 0.95, d });
    for (const x of [-0.95, -0.48, 0, 0.48, 0.95]) seats.push({ x, d: 11.8 });
    B.seats = seats;
    // The squirrel takes the aisle seat of the second row on the left; someone sits by the window next to it.
    B.sqSeat = seats[3];
    const ACTS = ["phone", "phone", "phone", "call", "window", "sleep", "book", "phone"];
    const SKIN = ["#f3c9a5", "#e5ad83", "#c98b5c", "#9a6440", "#6e4529"];
    const SHIRT = ["#2a62c8", "#d9473b", "#3fa65a", "#f2c200", "#f4f4f4", "#7a4f9a", "#f08a3c", "#2bb3c0", "#a51c30"];
    const PANTS = ["#2d3a5c", "#333333", "#5b4a3a", "#6f7a86", "#3b5f8a"];
    const HAIR = ["#2a1a0e", "#4a2c16", "#7a4a24", "#1b1b1b", "#b8823f", "#9a9a9a"];
    B.riders = [];
    seats.forEach((s, i) => {
      if (s === B.sqSeat || s.side || (i !== 2 && rnd() > 0.5)) return;
      B.riders.push({
        seat: s, act: pick(rnd, ACTS), skin: pick(rnd, SKIN), shirt: pick(rnd, SHIRT), pants: pick(rnd, PANTS), hair: pick(rnd, HAIR),
        cap: rnd() < 0.3 ? pick(rnd, ["#2a62c8", "#d9473b", "#a51c30"]) : null, glasses: rnd() < 0.35,
        phase: rnd() * 10, blinkAt: rnd() * 4, look: 0, lookUntil: 0, feed: rnd() * 10, bookColor: rnd() < 0.5 ? "#b3342e" : "#3d6b3a"
      });
    });
    // The street outside each side: houses, trees and lamp posts, repeating every `period` metres.
    B.street = [-1, 1].map(() => {
      const items = [];
      for (let a = 0; a < BUS2D.period;) {
        if (rnd() < 0.7) {
          const w = 6 + rnd() * 8;
          items.push({ kind: "house", a, w, h: 7 + rnd() * 6, off: 6 + rnd() * 3, color: pick(rnd, FACADES2D) });
          a += w + 1 + rnd() * 3;
        } else {
          items.push({ kind: "tree", a: a + 1.5, r: 1.6 + rnd() * 0.8, h: 4.5 + rnd() * 2, off: 3.4 });
          a += 4;
        }
        if (rnd() < 0.35) items.push({ kind: "lamp", a, off: 2.5 });
      }
      return items;
    });
    B.ads = Array.from({ length: 16 }, () => pick(rnd, ["#f6c445", "#4caf50", "#e2557a", "#2d6cdf", "#2b2b3a", "#f08a3c", "#2bb3c0"]));
    // Drag to look around a little from the seat.
    let drag = null;
    canvas.addEventListener("pointerdown", e => { drag = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); });
    canvas.addEventListener("pointermove", e => {
      if (!drag) return;
      B.look.yaw = clamp(B.look.yaw + (e.clientX - drag.x) * 0.0008, -0.3, 0.3);
      B.look.pitch = clamp(B.look.pitch + (e.clientY - drag.y) * 0.0008, -0.2, 0.2);
      drag = { x: e.clientX, y: e.clientY };
    });
    for (const ev of ["pointerup", "pointercancel"]) canvas.addEventListener(ev, () => { drag = null; });
    S.bus2d = B;
  }

  // Bus space to drawing space.
  function bp(x, y, d) {
    const B = S.bus2d;
    d = Math.max(d, 0.3);
    return [B.cx + BUS2D.f * (x - BUS2D.camX) / d, B.cy - BUS2D.f * (y - BUS2D.camY) / d];
  }

  function poly(ctx, pts, fill, lw) {
    ctx.beginPath();
    pts.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]));
    ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (lw) { ctx.lineWidth = lw; ctx.strokeStyle = INK; ctx.stroke(); }
  }

  // A flat shape from bus-space corners. Outlines get thinner with distance unless lw is given.
  function bq(ctx, corners, fill, lw) {
    const dAvg = corners.reduce((s, c) => s + Math.max(c[2], 0.3), 0) / corners.length;
    poly(ctx, corners.map(c => bp(c[0], c[1], c[2])), fill, lw === undefined ? clamp(10 / dAvg, 1, 4) : lw);
  }

  // A thick tube along bus-space points (rails and poles), outlined.
  function tube(ctx, pts, radius, color) {
    const P = pts.map(p => bp(p[0], p[1], p[2]));
    for (const [w, c] of [[3.5, INK], [0, color]]) {
      for (let i = 0; i + 1 < P.length; i++) {
        ctx.beginPath();
        ctx.moveTo(P[i][0], P[i][1]);
        ctx.lineTo(P[i + 1][0], P[i + 1][1]);
        ctx.lineWidth = BUS2D.f * radius * 2 / Math.max(0.3, (pts[i][2] + pts[i + 1][2]) / 2) + w;
        ctx.strokeStyle = c;
        ctx.stroke();
      }
    }
  }

  function drawStreet2D(ctx, B, side, withSky) {
    const { W, H, halfW, road, period } = BUS2D;
    if (withSky) {
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, "#7fc8f5");
      g.addColorStop(0.6, "#e4f4fb");
      ctx.fillStyle = g;
      ctx.fillRect(-W, -H, W * 3, H * 3);
    }
    const far = 150;
    bq(ctx, [[side * halfW, road, 0.4], [side * halfW, road, far], [side * 60, road, far], [side * 60, road, 0.4]], "#6d6f73", 0);
    bq(ctx, [[side * (halfW + 2.2), road + 0.15, 0.4], [side * (halfW + 2.2), road + 0.15, far], [side * 60, road + 0.15, far], [side * 60, road + 0.15, 0.4]], "#cdc6b6");
    // Items glide in from beside the camera and recede towards the back as the bus moves.
    const items = B.street[side < 0 ? 0 : 1]
      .map(it => ({ it, d: ((it.a + B.scroll) % period + period) % period - 15 }))
      .filter(o => o.d < 90).sort((a, b) => b.d - a.d);
    for (const { it, d } of items) {
      const X = side * (halfW + it.off);
      if (it.kind === "house") {
        const d1 = Math.max(d, 0.4), d2 = d + it.w, top = road + it.h;
        if (d2 <= 0.4) continue;
        bq(ctx, [[X, road, d1], [X, road, d2], [X, top, d2], [X, top, d1]], it.color);
        bq(ctx, [[X, top - 0.5, d1], [X, top - 0.5, d2], [X, top, d2], [X, top, d1]], "rgba(0,0,0,0.15)", 0);
        for (let y = road + 1.4; y + 1.4 < top - 0.6; y += 2.8) {
          for (let dd = d + 0.8; dd + 1 < d2; dd += 2.2) {
            if (dd < 0.4) continue;
            bq(ctx, [[X, y, dd], [X, y, dd + 1], [X, y + 1.4, dd + 1], [X, y + 1.4, dd]], "#cfeaf7");
          }
        }
        const dm = d + it.w / 2;
        if (dm > 0.9) bq(ctx, [[X, road, dm - 0.5], [X, road, dm + 0.5], [X, road + 2.1, dm + 0.5], [X, road + 2.1, dm - 0.5]], "#6b4a32");
      } else if (it.kind === "tree") {
        if (d < 0.6) continue;
        tube(ctx, [[X, road, d], [X, road + it.h * 0.65, d]], 0.14, "#7a5034");
        const [cx, cy] = bp(X, road + it.h, d);
        const s = BUS2D.f / d;
        ctx.lineWidth = clamp(10 / d, 1, 4);
        ctx.strokeStyle = INK;
        for (const [dx, dy, rr, c] of [[-0.7, 0.3, 0.75, "#3f8f3a"], [0.6, 0.25, 0.7, "#4c9d42"], [0, -0.2, 0.85, "#5cae4a"]]) {
          ctx.beginPath();
          ctx.arc(cx + dx * it.r * s * 0.6, cy + dy * it.r * s, it.r * rr * s, 0, 6.283);
          ctx.fillStyle = c;
          ctx.fill();
          ctx.stroke();
        }
      } else if (it.kind === "lamp") {
        if (d < 0.6) continue;
        tube(ctx, [[X, road, d], [X, road + 4.2, d]], 0.06, "#4a5560");
        const [lx, ly] = bp(X, road + 4.3, d);
        ctx.beginPath();
        ctx.arc(lx, ly, BUS2D.f * 0.22 / d, 0, 6.283);
        ctx.fillStyle = "#fff1a8";
        ctx.fill();
        ctx.lineWidth = clamp(10 / d, 1, 3);
        ctx.stroke();
      }
    }
  }

  // A seated passenger in front view, drawn in metres around the front of the seat (y down).
  function drawRider(ctx, r, t, dt, moving, lean) {
    const ph = t + r.phase;
    const lw = 0.014;
    const shape = (fill, path) => {
      ctx.beginPath(); path();
      ctx.fillStyle = fill; ctx.fill();
      ctx.lineWidth = lw; ctx.strokeStyle = INK; ctx.stroke();
    };
    const rr = (x, y, w, h, rad) => ctx.roundRect ? ctx.roundRect(x, y, w, h, rad) : ctx.rect(x, y, w, h);
    const limb = (pts, color, width) => {
      for (const [w, c] of [[width + 0.028, INK], [width, color]]) {
        ctx.beginPath();
        pts.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]));
        ctx.lineWidth = w; ctx.strokeStyle = c; ctx.lineCap = ctx.lineJoin = "round"; ctx.stroke();
      }
    };
    const hand = (x, y) => shape(r.skin, () => ctx.arc(x, y, 0.045, 0, 6.283));
    // Blink every few seconds.
    r.blinkAt -= dt;
    if (r.blinkAt < -0.13) r.blinkAt = 2.5 + (Math.sin(ph * 7.3) + 1) * 1.6;
    const blink = r.act === "sleep" ? 0.08 : r.blinkAt < 0 ? 0.1 : 1;
    if (r.act === "window" && t > r.lookUntil) { r.look = r.look ? 0 : 1; r.lookUntil = t + 3 + (Math.sin(ph * 3.1) + 1) * 2; }
    const side = Math.sign(r.seat.x);

    ctx.save();
    ctx.rotate(Math.sin(ph * 1.3) * 0.025 * moving);
    // Upper body grows a touch when the bus brakes and the rider lurches towards us.
    const lurch = 1 + lean * 0.8;
    // Torso and collar.
    ctx.save();
    ctx.scale(lurch, lurch);
    const breathe = Math.sin(ph * 1.6) * 0.008;
    shape(r.shirt, () => rr(-0.18, -0.53 - breathe, 0.36, 0.55 + breathe, 0.13));
    shape("#f4f4f4", () => ctx.ellipse(0, -0.51 - breathe, 0.085, 0.035, 0, 0, 6.283));
    // Head.
    let hx = 0, hy = -0.69 - breathe, tilt = 0, lookX = 0, lookY = 0, lid = 1;
    if (r.act === "phone" || r.act === "book") { hy += 0.025; lookY = 0.012; lid = 0.65; }
    if (r.act === "window") { hx = r.look * side * 0.03; lookX = r.look * side * 0.016; }
    if (r.act === "sleep") tilt = 0.25 + Math.sin(ph * 0.5) * 0.08 + lean;
    if (r.act === "call") tilt = 0.12;
    ctx.save();
    ctx.translate(hx, hy);
    ctx.rotate(tilt);
    for (const s of [-1, 1]) shape(r.skin, () => ctx.arc(s * 0.13, 0.01, 0.032, 0, 6.283));
    shape(r.skin, () => ctx.arc(0, 0, 0.13, 0, 6.283));
    shape(r.hair, () => { ctx.arc(0, 0, 0.137, Math.PI, 0); ctx.lineTo(0.137, -0.015); ctx.quadraticCurveTo(0, -0.08, -0.137, -0.015); ctx.closePath(); });
    if (r.cap) {
      shape(r.cap, () => { ctx.arc(0, -0.03, 0.142, Math.PI, 0); ctx.closePath(); });
      shape("#d9473b", () => ctx.ellipse(0, -0.03, 0.16, 0.03, 0, 0, 6.283));
    }
    // Eyes, brows, nose, mouth.
    for (const s of [-1, 1]) {
      shape("#ffffff", () => ctx.ellipse(s * 0.048, 0.01, 0.034, 0.04 * Math.min(blink, lid), 0, 0, 6.283));
      if (blink > 0.5) { ctx.beginPath(); ctx.arc(s * 0.048 + lookX, 0.012 + lookY, 0.016, 0, 6.283); ctx.fillStyle = INK; ctx.fill(); }
      ctx.beginPath(); ctx.moveTo(s * 0.025, -0.045); ctx.lineTo(s * 0.075, -0.05 - (r.act === "call" ? 0.01 : 0)); ctx.lineWidth = 0.014; ctx.strokeStyle = INK; ctx.stroke();
    }
    if (r.glasses) {
      ctx.lineWidth = 0.013; ctx.strokeStyle = INK;
      for (const s of [-1, 1]) { ctx.beginPath(); rr(s * 0.048 - 0.045, -0.025, 0.09, 0.07, 0.015); ctx.stroke(); }
      ctx.beginPath(); ctx.moveTo(-0.003, 0.0); ctx.lineTo(0.003, 0.0); ctx.stroke();
    }
    ctx.beginPath(); ctx.arc(0.008, 0.05, 0.02, -0.3, 1.6); ctx.lineWidth = 0.012; ctx.stroke();
    if (r.act === "call") {
      const open = Math.abs(Math.sin(ph * 11)) * (Math.sin(ph * 0.8) > -0.2 ? 1 : 0);
      shape("#7a2626", () => ctx.ellipse(0, 0.088, 0.028, 0.008 + open * 0.02, 0, 0, 6.283));
    } else if (r.act === "sleep") {
      shape("#7a2626", () => ctx.ellipse(0, 0.09, 0.012, 0.012 + Math.abs(Math.sin(ph)) * 0.006, 0, 0, 6.283));
    } else {
      ctx.beginPath(); ctx.arc(0, 0.06, 0.035, 0.35, Math.PI - 0.35); ctx.lineWidth = 0.012; ctx.stroke();
    }
    if (r.act === "call") {
      // Phone at the ear.
      shape("#1c1c1c", () => rr(0.125, -0.06, 0.05, 0.13, 0.012));
    }
    ctx.restore();
    ctx.restore();

    // Legs: knees towards us, shins down to the floor, shoes.
    for (const s of [-1, 1]) {
      shape(r.pants, () => rr(s * 0.1 - 0.062, 0, 0.124, 0.43, 0.05));
      shape("#2a2a2a", () => ctx.ellipse(s * 0.1, 0.45, 0.085, 0.04, 0, 0, 6.283));
      shape(r.pants, () => ctx.ellipse(s * 0.1, 0.0, 0.088, 0.07, 0, 0, 6.283));
    }

    // Arms and props, by activity.
    ctx.save();
    ctx.scale(lurch, lurch);
    const SH = [[-0.19, -0.45], [0.19, -0.45]];
    if (r.act === "phone") {
      const tap = Math.sin(ph * 14) * 0.006 * (Math.sin(ph * 0.9) > 0 ? 1 : 0);
      limb([SH[0], [-0.23, -0.2], [-0.05, -0.27]], r.shirt, 0.085);
      limb([SH[1], [0.23, -0.2], [0.05, -0.27 + tap]], r.shirt, 0.085);
      shape("#1c1c1c", () => rr(-0.05, -0.38, 0.1, 0.17, 0.015));
      // The feed scrolls on the screen.
      ctx.save();
      ctx.beginPath(); ctx.rect(-0.04, -0.37, 0.08, 0.15); ctx.clip();
      ctx.fillStyle = "#e9f3ff"; ctx.fillRect(-0.04, -0.37, 0.08, 0.15);
      r.feed += dt * (Math.sin(ph * 0.5) > -0.3 ? 0.06 : 0);
      const COLS = ["#ff6b8a", "#4cc3ff", "#ffd34d", "#7be07b"];
      for (let i = -1; i < 6; i++) {
        const y = -0.37 + ((i * 0.035 - r.feed) % 0.21 + 0.21) % 0.21 - 0.03;
        ctx.fillStyle = COLS[(i + 8) % 4];
        ctx.fillRect(-0.033, y, 0.066, 0.022);
      }
      ctx.restore();
      hand(-0.05, -0.26); hand(0.05, -0.26 + tap);
    } else if (r.act === "call") {
      limb([SH[0], [-0.24, -0.2], [-0.12, -0.03]], r.shirt, 0.085);
      hand(-0.12, -0.03);
      limb([SH[1], [0.27, -0.38], [0.17, -0.66]], r.shirt, 0.085);
      hand(0.16, -0.66);
    } else if (r.act === "book") {
      limb([SH[0], [-0.25, -0.2], [-0.16, -0.25]], r.shirt, 0.085);
      limb([SH[1], [0.25, -0.2], [0.16, -0.25]], r.shirt, 0.085);
      shape(r.bookColor, () => rr(-0.18, -0.4, 0.36, 0.25, 0.01));
      shape("#f6f1e2", () => rr(-0.16, -0.385, 0.155, 0.22, 0.005));
      // Turn a page every few seconds.
      const k = (ph % 7) / 7;
      const w = k > 0.85 ? 0.155 * Math.cos(Math.PI * (k - 0.85) / 0.15) : 0.155;
      shape("#fbf7ec", () => rr(0.005, -0.385, Math.max(0.004, Math.abs(w)), 0.22, 0.005));
      hand(-0.17, -0.25); hand(0.17, -0.25);
    } else {
      limb([SH[0], [-0.24, -0.2], [-0.12, -0.03]], r.shirt, 0.085);
      limb([SH[1], [0.24, -0.2], [0.12, -0.03]], r.shirt, 0.085);
      hand(-0.12, -0.03); hand(0.12, -0.03);
    }
    ctx.restore();
    ctx.restore();
    // Sleepers breathe out little z's.
    if (r.act === "sleep") {
      ctx.save();
      ctx.scale(0.01, 0.01);
      ctx.font = "bold 9px Arial, sans-serif";
      ctx.fillStyle = INK;
      for (let i = 0; i < 3; i++) {
        const k = ((ph * 0.4 + i / 3) % 1);
        ctx.globalAlpha = 1 - k;
        ctx.fillText("z", 14 + k * 10 + i * 3, -80 - k * 40);
      }
      ctx.restore();
    }
  }

  // The squirrel sitting up on the seat, in cartoon front view (metres, y down), always fidgeting:
  // it looks around, wiggles into the seat, turns a circle, grooms its face and fluffs its tail.
  function drawSquirrel2D(ctx, B, t, dt) {
    const Q = B.sq;
    if (t > Q.until) {
      Q.act = pick(B.rnd, ["look", "wiggle", "turn", "groom", "fluff", "look"]);
      Q.start = t;
      Q.until = t + (Q.act === "turn" ? 1.4 : 2.5 + B.rnd() * 2.5);
    }
    const k = t - Q.start;
    Q.blinkAt -= dt;
    if (Q.blinkAt < -0.12) Q.blinkAt = 2 + B.rnd() * 3;
    const blink = Q.blinkAt < 0 ? 0.12 : 1;
    const lw = 0.012;
    const shape = (fill, path, line = true) => {
      ctx.beginPath(); path();
      ctx.fillStyle = fill; ctx.fill();
      if (line) { ctx.lineWidth = lw; ctx.strokeStyle = INK; ctx.stroke(); }
    };
    let flip = 1, hop = 0, rot = 0, look = 0, tailSway = Math.sin(t * 1.7) * 0.08, fluff = 1, paws = 0;
    if (Q.act === "look") look = Math.sin(k * 1.4);
    if (Q.act === "wiggle") { rot = Math.sin(k * 16) * 0.12 * Math.exp(-k * 0.8); hop = Math.abs(Math.sin(k * 16)) * 0.012; }
    if (Q.act === "turn") { const u = Math.min(1, k / 1.3); flip = Math.cos(u * Math.PI * 2); hop = Math.sin(Math.PI * u) * 0.06; }
    if (Q.act === "groom") paws = 1;
    if (Q.act === "fluff") { fluff = 1 + Math.abs(Math.sin(k * 9)) * 0.18; tailSway = Math.sin(k * 6) * 0.25; }
    ctx.save();
    ctx.translate(0, -hop);
    ctx.rotate(rot);
    ctx.scale(Math.abs(flip) < 0.15 ? 0.15 * Math.sign(flip || 1) : flip, 1);
    // Tail: a big S behind the body, with a pale fringe.
    ctx.save();
    ctx.translate(0.08, -0.05);
    ctx.rotate(tailSway);
    ctx.scale(fluff, fluff);
    shape("#9a8f86", () => {
      ctx.moveTo(-0.04, 0.02);
      ctx.bezierCurveTo(0.26, -0.02, 0.3, -0.35, 0.22, -0.55);
      ctx.bezierCurveTo(0.16, -0.72, -0.04, -0.72, -0.06, -0.6);
      ctx.bezierCurveTo(0.02, -0.62, 0.1, -0.58, 0.1, -0.48);
      ctx.bezierCurveTo(0.1, -0.3, 0.02, -0.12, -0.04, 0.02);
    });
    ctx.beginPath();
    ctx.moveTo(0.16, -0.12); ctx.bezierCurveTo(0.24, -0.25, 0.25, -0.45, 0.18, -0.6);
    ctx.lineWidth = 0.03; ctx.strokeStyle = "rgba(255,255,255,0.45)"; ctx.stroke();
    ctx.restore();
    // Body, belly, feet.
    shape("#8e8681", () => ctx.ellipse(0, -0.19, 0.13, 0.19, 0, 0, 6.283));
    shape("#f1ebe0", () => ctx.ellipse(0, -0.16, 0.08, 0.13, 0, 0, 6.283), false);
    for (const s of [-1, 1]) shape("#857c76", () => ctx.ellipse(s * 0.075, -0.01, 0.065, 0.028, 0, 0, 6.283));
    // Head.
    const hx = look * 0.025, hy = -0.43;
    for (const s of [-1, 1]) {
      shape("#8e8681", () => { ctx.ellipse(hx + s * 0.065, hy - 0.1, 0.03, 0.05, s * 0.4, 0, 6.283); });
      shape("#d6aaa0", () => { ctx.ellipse(hx + s * 0.065, hy - 0.095, 0.014, 0.028, s * 0.4, 0, 6.283); }, false);
    }
    shape("#8e8681", () => ctx.ellipse(hx, hy, 0.105, 0.095, 0, 0, 6.283));
    for (const s of [-1, 1]) shape("#f1ebe0", () => ctx.ellipse(hx + s * 0.045, hy + 0.045, 0.045, 0.032, 0, 0, 6.283), false);
    for (const s of [-1, 1]) {
      const ex = hx + s * 0.042 + look * 0.01;
      shape("#f1ebe0", () => ctx.ellipse(ex, hy - 0.012, 0.03, 0.034 * Math.max(blink, 0.3), 0, 0, 6.283), false);
      shape(INK, () => ctx.ellipse(ex, hy - 0.012, 0.022, 0.028 * blink, 0, 0, 6.283), false);
      if (blink > 0.5) shape("#ffffff", () => ctx.arc(ex + 0.007, hy - 0.022, 0.007, 0, 6.283), false);
    }
    shape("#3a2a28", () => ctx.ellipse(hx + look * 0.01, hy + 0.035, 0.018, 0.012, 0, 0, 6.283));
    ctx.lineWidth = 0.008; ctx.strokeStyle = INK;
    ctx.beginPath(); ctx.moveTo(hx - 0.02, hy + 0.06); ctx.quadraticCurveTo(hx - 0.01, hy + 0.07, hx, hy + 0.058); ctx.quadraticCurveTo(hx + 0.01, hy + 0.07, hx + 0.02, hy + 0.06); ctx.stroke();
    ctx.lineWidth = 0.005;
    for (const s of [-1, 1]) for (const dy of [-0.01, 0.005]) {
      ctx.beginPath(); ctx.moveTo(hx + s * 0.06, hy + 0.04); ctx.lineTo(hx + s * 0.15, hy + 0.03 + dy * 3); ctx.stroke();
    }
    // Front paws: folded at the chest, or rubbing the face when grooming.
    const py = paws ? hy + 0.05 + Math.sin(k * 12) * 0.025 : -0.27;
    for (const s of [-1, 1]) shape("#8e8681", () => ctx.ellipse(s * (paws ? 0.05 : 0.045), py, 0.03, 0.04, 0, 0, 6.283));
    ctx.restore();
  }

  function drawBus2D(dt) {
    if (!S.bus2d) setupBus2D();
    const B = S.bus2d, ctx = B.ctx, bus = S.sq.bus, route = S.routes[bus.route];
    const { W, H, halfW, back, winLow, winHigh, roof } = BUS2D;
    // Fill the window: the 1600 x 900 drawing is scaled to cover it.
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.max(1, B.canvas.clientWidth), ch = Math.max(1, B.canvas.clientHeight);
    if (B.canvas.width !== Math.round(cw * dpr) || B.canvas.height !== Math.round(ch * dpr)) {
      B.canvas.width = Math.round(cw * dpr);
      B.canvas.height = Math.round(ch * dpr);
    }
    const k = Math.max(cw / W, ch / H) * dpr;
    ctx.setTransform(k, 0, 0, k, (cw * dpr - W * k) / 2, (ch * dpr - H * k) / 2);
    ctx.lineJoin = ctx.lineCap = "round";

    B.t += dt;
    const t = B.t;
    B.scroll += bus.speed * dt;
    const moving = bus.speed > 0.5 ? 1 : 0;
    const accel = (bus.speed - B.lastSpeed) / Math.max(dt, 1e-3);
    B.lastSpeed = bus.speed;
    B.lean += (clamp(-accel * 0.03, -0.12, 0.12) - B.lean) * Math.min(1, dt * 4);
    // The camera sways with the road.
    B.cx = W / 2 - B.look.yaw * 500;
    B.cy = H * 0.44 + B.look.pitch * 500 + Math.sin(t * 9) * 2.5 * moving;

    ctx.fillStyle = "#cfe3ee";
    ctx.fillRect(-W, -H, W * 3, H * 3);
    const wall = "#d9dcdf", dark = "#3b4046", silver = "#cfd4da";
    const pillars = [];
    for (let d = 0.4; d <= back + 0.01; d += 1.5) pillars.push(d);

    // Back wall, with the road behind seen through the rear window.
    bq(ctx, [[-halfW, 0, back], [halfW, 0, back], [halfW, roof, back], [-halfW, roof, back]], wall);
    const rw = [[-0.9, winLow, back], [0.9, winLow, back], [0.9, winHigh, back], [-0.9, winHigh, back]];
    ctx.save();
    poly(ctx, rw.map(c => bp(...c)), null, 0);
    ctx.clip();
    drawStreet2D(ctx, B, -1, true);
    drawStreet2D(ctx, B, 1, false);
    ctx.restore();
    bq(ctx, rw, null);

    // Side windows: the street, then a glint sweeping across the glass.
    for (const side of [-1, 1]) {
      const x = side * halfW;
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i + 1 < pillars.length; i++) {
        const P = [[x, winLow, pillars[i]], [x, winLow, pillars[i + 1]], [x, winHigh, pillars[i + 1]], [x, winHigh, pillars[i]]].map(c => bp(...c));
        ctx.moveTo(P[0][0], P[0][1]);
        for (const p of P.slice(1)) ctx.lineTo(p[0], p[1]);
        ctx.closePath();
      }
      ctx.clip();
      drawStreet2D(ctx, B, side, true);
      ctx.fillStyle = "rgba(255,255,255,0.16)";
      for (let i = 0; i < 3; i++) {
        const gx = ((t * 30 + B.scroll * 6 + i * 600) % 1900) - 150;
        ctx.beginPath(); ctx.moveTo(gx, -50); ctx.lineTo(gx + 60, -50); ctx.lineTo(gx - 140, H + 50); ctx.lineTo(gx - 200, H + 50); ctx.fill();
      }
      ctx.restore();
    }

    // Side walls: panels under and over the windows, pillars, sills.
    for (const side of [-1, 1]) {
      const x = side * halfW;
      bq(ctx, [[x, 0, 0.4], [x, 0, back], [x, winLow, back], [x, winLow, 0.4]], wall);
      bq(ctx, [[x, winHigh, 0.4], [x, winHigh, back], [x, 2.05, back], [x, 2.05, 0.4]], wall);
      for (const d of pillars) bq(ctx, [[x, winLow, d - 0.07], [x, winLow, d + 0.07], [x, winHigh, d + 0.07], [x, winHigh, d - 0.07]], dark);
      bq(ctx, [[x, winLow, 0.4], [x, winLow, back], [x - side * 0.1, winLow, back], [x - side * 0.1, winLow, 0.4]], dark);
    }

    // Floor: ribbed rubber and the yellow line by the front door.
    bq(ctx, [[-halfW, 0, 0.4], [halfW, 0, 0.4], [halfW, 0, back], [-halfW, 0, back]], "#4a4d52");
    ctx.strokeStyle = "#3a3c40";
    for (let d = 0.5; d < back; d += 0.3) {
      const a = bp(-halfW, 0, d), b = bp(halfW, 0, d);
      ctx.lineWidth = clamp(6 / d, 0.6, 3);
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
    }
    bq(ctx, [[0.48, 0.001, 0.4], [0.56, 0.001, 0.4], [0.56, 0.001, 3.0], [0.48, 0.001, 3.0]], "#f2c200", 1.5);

    // Ceiling: centre panel, slopes with light strips and adverts, grab rails.
    bq(ctx, [[-0.6, roof, 0.4], [0.6, roof, 0.4], [0.6, roof, back], [-0.6, roof, back]], "#e4e6e8");
    const onSlope = (side, u, d) => [side * (0.6 + (halfW - 0.6) * u), roof + (2.05 - roof) * u, d];
    for (const side of [-1, 1]) {
      bq(ctx, [onSlope(side, 0, 0.4), onSlope(side, 0, back), onSlope(side, 1, back), onSlope(side, 1, 0.4)], wall);
      bq(ctx, [onSlope(side, 0.12, 0.6), onSlope(side, 0.12, back - 0.2), onSlope(side, 0.3, back - 0.2), onSlope(side, 0.3, 0.6)], "#fff4d2");
      let i = side < 0 ? 0 : 8;
      for (let d = 1.0; d + 1.3 < back; d += 1.5, i++) {
        bq(ctx, [onSlope(side, 0.45, d), onSlope(side, 0.45, d + 1.3), onSlope(side, 0.92, d + 1.3), onSlope(side, 0.92, d)], B.ads[i % B.ads.length]);
        bq(ctx, [onSlope(side, 0.58, d + 0.2), onSlope(side, 0.58, d + 0.9), onSlope(side, 0.68, d + 0.9), onSlope(side, 0.68, d + 0.2)], "rgba(255,255,255,0.85)", 0);
      }
      const rail = [];
      for (let d = 0.6; d <= back - 0.2; d += 0.6) rail.push([side * 0.72, 2.0, d]);
      tube(ctx, rail, 0.018, silver);
    }

    // Things inside, drawn from the back to the front.
    const things = [];
    const next = busStop(bus) || route.stops[bus.stopIdx];
    things.push({ d: back - 0.8, draw: () => {
      // LED sign: next stop and distance, scrolling in orange.
      const a = bp(-0.75, 2.22, back - 0.8), b = bp(0.75, 2.02, back - 0.8);
      tube(ctx, [[-0.5, 2.22, back - 0.8], [-0.5, roof, back - 0.8]], 0.015, dark);
      tube(ctx, [[0.5, 2.22, back - 0.8], [0.5, roof, back - 0.8]], 0.015, dark);
      poly(ctx, [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]], "#0b0b0b", 3);
      const stop = busStop(bus);
      const text = stop ? "THIS STOP: " + stop.name.toUpperCase() + "  ·  PRESS E TO GET OFF"
        : next ? "NEXT STOP: " + next.name.toUpperCase() + "  ·  " + Math.max(0, Math.round(next.s - bus.s)) + " m"
        : "LAST STOP: " + route.dest.toUpperCase();
      ctx.save();
      ctx.beginPath(); ctx.rect(a[0] + 3, a[1] + 3, b[0] - a[0] - 6, b[1] - a[1] - 6); ctx.clip();
      const size = (b[1] - a[1]) * 0.62;
      ctx.font = "bold " + size.toFixed(1) + "px 'Courier New', monospace";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#ff9a1f";
      ctx.shadowColor = "#ff7a00";
      ctx.shadowBlur = 6;
      const width = ctx.measureText(text + "        ").width || 1;
      B.signScroll = (B.signScroll + dt * size * 2.5) % width;
      for (let x = a[0] - B.signScroll; x < b[0]; x += width) ctx.fillText(text, x + 4, (a[1] + b[1]) / 2 + 1);
      ctx.restore();
    } });
    const blue = "#2a62c8", blueD = "#1f4b9c";
    for (const s of B.seats) {
      const { x, d } = s;
      if (s.side) {
        things.push({ d: d + 0.1, draw: () => {
          bq(ctx, [[1.19, 0.48, d - 0.21], [1.19, 0.48, d + 0.21], [1.19, 1.02, d + 0.21], [1.19, 1.02, d - 0.21]], blue);
          bq(ctx, [[0.77, 0.45, d - 0.21], [1.19, 0.45, d - 0.21], [1.19, 0.45, d + 0.21], [0.77, 0.45, d + 0.21]], blue);
          bq(ctx, [[0.77, 0.37, d - 0.21], [0.77, 0.37, d + 0.21], [0.77, 0.45, d + 0.21], [0.77, 0.45, d - 0.21]], blueD);
        } });
        continue;
      }
      const rider = B.riders.find(r => r.seat === s);
      const isSq = s === B.sqSeat;
      things.push({ d: d + 0.1, draw: () => {
        bq(ctx, [[x - 0.04, 0, d], [x + 0.04, 0, d], [x + 0.04, 0.42, d], [x - 0.04, 0.42, d]], dark);
        bq(ctx, [[x - 0.21, 0.48, d + 0.2], [x + 0.21, 0.48, d + 0.2], [x + 0.21, 1.02, d + 0.24], [x - 0.21, 1.02, d + 0.24]], blue);
        tube(ctx, [[x - 0.18, 1.06, d + 0.24], [x + 0.18, 1.06, d + 0.24]], 0.016, blueD);
        bq(ctx, [[x - 0.21, 0.45, d - 0.21], [x + 0.21, 0.45, d - 0.21], [x + 0.21, 0.47, d + 0.2], [x - 0.21, 0.47, d + 0.2]], blue);
        bq(ctx, [[x - 0.21, 0.37, d - 0.21], [x + 0.21, 0.37, d - 0.21], [x + 0.21, 0.45, d - 0.21], [x - 0.21, 0.45, d - 0.21]], blueD);
        if (rider || isSq) {
          const [ax, ay] = bp(x, 0.47, d - 0.05);
          const sc = BUS2D.f / (d - 0.05);
          ctx.save();
          ctx.translate(ax, ay);
          ctx.scale(sc, sc);
          if (rider) drawRider(ctx, rider, t, dt, moving, B.lean);
          else drawSquirrel2D(ctx, B, t, dt);
          ctx.restore();
        }
      } });
    }
    for (let d = 2.6; d < back - 0.5; d += 1.64) for (const x of [-0.3, 0.3]) things.push({ d, draw: () => tube(ctx, [[x, 0, d], [x, roof, d]], 0.02, silver) });
    things.push({ d: 1.4, draw: () => tube(ctx, [[0.7, 0, 1.4], [0.7, roof, 1.4]], 0.02, "#f2c200") });
    things.push({ d: 1.05, draw: () => {
      // Fare box by the door.
      bq(ctx, [[0.8, 0, 0.9], [1.1, 0, 0.9], [1.1, 1.1, 0.9], [0.8, 1.1, 0.9]], "#2f3338");
      bq(ctx, [[0.8, 1.1, 0.9], [1.1, 1.1, 0.9], [1.1, 1.1, 1.2], [0.8, 1.1, 1.2]], "#454a50");
      bq(ctx, [[0.85, 0.85, 0.899], [1.0, 0.85, 0.899], [1.0, 0.98, 0.899], [0.85, 0.98, 0.899]], "#5ad16a", 1.5);
    } });
    things.sort((a, b) => b.d - a.d).forEach(o => o.draw());

    // Sun flickering through passing trees.
    if (moving) {
      const flick = Math.max(0, Math.sin(B.scroll * 1.7) * Math.sin(B.scroll * 0.53));
      ctx.fillStyle = `rgba(255,236,190,${(0.05 + flick * 0.08).toFixed(3)})`;
      ctx.fillRect(-W, -H, W * 3, H * 3);
    }
    // Soft vignette.
    const v = ctx.createRadialGradient(W / 2, H / 2, H * 0.45, W / 2, H / 2, H * 1.05);
    v.addColorStop(0, "rgba(0,0,0,0)");
    v.addColorStop(1, "rgba(0,0,0,0.28)");
    ctx.fillStyle = v;
    ctx.fillRect(-W, -H, W * 3, H * 3);
  }

  // ---------- Views ----------

  function setView(view) {
    const { camera, controls, sq } = S;
    if (view === S.view) return; // S.view is null only before the first view is set
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    if (view === "squirrel") {
      if (!S.game.started) startGame(S.startPoint);
      controls.enabled = false;
      camera.fov = 60;
      camera.near = 0.05;
      S.squirrel.root.visible = true;
    } else if (S.view === "squirrel") {
      // Rise above where the squirrel was, looking at that spot.
      const back = 260;
      controls.target.set(sq.x, 0, sq.z);
      camera.position.set(sq.x + Math.sin(sq.camYaw) * back, back * 0.9, sq.z + Math.cos(sq.camYaw) * back);
      camera.rotation.set(0, 0, 0);
      controls.enabled = true;
      controls.update();
      camera.fov = 50;
      camera.near = 0.3;
      S.squirrel.root.visible = false;
    }
    camera.updateProjectionMatrix();
    S.view = view;
    const sqView = view === "squirrel";
    S.scene.fog = sqView ? new T.Fog(COLORS.sky, 90, 1300) : null;
    $("view-bird").setAttribute("aria-pressed", !sqView);
    $("view-squirrel").setAttribute("aria-pressed", sqView);
    $("game-hud").hidden = !sqView;
    $("game-prompt").hidden = true;
    $("game-toast").hidden = true;
    $("game-panel").hidden = !(sqView && (S.game.over || S.game.won));
    const legend = document.querySelector("#view3d .legend");
    if (legend) legend.hidden = sqView;
    $("view3d-hint").textContent = !sqView
      ? "Left-drag to rotate · right-drag to pan · scroll to zoom · double-click to drop the squirrel there"
      : "Get home to the golden tree by Harvard Stadium · W A S D run · Shift sprint · Space jump (about 5 m) · run into a trunk to climb · Q climb down · E ride a pigeon or the 66 · drag to look";
  }

  function groundPoint(e) {
    const rect = S.renderer.domElement.getBoundingClientRect();
    const ndc = new T.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    const ray = new T.Raycaster();
    ray.setFromCamera(ndc, S.camera);
    const hit = new T.Vector3();
    return ray.ray.intersectPlane(new T.Plane(new T.Vector3(0, 1, 0), 0), hit) ? hit : null;
  }

  function wireInput() {
    const el = S.renderer.domElement;
    let drag = null;
    el.addEventListener("pointerdown", e => {
      if (S.view !== "squirrel") return;
      drag = { x: e.clientX, y: e.clientY };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener("pointermove", e => {
      if (!drag) return;
      S.sq.camYaw -= (e.clientX - drag.x) * 0.005;
      S.sq.camPitch = clamp(S.sq.camPitch - (e.clientY - drag.y) * 0.005, -1.35, 0.7);
      drag = { x: e.clientX, y: e.clientY };
    });
    const endDrag = () => { drag = null; };
    el.addEventListener("pointerup", endDrag);
    el.addEventListener("pointercancel", endDrag);
    el.addEventListener("wheel", e => {
      if (S.view !== "squirrel") return;
      e.preventDefault();
      S.sq.camDist = clamp(S.sq.camDist * (e.deltaY < 0 ? 0.9 : 1.1), 0.8, 20);
    }, { passive: false });
    el.addEventListener("dblclick", e => {
      if (S.view !== "bird") return;
      const p = groundPoint(e);
      if (!p) return;
      const d = new T.Vector3().subVectors(p, S.camera.position);
      setView("squirrel");
      if (S.sq.mode === "pigeon") dismountPigeon(true);
      placeSquirrel(p.x, p.z, Math.atan2(d.x, d.z));
    });
    el.addEventListener("contextmenu", e => e.preventDefault());

    const MOVE_KEYS = ["Space", "KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "ShiftLeft", "ShiftRight"];
    window.addEventListener("keydown", e => {
      if (!running) return;
      if (e.key === "Escape") { close(); return; }
      const squirrel = S.view === "squirrel";
      if (MOVE_KEYS.includes(e.code)) { S.keys.add(e.code); if (squirrel) e.preventDefault(); }
      if (!squirrel || e.repeat || S.game.over || S.game.won) { if (squirrel && e.code === "Space") e.preventDefault(); return; }
      if (e.code === "Space") { e.preventDefault(); squirrelJump(); }
      if (e.code === "KeyQ") squirrelDown();
      if (e.code === "KeyE") { const it = interaction(); if (it && it.act) it.act(); else summonBus(); }
    });
    window.addEventListener("keyup", e => {
      S.keys.delete(e.code);
      if (running && S.view === "squirrel" && e.code === "Space") e.preventDefault();
    });
    window.addEventListener("blur", () => S.keys.clear());
    window.addEventListener("resize", resize);

    $("view-bird").addEventListener("click", () => setView("bird"));
    $("view-squirrel").addEventListener("click", () => setView("squirrel"));
    $("view3d-owner").addEventListener("click", () => {
      S.owner = !S.owner;
      $("view3d-owner").setAttribute("aria-pressed", S.owner);
      paintLand();
    });
    $("game-again").addEventListener("click", () => {
      S.game.checkpoint = S.startPoint;
      startGame(S.startPoint);
    });
    $("view3d-close").addEventListener("click", close);
  }

  function resize() {
    if (!S || !running) return;
    const host = $("view3d-canvas");
    const w = host.clientWidth, h = host.clientHeight;
    S.renderer.setSize(w, h);
    S.camera.aspect = w / Math.max(1, h);
    S.camera.updateProjectionMatrix();
  }

  // The sun's shadow box follows what is in view, sized to the camera distance.
  function updateShadow(focus, size) {
    const { sun } = S;
    sun.target.position.copy(focus);
    sun.position.copy(focus).addScaledVector(sun.userData.dir, 3000);
    if (Math.abs(size - S.shadowSize) > S.shadowSize * 0.1) {
      const cam = sun.shadow.camera;
      cam.left = cam.bottom = -size;
      cam.right = cam.top = size;
      cam.updateProjectionMatrix();
      S.shadowSize = size;
    }
  }

  function frame() {
    if (!running) return;
    requestAnimationFrame(frame);
    const bus2d = $("bus-2d");
    if (!bus2d.hidden && !(S.view === "squirrel" && S.sq.mode === "bus")) bus2d.hidden = true;
    const dt = Math.min(0.05, S.clock.getDelta());
    S.time += dt;
    const { camera, controls } = S;
    const hunt = huntInfo();
    updateTraffic(dt, hunt);
    for (const b of S.buses) updateBus(b, dt);
    for (const p of S.pigeons) updatePigeon(p, dt);
    for (const h of S.hawks) updateHawk(h, dt, hunt);
    drawKind(S.kinds.pigeons, S.pigeons);
    drawKind(S.kinds.hawks, S.hawks);
    updateNuts(dt);
    if (S.view === "squirrel") {
      updateSquirrel(dt);
      // Sprinting at a flock scares it off.
      if (S.sq.sprinting) for (const fl of S.flocks) if (Math.hypot(fl.x - S.sq.x, fl.z - S.sq.z) < 3) scareFlock(fl);
      updateGame(dt);
      updateHud();
      if (S.sq.mode === "bus") {
        // Riding the 66: the 2D cartoon of the inside of the bus covers the 3D view.
        $("bus-2d").hidden = false;
        drawBus2D(dt);
        return;
      }
      updateSquirrelCamera();
      updateShadow(S.squirrel.root.position, 70);
    } else {
      controls.update();
      const dist = camera.position.distanceTo(controls.target);
      updateShadow(controls.target, Math.max(150, Math.min(2600, dist * 1.1)));
    }
    S.renderer.render(S.scene, camera);
  }

  // ---------- Open and close ----------

  function summary(design) {
    const fmt = n => n.toLocaleString("en-US");
    const where = design.mode === "allston" ? "All Allston" : design.mode === "connections" ? "Connections" : "No design tab on";
    const shares = design.mode ? CLASSES.map(n => n[0].toUpperCase() + n.slice(1) + " " + design.share[n] + "%").join(" · ") : "";
    return [where + (shares ? " — " + shares : ""),
      fmt(S.plantedCount) + " trees planted · " + fmt(S.existingCount) + " existing trees"];
  }

  async function open({ data, design, raster }) {
    const overlay = $("view3d");
    overlay.hidden = false;
    $("view3d-loading").hidden = false;
    $("view3d-loading").textContent = "Building the 3D model…";
    try {
      T = await loadThree();
      // Let the loading message paint before the heavy work.
      await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
      if (!S) buildScene(data);
      const key = JSON.stringify([design.mode, design.share, design.mode === "connections" ? design.connections.map(c => [c.d, c.type, c.width]) : 0]);
      if (key !== lastDesignKey) { plantDesign(design, raster); lastDesignKey = key; }
      const [line1, line2] = summary(design);
      $("view3d-mode").textContent = line1;
      $("view3d-counts").textContent = line2;
      $("view3d-loading").hidden = true;
      running = true;
      resize();
      if (S.view === null) setView("bird");
      S.clock.getDelta();
      frame();
    } catch (e) {
      $("view3d-loading").textContent = "The 3D view could not start: " + e.message + ". It needs an internet connection the first time to load three.js.";
      console.error(e);
    }
  }

  function close() {
    running = false;
    if (S) S.keys.clear();
    $("view3d").hidden = true;
  }

  window.Allston3D = { open, close };
})();
