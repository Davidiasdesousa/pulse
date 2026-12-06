import { MARCA, moldura } from "../layout.mjs";

/** @param {{nome?: string, valor?: string, vencimento?: string, carenciaAte?: string, link: string, origem?: string}} d */
export default function render(d) {
  return {
    subject: `Pagamento em atraso na sua conta do ${MARCA}`,
    ...moldura({
      titulo: "Seu pagamento está em atraso.",
      paragrafos: [
        `Olá${d.nome ? `, ${d.nome}` : ""}! Não identificamos o pagamento${d.valor ? ` de ${d.valor}` : ""}${d.vencimento ? ` com vencimento em ${d.vencimento}` : ""}.`,
        d.carenciaAte
          ? `A conta segue funcionando normalmente até ${d.carenciaAte}. Depois disso, ela passa para o modo somente leitura até o pagamento.`
          : "Regularize para evitar que a conta passe para o modo somente leitura.",
      ],
      botao: { texto: "Ver fatura", link: d.link },
      rodape: "Se você já pagou, desconsidere este aviso: a baixa pode levar até 2 dias úteis.",
      origem: d.origem,
    }),
  };
}
