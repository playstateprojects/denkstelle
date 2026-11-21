/** Edges between positions. Two kinds, both stored in position_pairs (one row per unordered pair):
 *
 *   neighbour  each position's NEIGHBOURS nearest positions by embedding (cosine). Cheap, always there, says "close in meaning".
 *   relation   Jev's judgement of how the two claims relate (equivalent / agrees / contradicts / unrelated / insufficient_context).
 *
 * Only pairs from DIFFERENT sources are considered (a speaker agreeing with themselves is not what the graph is for).
 * Judging every pair is quadratic, so Jev only sees candidates, from two sources that catch different things:
 *   - embedding: each position's CANDIDATES nearest positions. Opposing claims about the same thing usually sit close.
 *   - tags: every pair of positions that share a tag, regardless of distance. This catches the same subject in different
 *     words, or a short claim next to a long one. A tag with more than TAG_ALL_PAIRS positions is sampled instead: each
 *     position is paired with TAG_SAMPLE others from the tag, chosen by a stable hash so reruns pick the same ones.
 *     (When tags grow, this is the place to switch strategy, e.g. sample within the tag and confirm via neighbours.)
 *
 * Jev answers one Choice with a probability per option; `decide` (code) turns that into a label. Rubric: eval/RUBRIC.md.
 * Question wording and thresholds live here. Bump RELATE_VERSION when either changes: pairs judged by an older version are re-judged.
 */
import type {Sql} from 'postgres';
import {askChoice,type Choice} from './jev.ts';

export const RELATE_VERSION='jev-5';
export const NEIGHBOURS=3;
export const CANDIDATES=8;
/** Up to this many positions in a tag: every pair in it is judged. Above it: TAG_SAMPLE partners per position. */
export const TAG_ALL_PAIRS=30;
export const TAG_SAMPLE=5;
const CONCURRENCY=6;
const CONTEXT_CHARS=600;

export const LABELS=['equivalent','agrees','contradicts','unrelated','insufficient_context'] as const;
export type Label=(typeof LABELS)[number];
/** Labels worth drawing as an edge. */
export const EDGE_LABELS=['equivalent','agrees','contradicts'] as const satisfies readonly Label[];

export const OPTIONS=['equivalent','agree','contradict','unrelated'] as const;
export type Option=(typeof OPTIONS)[number];
export type Probs=Record<Option,number>;
export const RELATION_QUESTION:Choice={type:'choice',instructions:'How does the claim in `statement_a` relate to the claim in `statement_b`?',
 criteria:{
  equivalent:'They make the same point and differ only in wording, language, intensity or small details.',
  agree:'They are on the same side of one issue but make different points, for example one gives an example or a reason for the other.',
  contradict:'They take opposing positions on the same thing: one says it is a problem or should change and the other says it is fine or should stay, or they ask for incompatible changes.',
  unrelated:'Neither agrees with nor opposes the other: they are about different things, or about the same subject without taking the same or opposite side.',
 }};
const LABEL:Record<Option,Label>={equivalent:'equivalent',agree:'agrees',contradict:'contradicts',unrelated:'unrelated'};

/** minTop: below this the top option is not trusted. tie: agreeing side and contradict this close (both at least tieFloor) is a toss-up. */
export const THRESHOLDS={minTop:.5,tie:.2,tieFloor:.25};
export type Decision={label:Label;p:number;why:string};

/** Code owns the decision (eval/RUBRIC.md, "How the code decides"). `insufficient_context` is never an option for Jev. */
export function decide(p:Probs,t=THRESHOLDS):Decision{
 const top=OPTIONS.reduce((a,b)=>p[b]>p[a]?b:a),agreeSide=p.equivalent+p.agree;
 if(agreeSide>=t.tieFloor&&p.contradict>=t.tieFloor&&Math.abs(agreeSide-p.contradict)<=t.tie)return{label:'insufficient_context',p:p[top],why:'agreement and contradiction about equally likely'};
 if(p[top]>=t.minTop)return{label:LABEL[top],p:p[top],why:`top option ${top}`};
 // equivalent and agree share the agreeing side: together they can carry a decision neither carries alone.
 if(agreeSide>=t.minTop)return{label:'agrees',p:agreeSide,why:'equivalent and agree together'};
 return{label:'insufficient_context',p:p[top],why:'no option is likely enough'};
}

