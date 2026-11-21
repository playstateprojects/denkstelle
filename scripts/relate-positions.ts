/** Recompute nearest neighbours and ask Jev about every candidate pair not yet judged by the current RELATE_VERSION.
 *   npm run positions:relate -- <projectId>
 * Safe to re-run: pairs already judged are skipped, failed calls are retried.
 */
import {database} from '../worker/src/utils.ts';
import {relateProject} from '../worker/src/relate.ts';

const projectId=process.argv[2];
if(!projectId||!/^[a-f0-9-]{36}$/i.test(projectId)){console.error('Usage: npm run positions:relate -- <projectId>');process.exit(1)}
const sql=database();
try{
  const r=await relateProject(sql,process.env,projectId);
  console.log(`${r.pairs} candidate pairs, ${r.judged} judged now, ${r.failed.length} failed`);
  for(const f of r.failed.slice(0,5))console.error(`  ${f.a} / ${f.b}: ${f.error}`);
  const counts=await sql<{relation:string|null;n:number}[]>`select relation,count(*)::int as n from position_pairs where project_id=${projectId} group by 1 order by 2 desc`;
  console.table(counts);
  if(r.failed.length)process.exitCode=1;
}finally{await sql.end();}
