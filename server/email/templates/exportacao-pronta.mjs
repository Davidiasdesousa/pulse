import { MARCA, moldura, textoSemLink } from "../layout.mjs";

/** M10-T3: o pacote da exportacao total esta pronto (link assinado, 72 h). */
/** @param {{nome?: string, clinica?: string, link: string, validade?: string, origem?: string}} dados */
export default function render(dados) {
  // Nome e clinica sao texto livre de usuario: sem link clicavel.
  const d = { ...dados, nome: textoSemLink(dados.nome), clinica: textoSemLink(dados.clinica) };
  return {
    subject: `Exportação dos dados${d.clinica ? ` de ${d.clinica}` : ""} pronta`,
    ...moldura({
      titulo: "A exportação dos seus dados está pronta.",
      paragrafos: [
        `Olá${d.nome ? `, ${d.nome}` : ""}! O pacote com todos os dados${d.clinica ? ` da clínica ${d.clinica}` : ""} (cadastros, agenda, prontuários, financeiro, conversas e arquivos) está pronto para baixar.`,
        `O link é pessoal e vale por 72 horas${d.validade ? ` (até ${d.validade})` : ""}. Depois disso, peça uma nova exportação em Minha conta.`,
        "O arquivo é um ZIP com uma planilha em JSON por tabela e os arquivos da clínica. Guarde-o em local seguro: ele tem dados de saúde dos seus pacientes.",
      ],
      botao: { texto: "Baixar a exportação", link: d.link },
      rodape: `Se você não pediu esta exportação, avise o suporte do ${MARCA}.`,
      origem: d.origem,
    }),
  };
}