export type PairSide={text:string;said:string};
export function relationState(a:PairSide,b:PairSide):Record<string,string>{
 const state:Record<string,string>={statement_a:a.text,statement_b:b.text};
 if(a.said)state.what_speaker_a_said=a.said.slice(0,CONTEXT_CHARS);
 if(b.said)state.what_speaker_b_said=b.said.slice(0,CONTEXT_CHARS);
 return state;
}

/** From each position's ranked neighbours to unordered pairs, keeping the better rank of the two directions. Pure. */
export function toPairs(rows:{a:string;b:string;rank:number;sim:number}[]):Map<string,{a:string;b:string;rank:number;sim:number}>{
 const out=new Map<string,{a:string;b:string;rank:number;sim:number}>();
 for(const r of rows){
  const [a,b]=r.a<r.b?[r.a,r.b]:[r.b,r.a],k=`${a}|${b}`,cur=out.get(k);
  if(!cur||r.rank<cur.rank)out.set(k,{a,b,rank:r.rank,sim:r.sim});
 }
 return out;
}

export type Candidate={a:string;b:string;sim:number;rank:number|null;shared:number};
/** Neighbour pairs plus tag pairs, one entry per unordered pair. `rank` is null for a pair found only through a tag. Pure. */
export function mergeCandidates(neighbours:Iterable<{a:string;b:string;rank:number;sim:number}>,tagPairs:{a:string;b:string;sim:number;shared:number}[]):Candidate[]{
 const out=new Map<string,Candidate>();
 for(const n of neighbours)out.set(`${n.a}|${n.b}`,{a:n.a,b:n.b,sim:n.sim,rank:n.rank,shared:0});
 for(const t of tagPairs){
  const [a,b]=t.a<t.b?[t.a,t.b]:[t.b,t.a],k=`${a}|${b}`,cur=out.get(k);
  if(cur)cur.shared=Math.max(cur.shared,t.shared);else out.set(k,{a,b,sim:t.sim,rank:null,shared:t.shared});
 }
 return [...out.values()];
}

async function pool<T>(items:T[],n:number,fn:(t:T)=>Promise<void>){
 let i=0;await Promise.all(Array.from({length:Math.min(n,items.length)},async()=>{while(i<items.length)await fn(items[i++])}));
}

export type RelateResult={pairs:number;judged:number;failed:{a:string;b:string;error:string}[]};

/** Recomputes neighbours for the whole project, then asks Jev about every candidate pair not yet judged by RELATE_VERSION.
 * Idempotent and resumable: a pair whose call failed stays unjudged and is retried on the next run. */
