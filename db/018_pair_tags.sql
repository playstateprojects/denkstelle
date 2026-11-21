-- 018: Jev also judges positions that share a tag, not only nearest neighbours (worker/src/relate.ts).
-- shared_tags = how many tags the two positions share (0 = the pair is a candidate only because they are near neighbours).
alter table position_pairs add column if not exists shared_tags integer not null default 0;
