// [upstream-seg] Bloqueio da sessão por inatividade (tempo da política da clínica, padrão 15 min) e
// pelo atalho Alt+L. Quem bloqueia de verdade é o servidor (POST /api/auth/session/lock): a tela só
// esconde o painel e pede a senha. Também escuta o 423 SESSION_LOCKED de qualquer chamada (outra
// aba bloqueou) e o pedido de bloqueio vindo de outro componente (Meu perfil).
import { useEffect } from "react";
import { api, EVENTO_SESSAO_BLOQUEADA } from "./api";

/** Outro componente pede o bloqueio (ex.: botão "Bloquear tela" em Meu perfil). */
export const EVENTO_BLOQUEAR_AGORA = "pulso:bloquear-agora";

export function bloquearTelaAgora() {
  window.dispatchEvent(new Event(EVENTO_BLOQUEAR_AGORA));
}

const ATIVIDADE: Array<keyof WindowEventMap> = ["mousemove", "keydown", "mousedown", "touchstart", "scroll", "wheel"];

/**
 * @param ativo painel aberto, logado e ainda não bloqueado
 * @param minutos tempo de inatividade (0 desliga o automático; o atalho continua)
 * @param onBloqueada chamada quando a sessão fica bloqueada (por aqui ou pelo servidor)
 */
export function useBloqueioSessao(ativo: boolean, minutos: number, onBloqueada: () => void) {
  useEffect(() => {
    const doServidor = () => onBloqueada();
    window.addEventListener(EVENTO_SESSAO_BLOQUEADA, doServidor);
    if (!ativo) return () => window.removeEventListener(EVENTO_SESSAO_BLOQUEADA, doServidor);

    let bloqueando = false;
    const bloquear = (reason: "manual" | "idle_timeout" | "shortcut") => {
      if (bloqueando) return;
      bloqueando = true;
      onBloqueada();
      void api.seguranca.sessao.lock(reason).catch(() => {});
    };
    const atalho = (e: KeyboardEvent) => {
      if (e.altKey && (e.key === "l" || e.key === "L")) {
        e.preventDefault();
        bloquear("shortcut");
      }
    };
    const pedido = () => bloquear("manual");
    window.addEventListener("keydown", atalho);
    window.addEventListener(EVENTO_BLOQUEAR_AGORA, pedido);

    let ultima = Date.now();
    const mexeu = () => {
      ultima = Date.now();
    };
    let timer: number | undefined;
    if (minutos > 0) {
      for (const ev of ATIVIDADE) window.addEventListener(ev, mexeu, { passive: true });
      timer = window.setInterval(() => {
        if (Date.now() - ultima >= minutos * 60_000) bloquear("idle_timeout");
      }, 15_000);
    }
    return () => {
      window.removeEventListener(EVENTO_SESSAO_BLOQUEADA, doServidor);
      window.removeEventListener("keydown", atalho);
      window.removeEventListener(EVENTO_BLOQUEAR_AGORA, pedido);
      for (const ev of ATIVIDADE) window.removeEventListener(ev, mexeu);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [ativo, minutos, onBloqueada]);
}
