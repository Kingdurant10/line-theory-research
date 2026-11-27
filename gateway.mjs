import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';

const token = process.env.API_ANYTHING_TOKEN?.trim();
if (!token || token.length < 32) throw new Error('Set API_ANYTHING_TOKEN to a random secret of at least 32 characters');
const port = Number(process.env.PORT || 8787);
const inner = 8788;
if (!Number.isInteger(port) || port < 1 || port > 65535 || port === inner) throw new Error('Invalid gateway port');
const hash = s => createHash('sha256').update(s).digest();
const child = spawn(process.execPath, ['dist/cli.js','serve','--host','127.0.0.1','--port',String(inner),'--no-learn','--sites','espn','--max-concurrent','2'], {stdio:'inherit'});
let ready = false;
let active = 0;
const leagues = new Set(['nba','nfl','mlb']);
const operations = {
 scoreboard: a => Object.keys(a).length === 2 && leagues.has(a.league) && typeof a.date === 'string' && /^\d{8}$/.test(a.date),
 getGame: a => Object.keys(a).length === 2 && leagues.has(a.league) && typeof a.gameId === 'string' && /^\d{1,15}$/.test(a.gameId),
 standings: a => Object.keys(a).length === 1 && leagues.has(a.league),
 teamRoster: a => Object.keys(a).length === 2 && a.league === 'nba' && typeof a.team === 'string' && /^[a-z]{2,4}$/.test(a.team),
};
function send(res,status,data) {
 if (res.destroyed) return;
 res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'});
 res.end(JSON.stringify(data));
}

const leagueSchema={type:'string',enum:['nba','nfl','mlb']};
const schema=(properties)=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const diagnosticTools = new Set(['health', 'operations']);
const mcpTools=[
 {name:'health',description:'Check the research gateway readiness.',inputSchema:schema({})},
 {name:'operations',description:'List available ESPN research operations.',inputSchema:schema({})},
 {name:'scoreboard',description:'ESPN games and scores for a league and Eastern date YYYYMMDD.',inputSchema:schema({league:leagueSchema,date:{type:'string',pattern:'^[0-9]{8}$'}})},
 {name:'getGame',description:'ESPN game details for a numeric game ID obtained from scoreboard.',inputSchema:schema({league:leagueSchema,gameId:{type:'string',pattern:'^[0-9]{1,15}$'}})},
 {name:'standings',description:'Current ESPN league standings.',inputSchema:schema({league:leagueSchema})},
 {name:'teamRoster',description:'Current NBA team roster by ESPN team abbreviation.',inputSchema:schema({league:{type:'string',enum:['nba']},team:{type:'string',pattern:'^[a-z]{2,4}$'}})}
].map(t=>({...t,annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true}}));
async function mcp(req,res){
 if(req.method!=='POST'){res.writeHead(405,{allow:'POST'});return res.end();}
 let size=0;const chunks=[];
 for await(const chunk of req){size+=chunk.length;if(size>8192)return send(res,413,{error:'Body too large'});chunks.push(chunk);}
 let msg;
 try{msg=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return send(res,400,{jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});}
 const err=(code,message)=>send(res,200,{jsonrpc:'2.0',id:msg?.id??null,error:{code,message}});
 if(!msg||Array.isArray(msg)||msg.jsonrpc!=='2.0'||typeof msg.method!=='string')return err(-32600,'Invalid request');
 if(!Object.hasOwn(msg,'id')){res.writeHead(202);return res.end();}
 if(msg.id!==null&&typeof msg.id!=='string'&&typeof msg.id!=='number')return err(-32600,'Invalid id');
 const result=data=>send(res,200,{jsonrpc:'2.0',id:msg.id,result:data});
 const supported=['2025-03-26','2025-06-18','2025-11-25'];
 if(msg.method==='initialize')return result({protocolVersion:supported.includes(msg.params?.protocolVersion)?msg.params.protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'line-theory-research',version:'0.1.0'}});
 if(msg.method==='ping')return result({});
 if(msg.method==='tools/list')return result({tools:mcpTools});
 if(msg.method!=='tools/call')return err(-32601,'Method not found');
 const op=msg.params?.name;
 const diagnostic=diagnosticTools.has(op);
 if(typeof op!=='string'||(!diagnostic&&!Object.hasOwn(operations,op)))return err(-32602,'Unknown tool');
 const args=msg.params?.arguments??{};
 if(!args || typeof args!=='object' || Array.isArray(args) || (diagnostic ? Object.keys(args).length!==0 : !operations[op](args)))return err(-32602,'Invalid tool arguments');
 try{
   const route=diagnostic ? '/'+op : '/research/'+op;
   const response=await fetch('http://127.0.0.1:'+port+route,{
     method:diagnostic?'GET':'POST',
     headers:{authorization:'Bearer '+token,'content-type':'application/json'},
     body:diagnostic?undefined:JSON.stringify(args),
     signal:AbortSignal.timeout(35000),redirect:'error'
   });
   const data=await response.json();
   return result({isError:!response.ok||data?.data?.ok===false,content:[{type:'text',text:JSON.stringify(data)}]});
 }catch{return result({isError:true,content:[{type:'text',text:'Gateway request failed'}]});}
}

