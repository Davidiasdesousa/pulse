import React from "react";
import { Sparkles } from "lucide-react";
import { ESPECIALISTAS } from "../lib/novidades";
import "../styles/novidades.css";

/**
 * Capa com as três fotos em leque, usada no primeiro acesso.
 * A tela de novidades em si fica em components/novidades/NovidadesTela.tsx (tela cheia, antes do painel).
 */
export const ArteCapa: React.FC = () => (
  <div className="nv-arte nv-arte-capa" aria-hidden="true">
    <div className="nv-capa-fotos">
      {ESPECIALISTAS.map((e, i) => (
        <figure key={e.id} className={`nv-capa-foto is-${i}`}>
          <img src={e.foto} alt="" draggable={false} />
          <figcaption>{e.nome}</figcaption>
        </figure>
      ))}
    </div>
    <span className="nv-tag is-a">
      <Sparkles size={13} /> Arcada 3D
    </span>
    <span className="nv-tag is-b">
      <Sparkles size={13} /> Coração 3D
    </span>
    <span className="nv-tag is-c">
      <Sparkles size={13} /> Mapa da dor
    </span>
    <img className="nv-mascote" src="/brand/logo.png" alt="" draggable={false} />
  </div>
);
