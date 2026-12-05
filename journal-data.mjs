import express from 'express';
import {readFile} from 'node:fs/promises';
import {createHash,timingSafeEqual,scryptSync} from 'node:crypto';

export function journalData(app, sql, limit) {
  let ready, backup;
  async function ensure(){
    if(!sql)throw Error('Database unavailable');
    return ready ??= sql`CREATE TABLE IF NOT EXISTS uu_journal_days (
      device uuid NOT NULL, day date NOT NULL, mood smallint, cigarettes smallint NOT NULL,
      star boolean NOT NULL, favourites jsonb NOT NULL, published_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(device,day)
    )`.catch(error=>{ready=undefined;throw error;});
  }
  async function archive(){
    if(!sql)return;
    return backup ??= (async()=>{
      await sql`CREATE TABLE IF NOT EXISTS uu_site_archive (
        path text NOT NULL, digest text NOT NULL, part integer NOT NULL, data bytea NOT NULL,
        saved_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(path,digest,part)
      )`;
      for(const path of ['public/index.html','public/october.mp4','public/september.mp4','public/august.mp4','public/pingyang.mp4','public/pingyang.jpg']){
        const data=await readFile(new URL(path,import.meta.url));
        const digest=createHash('sha256').update(data).digest('hex');
        for(let offset=0;offset<data.length;offset+=524288){
          const part=offset/524288, chunk=data.subarray(offset,offset+524288).toString('base64');
          await sql`INSERT INTO uu_site_archive (path,digest,part,data) VALUES (${path},${digest},${part},decode(${chunk},'base64')) ON CONFLICT DO NOTHING`;
        }
      }
      console.info('Journal archive stored');
    })().catch(error=>{backup=undefined;console.error('Archive unavailable',error.code||'unavailable');});
  }
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  let prizesReady;
  function ensurePrizes(){
    if(!sql) throw Error('Database unavailable');
    return prizesReady ??= (async()=>{
      await sql`CREATE TABLE IF NOT EXISTS uu_mango_tickets(device uuid PRIMARY KEY, used boolean NOT NULL DEFAULT false)`;
      await sql`CREATE TABLE IF NOT EXISTS uu_gacha_rounds(
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, device uuid NOT NULL, day date NOT NULL,
        reward smallint CHECK(reward BETWEEN 0 AND 4), used boolean NOT NULL DEFAULT false,
        posted boolean NOT NULL DEFAULT false, UNIQUE(device,day))`;
      await sql`CREATE TABLE IF NOT EXISTS uu_gacha_tea_months(month text PRIMARY KEY, round_id bigint NOT NULL UNIQUE REFERENCES uu_gacha_rounds(id))`;
      await sql`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid='uu_gacha_rounds'::regclass AND conname='uu_gacha_reward_pool_v2') THEN
        ALTER TABLE uu_gacha_rounds DROP CONSTRAINT IF EXISTS uu_gacha_rounds_reward_check, ADD CONSTRAINT uu_gacha_reward_pool_v2 CHECK(reward BETWEEN 0 AND 11);
      END IF; END $$`;
      await sql`ALTER TABLE uu_gacha_rounds ADD COLUMN IF NOT EXISTS revoked boolean NOT NULL DEFAULT false`;
      await sql`CREATE TABLE IF NOT EXISTS uu_gacha_settings(id int PRIMARY KEY CHECK(id=1), chance int NOT NULL CHECK(chance BETWEEN 0 AND 100))`;
      await sql`INSERT INTO uu_gacha_settings(id,chance) VALUES(1,3) ON CONFLICT DO NOTHING`;
      await sql`ALTER TABLE uu_gacha_settings ADD COLUMN IF NOT EXISTS plays int NOT NULL DEFAULT 1`;
      await sql`DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid='uu_gacha_rounds'::regclass AND conname='uu_gacha_daily_turn') THEN
      ALTER TABLE uu_gacha_rounds ADD COLUMN turn int NOT NULL DEFAULT 1, DROP CONSTRAINT uu_gacha_rounds_device_day_key, ADD CONSTRAINT uu_gacha_daily_turn UNIQUE(device,day,turn);
      END IF; END $$`;
      await sql`CREATE TABLE IF NOT EXISTS uu_fold_cards(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),question text NOT NULL,answer text NOT NULL,created timestamptz DEFAULT now())`;
      await sql`CREATE TABLE IF NOT EXISTS uu_fold_answers(card uuid REFERENCES uu_fold_cards(id),device uuid,reply text NOT NULL,PRIMARY KEY(card,device))`;
      await sql`INSERT INTO uu_gacha_rounds(device,day,reward,used)
        SELECT device, DATE '2000-01-01', 4, used FROM uu_mango_tickets
        ON CONFLICT(device,day,turn) DO UPDATE SET used=true WHERE EXCLUDED.used AND NOT uu_gacha_rounds.used`;
    })().catch(error=>{prizesReady=undefined;throw error});
  }
  const authorized=password=>!(typeof password!=='string'||!timingSafeEqual(scryptSync(password,'02e4da241a6311a32558a1d3cc9bae43',64),Buffer.from('521c322caded1cd3235b2dd7558c08250b88d3faee9c489971931dc07cf1a8fb1771c36965cd555bded2aaa6daa9584f32aa3b2635d137b85944d5ea4a9a3d6d','hex')));
  let contentReady;
  const setupContent=()=>contentReady??=sql`CREATE TABLE IF NOT EXISTS uu_home_content(
    id int PRIMARY KEY CHECK(id=1), mime text, media bytea, version uuid, letter text, edition uuid)`.catch(e=>{contentReady=null;throw e});
  app.get('/api/home-content',async(req,res)=>{
    await setupContent();
    const [row]=await sql`SELECT mime,version,letter,edition FROM uu_home_content WHERE id=1`;
    res.json(row||{});
  });
  app.get('/api/home-file/:version',async(req,res)=>{
    if(!uuid.test(req.params.version))return res.sendStatus(404);
    await setupContent();
    const [row]=await sql`SELECT mime,encode(media,'base64') AS data FROM uu_home_content WHERE version=${req.params.version}`;
    if(!row)return res.sendStatus(404);
    const data=Buffer.from(row.data,'base64');res.type(row.mime);res.set('Accept-Ranges','bytes');
    const range=req.get('Range');
    if(!range)return res.send(data);
    const m=/^bytes=(\d+)-(\d*)$/.exec(range);
    if(!m)return res.status(416).set('Content-Range','bytes */'+data.length).end();
    const start=Number(m[1]),end=m[2]?Math.min(Number(m[2]),data.length-1):data.length-1;
    if(start>end||start>=data.length)return res.status(416).set('Content-Range','bytes */'+data.length).end();
    res.status(206).set('Content-Range','bytes '+start+'-'+end+'/'+data.length).send(data.subarray(start,end+1));
  });
  app.post('/api/home-upload',limit,(req,res,next)=>authorized(req.get('Authorization')?.replace(/^Bearer /,''))?next():res.sendStatus(401),
    express.raw({type:'application/octet-stream',limit:'5mb'}),async(req,res)=>{
      const b=req.body;
      if(!Buffer.isBuffer(b)||b.length<16)return res.sendStatus(400);
      const mime=b.subarray(0,3).equals(Buffer.from([255,216,255]))?'image/jpeg':
        b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))?'image/png':
        b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'?'image/webp':
        b.toString('ascii',4,8)==='ftyp'&&['isom','mp41','mp42','avc1','iso2','M4V '].includes(b.toString('ascii',8,12))?'video/mp4':null;
      if(!mime)return res.sendStatus(415);
      await setupContent();
      await sql`INSERT INTO uu_home_content(id,mime,media,version) VALUES(1,${mime},decode(${b.toString('base64')},'base64'),gen_random_uuid())
        ON CONFLICT(id) DO UPDATE SET mime=excluded.mime,media=excluded.media,version=excluded.version`;
      res.sendStatus(204);
  });
  app.post('/api/prize-admin/:action',limit,async(req,res)=>{
    const {password,id,chance}=req.body||{};
    if(!authorized(password))return res.sendStatus(401);
    await ensurePrizes();
    switch(req.params.action){
      case 'list':break;
      case 'plays':{
        const n=req.body.plays;if(!Number.isInteger(n)||n<0||n>100)return res.sendStatus(400);
        await sql`UPDATE uu_gacha_settings SET plays=${n} WHERE id=1`;break;
      }
      case 'fold':{
        const {question,answer}=req.body;
        if(typeof question!=='string'||typeof answer!=='string'||!question.trim()||!answer.trim()||question.length>160||answer.length>280)return res.sendStatus(400);
        await sql`INSERT INTO uu_fold_cards(question,answer) VALUES(${question.trim()},${answer.trim()})`;break;
      }
      case 'letter':{
        const letter=req.body.letter;
        if(typeof letter!=='string'||letter.length>4000)return res.sendStatus(400);
        await setupContent();
        await sql`INSERT INTO uu_home_content(id,letter,edition) VALUES(1,${letter.trim()},gen_random_uuid())
          ON CONFLICT(id) DO UPDATE SET letter=excluded.letter,edition=excluded.edition`;
        break;
      }
      case 'default-media':
        await setupContent();await sql`UPDATE uu_home_content SET media=NULL,mime=NULL,version=NULL WHERE id=1`;break;
      case 'reset-month':{
        const cleared=await sql`DELETE FROM uu_gacha_tea_months WHERE month=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM') AND round_id::text=${String(req.body.slot??'')} RETURNING month`;
        if(!cleared.length)return res.sendStatus(409);
        break;
      }
      case 'chance':
        if(!Number.isInteger(chance)||chance<0||chance>100)return res.sendStatus(400);
        await sql`UPDATE uu_gacha_settings SET chance=${chance} WHERE id=1`;break;
      case 'redeem':case 'remove':{
        if(!/^\d{1,18}$/.test(id))return res.sendStatus(400);
        const rows=req.params.action==='redeem'
          ?await sql`UPDATE uu_gacha_rounds SET used=true WHERE id=${id} AND reward=4 AND NOT revoked AND NOT used RETURNING id`
          :await sql`WITH removed AS (UPDATE uu_gacha_rounds SET revoked=true WHERE id=${id} AND reward=4 AND NOT revoked RETURNING id,used),
            released AS (DELETE FROM uu_gacha_tea_months WHERE round_id IN(SELECT id FROM removed WHERE NOT used)) SELECT id FROM removed`;
        if(!rows.length)return res.sendStatus(409);break;
      }
      default:return res.sendStatus(404);
    }
    const [settings]=await sql`SELECT chance,plays,(SELECT round_id::text FROM uu_gacha_tea_months WHERE month=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM')) AS slot FROM uu_gacha_settings WHERE id=1`;
    const tickets=await sql`SELECT id::text,to_char(day,'YYYY-MM-DD') AS day,used FROM uu_gacha_rounds WHERE reward=4 AND NOT revoked ORDER BY uu_gacha_rounds.id DESC`;
    res.json({...settings,tickets});
  });
  // Older open tabs can still read and redeem their original ticket.
  app.post('/api/mango-ticket/:action',limit,async(req,res)=>{
    const {device}=req.body||{}, {action}=req.params;
    if(!uuid.test(device)||!['view','claim','use'].includes(action))return res.sendStatus(400);
    await ensurePrizes();
    if(action==='use')return res.sendStatus(403); // redemption requires administrator authentication
    // await sql`UPDATE uu_gacha_rounds SET used=true WHERE device=${device} AND day=DATE '2000-01-01'`;
    const rows=await sql`SELECT used FROM uu_gacha_rounds WHERE NOT revoked AND device=${device} AND day=DATE '2000-01-01'`;
    if(action==='claim'&&!rows.length)return res.sendStatus(409);
    res.json(rows[0]||null);
  });
  app.post('/api/fold/:action',async(req,res)=>{
    const {device,card,reply}=req.body||{};if(!uuid.test(device))return res.sendStatus(400);
    await ensurePrizes();
    if(req.params.action==='answer'){
      if(!uuid.test(card)||typeof reply!=='string'||!reply.trim()||reply.length>280)return res.sendStatus(400);
      await sql`INSERT INTO uu_fold_answers(card,device,reply) SELECT id,${device},${reply.trim()} FROM uu_fold_cards WHERE id=${card} ON CONFLICT DO NOTHING`;
    }else if(req.params.action!=='view')return res.sendStatus(404);
    const [row]=await sql`SELECT c.id,c.question,a.reply,CASE WHEN a.reply IS NOT NULL THEN c.answer END AS answer FROM uu_fold_cards c LEFT JOIN uu_fold_answers a ON a.card=c.id AND a.device=${device} ORDER BY c.created DESC LIMIT 1`;
    res.json(row||null);
  });
  app.get('/api/gacha-wall',async(req,res)=>{
    const before=req.query.before??null;
    if(before!==null&&!/^\d{1,18}$/.test(before))return res.sendStatus(400);
    await ensurePrizes();
    const rows=await sql`SELECT id::text, to_char(day,'YYYY-MM-DD') AS day,reward,used,posted FROM uu_gacha_rounds
      WHERE NOT revoked AND reward IS NOT NULL AND (${before}::bigint IS NULL OR id<${before}::bigint)
      ORDER BY uu_gacha_rounds.id DESC LIMIT 31`;
    const stickers=await sql`SELECT reward, count(*)::int AS total FROM uu_gacha_rounds WHERE NOT revoked AND posted GROUP BY reward ORDER BY reward`;
    res.json({rows:rows.slice(0,30),next:rows.length>30?rows[29].id:null,stickers});
  });
  app.post('/api/gacha/:action',(req,res,next)=>req.params.action==='view'?next():limit(req,res,next),async(req,res)=>{
    const {device,id}=req.body||{}, {action}=req.params;
    if(!uuid.test(device)||!['view','start','claim','post','use'].includes(action))return res.sendStatus(400);
    if(['claim','post','use'].includes(action)&&!/^\d{1,18}$/.test(id))return res.sendStatus(400);
    await ensurePrizes();
    const [{today,plays}]=await sql`SELECT to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS today,plays FROM uu_gacha_settings WHERE id=1`;
    if(action==='start')await sql`INSERT INTO uu_gacha_rounds(device,day,turn) SELECT ${device},${today}::date,coalesce(max(turn),0)+1 FROM uu_gacha_rounds WHERE device=${device} AND day=${today}::date HAVING count(*)<${plays} AND count(*) FILTER(WHERE reward IS NULL)=0 ON CONFLICT DO NOTHING`;
    if(action==='claim'){
      // Lock the round and reserve the single monthly drink in the same statement as the award.
      await sql`WITH eligible AS MATERIALIZED (
        SELECT id,day FROM uu_gacha_rounds WHERE id=${id} AND device=${device} AND day=${today}::date AND reward IS NULL FOR UPDATE
      ), tea AS (
        INSERT INTO uu_gacha_tea_months(month,round_id)
        SELECT to_char(day,'YYYY-MM'),id FROM eligible WHERE random()<(SELECT chance FROM uu_gacha_settings WHERE id=1)/100.0
        ON CONFLICT DO NOTHING RETURNING round_id
      ) UPDATE uu_gacha_rounds r SET reward=CASE WHEN EXISTS(SELECT 1 FROM tea WHERE round_id=r.id)
        THEN 4 WHEN random()<0.06 THEN 9+floor(random()*3)::int ELSE (ARRAY[0,1,2,3,5,6,7,8])[1+floor(random()*8)::int] END FROM eligible e WHERE e.id=r.id`;
    }
    if(action==='use')return res.sendStatus(403);
    if(action==='post'){
      const changed=action==='post'
        ? await sql`UPDATE uu_gacha_rounds SET posted=true WHERE device=${device} AND id=${id} AND reward<>4 RETURNING id`
        : await sql`UPDATE uu_gacha_rounds SET used=true WHERE device=${device} AND id=${id} AND reward=4 RETURNING id`;
      if(!changed.length)return res.sendStatus(404);
    }
    const rows=await sql`SELECT id::text,to_char(day,'YYYY-MM-DD') AS day,reward,posted,used,revoked FROM uu_gacha_rounds
      WHERE device=${device} AND (day=${today}::date OR (reward IS NOT NULL AND NOT revoked)) ORDER BY day DESC,turn DESC`;
    if(action==='claim'&&!rows.some(r=>r.id===String(id)&&r.day===today&&r.reward!==null))return res.sendStatus(409);
    res.json({today,rows,plays});
  });

  app.get('/api/activity',async(_,res)=>{
    await ensure();
    const rows=await sql`SELECT to_char(day,'YYYY-MM-DD') AS day,mood,cigarettes,star
      FROM uu_journal_days ORDER BY day DESC,published_at DESC LIMIT 30`;
    res.json(rows);
  });
  app.post('/api/activity',limit,async(req,res)=>{
    const {device,mood,cigarettes,star,favourites}=req.body||{};
    if(typeof device!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(device)||
      !(mood===null||Number.isInteger(mood)&&mood>=0&&mood<=2)||
      !Number.isInteger(cigarettes)||cigarettes<0||cigarettes>100||typeof star!=='boolean'||
      !Array.isArray(favourites)||favourites.length>3||favourites.some(i=>!Number.isInteger(i)||i<0||i>2))return res.sendStatus(400);
    await ensure();
    await sql`INSERT INTO uu_journal_days (device,day,mood,cigarettes,star,favourites)
      VALUES (${device},(now() AT TIME ZONE 'Asia/Shanghai')::date,${mood},${cigarettes},${star},${JSON.stringify(favourites)}::jsonb)
      ON CONFLICT(device,day) DO UPDATE SET mood=EXCLUDED.mood,cigarettes=EXCLUDED.cigarettes,
      star=EXCLUDED.star,favourites=EXCLUDED.favourites,published_at=now()`;
    res.sendStatus(204);
  });
  void archive();
}
