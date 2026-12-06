import { MARCA, moldura } from "../layout.mjs";

/** @param {{nome?: string, link: string, origem?: string}} d */
export default function render(d) {
  return {
    subject: `Redefinir sua senha do ${MARCA}`,
    ...moldura({
      titulo: "Redefinir sua senha.",
      paragrafos: [
        `Olá${d.nome ? `, ${d.nome}` : ""}! Recebemos um pedido para trocar a senha da sua conta.`,
        "O link vale por 1 hora e só funciona uma vez. Ao trocar a senha, as outras sessões abertas são encerradas.",
      ],
      botao: { texto: "Criar nova senha", link: d.link },
      rodape: "Se não foi você, ignore este e-mail: sua senha continua a mesma.",
      origem: d.origem,
    }),
  };
}