const server = http.createServer(async (req,res) => {
 const path = req.url;
 if (req.method === 'GET' && path === '/health') return send(res,ready?200:503,{ok:ready});
 if (!timingSafeEqual(hash(req.headers.authorization || ''),hash('Bearer '+token))) {
   res.setHeader('www-authenticate','Bearer'); return send(res,401,{error:'Unauthorized'});
 }
 if (req.headers.origin) return send(res,403,{error:'Browser origins not permitted'});
 if (!ready) return send(res,503,{error:'Starting'});
 if (path === '/mcp') {try{return await mcp(req,res);}catch{return send(res,500,{error:'MCP request failed'});}}
 if (req.method === 'GET' && path === '/operations') return send(res,200,{site:'espn',operations:Object.keys(operations)});
 const match = /^\/research\/(scoreboard|getGame|standings|teamRoster)$/.exec(path || '');
 if (req.method !== 'POST' || !match) return send(res,404,{error:'Not allowed'});
 if (active >= 2) return send(res,429,{error:'Busy'});
 active++;
 try {
   let size=0; const chunks=[];
   for await (const chunk of req) {
     size += chunk.length;
     if (size > 8192) { send(res,413,{error:'Body too large'}); return; }
     chunks.push(chunk);
   }
   let args;
   try { args=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res,400,{error:'Invalid JSON'}); }
   if (!args || typeof args !== 'object' || Array.isArray(args) || !operations[match[1]](args)) return send(res,400,{error:'Invalid operation arguments'});
   const upstream=await fetch('http://127.0.0.1:'+inner+'/v1/call/espn/'+match[1],{
      method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({args,maxTier:1}),signal:AbortSignal.timeout(30000),redirect:'error'
   });
   const data=await upstream.json();
   return send(res,upstream.status,{source:'ESPN via API Anything',retrieved_at:new Date().toISOString(),data});
 } catch { return send(res,502,{error:'Research request failed'}); }
 finally { active--; }
});
server.requestTimeout=15000;
server.headersTimeout=10000;
server.listen(port,'0.0.0.0',()=>console.log('Research gateway listening on port '+port));
const poll=setInterval(async()=>{
 try {const r=await fetch('http://127.0.0.1:'+inner+'/v1/health',{signal:AbortSignal.timeout(2000)});ready=r.ok;} catch {ready=false;}
},2000);
child.on('error',()=>process.exit(1));
child.on('exit',()=>process.exit(1));
for(const sig of ['SIGTERM','SIGINT']) process.on(sig,()=>{clearInterval(poll);server.close();child.kill('SIGTERM');setTimeout(()=>process.exit(0),3000).unref();});
