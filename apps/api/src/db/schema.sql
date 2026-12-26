CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('fan', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
  ON users (lower(email));

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'live', 'completed')),
  overs_per_innings INT NOT NULL DEFAULT 6 CHECK (overs_per_innings BETWEEN 1 AND 50),
  current_cycle INT NOT NULL DEFAULT 1 CHECK (current_cycle >= 1),
  current_innings INT NOT NULL DEFAULT 1 CHECK (current_innings IN (1, 2)),
  open_cycle INT NOT NULL DEFAULT 1 CHECK (open_cycle >= 1),
  open_innings INT NOT NULL DEFAULT 1 CHECK (open_innings IN (1, 2)),
  open_over INT NOT NULL DEFAULT 1 CHECK (open_over >= 1),
  last_seq INT NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  config_json JSONB NOT NULL,
  last_ball_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INT NOT NULL CHECK (seq >= 1),
  cycle INT NOT NULL CHECK (cycle >= 1),
  innings INT NOT NULL CHECK (innings IN (1, 2)),
  over_number INT NOT NULL CHECK (over_number >= 1),
  delivery_index INT NOT NULL CHECK (delivery_index >= 1),
  legal_ball_number INT NOT NULL CHECK (legal_ball_number BETWEEN 0 AND 6),
  batter_id TEXT NOT NULL,
  non_striker_id TEXT NOT NULL,
  bowler_id TEXT NOT NULL,
  bat_runs INT NOT NULL CHECK (bat_runs BETWEEN 0 AND 6),
  extra_type TEXT NOT NULL CHECK (extra_type IN ('none', 'wide', 'no_ball', 'bye', 'leg_bye')),
  extra_runs INT NOT NULL CHECK (extra_runs BETWEEN 0 AND 7),
  total_runs INT NOT NULL CHECK (total_runs >= 0),
  is_legal BOOLEAN NOT NULL,
  is_wicket BOOLEAN NOT NULL DEFAULT false,
  wicket_kind TEXT CHECK (wicket_kind IS NULL OR wicket_kind IN ('bowled', 'caught', 'lbw', 'run_out', 'stumped', 'hit_wicket')),
  dismissed_batter_id TEXT,
  fielder_name TEXT,
  shot_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq),
  UNIQUE (match_id, cycle, innings, over_number, delivery_index)
);

CREATE INDEX IF NOT EXISTS idx_balls_cycle_innings
  ON balls (match_id, cycle, innings, seq ASC);

CREATE INDEX IF NOT EXISTS idx_balls_over_lookup
  ON balls (match_id, cycle, innings, over_number);

CREATE TABLE IF NOT EXISTS commentaries (
  match_id TEXT NOT NULL,
  seq INT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('llm', 'template')),
  fallback_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq),
  FOREIGN KEY (match_id, seq) REFERENCES balls(match_id, seq) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS predictions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INT NOT NULL CHECK (cycle >= 1),
  innings INT NOT NULL CHECK (innings IN (1, 2)),
  over_number INT NOT NULL CHECK (over_number >= 1),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'scored', 'voided')),
  actual_runs INT,
  points_awarded INT CHECK (points_awarded IS NULL OR points_awarded IN (0, 3, 10)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  scored_at TIMESTAMPTZ,
  UNIQUE (match_id, cycle, innings, over_number, user_id)
);

CREATE INDEX IF NOT EXISTS idx_predictions_pending
  ON predictions (match_id, cycle, innings, over_number)
  WHERE status = 'pending';

-- Totals accumulate across all cycles for each (match_id, user_id).
CREATE TABLE IF NOT EXISTS leaderboard_totals (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  points INT NOT NULL DEFAULT 0 CHECK (points >= 0),
  exact_hits INT NOT NULL DEFAULT 0 CHECK (exact_hits >= 0),
  adjacent_hits INT NOT NULL DEFAULT 0 CHECK (adjacent_hits >= 0),
  total_scored INT NOT NULL DEFAULT 0 CHECK (total_scored >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_leaderboard_rank
  ON leaderboard_totals (match_id, points DESC, exact_hits DESC, updated_at ASC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name TEXT NOT NULL,
  text TEXT NOT NULL,
  moderation_source TEXT NOT NULL CHECK (moderation_source IN ('blocklist', 'llm', 'fallback')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chat_recent
  ON chat_messages (match_id, created_at DESC);

CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INT NOT NULL CHECK (cycle >= 1),
  innings INT NOT NULL CHECK (innings IN (1, 2)),
  summary_text TEXT NOT NULL,
  highlights JSONB NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('llm', 'template')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, cycle, innings)
);
