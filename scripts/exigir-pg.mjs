// Portao do `npm run test:unit`: a suite roda em Postgres (M2-T7). Sem PULSO_TEST_DATABASE_URL,
// para antes de rodar qualquer arquivo, com a instrucao de como subir o banco.
import { MSG_SEM_PG, PG_TEST_URL } from "../test/helpers/pg.mjs";

if (!PG_TEST_URL) {
  console.error(MSG_SEM_PG);
  process.exit(1);
}