export async function relateProject(sql:Sql,env:{TYPESAFE_API_KEY?:string},projectId:string):Promise<RelateResult>{
 // Pairs from the same source (one speaker, or one context document) are never candidates: the graph is about how
 // different people relate. Rows left over from before this rule are removed.
 await sql`delete from position_pairs x using positions pa,positions pb
  where x.project_id=${projectId} and pa.id=x.a_id and pb.id=x.b_id and pa.source_id=pb.source_id`;
 // 1. Each position's CANDIDATES nearest positions from OTHER sources (HNSW index on positions.embedding).
 const ranked=await sql<{a:string;b:string;rank:number;sim:number}[]>`
  select p.id as a,n.id as b,(row_number() over (partition by p.id order by n.dist))::int as rank,(1-n.dist)::float8 as sim
  from positions p cross join lateral (
   select q.id,p.embedding<=>q.embedding as dist
   from positions q where q.project_id=p.project_id and q.source_id<>p.source_id and q.embedding is not null
   order by p.embedding<=>q.embedding limit ${CANDIDATES}) n
  where p.project_id=${projectId} and p.embedding is not null`;
 // 2. Pairs that share a tag. Small tags: every pair. Large tags: TAG_SAMPLE partners per position, by a stable hash.
 const tagPairs=await sql<{a:string;b:string;sim:number;shared:number}[]>`
  with members as (
   select x.tag_id,x.position_id,p.source_id,count(*) over (partition by x.tag_id) as n
   from position_tags x join positions p on p.id=x.position_id
   where p.project_id=${projectId} and p.embedding is not null),
  raw as (
   select m1.position_id as a,m2.position_id as b,m1.tag_id from members m1
   join members m2 on m2.tag_id=m1.tag_id and m1.position_id<m2.position_id and m2.source_id<>m1.source_id
   where m1.n<=${TAG_ALL_PAIRS}
   union all
   select least(m1.position_id,s.position_id),greatest(m1.position_id,s.position_id),m1.tag_id from members m1
   cross join lateral (select m2.position_id from members m2 where m2.tag_id=m1.tag_id and m2.source_id<>m1.source_id
    order by md5(m1.position_id::text||m2.position_id::text) limit ${TAG_SAMPLE}) s
   where m1.n>${TAG_ALL_PAIRS})
  select r.a,r.b,count(distinct r.tag_id)::int as shared,(1-(pa.embedding<=>pb.embedding))::float8 as sim
  from raw r join positions pa on pa.id=r.a join positions pb on pb.id=r.b group by r.a,r.b,pa.embedding,pb.embedding`;
 const pairs=mergeCandidates(toPairs(ranked).values(),tagPairs);
 // 3. Upsert them; neighbour_rank only for the closest NEIGHBOURS. Pairs that dropped out keep their judgement but lose their
 // rank and tag count (a tag can disappear when a source is reprocessed).
 await sql.begin(async tx=>{
  await tx`update position_pairs set neighbour_rank=null,shared_tags=0 where project_id=${projectId} and (neighbour_rank is not null or shared_tags>0)`;
  for(let i=0;i<pairs.length;i+=500){
   const rows=pairs.slice(i,i+500).map(p=>({project_id:projectId,a_id:p.a,b_id:p.b,similarity:p.sim,
    neighbour_rank:p.rank!==null&&p.rank<=NEIGHBOURS?p.rank:null,shared_tags:p.shared}));
   await tx`insert into position_pairs ${tx(rows,'project_id','a_id','b_id','similarity','neighbour_rank','shared_tags')}
    on conflict(a_id,b_id) do update set similarity=excluded.similarity,neighbour_rank=excluded.neighbour_rank,shared_tags=excluded.shared_tags`;
  }
 });
 // 4. Judge what has not been judged by this version. The speakers' own words help Jev see what a claim refers to.
 const todo=await sql<{a:string;b:string;a_text:string;b_text:string;a_said:string;b_said:string}[]>`
  select x.a_id as a,x.b_id as b,pa.text as a_text,pb.text as b_text,
   coalesce(pa.quote,(select string_agg(g.text,' ' order by g.sequence) from position_evidence e join source_segments g on g.id=e.segment_id where e.position_id=pa.id),'') as a_said,
   coalesce(pb.quote,(select string_agg(g.text,' ' order by g.sequence) from position_evidence e join source_segments g on g.id=e.segment_id where e.position_id=pb.id),'') as b_said
  from position_pairs x join positions pa on pa.id=x.a_id join positions pb on pb.id=x.b_id
  where x.project_id=${projectId} and x.judged_by is distinct from ${RELATE_VERSION}`;
 const out:RelateResult={pairs:pairs.length,judged:0,failed:[]};
 // Every stored pair was a candidate when it was stored, so all unjudged rows are worth judging.
 await pool(todo,CONCURRENCY,async t=>{
  try{
   const {probs}=await askChoice<Option>(env,relationState({text:t.a_text,said:t.a_said},{text:t.b_text,said:t.b_said}),RELATION_QUESTION as Choice&{criteria:Record<Option,string>});
   const d=decide(probs);
   await sql`update position_pairs set relation=${d.label},probability=${d.p},probs=${sql.json(probs)},judged_by=${RELATE_VERSION},judged_at=now()
    where a_id=${t.a} and b_id=${t.b}`;
   out.judged++;
  }catch(e){out.failed.push({a:t.a,b:t.b,error:e instanceof Error?e.message:String(e)})}
 });
 return out;
}
