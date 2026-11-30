CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','staff','school')),
  school_id BIGINT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS schools (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT,
  locality TEXT,
  director TEXT,
  contact TEXT,
  students INTEGER NOT NULL DEFAULT 0 CHECK (students >= 0),
  description TEXT,
  photo_url TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_school_id_fkey;
ALTER TABLE users ADD CONSTRAINT users_school_id_fkey FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE SET NULL;
CREATE TABLE IF NOT EXISTS classes (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  students INTEGER NOT NULL DEFAULT 0 CHECK (students >= 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (school_id, name)
);
CREATE TABLE IF NOT EXISTS students (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  class_id BIGINT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL CHECK (length(btrim(full_name)) BETWEEN 3 AND 120),
  normalized_name TEXT NOT NULL,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (class_id, normalized_name)
);
CREATE INDEX IF NOT EXISTS idx_students_school_class ON students(school_id,class_id);

CREATE TABLE IF NOT EXISTS student_history (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  class_id BIGINT REFERENCES classes(id) ON DELETE SET NULL,
  old_count INTEGER NOT NULL,
  new_count INTEGER NOT NULL,
  changed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS materials (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'кг',
  enabled BOOLEAN NOT NULL DEFAULT true
);
ALTER TABLE materials ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT true;
INSERT INTO materials(code,name,unit,enabled) VALUES
 ('paper','Бумага и картон','кг',true),('plastic','Пластик','кг',true)
ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name, enabled=true;
-- В проекте учитываются только бумага и пластик. Старые записи сохраняются
-- для целостности истории, но остальные материалы отключаются.
UPDATE materials SET enabled=(code IN ('paper','plastic'));
CREATE TABLE IF NOT EXISTS collection_entries (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  class_id BIGINT REFERENCES classes(id) ON DELETE SET NULL,
  material_code TEXT NOT NULL REFERENCES materials(code),
  quantity NUMERIC(12,2) NOT NULL CHECK (quantity > 0),
  period_month DATE NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','correction')),
  review_comment TEXT,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS entry_history (
  id BIGSERIAL PRIMARY KEY,
  entry_id BIGINT NOT NULL REFERENCES collection_entries(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  details JSONB,
  actor_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS class_requests (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('add','remove')),
  class_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS news (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'news',
  school_id BIGINT REFERENCES schools(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft','pending','published','archived')),
  event_date DATE,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  school_id BIGINT REFERENCES schools(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS documents (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT REFERENCES schools(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  period_month DATE,
  file_type TEXT NOT NULL,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS feedback (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  contact TEXT NOT NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS support_tickets (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  admin_reply TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  actor_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id BIGINT,
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_entries_period ON collection_entries(period_month);
CREATE INDEX IF NOT EXISTS idx_entries_school ON collection_entries(school_id);
CREATE INDEX IF NOT EXISTS idx_entries_status ON collection_entries(status);
CREATE INDEX IF NOT EXISTS idx_news_status ON news(status);


-- Система мотивационных баллов. Тарифы по умолчанию сохраняются при повторных запусках.
CREATE TABLE IF NOT EXISTS point_rates (
 material_code TEXT PRIMARY KEY REFERENCES materials(code) ON DELETE CASCADE,
 points_per_kg NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK(points_per_kg>=0),
 updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO point_rates(material_code,points_per_kg) VALUES
 ('paper',2),('plastic',3)
ON CONFLICT(material_code) DO NOTHING;
DELETE FROM point_rates WHERE material_code NOT IN ('paper','plastic');
-- Согласовать стартовый тариф пластика с заявкой проекта (2 балла за бумагу, 3 за пластик).
-- Ручные настройки администратора (updated_by заполнен) не перезаписываются.
UPDATE point_rates SET points_per_kg=3,updated_at=NOW()
WHERE material_code='plastic' AND points_per_kg=5 AND updated_by IS NULL;
CREATE TABLE IF NOT EXISTS point_ledger (
 id BIGSERIAL PRIMARY KEY,
 school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 entry_id BIGINT UNIQUE REFERENCES collection_entries(id) ON DELETE SET NULL,
 kind TEXT NOT NULL CHECK(kind IN ('collection','event','adjustment')),
 points NUMERIC(12,2) NOT NULL CHECK(points<>0),
 rate_snapshot NUMERIC(10,2),
 reason TEXT NOT NULL,
 created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_point_ledger_school ON point_ledger(school_id,created_at DESC);


-- Автоматические грамоты за подтверждённые сдачи вторсырья.
ALTER TABLE collection_entries ADD COLUMN IF NOT EXISTS certificate_type TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE collection_entries ADD COLUMN IF NOT EXISTS student_name TEXT;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='collection_entries_certificate_type_check') THEN
  ALTER TABLE collection_entries ADD CONSTRAINT collection_entries_certificate_type_check CHECK (certificate_type IN ('auto','school','class','student'));
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS certificates (
 id BIGSERIAL PRIMARY KEY,
 entry_id BIGINT NOT NULL UNIQUE REFERENCES collection_entries(id) ON DELETE CASCADE,
 school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 certificate_type TEXT NOT NULL CHECK (certificate_type IN ('school','class','student')),
 recipient_name TEXT NOT NULL,
 school_name TEXT NOT NULL,
 class_name TEXT,
 material_name TEXT NOT NULL,
 quantity NUMERIC(12,2) NOT NULL,
 unit TEXT NOT NULL DEFAULT 'кг',
 period_month DATE NOT NULL,
 serial_number TEXT UNIQUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_certificates_school ON certificates(school_id,created_at DESC);


-- Новые возможности ЭКОРАЙОН: задания, достижения, сезонные итоги.
CREATE TABLE IF NOT EXISTS eco_missions (
 id BIGSERIAL PRIMARY KEY,
 title_ru TEXT NOT NULL,
 title_by TEXT NOT NULL,
 description_ru TEXT NOT NULL,
 description_by TEXT NOT NULL,
 points INTEGER NOT NULL DEFAULT 0 CHECK(points>=0),
 starts_on DATE NOT NULL DEFAULT CURRENT_DATE,
 ends_on DATE,
 active BOOLEAN NOT NULL DEFAULT TRUE,
 created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS eco_achievements (
 id BIGSERIAL PRIMARY KEY,
 code TEXT UNIQUE NOT NULL,
 title_ru TEXT NOT NULL,
 title_by TEXT NOT NULL,
 description_ru TEXT NOT NULL,
 description_by TEXT NOT NULL,
 icon TEXT NOT NULL DEFAULT '🌱',
 threshold_kg NUMERIC(14,2) NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS school_achievements (
 id BIGSERIAL PRIMARY KEY,
 school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 achievement_id BIGINT NOT NULL REFERENCES eco_achievements(id) ON DELETE CASCADE,
 earned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(school_id,achievement_id)
);
INSERT INTO eco_achievements(code,title_ru,title_by,description_ru,description_by,icon,threshold_kg) VALUES
 ('first-steps','Первые шаги','Першыя крокі','Первые 10 кг вторсырья','Першыя 10 кг другаснай сыравіны','🌱',10),
 ('eco-team','Эко-команда','Эка-каманда','Собрано 50 кг вторсырья','Сабрана 50 кг другаснай сыравіны','♻️',50),
 ('green-school','Зелёная школа','Зялёная школа','Собрано 100 кг вторсырья','Сабрана 100 кг другаснай сыравіны','🌳',100),
 ('eco-leader','Эко-лидер','Эка-лідар','Собрано 500 кг вторсырья','Сабрана 500 кг другаснай сыравіны','🏆',500),
 ('planet-guardian','Хранители планеты','Ахоўнікі планеты','Собрано 1000 кг вторсырья','Сабрана 1000 кг другаснай сыравіны','🌍',1000)
ON CONFLICT(code) DO NOTHING;
CREATE INDEX IF NOT EXISTS idx_school_achievements ON school_achievements(school_id,earned_at DESC);
CREATE INDEX IF NOT EXISTS idx_eco_missions_active ON eco_missions(active,starts_on,ends_on);

CREATE TABLE IF NOT EXISTS mission_submissions (
 id BIGSERIAL PRIMARY KEY,
 mission_id BIGINT NOT NULL REFERENCES eco_missions(id) ON DELETE CASCADE,
 school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 note TEXT,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 reviewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(mission_id,school_id)
);

-- Начислить исторические значки школам по уже подтверждённым результатам.
INSERT INTO school_achievements(school_id,achievement_id)
SELECT s.id,a.id
FROM schools s
JOIN eco_achievements a ON a.threshold_kg <= (
 SELECT COALESCE(SUM(e.quantity),0) FROM collection_entries e
 WHERE e.school_id=s.id AND e.status='approved'
)
ON CONFLICT(school_id,achievement_id) DO NOTHING;

-- Виртуальный мир, командные аватары и расширенные секретные достижения.
ALTER TABLE schools ADD COLUMN IF NOT EXISTS avatar_code TEXT NOT NULL DEFAULT 'sprout';
ALTER TABLE eco_achievements ADD COLUMN IF NOT EXISTS threshold_points INTEGER NOT NULL DEFAULT 0;
ALTER TABLE eco_achievements ADD COLUMN IF NOT EXISTS threshold_missions INTEGER NOT NULL DEFAULT 0;
INSERT INTO eco_achievements(code,title_ru,title_by,description_ru,description_by,icon,threshold_kg,threshold_points,threshold_missions) VALUES
 ('mission-starter','Мастер заданий','Майстар заданняў','Выполнено первое экозадание','Выканана першае эказаданне','🧭',0,0,1),
 ('eco-influencer','Эко-вдохновение','Эка-натхненне','Набрано 100 мотивационных баллов','Набрана 100 матывацыйных балаў','💡',0,100,0),
 ('mission-hero','Герой миссий','Герой місій','Выполнено 5 экозаданий','Выканана 5 эказаданняў','🚀',0,0,5),
 ('legend-of-green','Легенда зелёного мира','Легенда зялёнага свету','Набрано 500 мотивационных баллов','Набрана 500 матывацыйных балаў','🌟',0,500,0)
ON CONFLICT(code) DO NOTHING;


-- Сверка школьных записей с фактическим весом от переработчика.
CREATE TABLE IF NOT EXISTS recycler_confirmations (
 id BIGSERIAL PRIMARY KEY,
 school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 material_code TEXT NOT NULL REFERENCES materials(code),
 period_month DATE NOT NULL,
 confirmed_quantity NUMERIC(12,2) NOT NULL CHECK (confirmed_quantity >= 0),
 recycler_name TEXT NOT NULL,
 note TEXT,
 created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE (school_id,material_code,period_month)
);
CREATE INDEX IF NOT EXISTS idx_recycler_confirmations_month ON recycler_confirmations(period_month,school_id);



-- Каталог наград и заявки школ на обмен мотивационных баллов.
CREATE TABLE IF NOT EXISTS eco_rewards (
 id BIGSERIAL PRIMARY KEY,
 code TEXT UNIQUE NOT NULL,
 title TEXT NOT NULL,
 description TEXT NOT NULL,
 points_cost INTEGER NOT NULL CHECK (points_cost > 0),
 active BOOLEAN NOT NULL DEFAULT TRUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO eco_rewards(code,title,description,points_cost,active) VALUES
 ('stationery-set','Набор канцтоваров','Пример награды для класса. Фактическое вручение организует школа и партнёры.',30,TRUE),
 ('class-outing','Кино или экскурсия для класса','Пример коллективной награды. Условия и дату согласует администрация школы.',50,TRUE)
ON CONFLICT(code) DO NOTHING;
CREATE TABLE IF NOT EXISTS reward_requests (
 id BIGSERIAL PRIMARY KEY,
 school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 reward_id BIGINT REFERENCES eco_rewards(id) ON DELETE SET NULL,
 reward_title TEXT NOT NULL,
 points_cost INTEGER NOT NULL CHECK (points_cost > 0),
 status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
 note TEXT,
 reviewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 reviewed_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_reward_requests_school ON reward_requests(school_id,status,created_at DESC);


-- Районные экологические экспедиции и участие школ.
CREATE TABLE IF NOT EXISTS eco_expeditions (
 id BIGSERIAL PRIMARY KEY,
 title_ru TEXT NOT NULL,
 title_by TEXT NOT NULL,
 description_ru TEXT NOT NULL,
 description_by TEXT NOT NULL,
 target_kg NUMERIC(12,2) NOT NULL DEFAULT 100 CHECK(target_kg>0),
 points INTEGER NOT NULL DEFAULT 10 CHECK(points>=0),
 starts_on DATE NOT NULL DEFAULT CURRENT_DATE,
 ends_on DATE,
 active BOOLEAN NOT NULL DEFAULT TRUE,
 created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_eco_expeditions_active ON eco_expeditions(active,starts_on,ends_on);
CREATE TABLE IF NOT EXISTS expedition_participants (
 id BIGSERIAL PRIMARY KEY,
 expedition_id BIGINT NOT NULL REFERENCES eco_expeditions(id) ON DELETE CASCADE,
 school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(expedition_id,school_id)
);
CREATE TABLE IF NOT EXISTS expedition_submissions (
 id BIGSERIAL PRIMARY KEY,
 expedition_id BIGINT NOT NULL REFERENCES eco_expeditions(id) ON DELETE CASCADE,
 school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 note TEXT NOT NULL CHECK(length(btrim(note)) BETWEEN 10 AND 1000),
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 reviewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 reviewed_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(expedition_id,school_id)
);
CREATE INDEX IF NOT EXISTS idx_expedition_submissions_status ON expedition_submissions(status,created_at DESC);


-- Полезные районные сервисы: проверенные пункты приёма и календарь мероприятий.
CREATE TABLE IF NOT EXISTS eco_collection_points (
 id BIGSERIAL PRIMARY KEY,
 name TEXT NOT NULL CHECK(length(btrim(name)) BETWEEN 2 AND 140),
 locality TEXT NOT NULL CHECK(length(btrim(locality)) BETWEEN 2 AND 100),
 address TEXT NOT NULL CHECK(length(btrim(address)) BETWEEN 3 AND 240),
 materials TEXT[] NOT NULL DEFAULT '{}',
 latitude NUMERIC(10,7),
 longitude NUMERIC(10,7),
 schedule TEXT,
 contact TEXT,
 note TEXT,
 active BOOLEAN NOT NULL DEFAULT TRUE,
 created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 CHECK ((latitude IS NULL AND longitude IS NULL) OR (latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180))
);
CREATE INDEX IF NOT EXISTS idx_eco_points_active ON eco_collection_points(active,locality);
CREATE TABLE IF NOT EXISTS eco_events (
 id BIGSERIAL PRIMARY KEY,
 title TEXT NOT NULL CHECK(length(btrim(title)) BETWEEN 3 AND 140),
 description TEXT NOT NULL CHECK(length(btrim(description)) BETWEEN 10 AND 1600),
 event_date TIMESTAMPTZ NOT NULL,
 locality TEXT,
 address TEXT,
 signup_url TEXT,
 active BOOLEAN NOT NULL DEFAULT TRUE,
 created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_eco_events_date ON eco_events(active,event_date);


-- Роли управления и самостоятельная регистрация учителей.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
 CHECK (role IN ('admin','staff','school','education_head','deputy','teacher'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS class_id BIGINT REFERENCES classes(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_one_teacher_per_class
 ON users(class_id) WHERE role='teacher' AND class_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS teacher_registration_requests (
 id BIGSERIAL PRIMARY KEY,
 name TEXT NOT NULL,
 email TEXT NOT NULL,
 password_hash TEXT NOT NULL,
 school_id BIGINT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 class_name TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 reviewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
 reviewed_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS teacher_request_pending_email
 ON teacher_registration_requests(lower(email)) WHERE status='pending';
CREATE INDEX IF NOT EXISTS teacher_requests_school_status
 ON teacher_registration_requests(school_id,status,created_at DESC);
