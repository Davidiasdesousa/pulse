-- Baseline do Pulso SaaS (M2-T2): o schema como o app termina depois do boot no SQLite
-- (SCHEMA_SQL + ensureColumn + ensure* dos modulos), com tipos 1:1 (spec D4).
-- Mapa: TEXT->TEXT, INTEGER->INTEGER (BIGINT onde o valor pode passar de 2^31:
-- ai_usage.input_tokens/output_tokens/cost_usd_micros, webhook_logs.duration_ms,
-- anexos.size_bytes, contracts.total_cents/monthly_cap_cents), REAL->DOUBLE PRECISION.
-- Nao ha AUTOINCREMENT nem DEFAULT datetime('now') no schema do SQLite: datas sao TEXT ISO
-- gravadas pelo app. Tabelas do DATASUS (sus_*) ficam fora (criadas por datasus.mjs).

CREATE TABLE clinics (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  specialty TEXT NOT NULL,
  tagline TEXT NOT NULL DEFAULT '',
  hero_headline TEXT NOT NULL DEFAULT '',
  hero_subheadline TEXT NOT NULL DEFAULT '',
  palette TEXT NOT NULL DEFAULT 'azul',
  primary_color TEXT NOT NULL DEFAULT '#1a5cff',
  phone TEXT NOT NULL DEFAULT '',
  whatsapp TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'SP',
  maps_url TEXT NOT NULL DEFAULT '',
  google_rating DOUBLE PRECISION NOT NULL DEFAULT 4.9,
  google_reviews_count INTEGER NOT NULL DEFAULT 120,
  pix_key TEXT NOT NULL DEFAULT '',
  pix_key_type TEXT NOT NULL DEFAULT 'aleatoria',
  pix_merchant_name TEXT NOT NULL DEFAULT '',
  pix_merchant_city TEXT NOT NULL DEFAULT '',
  deposit_policy TEXT NOT NULL DEFAULT 'Sinal abatido integralmente na consulta. Reagendamento gratuito com ate 12h de antecedencia.',
  deposit_required INTEGER NOT NULL DEFAULT 1,
  avg_ticket_cents INTEGER NOT NULL DEFAULT 38000,
  opening_hours_json TEXT NOT NULL DEFAULT '{}',
  opening_hours_label TEXT NOT NULL DEFAULT 'Segunda a sexta, 8h as 19h',
  hero_image TEXT NOT NULL DEFAULT '/clinica/medico-1.webp',
  gallery_json TEXT NOT NULL DEFAULT '[]',
  testimonials_json TEXT NOT NULL DEFAULT '[]',
  faqs_json TEXT NOT NULL DEFAULT '[]',
  tv_notice TEXT NOT NULL DEFAULT 'Bem-vindo! Acompanhe sua chamada no painel ou preencha sua pre-triagem pelo celular.',
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  pay_at_clinic INTEGER NOT NULL DEFAULT 1,
  escuta_inicial INTEGER NOT NULL DEFAULT 0,
  exemplo INTEGER NOT NULL DEFAULT 0,
  onboarding_done_at TEXT DEFAULT NULL,
  logo_url TEXT NOT NULL DEFAULT '',
  tv_token TEXT DEFAULT NULL
);

