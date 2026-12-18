import type {PageServerLoad} from './$types';
import {requireAdmin,requireProjectAccess} from '$lib/server/access';
import {connect} from '$lib/server/db';

/** The position graph: every position is a node; edges are Jev-judged relations and nearest neighbours (worker/src/relate.ts). */
export const load:PageServerLoad=async({params,locals,url,platform})=>{
  const u=requireAdmin(locals,url,platform);const sql=connect(platform);
  try{
    const project=await requireProjectAccess(sql,params.id,u.id);
    const [positions,pairs]=await Promise.all([
      sql<{id:string;text:string;quote:string|null;source_id:string;source:string;speaker:string|null;from_text:boolean;tags:string[];start_ms:number|null;page:number|null}[]>`
        select p.id,p.text,p.quote,p.source_id,s.title as source,s.contributor_label as speaker,s.role='context' as from_text,
          coalesce((select json_agg(t.name order by t.name) from position_tags x join tags t on t.id=x.tag_id where x.position_id=p.id),'[]'::json) as tags,
          (select min(g.start_ms) from position_evidence e join source_segments g on g.id=e.segment_id where e.position_id=p.id) as start_ms,
          (select min(g.page_number) from position_evidence e join source_segments g on g.id=e.segment_id where e.position_id=p.id) as page
        from positions p join sources s on s.id=p.source_id
        where p.project_id=${params.id} order by s.created_at,p.created_at`,
      // Drawn edges only: a relation worth showing, or a nearest neighbour. 'unrelated' and abstentions stay in the table.
      sql<{a:string;b:string;relation:string|null;p:number|null;sim:number;rank:number|null}[]>`
        select a_id as a,b_id as b,relation,probability as p,similarity as sim,neighbour_rank as rank from position_pairs
        where project_id=${params.id} and (neighbour_rank is not null or relation in ('equivalent','agrees','contradicts'))`
    ]);
    return {project,positions,pairs};
  }finally{await sql.end({timeout:1});}
};
