import {createReadStream} from 'node:fs'
import {readdir} from 'node:fs/promises'
import {createInterface} from 'node:readline'
import {homedir} from 'node:os'
import {join,sep} from 'node:path'

const bj = ms => new Date(ms+28800000).toISOString().slice(0,19).replace('T',' ')
const parse = line => {try {return JSON.parse(line)} catch {return null}}

async function* lines(file){
  const stream=createReadStream(file,{encoding:'utf8'})
  const reader=createInterface({input:stream,crlfDelay:Infinity})
  try{for await(const line of reader) yield line}
  finally{reader.close();stream.destroy()}
}
async function* files(dir,stats,depth=0){
  let entries
  try{entries=await readdir(dir,{withFileTypes:true})}
  catch{if(!depth)throw Error('无法读取本机 sessions 目录');stats.errors++;return}
  for(const e of entries){
    if(e.isDirectory()&&depth<3&&/^\d{2,4}$/.test(e.name)) yield* files(join(dir,e.name),stats,depth+1)
    if(e.isFile()&&e.name.endsWith('.jsonl')) yield join(dir,e.name)
  }
}
function vector(v){
  if(!v)return null
  const {input_tokens:i,cached_input_tokens:c,output_tokens:o,total_tokens:n}=v
  if(![i,c,o,n].every(x=>Number.isSafeInteger(x)&&x>=0)||c>i||i+o!==n)return null
  return [i-c,c,o]
}
const sum=a=>a[0]+a[1]+a[2]
const key=a=>a.join(',')
async function readFile(file,home,stats){
  let session,turn='',context=false
  for await(const line of lines(file)){
    if(!session){
      if(!/"type"\s*:\s*"session_meta"/.test(line.slice(0,150))){stats.errors++;return}
      const e=parse(line),p=e?.payload
      if(e?.type!=='session_meta'||!p?.id||typeof p.cwd!=='string'){stats.errors++;return}
      const root=join(home,'.orca','bots')+sep
      const dir=p.cwd.startsWith(root)?p.cwd.slice(root.length):''
      if(!/^bot(?:-\d+)?$/.test(dir)){stats.outside++;return}
      session={id:p.id,parent:p.forked_from_id,who:dir,start:Date.parse(p.timestamp||e.timestamp),events:[]}
      stats.files++
      continue
    }
    // Drop response items and message bodies before JSON decoding.
    const prefix=line.slice(0,200)
    if(!/"type"\s*:\s*"event_msg"/.test(prefix)||!/"payload"\s*:\s*\{\s*"type"\s*:\s*"(task_started|task_complete|token_count)"/.test(prefix))continue
    if(/"payload"\s*:\s*\{\s*"type"\s*:\s*"task_complete"/.test(prefix)){turn='';context=false;continue}
    const e=parse(line),p=e?.payload
    if(!p){stats.errors++;continue}
    if(p.type==='task_started'){turn=p.turn_id||e.timestamp;context=true;continue}
    if(p.type!=='token_count')continue
    const total=vector(p.info?.total_token_usage),at=Date.parse(e.timestamp)
    if(!total||!Number.isFinite(at)||at<Date.UTC(2022,0,1)||at>Date.now()+60000){stats.missing++;continue}
    session.events.push({total,last:vector(p.info?.last_token_usage),at,turn:context?turn:''})
  }
  if(!session)stats.errors++
  return session
}

export async function scan(home=homedir()){
  const asOf=Date.now(), root=join(home,'.codex'), sessions=new Map()
  const stats={files:0,outside:0,errors:0,duplicates:0,missing:0,forks:0,inherited:0,partial:0,covered:0}
  for await(const path of files(join(root,'sessions'),stats)){
    try{
      const s=await readFile(path,home,stats)
      if(!s)continue
      const old=sessions.get(s.id)
      if(!old)sessions.set(s.id,s)
      else{
        if(old.who!==s.who)old.who='未知'
        old.events=old.events.concat(s.events)
        old.events.sort((a,b)=>a.at-b.at)
      }
    }catch{stats.errors++}
  }
  // Only display local aliases. Never return a source folder or a session identifier.
  const dirs=[...new Set([...sessions.values()].map(s=>s.who))].filter(d=>d!=='未知')
  dirs.sort((a,b)=>a.localeCompare(b,'en',{numeric:true}))
  const members=dirs.map((_,i)=>'成员 '+String(i+1).padStart(2,'0'))
  const aliases=new Map(dirs.map((d,i)=>[d,members[i]]))
  const data=[],labels=new Map()
  for(const s of [...sessions.values()].sort((a,b)=>a.start-b.start)){
    if(s.parent)stats.forks++
    const who=aliases.get(s.who)||'未知'
    const parent=sessions.get(s.parent)
    const prior=new Set(parent?.events.filter(e=>e.at<=s.start).map(e=>key(e.total)))
    const turns=new Map(),rows=new Map(),balances=new Set()
    let prev=[0,0,0],fresh=true,seen=false
    for(const {total,last,at,turn} of s.events){
      if(at>asOf)continue
      const balance=key(total)
      if(balances.has(balance)){stats.duplicates++;continue}
      balances.add(balance)
      if(s.parent&&fresh&&(at<s.start||prior.has(balance))){
        prev=total;stats.inherited++;continue
      }
      if(key(total)===key(prev)){stats.duplicates++;continue}
      let delta=total.map((x,i)=>x-prev[i])
      // Some forks start at zero, others copy parent counters. Charge only a proven first step.
      if(s.parent&&fresh){
        if(!last||last.some((x,i)=>x>total[i])){stats.missing++;prev=total;fresh=false;continue}
        if(key(delta)!==key(last))stats.inherited++
        delta=last
      }else if(delta.some(x=>x<0)){stats.errors++;continue}
      // With no preceding record, a larger cumulative balance can predate the visible log.
      if(!s.parent&&fresh&&last&&sum(last)<sum(total)&&last.every((x,i)=>x<=total[i])){
        stats.partial++
        delta=last
      }else if(!last||key(delta)!==key(last))stats.partial++
      prev=total;fresh=false
      if(!sum(delta))continue
      seen=true
      if(turn&&!turns.has(turn))turns.set(turn,turns.size+1)
      const n=turns.get(turn)||0,time=bj(at),day=time.slice(0,10),k=day+'|'+n
      const row=rows.get(k)||{day,n,from:time.slice(11),to:'',v:[0,0,0]}
      row.to=time.slice(11)
      delta.forEach((x,i)=>row.v[i]+=x)
      rows.set(k,row)
    }
    if(seen)stats.covered++
    const start=bj(Number.isFinite(s.start)?s.start:s.events[0]?.at||0)
    const label=who+start, ordinal=(labels.get(label)||0)+1
    labels.set(label,ordinal)
    data.push({who,start,ordinal,fork:!!s.parent,rows:[...rows.values()]})
  }
  return {members,updated:bj(asOf),asOf,stats,data}
}
