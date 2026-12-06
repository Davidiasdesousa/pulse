import { MARCA, moldura } from "../layout.mjs";

/** @param {{nome?: string, dias: number, dataFim?: string, link: string, origem?: string}} d */
export default function render(d) {
  const dias = Math.max(0, Number(d.dias) || 0);
  const quando = dias === 0 ? "hoje" : dias === 1 ? "amanhã" : `em ${dias} dias`;
  return {
    subject: `Seu teste do ${MARCA} termina ${quando}`,
    ...moldura({
      titulo: `Seu teste grátis termina ${quando}.`,
      paragrafos: [
        `Olá${d.nome ? `, ${d.nome}` : ""}! O período de teste da sua conta termina ${quando}${d.dataFim ? ` (${d.dataFim})` : ""}.`,
        "Escolha um plano para continuar agendando, cobrando e atendendo sem interrupção. Seus dados continuam guardados.",
      ],
      botao: { texto: "Escolher um plano", link: d.link },
      origem: d.origem,
    }),
  };
}
