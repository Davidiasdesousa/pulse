import { MARCA, moldura } from "../layout.mjs";

/** @param {{nome?: string, link: string, origem?: string}} d */
export default function render(d) {
  return {
    subject: `Sua conta do ${MARCA} está em modo somente leitura`,
    ...moldura({
      titulo: "Sua conta está em modo somente leitura.",
      paragrafos: [
        `Olá${d.nome ? `, ${d.nome}` : ""}! Como o pagamento não foi identificado dentro da carência, a conta passou para o modo somente leitura.`,
        "Você continua vendo prontuários, pacientes e relatórios e pode exportar seus dados. Agendamentos novos, cobranças e o site da clínica ficam pausados até o pagamento.",
      ],
      botao: { texto: "Regularizar pagamento", link: d.link },
      origem: d.origem,
    }),
  };
}
