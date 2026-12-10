// [upstream-esp] Quando abrir a tela de Novidades (porte do projeto original, App.tsx de lá).
// Abre sozinha uma vez por versão para quem ainda não viu, depois de saber que o primeiro acesso
// não está na frente; abre de novo pelo ✨ da barra (evento "pulso:novidades"). A tela em si só
// baixa quando aparece, e cobre o painel (portal no body).
import React, { Suspense, lazy, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { marcarNovidadesVistas, novidadesPara, novidadesVistas } from "../../lib/novidades";
import { navigate } from "../../lib/router";
import type { Access } from "../../lib/spaces";
import { PulsoLogo } from "../PulsoLogo";

const NovidadesTela = lazy(() => import("./NovidadesTela"));

export const ABRIR_NOVIDADES = "pulso:novidades";

/** Pede a tela de Novidades (botão da barra lateral). */
export function abrirNovidades() {
  window.dispatchEvent(new Event(ABRIR_NOVIDADES));
}

export const NovidadesPortao: React.FC<{
  userId: string;
  nome?: string;
  accesses: Access[];
  /** O assistente de primeiro acesso está aberto: ele vem antes, e as novidades contam como vistas. */
  primeiroAcessoAberto: boolean;
  /** Já se sabe se o primeiro acesso vai abrir. */
  primeiroAcessoChecado: boolean;
}> = ({ userId, nome, accesses, primeiroAcessoAberto, primeiroAcessoChecado }) => {
  const [manual, setManual] = useState(false);
  const [, setRev] = useState(0);

  useEffect(() => {
    const abrir = () => setManual(true);
    window.addEventListener(ABRIR_NOVIDADES, abrir);
    return () => window.removeEventListener(ABRIR_NOVIDADES, abrir);
  }, []);

  useEffect(() => {
    if (primeiroAcessoAberto && userId) marcarNovidadesVistas(userId);
  }, [primeiroAcessoAberto, userId]);

  const pendentes = Boolean(userId) && !novidadesVistas(userId) && novidadesPara(accesses).length > 0;
  const abrindo = (
    <div className="auth-stage" style={{ position: "fixed", inset: 0, zIndex: 95, background: "#050a1c" }}>
      <span className="pulso-brand-mark">
        <PulsoLogo size={22} />
      </span>
    </div>
  );

  let conteudo: React.ReactNode = null;
  if (manual || (pendentes && primeiroAcessoChecado && !primeiroAcessoAberto)) {
    const entrar = (href?: string) => {
      if (userId) marcarNovidadesVistas(userId);
      setManual(false);
      setRev((r) => r + 1);
      if (href) navigate(href);
    };
    conteudo = (
      <Suspense fallback={abrindo}>
        <NovidadesTela accesses={accesses} nome={nome || ""} onEntrar={entrar} />
      </Suspense>
    );
  } else if (pendentes && !primeiroAcessoChecado) {
    // Ainda decidindo (primeiro acesso ou novidades): segura o painel para não piscar.
    conteudo = abrindo;
  }
  if (!conteudo || typeof document === "undefined") return null;
  return createPortal(conteudo, document.body);
};
