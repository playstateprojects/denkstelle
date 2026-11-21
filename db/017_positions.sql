-- 017: the simplified model. Kept: auth, projects, devices, sources (audio + context documents), source_segments
-- (the transcript, or a context document's passages) and the job queue. Everything derived is replaced by:
--
--   source -> source_segments (transcript)
--          -> positions (meaningful claims/viewpoints, each citing the segments it rests on)
--             -> position_tags -> tags (the project's shared vocabulary)
--             -> position_pairs (every judged or neighbouring pair: cosine similarity, kNN rank, Jev's relation)
--
-- Derived data only is dropped: positions are re-extracted from the transcripts already stored (`npm run positions:rebuild`).

-- Old derived layers.
drop table if exists reel_clips, reels, highlight_permissions, highlights, insight_evidence, insights,
  theme_judgements, theme_renames, theme_merges, statement_themes, statement_evidence, statements, themes,
  project_reports, prompts, app_settings cascade;

-- Only transcription and context jobs remain.
delete from processing_jobs where kind not in ('transcribe_and_ingest','ingest_context');
drop index if exists jobs_one_active_render;
drop index if exists jobs_one_active_reel;
alter table processing_jobs drop column if exists highlight_id;
alter table processing_jobs drop column if exists reel_id;
alter table processing_jobs drop constraint if exists processing_jobs_kind_check;
alter table processing_jobs add constraint processing_jobs_kind_check check(kind in ('transcribe_and_ingest','ingest_context'));

-- Recording is audio only from now on. Old video sources stay readable (their audio was transcribed).
update projects set capture_mode='audio' where capture_mode<>'audio';
alter table projects alter column capture_mode set default 'audio';

-- A position is one claim or viewpoint a speaker (or a context document) holds, in a sentence that stands on its own.
create table positions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  source_id uuid not null references sources(id) on delete cascade,
  text text not null,
  quote text,                       -- the speaker's own words the position paraphrases
  embedding vector(1024),
  substance real,                   -- Jev's P(this takes a specific, arguable stance); null if not scored
  model_version text,
  created_at timestamptz not null default now()
);
create index positions_project_idx on positions(project_id);
create index positions_source_idx on positions(source_id);
create index positions_embedding_idx on positions using hnsw(embedding vector_cosine_ops);

create table position_evidence (
  position_id uuid not null references positions(id) on delete cascade,
  segment_id uuid not null references source_segments(id) on delete cascade,
  primary key(position_id,segment_id)
);

create table tags (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,              -- normalised: lower case, trimmed, single spaces
  created_at timestamptz not null default now(),
  unique(project_id,name)
);
create table position_tags (
  position_id uuid not null references positions(id) on delete cascade,
  tag_id uuid not null references tags(id) on delete cascade,
  primary key(position_id,tag_id)
);
create index position_tags_tag_idx on position_tags(tag_id);

-- One row per unordered pair (a_id < b_id). A row exists when the pair are near neighbours or were sent to Jev.
--   similarity      cosine similarity of the two embeddings
--   neighbour_rank  1 = closest; the better rank of the two directions; null if neither is in the other's top k
--   relation        decided in code from Jev's probabilities (worker/src/relate.ts, eval/RUBRIC.md); null = not judged yet
--   probs           Jev's four probabilities, kept so thresholds can change without new calls
create table position_pairs (
  project_id uuid not null references projects(id) on delete cascade,
  a_id uuid not null references positions(id) on delete cascade,
  b_id uuid not null references positions(id) on delete cascade,
  similarity real not null,
  neighbour_rank integer,
  relation text check(relation in ('equivalent','agrees','contradicts','unrelated','insufficient_context')),
  probability real,
  probs jsonb,
  judged_by text,
  judged_at timestamptz,
  primary key(a_id,b_id),
  check(a_id<b_id)
);
create index position_pairs_project_idx on position_pairs(project_id,relation);
create index position_pairs_b_idx on position_pairs(b_id);

alter table positions enable row level security;
alter table position_evidence enable row level security;
alter table tags enable row level security;
alter table position_tags enable row level security;
alter table position_pairs enable row level security;
