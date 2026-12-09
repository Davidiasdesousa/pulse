import React, { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { RotateCcw, Trash2, X } from "lucide-react";

export interface VascularMark {
  vesselId: string;
  label: string;
  system: "arteria" | "veia";
  kind: "estenose" | "aneurisma" | "trombose" | "insuficiencia" | "pulso_diminuido";
  note: string;
}

interface VesselMeta {
  label: string;
  region: string;
  system: "arteria" | "veia";
  portal?: boolean;
}

const VESSEL_PT: Record<string, VesselMeta> = {
  "carotid-arteries": { label: "Artérias carótidas (comum, interna e externa)", region: "Cabeça e Pescoço", system: "arteria" },
  "vertebral-arteries": { label: "Artérias vertebrais", region: "Cabeça e Pescoço", system: "arteria" },
  "jugular-veins": { label: "Veias jugulares (internas e externa)", region: "Cabeça e Pescoço", system: "veia" },
  "ascending-aorta": { label: "Aorta ascendente", region: "Tórax", system: "arteria" },
  "aortic-arch": { label: "Arco aórtico", region: "Tórax", system: "arteria" },
  "thoracic-aorta": { label: "Aorta torácica descendente", region: "Tórax", system: "arteria" },
  "brachiocephalic-trunk": { label: "Tronco braquiocefálico", region: "Tórax", system: "arteria" },
  "internal-thoracic-arteries": { label: "Artérias torácicas internas (mamárias)", region: "Tórax", system: "arteria" },
  "pulmonary-trunk": { label: "Tronco pulmonar", region: "Tórax", system: "veia" },
  "pulmonary-arteries": { label: "Artérias pulmonares", region: "Tórax", system: "veia" },
  "pulmonary-veins": { label: "Veias pulmonares", region: "Tórax", system: "arteria" },
  "superior-vena-cava": { label: "Veia cava superior", region: "Tórax", system: "veia" },
  "brachiocephalic-veins": { label: "Veias braquiocefálicas", region: "Tórax", system: "veia" },
  "azygos-system": { label: "Sistema ázigos e hemiázigos", region: "Tórax", system: "veia" },
  "subclavian-arteries": { label: "Artérias subclávias", region: "Membros Superiores", system: "arteria" },
  "axillary-arteries": { label: "Artérias axilares", region: "Membros Superiores", system: "arteria" },
  "brachial-arteries": { label: "Artérias braquiais", region: "Membros Superiores", system: "arteria" },
  "radial-arteries": { label: "Artérias radiais", region: "Membros Superiores", system: "arteria" },
  "ulnar-arteries": { label: "Artérias ulnares", region: "Membros Superiores", system: "arteria" },
  "palmar-arches": { label: "Arcos palmares profundos", region: "Membros Superiores", system: "arteria" },
  "subclavian-veins": { label: "Veias subclávias", region: "Membros Superiores", system: "veia" },
  "axillary-veins": { label: "Veias axilares", region: "Membros Superiores", system: "veia" },
  "cephalic-veins": { label: "Veias cefálicas", region: "Membros Superiores", system: "veia" },
  "basilic-veins": { label: "Veias basílicas", region: "Membros Superiores", system: "veia" },
  "abdominal-aorta": { label: "Aorta abdominal", region: "Abdome", system: "arteria" },
  "celiac-trunk": { label: "Tronco celíaco", region: "Abdome", system: "arteria" },
  "hepatic-artery": { label: "Artéria hepática", region: "Abdome", system: "arteria" },
  "splenic-artery": { label: "Artéria esplênica", region: "Abdome", system: "arteria" },
  "superior-mesenteric-artery": { label: "Artéria mesentérica superior", region: "Abdome", system: "arteria" },
  "inferior-mesenteric-artery": { label: "Artéria mesentérica inferior", region: "Abdome", system: "arteria" },
  "renal-arteries": { label: "Artérias renais", region: "Abdome", system: "arteria" },
  "inferior-vena-cava": { label: "Veia cava inferior", region: "Abdome", system: "veia" },
  "renal-veins": { label: "Veias renais", region: "Abdome", system: "veia" },
  "portal-vein": { label: "Veia porta hepática", region: "Abdome", system: "veia", portal: true },
  "splenic-mesenteric-veins": { label: "Veias esplênica e mesentéricas", region: "Abdome", system: "veia", portal: true },
  "common-iliac-arteries": { label: "Artérias ilíacas comuns", region: "Pelve e Pernas", system: "arteria" },
  "internal-iliac-arteries": { label: "Artérias ilíacas internas", region: "Pelve e Pernas", system: "arteria" },
  "external-iliac-arteries": { label: "Artérias ilíacas externas", region: "Pelve e Pernas", system: "arteria" },
  "common-iliac-veins": { label: "Veias ilíacas comuns", region: "Pelve e Pernas", system: "veia" },
  "internal-iliac-veins": { label: "Veias ilíacas internas", region: "Pelve e Pernas", system: "veia" },
  "external-iliac-veins": { label: "Veias ilíacas externas", region: "Pelve e Pernas", system: "veia" },
  "femoral-arteries": { label: "Artérias femorais", region: "Pelve e Pernas", system: "arteria" },
  "deep-femoral-arteries": { label: "Artérias femorais profundas", region: "Pelve e Pernas", system: "arteria" },
  "popliteal-arteries": { label: "Artérias poplíteas", region: "Pelve e Pernas", system: "arteria" },
  "anterior-tibial-arteries": { label: "Artérias tibiais anteriores", region: "Pelve e Pernas", system: "arteria" },
  "posterior-tibial-arteries": { label: "Artérias tibiais posteriores", region: "Pelve e Pernas", system: "arteria" },
  "fibular-arteries": { label: "Artérias fibulares", region: "Pelve e Pernas", system: "arteria" },
  "foot-arteries": { label: "Artérias dorsais do pé e arcos plantares", region: "Pelve e Pernas", system: "arteria" },
  "femoral-veins": { label: "Veias femorais", region: "Pelve e Pernas", system: "veia" },
  "popliteal-veins": { label: "Veias poplíteas", region: "Pelve e Pernas", system: "veia" },
  "great-saphenous-veins": { label: "Veias safenas magnas", region: "Pelve e Pernas", system: "veia" },
  "small-saphenous-veins": { label: "Veias safenas parvas", region: "Pelve e Pernas", system: "veia" },
};

const MARK_META: Record<VascularMark["kind"], { label: string; hex: number; css: string }> = {
  estenose: { label: "Sopro / Estenose", hex: 0xf59e0b, css: "#d97706" },
  aneurisma: { label: "Aneurisma / Dilatação", hex: 0xef4444, css: "#dc2626" },
  trombose: { label: "Trombose / TVP", hex: 0x7c3aed, css: "#7c3aed" },
  insuficiencia: { label: "Insuf. Venosa / Varizes", hex: 0x0284c7, css: "#0284c7" },
  pulso_diminuido: { label: "Pulso diminuído / Ausente", hex: 0xea580c, css: "#ea580c" },
};

function resolveVesselId(obj: THREE.Object3D | null): string | null {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    const n = (cur.name || "").trim();
    if (n && VESSEL_PT[n]) return n;
    cur = cur.parent;
  }
  return null;
}