CREATE TABLE professionals (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  registry TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '/clinica/medico-1.webp',
  room_name TEXT NOT NULL DEFAULT 'Consultorio 01',
  commission_pct DOUBLE PRECISION NOT NULL DEFAULT 45,
  slot_interval_min INTEGER NOT NULL DEFAULT 30,
  schedule_json TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE services (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Consulta',
  description TEXT NOT NULL DEFAULT '',
  duration_min INTEGER NOT NULL DEFAULT 45,
  price_cents INTEGER NOT NULL DEFAULT 35000,
  deposit_cents INTEGER NOT NULL DEFAULT 7000,
  return_cycle_days INTEGER NOT NULL DEFAULT 180,
  featured INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  sigtap_code TEXT NOT NULL DEFAULT '',
  sigtap_name TEXT NOT NULL DEFAULT ''
);

CREATE TABLE patients (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  cpf TEXT NOT NULL DEFAULT '',
  birth_date TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'lead_site',
  estimated_value_cents INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'site',
  utm_source TEXT NOT NULL DEFAULT '',
  utm_campaign TEXT NOT NULL DEFAULT '',
  allergies TEXT NOT NULL DEFAULT '',
  medications TEXT NOT NULL DEFAULT '',
  blood_type TEXT NOT NULL DEFAULT '',
  chief_complaint TEXT NOT NULL DEFAULT '',
  triage_json TEXT NOT NULL DEFAULT '{}',
  tags_json TEXT NOT NULL DEFAULT '[]',
  stage_history_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  last_visit_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT DEFAULT NULL
);

CREATE TABLE appointments (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT DEFAULT NULL REFERENCES patients(id) ON DELETE SET NULL,
  professional_id TEXT NOT NULL REFERENCES professionals(id) ON DELETE CASCADE,
  service_id TEXT DEFAULT NULL REFERENCES services(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'consultation',
  title TEXT NOT NULL DEFAULT '',
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  duration_min INTEGER NOT NULL DEFAULT 45,
  status TEXT NOT NULL DEFAULT 'scheduled',
  price_cents INTEGER NOT NULL DEFAULT 0,
  deposit_cents INTEGER NOT NULL DEFAULT 0,
  deposit_status TEXT NOT NULL DEFAULT 'pending',
  deposit_paid_at TEXT DEFAULT NULL,
  pix_txid TEXT NOT NULL DEFAULT '',
  pix_payload TEXT NOT NULL DEFAULT '',
  confirm_token TEXT UNIQUE,
  triage_token TEXT UNIQUE,
  triage_completed_at TEXT DEFAULT NULL,
  confirmed_at TEXT DEFAULT NULL,
  checked_in_at TEXT DEFAULT NULL,
  called_at TEXT DEFAULT NULL,
  called_room TEXT NOT NULL DEFAULT '',
  chief_complaint TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT 'site',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  risk TEXT NOT NULL DEFAULT '',
  escuta_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT DEFAULT NULL,
  finished_at TEXT DEFAULT NULL,
  desfecho_json TEXT NOT NULL DEFAULT '{}',
  contract_id TEXT DEFAULT NULL
);

CREATE TABLE clinical_notes (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  appointment_id TEXT DEFAULT NULL REFERENCES appointments(id) ON DELETE SET NULL,
  professional_id TEXT DEFAULT NULL REFERENCES professionals(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT '',
  note_type TEXT NOT NULL DEFAULT 'evolution',
  title TEXT NOT NULL DEFAULT '',
  subjective TEXT NOT NULL DEFAULT '',
  objective TEXT NOT NULL DEFAULT '',
  assessment TEXT NOT NULL DEFAULT '',
  plan TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  cid_code TEXT NOT NULL DEFAULT '',
  cid_label TEXT NOT NULL DEFAULT '',
  sigtap_code TEXT NOT NULL DEFAULT '',
  sigtap_label TEXT NOT NULL DEFAULT '',
  prescription_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  body_marks_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  professional_id TEXT DEFAULT NULL REFERENCES professionals(id) ON DELETE SET NULL,
  token TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  items_json TEXT NOT NULL DEFAULT '[]',
  total_cents INTEGER NOT NULL DEFAULT 0,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  final_cents INTEGER NOT NULL DEFAULT 0,
  deposit_cents INTEGER NOT NULL DEFAULT 0,
  installments_label TEXT NOT NULL DEFAULT 'Ate 6x sem juros ou 10% a vista no Pix',
  guarantee_text TEXT NOT NULL DEFAULT 'Acompanhamento de retorno incluso por 90 dias.',
  status TEXT NOT NULL DEFAULT 'sent',
  pix_txid TEXT NOT NULL DEFAULT '',
  pix_payload TEXT NOT NULL DEFAULT '',
  valid_until TEXT DEFAULT NULL,
  sent_at TEXT DEFAULT NULL,
  viewed_at TEXT DEFAULT NULL,
  accepted_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT DEFAULT NULL REFERENCES patients(id) ON DELETE SET NULL,
  appointment_id TEXT DEFAULT NULL REFERENCES appointments(id) ON DELETE SET NULL,
  proposal_id TEXT DEFAULT NULL REFERENCES proposals(id) ON DELETE SET NULL,
  professional_id TEXT DEFAULT NULL REFERENCES professionals(id) ON DELETE SET NULL,
  type TEXT NOT NULL DEFAULT 'income',
  category TEXT NOT NULL DEFAULT 'consulta',
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT 'pix',
  status TEXT NOT NULL DEFAULT 'pending',
  pix_txid TEXT NOT NULL DEFAULT '',
  pix_payload TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL,
  paid_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  contract_id TEXT DEFAULT NULL
);

CREATE TABLE recovery_actions (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  appointment_id TEXT DEFAULT NULL REFERENCES appointments(id) ON DELETE SET NULL,
  proposal_id TEXT DEFAULT NULL REFERENCES proposals(id) ON DELETE SET NULL,
  queue_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'contacted',
  potential_cents INTEGER NOT NULL DEFAULT 0,
  recovered_cents INTEGER NOT NULL DEFAULT 0,
  script_used TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT 'whatsapp',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  resolved_at TEXT DEFAULT NULL
);

CREATE TABLE webhooks (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL DEFAULT '',
  events_json TEXT NOT NULL DEFAULT '["*"]',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE webhook_logs (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  status_code INTEGER DEFAULT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  duration_ms BIGINT NOT NULL DEFAULT 0,
  request_body TEXT NOT NULL DEFAULT '',
  response_body TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  default_clinic_id TEXT DEFAULT NULL REFERENCES clinics(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  avatar_url TEXT NOT NULL DEFAULT ''
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_seen_at TEXT DEFAULT NULL
);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT UNIQUE NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '["read","write"]',
  last_used_at TEXT DEFAULT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE clinic_members (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL,
  accesses TEXT NOT NULL DEFAULT '',
  professional_id TEXT DEFAULT NULL,
  PRIMARY KEY (user_id, clinic_id)
);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  user_id TEXT DEFAULT NULL,
  clinic_id TEXT DEFAULT NULL,
  action TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  status INTEGER DEFAULT NULL,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE wa_connections (
  clinic_id TEXT PRIMARY KEY REFERENCES clinics(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'baileys',
  config_enc TEXT NOT NULL DEFAULT '',
  webhook_token TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE wa_contacts (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  jid TEXT DEFAULT NULL,
  patient_id TEXT DEFAULT NULL REFERENCES patients(id) ON DELETE SET NULL,
  unread_count INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT DEFAULT NULL,
  last_preview TEXT NOT NULL DEFAULT '',
  ai_paused_until TEXT DEFAULT NULL,
  needs_human INTEGER NOT NULL DEFAULT 0,
  ai_error TEXT DEFAULT NULL,
  assigned_user_id TEXT DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  department_id TEXT DEFAULT NULL,
  conv_status TEXT NOT NULL DEFAULT 'open',
  resolved_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  assigned_agent_id TEXT DEFAULT NULL,
  UNIQUE (clinic_id, phone)
);

CREATE TABLE wa_messages (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL REFERENCES wa_contacts(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  wa_id TEXT DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'received',
  error TEXT DEFAULT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE patient_problems (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  cid_code TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente',
  history_json TEXT NOT NULL DEFAULT '[]',
  opened_at TEXT NOT NULL,
  resolved_at TEXT DEFAULT NULL,
  updated_at TEXT NOT NULL
  );

CREATE TABLE pulso_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE clinic_ai (
  clinic_id TEXT PRIMARY KEY REFERENCES clinics(id) ON DELETE CASCADE,
  config_enc TEXT NOT NULL DEFAULT '',
  settings_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
  );

CREATE TABLE wa_ai_agents (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  department_id TEXT DEFAULT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT ''
);

CREATE TABLE ai_usage (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  feature TEXT NOT NULL,
  agent_id TEXT DEFAULT NULL,
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  cost_usd_micros BIGINT NOT NULL DEFAULT 0,
  who TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
  );

CREATE TABLE wa_departments (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
  );

CREATE TABLE wa_department_members (
  department_id TEXT NOT NULL REFERENCES wa_departments(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (department_id, user_id)
  );

CREATE TABLE wa_agent_status (
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  available INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (clinic_id, user_id)
  );

CREATE TABLE wa_team_settings (
  clinic_id TEXT PRIMARY KEY REFERENCES clinics(id) ON DELETE CASCADE,
  settings_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
  );

CREATE TABLE recepcao_tarefas (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT DEFAULT NULL REFERENCES patients(id) ON DELETE SET NULL,
  appointment_id TEXT DEFAULT NULL REFERENCES appointments(id) ON DELETE SET NULL,
  exam_id TEXT DEFAULT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  due_date TEXT DEFAULT NULL,
  amount_cents INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  done_at TEXT DEFAULT NULL,
  done_by TEXT NOT NULL DEFAULT ''
  );

CREATE TABLE exames (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  appointment_id TEXT DEFAULT NULL REFERENCES appointments(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pedido',
  requested_by TEXT NOT NULL DEFAULT '',
  requested_at TEXT NOT NULL,
  arrived_at TEXT DEFAULT NULL,
  evaluated_at TEXT DEFAULT NULL,
  delivered_at TEXT DEFAULT NULL,
  file_name TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL DEFAULT '',
  file_mime TEXT NOT NULL DEFAULT '',
  result_note TEXT NOT NULL DEFAULT '',
  recado TEXT NOT NULL DEFAULT '',
  acao TEXT NOT NULL DEFAULT ''
  );

CREATE TABLE anexos (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  appointment_id TEXT DEFAULT NULL REFERENCES appointments(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_mime TEXT NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  created_by_user TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
  );

CREATE TABLE contracts (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  number TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  patient_id TEXT DEFAULT NULL REFERENCES patients(id) ON DELETE SET NULL,
  proposal_id TEXT DEFAULT NULL REFERENCES proposals(id) ON DELETE SET NULL,
  client_type TEXT NOT NULL DEFAULT '',
  client_name TEXT NOT NULL DEFAULT '',
  client_doc TEXT NOT NULL DEFAULT '',
  client_contact TEXT NOT NULL DEFAULT '',
  client_email TEXT NOT NULL DEFAULT '',
  client_phone TEXT NOT NULL DEFAULT '',
  items_json TEXT NOT NULL DEFAULT '[]',
  total_cents BIGINT NOT NULL DEFAULT 0,
  installments INTEGER NOT NULL DEFAULT 1,
  first_due_date TEXT DEFAULT NULL,
  method TEXT NOT NULL DEFAULT 'pix',
  monthly_cap_cents BIGINT NOT NULL DEFAULT 0,
  billing_day INTEGER NOT NULL DEFAULT 10,
  starts_on TEXT NOT NULL,
  ends_on TEXT DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'rascunho',
  terms TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  activated_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
  );

CREATE INDEX idx_wa_contacts_clinic_last ON wa_contacts(clinic_id, last_message_at);

CREATE INDEX idx_wa_messages_contact ON wa_messages(contact_id, created_at);

CREATE UNIQUE INDEX idx_wa_messages_waid ON wa_messages(clinic_id, wa_id) WHERE wa_id IS NOT NULL;

CREATE INDEX idx_clinic_members_clinic ON clinic_members(clinic_id);

CREATE INDEX idx_audit_log_clinic ON audit_log(clinic_id, created_at);

CREATE INDEX idx_audit_log_user ON audit_log(user_id, created_at);

CREATE INDEX idx_professionals_clinic ON professionals(clinic_id);

CREATE INDEX idx_services_clinic ON services(clinic_id, sort_order);

CREATE INDEX idx_patients_clinic_stage ON patients(clinic_id, stage);

CREATE INDEX idx_patients_clinic_phone ON patients(clinic_id, phone);

CREATE INDEX idx_appointments_clinic_starts ON appointments(clinic_id, starts_at);

CREATE INDEX idx_appointments_prof_starts ON appointments(professional_id, starts_at);

CREATE INDEX idx_appointments_confirm ON appointments(confirm_token);

CREATE INDEX idx_appointments_triage ON appointments(triage_token);

CREATE INDEX idx_clinical_notes_patient ON clinical_notes(patient_id, created_at);

CREATE INDEX idx_proposals_clinic_status ON proposals(clinic_id, status);

CREATE INDEX idx_proposals_token ON proposals(token);

CREATE INDEX idx_transactions_clinic_status ON transactions(clinic_id, status, due_date);

CREATE INDEX idx_recovery_clinic_queue ON recovery_actions(clinic_id, queue_type, status);

CREATE INDEX idx_webhooks_clinic ON webhooks(clinic_id);

CREATE INDEX idx_webhook_logs_webhook ON webhook_logs(webhook_id, created_at);

CREATE INDEX idx_sessions_token ON sessions(token_hash);

CREATE INDEX idx_api_keys_hash ON api_keys(key_hash);

CREATE INDEX idx_patient_problems_patient ON patient_problems(clinic_id, patient_id, status);

CREATE INDEX idx_ai_usage_clinic_date ON ai_usage (clinic_id, created_at);

CREATE INDEX idx_wa_contacts_assigned ON wa_contacts (clinic_id, conv_status, assigned_user_id);

CREATE INDEX idx_tarefas_open ON recepcao_tarefas(clinic_id, done_at);

CREATE INDEX idx_exames_patient ON exames(clinic_id, patient_id);

CREATE INDEX idx_anexos_patient ON anexos(clinic_id, patient_id);

CREATE INDEX idx_contracts_clinic ON contracts(clinic_id, status);
