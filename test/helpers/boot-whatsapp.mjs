// M5-T5: sobe o servidor de verdade (startServer, como o `npm start`) num processo separado e diz
// se a biblioteca do Baileys chegou a ser importada. Quem chama define o ambiente (PULSO_SAAS,
// DATABASE_URL, PULSO_WHATSAPP_DIR...). Saida (uma linha no stdout):
//   BAILEYS_IMPORTADO   alguem importou @whiskeysockets/baileys (sai na hora, sem rede)
//   BOOT_OK <json>      subiu, esperou a retomada das sessoes e nada importou o Baileys
import { registerHooks } from "node:module";

registerHooks({
  resolve(especificador, contexto, proximo) {
    if (String(especificador).startsWith("@whiskeysockets/baileys")) {
      process.stdout.write("BAILEYS_IMPORTADO\n");
      process.exit(3);
    }
    return proximo(especificador, contexto);
  },
});

const { startServer } = await import("../../server/index.mjs");
const server = await startServer({ role: "all", port: 0 });
if (!server.listening) await new Promise((ok) => server.once("listening", ok));
// A retomada roda no callback do listen e importa o Baileys logo na primeira sessao salva.
await new Promise((ok) => setTimeout(ok, 2000));
process.stdout.write(`BOOT_OK ${JSON.stringify({ porta: /** @type {any} */ (server.address()).port })}\n`);
process.exit(0);
