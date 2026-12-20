import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {scan} from './usage.mjs'

const before = '2024-01-31T15:59:59Z'
const after = '2024-01-31T16:00:01Z'
const usage = n => ({
  input_tokens: 8*n, cached_input_tokens: 5*n, output_tokens: 2*n, total_tokens: 10*n
})
const event = (payload, timestamp=before) => ({timestamp, type:'event_msg', payload})
const tick = (n, last, at) => event({
  type:'token_count',
  info:{total_token_usage:usage(n), last_token_usage:last == null ? null : usage(last)}
}, at)

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'usage-case-'))
  t.after(() => rm(home, {recursive:true, force:true}))
  const dir = join(home, '.codex', 'sessions', '2024', '01', '31')
  await mkdir(dir, {recursive:true})
  const add = async (id, bot, events, parent, filename=id) => {
    const meta = {
      timestamp:parent ? after : before, type:'session_meta',
      payload:{id, cwd:join(home,'.orca','bots',bot), forked_from_id:parent}
    }
    const lines = [meta,...events].map(x => typeof x==='string' ? x : JSON.stringify(x))
    await writeFile(join(dir, filename+'.jsonl'), lines.join('\n'))
  }
  return {home, add}
}

test('local aliases, copied logs, midnight and turn privacy', async t => {
  const {home,add} = await fixture(t)
  const rows = [
    event({type:'task_started',turn_id:'synthetic-turn'}),
    tick(2,2), tick(2,2,after), tick(5,3,after)
  ]
  await add('synthetic-a','bot',rows)
  await add('synthetic-a','bot',rows,undefined,'copy')
  await add('synthetic-b','bot-83',[tick(1,1)])
  await add('outside','unrelated',[tick(900,900)])
  const d = await scan(home)
  assert.deepEqual(d.members,['成员 01','成员 02'])
  assert.equal(d.stats.outside,1)
  assert.equal(d.stats.duplicates,4)
  assert.deepEqual(d.data.find(s=>s.who==='成员 01').rows.map(r=>[r.day,r.n,r.v]),[
    ['2024-01-31',1,[6,10,4]],['2024-02-01',1,[9,15,6]]
  ])
  assert.doesNotMatch(JSON.stringify(d), /synthetic|bot-83|jsonl|\.codex/)
})

test('fork skips copied balance and charges only proven new usage', async t => {
  const {home,add} = await fixture(t)
  await add('base','bot',[tick(10,10)])
  await add('copy','bot',[tick(10,10),tick(12,2,after)],'base')
  await add('new','bot',[tick(13,3,after)],'base')
  await add('reset','bot',[tick(4,4,after)],'base')
  await add('gap','bot',[tick(15,null,after),tick(17,2,after)],'base')
  const d = await scan(home)
  assert.equal(d.stats.forks,4)
  assert.equal(d.stats.missing,1)
  assert.equal(d.data.flatMap(s=>s.rows).reduce((n,r)=>n+r.v[2],0),42)
})

test('invalid counters, rollback, empty and ambiguous ownership',async t=>{
  const {home,add} = await fixture(t)
  await add('conflict','bot',[tick(5,5),tick(2,2),tick(6,1),event({type:'token_count',info:null})])
  await add('conflict','bot-3',[tick(5,5)],undefined,'other')
  await add('empty','bot-4',[])
  const d = await scan(home)
  assert.equal(d.stats.errors,1)
  assert.equal(d.stats.missing,1)
  assert.equal(d.stats.covered,1)
  assert.equal(d.data.find(s=>s.who==='未知').rows[0].v[2],12)
})
