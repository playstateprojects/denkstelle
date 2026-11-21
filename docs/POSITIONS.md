# Positions pipeline (branch `simplified`)

Only two kinds of input remain: **audio recordings** (browser or telephone device) and **context documents** (PDF or text).
Video capture, highlights, reels, themes, insights, project reports and the admin prompt editor are gone.

```text
audio ──> FFmpeg ──> Whisper ──> source_segments (the transcript, kept and reused)
                                       │
context PDF/text ──> passages ─────────┤
                                       ▼
                       positions (LLM, cites segments)     worker/src/positions.ts
                         │  Jev: "specific, arguable stance?" drops clear no's
                         │  1–3 tags each, from the project's shared vocabulary
                         ▼
                       position_pairs                       worker/src/relate.ts
                         • candidates = 8 nearest neighbours per position
                           ∪ every pair sharing a tag (tags over 30 positions: 5 sampled partners each)
                         • Jev judges each candidate pair (question set jev-5, eval/RUBRIC.md)
                         • the 3 nearest are also kept as "neighbour" edges
                         ▼
                       /dashboard/projects/:id/nodes  (3D graph)
```

## Tables (db/017_positions.sql)

| table | what |
| --- | --- |
| `positions` | one claim or viewpoint, with `quote` (the speaker's words), `embedding`, `substance` (Jev's P(arguable stance)) |
| `position_evidence` | position → transcript segments it rests on |
| `tags`, `position_tags` | normalised lower-case tags, shared per project |
| `position_pairs` | one row per unordered pair: `similarity`, `neighbour_rank` (1–3 or null), `shared_tags` (db/018), `relation` + `probability` + raw `probs` from Jev |

Jev's four probabilities are stored, so thresholds in `decide` can be changed and re-applied without new calls.
Changing the question or thresholds means bumping `RELATE_VERSION`; pairs judged by an older version are re-judged on the next run.

## Commands

```bash
npm run positions:rebuild -- <projectId>   # re-extract every ready source from its stored transcript, then relate
npm run positions:rebuild -- <projectId> --queue-only   # only queue the jobs (the deployed processor runs them)
npm run positions:relate -- <projectId>    # recompute neighbours and judge unjudged pairs (retries failed Jev calls)
```

`ANALYSIS_MODEL` (optional, default `deepseek-flash`) picks the extraction model from `worker/src/models.ts`.

## Reading the graph

- **contradicts** edges are the fault lines: different people taking opposite sides on the same thing.
- **equivalent / agrees** clusters are shared ground. Count *sources* in a cluster, not positions.
- Positions with **no relation to another source** are candidates for "only one person noticed this". Nearest-neighbour edges show what they are close to without a judged relation.
- Pairs from the same source (one speaker, or one context document) are never judged or drawn: every edge connects two different sources.
- Every relation is a calibrated estimate, not a fact. A pair is only judged if it is near in embedding space or shares a tag.
