import { MARCA, moldura, textoSemLink } from "../layout.mjs";

/** @param {{nome?: string, link: string, origem?: string}} dados */
export default function render(dados) {
  // Nome, clinica e quem convidou sao texto livre de usuario: sem link clicavel.
  const d = { ...dados, nome: textoSemLink(dados.nome), clinica: textoSemLink(dados.clinica), quemConvidou: textoSemLink(dados.quemConvidou) };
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
