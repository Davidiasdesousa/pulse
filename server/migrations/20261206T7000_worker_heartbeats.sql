-- Revisao M11 (filas, menor 6): batimento do worker. Cada processo que consome a fila grava a
-- propria linha a cada 30 s; o /api/ready e o /system leem o mais novo (stale depois de 2 min) e o
-- HEALTHCHECK do worker confere o do proprio container (host). A limpeza de hora em hora apaga a
-- linha sem batimento ha mais de 1 dia (processo que ja saiu). Sem dado de clinica.
-- Expand puro (D5): so tabela nova. Datas ISO em TEXT (mapa D4). Idempotente.
CREATE TABLE IF NOT EXISTS worker_heartbeats (
  id TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  pid INTEGER NOT NULL,
  role TEXT NOT NULL,
  started_at TEXT NOT NULL,
  seen_at TEXT NOT NULL
);
