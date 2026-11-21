/** TypeSafe's Jev: a System One model that answers typed questions about state with calibrated probabilities.
 * This file only talks to the API. Which questions to ask and what to do with the answers lives in the callers
 * (positions.ts for the substance check, relate.ts for pair relations), so code makes the decisions and Jev supplies judgements.
 * Pure `fetch`, like models.ts. Any API or shape problem throws: a failed call is never an answer, and must not be read as "no".
 */
export const JEV_MODEL='jev-latest';
const ENDPOINT='https://api.typesafe.ai/v1/systemone';
const TIMEOUT_MS=60_000;

/** A yes/no question. The id it is sent under is not shown to the model; `instructions` and `criteria` are. */
export type Noul={type:'noul';instructions:string;criteria?:{true:string;false:string}};
/** One of several options. Option names and their descriptions are sent to the model. */
export type Choice={type:'choice';instructions:string;criteria:Record<string,string>};
type Env={TYPESAFE_API_KEY?:string};

async function call(env:Env,state:Record<string,unknown>,questions:Record<string,Noul|Choice>):Promise<any>{
 if(!env.TYPESAFE_API_KEY)throw new Error('TYPESAFE_API_KEY is not set');
 const res=await fetch(ENDPOINT,{method:'POST',headers:{Authorization:`Bearer ${env.TYPESAFE_API_KEY}`,'Content-Type':'application/json'},
  body:JSON.stringify({model:JEV_MODEL,state,questions}),signal:AbortSignal.timeout(TIMEOUT_MS)});
 const body:any=await res.json().catch(()=>null);
 if(!res.ok)throw new Error(`Jev ${res.status}: ${JSON.stringify(body?.detail??body).slice(0,300)}`);
 return body;
}

/** Asks every Noul over the same state in one request. Returns P(yes) per question id. */
export async function askNouls(env:Env,state:Record<string,unknown>,questions:Record<string,Noul>):Promise<{answers:Record<string,number>;tokens:number}>{
 const body=await call(env,state,questions);
 const answers:Record<string,number>={};
 for(const id of Object.keys(questions)){
  const v=body?.answers?.[id]?.noul;
  if(typeof v!=='number'||!(v>=0&&v<=1))throw new Error(`Jev returned no probability for "${id}"`);
  answers[id]=v;
 }
 return {answers,tokens:body?.usage?.input_tokens??0};
}

/** Asks one Choice. Returns a probability per option (they sum to 1). */
export async function askChoice<O extends string>(env:Env,state:Record<string,unknown>,question:Choice&{criteria:Record<O,string>}):Promise<{probs:Record<O,number>;tokens:number}>{
 const body=await call(env,state,{q:question});
 const got=body?.answers?.q?.probabilities,probs={} as Record<O,number>;
 for(const k of Object.keys(question.criteria) as O[]){
  const v=got?.[k];
  if(typeof v!=='number'||!(v>=0&&v<=1))throw new Error(`Jev returned no probability for option "${k}"`);
  probs[k]=v;
 }
 return {probs,tokens:body?.usage?.input_tokens??0};
}
