import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { HEART_STRUCTURE_PT, resolveStructureId } from "../especialidades/Heart3D";
import { MESH_TO_FDI, TISSUE_COLORS } from "../especialidades/Mouth3D";

export type Modelo = "coracao" | "boca";

/**
 * Vitrine leve dos modelos do prontuário: gira sozinho, dá para arrastar, o coração bate.
 * Leve de propósito: sem sombra, pixel ratio limitado, para de desenhar fora da tela
 * e solta tudo da memória ao sair do slide.
 */
export const Vitrine3D: React.FC<{ modelo: Modelo; fallback: React.ReactNode }> = ({ modelo, fallback }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [estado, setEstado] = useState<"carregando" | "pronto" | "erro">("carregando");

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let vivo = true;
    let raf = 0;
    let visivel = true;
    const quieto = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(32, host.clientWidth / Math.max(host.clientHeight, 1), 0.05, 50);
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.setSize(host.clientWidth, host.clientHeight);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    host.appendChild(renderer.domElement);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = env;
    const key = new THREE.DirectionalLight(0xffffff, 1.5);
    key.position.set(3, 4, 5);
    scene.add(key);
    // Luz de contorno na cor do slide: dá o brilho de vitrine sem custo de pós-processamento.
    const rim = new THREE.DirectionalLight(modelo === "coracao" ? 0xff6b81 : 0x7aa2ff, 2.2);
    rim.position.set(-4, 2, -3);
    scene.add(rim);
    scene.add(new THREE.AmbientLight(0xffffff, 0.45));

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.enableZoom = false;
    controls.enablePan = false;
    controls.autoRotate = !quieto;
    controls.autoRotateSpeed = modelo === "coracao" ? 1.1 : 0.9;
    controls.minPolarAngle = Math.PI * 0.25;
    controls.maxPolarAngle = Math.PI * 0.75;

    // Tela estreita (celular): afasta a câmera para o modelo caber na largura.
    let carregado = false;
    const enquadrar = () => {
      const longe = Math.max(1, 1.15 / Math.max(camera.aspect, 0.3));
      camera.position.set(0, (modelo === "boca" ? 0.7 : 0.1) * longe, (modelo === "boca" ? 3.9 : 4.7) * longe);
      controls.target.set(0, 0, 0);
      controls.update();
      carregado = true;
    };

    const pivot = new THREE.Group();
    scene.add(pivot);

    new GLTFLoader().load(
      `/anatomia/${modelo}.glb`,
      (gltf) => {
        if (!vivo) return;
        const root = gltf.scene;
        // Na vitrine a arcada aparece sem o osso: só dente e gengiva, mais bonito e mais leve.
        if (modelo === "boca") {
          const osso: THREE.Object3D[] = [];
          root.traverse((o) => {
            if (["right-maxilla", "left-maxilla", "mandible"].includes((o.name || "").trim())) osso.push(o);
          });
          osso.forEach((o) => o.parent?.remove(o));
        }
        const box = new THREE.Box3().setFromObject(root);
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        const escala = 2.1 / Math.max(size.x, size.y, size.z, 0.001);
        root.scale.setScalar(escala);
        root.position.sub(center.multiplyScalar(escala));
        root.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (!mesh.isMesh) return;
          if (modelo === "coracao") {
            const id = resolveStructureId(mesh);
            mesh.material = new THREE.MeshPhysicalMaterial({
              color: id ? HEART_STRUCTURE_PT[id].baseColor : 0xb9383e,
              roughness: 0.36,
              clearcoat: 0.55,
              clearcoatRoughness: 0.32,
            });
          } else {
            let cur: THREE.Object3D | null = mesh;
            let nome = "";
            while (cur && !nome) {
              const n = (cur.name || "").trim();
              if (MESH_TO_FDI[n] || TISSUE_COLORS[n]) nome = n;
              cur = cur.parent;
            }
            const dente = Boolean(MESH_TO_FDI[nome]);
            mesh.material = new THREE.MeshPhysicalMaterial({
              color: dente ? 0xf6f1e7 : TISSUE_COLORS[nome] || 0xd98a8c,
              roughness: dente ? 0.22 : 0.5,
              clearcoat: dente ? 1 : 0.2,
              clearcoatRoughness: 0.18,
            });
          }
        });
        // Dentes cortados na linha da gengiva: sem o osso, as raízes não ficam aparecendo.
        if (modelo === "boca") {
          root.updateMatrixWorld(true);
          const gengiva = new THREE.Box3();
          root.traverse((o) => {
            if (["upper-gum", "lower-gum"].includes((o.name || "").trim())) gengiva.expandByObject(o);
          });
          if (!gengiva.isEmpty()) {
            renderer.localClippingEnabled = true;
            const planos = [new THREE.Plane(new THREE.Vector3(0, -1, 0), gengiva.max.y - 0.1), new THREE.Plane(new THREE.Vector3(0, 1, 0), -(gengiva.min.y + 0.1))];
            root.traverse((o) => {
              const mesh = o as THREE.Mesh;
              if (mesh.isMesh && !["upper-gum", "lower-gum"].includes((mesh.name || "").trim())) {
                (mesh.material as THREE.Material).clippingPlanes = planos;
              }
            });
          }
        }
        pivot.add(root);
        enquadrar();
        setEstado("pronto");
      },
      undefined,
      () => vivo && setEstado("erro"),
    );

    // Só desenha com o slide na tela.
    const io = new IntersectionObserver(([e]) => {
      visivel = e.isIntersecting;
    });
    io.observe(host);
    const ro = new ResizeObserver(() => {
      const w = host.clientWidth;
      const h = Math.max(host.clientHeight, 1);
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      if (carregado) enquadrar();
    });
    ro.observe(host);

    const t0 = performance.now();
    const loop = () => {
      raf = requestAnimationFrame(loop);
      if (!visivel || document.hidden) return;
      const t = (performance.now() - t0) / 1000;
      if (!quieto) {
        if (modelo === "coracao") pivot.position.y = Math.sin(t * 1.1) * 0.04;
        if (modelo === "coracao") {
          // "Tum-tum": duas batidas e uma pausa, a 72 por minuto.
          const fase = (t % 0.83) / 0.83;
          const bump = (x: number, c: number, w: number) => Math.exp(-((x - c) ** 2) / (2 * w * w));
          pivot.scale.setScalar(1 + 0.045 * bump(fase, 0.08, 0.035) + 0.028 * bump(fase, 0.26, 0.04));
        }
      }
      controls.update();
      renderer.render(scene, camera);
    };
    loop();

    return () => {
      vivo = false;
      cancelAnimationFrame(raf);
      io.disconnect();
      ro.disconnect();
      controls.dispose();
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.geometry?.dispose();
          const m = mesh.material as THREE.Material | THREE.Material[];
          (Array.isArray(m) ? m : [m]).forEach((x) => x?.dispose());
        }
      });
      env.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [modelo]);

  return (
    <div className={`nt-3d is-${estado}`}>
      <div ref={hostRef} className="nt-3d-palco" aria-hidden="true" />
      {estado !== "pronto" && <div className="nt-3d-reserva">{fallback}</div>}
    </div>
  );
};