export const VascularBody3D: React.FC<{
  marks: VascularMark[];
  onChange: (next: VascularMark[]) => void;
}> = ({ marks, onChange }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoverLabel, setHoverLabel] = useState<string>("");
  const [showArteries, setShowArteries] = useState(true);
  const [showVeins, setShowVeins] = useState(true);
  const [panMode, setPanMode] = useState(false);
  const controlsRef = useRef<OrbitControls | null>(null);

  const marksRef = useRef(marks);
  marksRef.current = marks;
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;

  const meshesByIdRef = useRef<Map<string, THREE.Mesh[]>>(new Map());
  const focusCamRef = useRef<((zone: "all" | "torax" | "abdome" | "pernas") => void) | null>(null);

  const paintVessels = useMemo(
    () => () => {
      const mMap = new Map(marksRef.current.map((m) => [m.vesselId, m]));
      for (const [id, list] of meshesByIdRef.current.entries()) {
        const meta = VESSEL_PT[id];
        if (!meta) continue;
        const visible = meta.system === "arteria" ? showArteries : showVeins;
        const mark = mMap.get(id);
        const isSel = selectedRef.current === id;
        const baseHex = meta.portal ? 0x5b4bc4 : meta.system === "arteria" ? 0xc82333 : 0x2563eb;
        const colorHex = mark ? MARK_META[mark.kind].hex : baseHex;
        for (const mesh of list) {
          mesh.visible = visible;
          const mat = mesh.material as THREE.MeshStandardMaterial;
          if (!mat) continue;
          mat.color.setHex(colorHex);
          mat.emissive.setHex(isSel ? 0xfacc15 : mark ? colorHex : 0x000000);
          mat.emissiveIntensity = isSel ? 0.5 : mark ? 0.28 : 0;
          mat.needsUpdate = true;
        }
      }
    },
    [showArteries, showVeins],
  );

  useEffect(() => {
    paintVessels();
  }, [marks, selectedId, paintVessels]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let alive = true;
    let raf = 0;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, host.clientWidth / Math.max(host.clientHeight, 1), 0.05, 100);
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(host.clientWidth, host.clientHeight);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    host.appendChild(renderer.domElement);

    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    const key = new THREE.DirectionalLight(0xffffff, 1.4);
    key.position.set(2.5, 4.5, 4);
    scene.add(key);
    scene.add(new THREE.AmbientLight(0xffffff, 0.6));

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.enablePan = true;
    controls.screenSpacePanning = true;
    controls.zoomToCursor = true;
    controls.panSpeed = 1.25;
    controls.minDistance = 0.2;
    controls.maxDistance = 12;
    controlsRef.current = controls;

    const pivot = new THREE.Group();
    scene.add(pivot);

    const loader = new GLTFLoader();
    loader.load(
      "/anatomia/vasos.glb",
      (gltf) => {
        if (!alive) return;
        const root = gltf.scene;
        const box = new THREE.Box3().setFromObject(root);
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        const scale = 2.15 / Math.max(size.x, size.y, size.z, 0.001);
        root.scale.setScalar(scale);
        root.position.sub(center.multiplyScalar(scale));

        const byId = new Map<string, THREE.Mesh[]>();
        root.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            const mesh = obj as THREE.Mesh;
            const id = resolveVesselId(mesh);
            const meta = id ? VESSEL_PT[id] : null;
            const baseHex = meta?.portal ? 0x5b4bc4 : meta?.system === "veia" ? 0x2563eb : 0xc82333;
            mesh.material = new THREE.MeshStandardMaterial({
              color: baseHex,
              roughness: 0.36,
              metalness: 0.06,
            });
            if (id) {
              if (!byId.has(id)) byId.set(id, []);
              byId.get(id)!.push(mesh);
            }
          }
        });
        meshesByIdRef.current = byId;
        pivot.add(root);

        const focusCam = (zone: "all" | "torax" | "abdome" | "pernas") => {
          if (zone === "all") {
            camera.position.set(0, 0.05, 3.65);
            controls.target.set(0, 0, 0);
          } else if (zone === "torax") {
            camera.position.set(0, 0.55, 1.55);
            controls.target.set(0, 0.52, 0);
          } else if (zone === "abdome") {
            camera.position.set(0, 0.12, 1.45);
            controls.target.set(0, 0.12, 0);
          } else if (zone === "pernas") {
            camera.position.set(0, -0.58, 1.95);
            controls.target.set(0, -0.55, 0);
          }
          controls.update();
        };
        focusCamRef.current = focusCam;
        focusCam("all");
        paintVessels();
        setStatus("ready");
      },
      undefined,
      () => {
        if (alive) setStatus("error");
      },
    );

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let downX = 0;
    let downY = 0;

    const pick = (ev: PointerEvent): string | null => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(pivot.children, true);
      for (const hit of hits) {
        if (!hit.object.visible) continue;
        const id = resolveVesselId(hit.object);
        if (id) return id;
      }
      return null;
    };

    const onDown = (ev: PointerEvent) => {
      downX = ev.clientX;
      downY = ev.clientY;
    };
    const onUp = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 6) return;
      const id = pick(ev);
      setSelectedId((prev) => (!id || prev === id ? null : id));
    };
    const onMove = (ev: PointerEvent) => {
      const id = pick(ev);
      if (id && VESSEL_PT[id]) {
        setHoverLabel(`${VESSEL_PT[id].label} · ${VESSEL_PT[id].region}`);
      } else {
        setHoverLabel("");
      }
      renderer.domElement.style.cursor = id ? "pointer" : "grab";
    };

    renderer.domElement.addEventListener("pointerdown", onDown);
    renderer.domElement.addEventListener("pointerup", onUp);
    renderer.domElement.addEventListener("pointermove", onMove);

    const ro = new ResizeObserver(() => {
      if (!host) return;
      camera.aspect = host.clientWidth / Math.max(host.clientHeight, 1);
      camera.updateProjectionMatrix();
      renderer.setSize(host.clientWidth, host.clientHeight);
    });
    ro.observe(host);

    const tick = () => {
      if (!alive) return;
      raf = requestAnimationFrame(tick);
      controls.update();
      renderer.render(scene, camera);
    };
    tick();

    return () => {
      controlsRef.current = null;
      alive = false;
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener("pointerdown", onDown);
      renderer.domElement.removeEventListener("pointerup", onUp);
      renderer.domElement.removeEventListener("pointermove", onMove);
      controls.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [paintVessels]);

  const activeMeta = selectedId ? VESSEL_PT[selectedId] : null;
  const activeMark = selectedId ? marks.find((m) => m.vesselId === selectedId) : null;

  const upsertMark = (vesselId: string, kind: VascularMark["kind"], note: string) => {
    const meta = VESSEL_PT[vesselId];
    if (!meta) return;
    const filtered = marks.filter((m) => m.vesselId !== vesselId);
    onChange([...filtered, { vesselId, label: meta.label, system: meta.system, kind, note }]);
  };

  return (
    <div className="esp-3d-wrap">
      <div className="esp-3d-head">
        <div>
          <strong>Sistema Vascular 3D Anatômico (52 artérias e veias · BodyParts3D)</strong>
          <span className="esp-card-sub">
            {hoverLabel ? `Apontando: ${hoverLabel}` : "Gire, dê zoom e clique em qualquer artéria ou veia real para marcar achados."}
          </span>
        </div>
        <div className="esp-chips">
          <button type="button" className={`esp-chip${showArteries ? " is-on" : ""}`} onClick={() => setShowArteries((v) => !v)}>
            <span className="odonto-dot" style={{ background: "#c82333" }} /> Artérias
          </button>
          <button type="button" className={`esp-chip${showVeins ? " is-on" : ""}`} onClick={() => setShowVeins((v) => !v)}>
            <span className="odonto-dot" style={{ background: "#2563eb" }} /> Veias
          </button>
          <button type="button" className="esp-chip" onClick={() => focusCamRef.current?.("torax")}>Tórax/Pescoço</button>
          <button type="button" className="esp-chip" onClick={() => focusCamRef.current?.("abdome")}>Abdome</button>
          <button type="button" className="esp-chip" onClick={() => focusCamRef.current?.("pernas")}>Pernas</button>
          <button
            type="button"
            className={`esp-chip${panMode ? " is-on" : ""}`}
            onClick={() => {
              setPanMode((p) => {
                const next = !p;
                if (controlsRef.current) {
                  controlsRef.current.mouseButtons.LEFT = next ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE;
                }
                return next;
              });
            }}
            title="Alternar botão esquerdo entre Girar e Mover (botão direito sempre move)"
          >
            {panMode ? "Modo: Mover (Pan)" : "Modo: Girar"}
          </button>
          <button type="button" className="esp-chip" onClick={() => focusCamRef.current?.("all")}>
            <RotateCcw size={12} /> Corpo todo
          </button>
        </div>
      </div>

      <div className="esp-3d-stage" ref={hostRef}>
        {status === "loading" && <div className="esp-3d-overlay">Carregando Sistema Vascular 3D anatômico (52 vasos)...</div>}
        {status === "error" && <div className="esp-3d-overlay">WebGL indisponível para o modelo vascular 3D.</div>}
      </div>
      <p className="esp-3d-credit">Vasos 3D: BodyParts3D v4.3 © DBCLS (CC BY-SA 2.1 Japão), via OrganUI</p>

      {activeMeta && selectedId && (
        <div className="odonto-editor">
          <div className="esp-subbox-head">
            <span>{activeMeta.label} · {activeMeta.region}</span>
            <div style={{ display: "flex", gap: 6 }}>
              {activeMark && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange(marks.filter((m) => m.vesselId !== selectedId))}>
                  <Trash2 size={12} /> Remover
                </button>
              )}
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedId(null)}>
                <X size={12} />
              </button>
            </div>
          </div>
          <div className="esp-chips">
            {(Object.keys(MARK_META) as VascularMark["kind"][]).map((k) => (
              <button
                key={k}
                type="button"
                className={`esp-chip${activeMark?.kind === k ? " is-on" : ""}`}
                onClick={() => upsertMark(selectedId, k, activeMark?.note || "")}
              >
                <span className="odonto-dot" style={{ background: MARK_META[k].css }} />
                {MARK_META[k].label}
              </button>
            ))}
          </div>
          <input
            className="input"
            placeholder="Descreva o achado vascular (ex: sopro carotídeo ++/4, aneurisma 4,5 cm, TVP femoral, varizes safena)..."
            value={activeMark?.note || ""}
            onChange={(e) => upsertMark(selectedId, activeMark?.kind || "estenose", e.target.value)}
          />
        </div>
      )}

      {marks.length > 0 && (
        <div className="esp-chips">
          {marks.map((m) => (
            <button key={m.vesselId} type="button" className="esp-chip" onClick={() => setSelectedId(m.vesselId)}>
              <span className="odonto-dot" style={{ background: MARK_META[m.kind].css }} />
              {m.label}{m.note ? `: ${m.note}` : ` (${MARK_META[m.kind].label})`}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
